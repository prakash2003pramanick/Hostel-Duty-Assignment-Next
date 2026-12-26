import { NextRequest, NextResponse } from "next/server";
import mongoose, { Types } from "mongoose";
import connectDB from "@/lib/db";
import Faculty from "@/lib/models/Faculty";
import Hostel from "@/lib/models/Hostel";
import Group from "@/lib/models/Group";
import DutyAssignment from "@/lib/models/DutyAssignment";
import Count from "@/lib/models/Count";
import {
  selectFacultiesForGroup,
  loadFacultyLastAssignmentData,
  loadFacultyCountData,
  mergeFacultyLastDutyIntoMaps,
  isWeekend,
  type SelectFacultiesOpts,
} from "@/lib/utils/facultySelection";

export async function POST(request: NextRequest) {
  let session: mongoose.ClientSession | null = null;
  try {
    const body = await request.json();
    const {
      startDate,
      endDate,
      gender,
      excludedGroups = [],
      excludedSchools = [],
      excludedHostels = [],
      startFromWhereLeft = false,
      allowDuplicateEntries,
      reassign = false,
      dryRun = false,
      employeeGroupFilter, // "TEACHING" | "NON-TEACHING" | undefined (= all)
      teachingPriority = false,
      previouslyAssignedFacultyIds = [],
      // When duplicates are not allowed and the unused faculty pool is too small
      // for the whole range, use fewer staff per hostel group (4→2, 2→1) so the
      // pool lasts every day instead of running dry part-way through.
      fitStaffToPool = false,
    } = body;

    const shouldResolveDuplicates =
      allowDuplicateEntries !== true && allowDuplicateEntries !== "true";

    if (!startDate || !endDate || !gender) {
      return NextResponse.json(
        { message: "Missing required fields" },
        { status: 400 }
      );
    }

    await connectDB();

    // Only open a session when we intend to write to the DB
    session = dryRun ? null : await mongoose.startSession();

    const start = new Date(startDate);
    const end = new Date(endDate);
    const totalDays =
      Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1;

    const groupHostelType =
      /^male$/i.test(gender) ? "BOYS" : /^female$/i.test(gender) ? "GIRLS" : gender;

    const groups = await Group.find({
      type: new RegExp(`^${groupHostelType}$`, "i"),
      name: { $nin: excludedGroups },
    }).lean();

    const hostels = await Hostel.find({
      type: new RegExp(`^${groupHostelType}$`, "i"),
      name: { $nin: excludedHostels },
    }).lean();

    const faculties = await Faculty.find({
      gender: new RegExp(`^${gender}$`, "i"),
      orgUnit: { $nin: excludedSchools },
    }).lean();

    if (!groups.length || !hostels.length || !faculties.length) {
      return NextResponse.json(
        { message: "Insufficient data" },
        { status: 404 }
      );
    }

    // TEMP: staff hard-coded to be skipped from every assignment run
    const HARD_EXCLUDED_EMPLOYEE_CODES = new Set(["104713", "101685"]);
    const eligibleFaculties = faculties.filter(
      (f) => !HARD_EXCLUDED_EMPLOYEE_CODES.has(String(f.employeeCode ?? "").trim())
    );

    // Apply optional employeeGroup filter
    const filteredFaculties = employeeGroupFilter
      ? eligibleFaculties.filter((f) => {
          const grp = (f.employeeGroup || "").toString().trim().toUpperCase();
          const filter = employeeGroupFilter.toString().trim().toUpperCase();
          if (filter === "TEACHING") return grp === "TEACHING";
          if (filter === "NON-TEACHING") return grp !== "TEACHING";
          return true;
        })
      : eligibleFaculties;

    const hostelNames = hostels.map((h) => h.name);
    const groupNames = groups.map((g) => g.name);
    const hostelState = new Map<
      string,
      { name: string; numberOfRooms: number; nextRoom: number }
    >();

    const toNum = (v: unknown): number => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };

    // When reassign=false, load existing assignments to preserve them
    type ExistingAssignment = {
      hostel: string;
      startRoom: number;
      endRoom: number;
      facultyIds: string[];
      faculty1?: { id: Types.ObjectId; name?: string; employeeGroup?: string };
      faculty2?: { id: Types.ObjectId; name?: string; employeeGroup?: string };
    };
    const existingByDateGroup = new Map<
      string,
      { assignments: ExistingAssignment[]; facultyIds: Set<string> }
    >();

    if (!reassign) {
      const existingDocs = await DutyAssignment.find({
        date: { $gte: start, $lte: end },
        hostel: { $in: hostelNames },
        group: { $in: groupNames },
      })
        .sort({ date: 1, group: 1 })
        .lean();

      for (const doc of existingDocs as unknown as Array<{
        date: Date;
        group: string;
        hostel: string;
        startRoom: number;
        endRoom: number;
        faculty1?: { id?: Types.ObjectId };
        faculty2?: { id?: Types.ObjectId };
      }>) {
        const dateStr = new Date(doc.date).toISOString().split("T")[0];
        const key = `${dateStr}__${doc.group}`;
        const facultyIds: string[] = [];
        if (doc.faculty1?.id) facultyIds.push(String(doc.faculty1.id));
        if (doc.faculty2?.id) facultyIds.push(String(doc.faculty2.id));
        if (!facultyIds.length) continue;

        let entry = existingByDateGroup.get(key);
        if (!entry) {
          entry = { assignments: [], facultyIds: new Set<string>() };
          existingByDateGroup.set(key, entry);
        }
        entry.assignments.push({
          hostel: doc.hostel,
          startRoom: toNum(doc.startRoom),
          endRoom: toNum(doc.endRoom),
          facultyIds,
          faculty1: doc.faculty1 as ExistingAssignment["faculty1"],
          faculty2: doc.faculty2 as ExistingAssignment["faculty2"],
        });
        facultyIds.forEach((id) => entry!.facultyIds.add(id));
      }
    }

    if (startFromWhereLeft) {
      const lastAssignments = await DutyAssignment.aggregate([
        { $match: { hostel: { $in: hostelNames } } },
        { $sort: { date: -1, createdAt: -1 } },
        { $group: { _id: "$hostel", lastEndRoom: { $first: "$endRoom" } } },
      ]);
      const lastRoomMap = new Map<string, number>();
      for (const row of lastAssignments) {
        lastRoomMap.set(row._id, toNum(row.lastEndRoom));
      }
      for (const h of hostels) {
        const lastRoom = lastRoomMap.get(h.name) ?? 0;
        hostelState.set(h.name, {
          name: h.name,
          numberOfRooms: Math.max(0, toNum(h.numberOfRooms)),
          nextRoom: lastRoom + 1,
        });
      }
    } else {
      for (const h of hostels) {
        hostelState.set(h.name, {
          name: h.name,
          numberOfRooms: Math.max(0, toNum(h.numberOfRooms)),
          nextRoom: 1,
        });
      }
    }

    const {
      lastAssignmentMap,
      lastRoomRangeMap,
      lastWeekendMap,
    } = await loadFacultyLastAssignmentData(filteredFaculties, DutyAssignment);
    mergeFacultyLastDutyIntoMaps(
      filteredFaculties,
      lastAssignmentMap,
      lastRoomRangeMap,
      lastWeekendMap
    );

    const {
      weekendCountMap,
      weekdaysCountMap,
      totalCountMap,
    } = await loadFacultyCountData(filteredFaculties, Count);

    // Counts go up once per staff per day, however many hostels they cover.
    // Seeded with saved duties so a later run doesn't count the same day again.
    const dutyDayKey = (staff: string, date: Date) =>
      `${staff}__${date.toISOString().split("T")[0]}`;
    const countedDutyDays = new Set<string>();
    const savedDuties = (await DutyAssignment.find({
      date: { $gte: start, $lte: end },
    })
      .select("date faculty1 faculty2")
      .lean()) as unknown as Array<{
      date: Date;
      faculty1?: { id?: Types.ObjectId; employeeCode?: string };
      faculty2?: { id?: Types.ObjectId; employeeCode?: string };
    }>;
    for (const duty of savedDuties) {
      for (const f of [duty.faculty1, duty.faculty2]) {
        if (!f || (!f.id && !f.employeeCode)) continue;
        const staff = String(f.employeeCode || "").trim() || String(f.id);
        countedDutyDays.add(dutyDayKey(staff, new Date(duty.date)));
      }
    }

    const response: { groupName: string; assignments: unknown[] }[] = [];
    const bulkDutyOps: unknown[] = [];
    const facultyUpdates = new Map<
      string,
      {
        lastDuty: {
          date: Date;
          hostel: string;
          roomAlloted: string;
          numberOfRooms: number;
        };
        lastWeekEndDuty?: { date: Date };
      }
    >();
    const countIncrements = new Map<
      string,
      { weekdaysCount: number; weekendCount: number; total: number }
    >();

    if (session) session.startTransaction();

    let currentDate = new Date(start);
    let currentMonth = currentDate.getMonth();
    const alreadyAssignedThisMonth = new Set<string>(
      shouldResolveDuplicates && Array.isArray(previouslyAssignedFacultyIds)
        ? previouslyAssignedFacultyIds.map((id: unknown) => String(id))
        : []
    );

    // Total staff needed per day at full strength (used by fitStaffToPool)
    const fullStaffPerDay = groups.reduce((sum, g) => {
      const hasHostels = (g.hostelName || []).some((hn: string) =>
        hostelState.has(hn)
      );
      return hasHostels ? sum + Number(g.numberOfFacutlyPerDay || 0) : sum;
    }, 0);

    for (let dayIndex = 0; dayIndex < totalDays; dayIndex++) {
      if (currentDate.getMonth() !== currentMonth) {
        alreadyAssignedThisMonth.clear();
        currentMonth = currentDate.getMonth();
      }

      const alreadyAssignedToday = new Set<string>();
      let fullStaffDoneToday = 0;

      for (const group of groups) {
        const groupHostels = (group.hostelName || [])
          .map((hn: string) => hostelState.get(hn))
          .filter(Boolean);

        if (!groupHostels.length) continue;

        // Staff for this group today: full strength unless the unused pool is
        // short, in which case scale down (allowed sizes 1, 2, 4).
        const fullStaff = Number(group.numberOfFacutlyPerDay || 0);
        let effectiveStaff = fullStaff;
        if (fitStaffToPool && shouldResolveDuplicates) {
          const unusedPool = filteredFaculties.reduce(
            (c, f) => c + (alreadyAssignedThisMonth.has(String(f._id)) ? 0 : 1),
            0
          );
          const neededFromNow =
            (totalDays - dayIndex - 1) * fullStaffPerDay +
            (fullStaffPerDay - fullStaffDoneToday);
          if (neededFromNow > 0 && unusedPool < neededFromNow) {
            const target = Math.floor((fullStaff * unusedPool) / neededFromNow);
            effectiveStaff = Math.min(
              fullStaff,
              target >= 4 ? 4 : target >= 2 ? 2 : 1
            );
          }
        }
        fullStaffDoneToday += fullStaff;

        const dateStr = currentDate.toISOString().split("T")[0];
        const existingKey = `${dateStr}__${group.name}`;
        const existing = !reassign
          ? existingByDateGroup.get(existingKey)
          : undefined;

        let facultiesForDay: Array<{
          _id: unknown;
          name?: string;
          employeeCode?: string;
          title?: string;
          designation?: string;
          orgUnit?: string;
          employeeGroup?: string;
          gender?: string;
          personalEmail?: string;
          officialEmail?: string;
          mobile?: string;
        }>;

        if (existing && existing.facultyIds.size > 0) {
          // Use existing assignment - resolve faculty from faculties list, preserve order
          const facultyMap = new Map(
            filteredFaculties.map((f) => [String(f._id), f])
          );
          const ordered: Array<{
            _id: unknown;
            name?: string;
            employeeCode?: string;
            title?: string;
            designation?: string;
            orgUnit?: string;
            employeeGroup?: string;
            gender?: string;
            personalEmail?: string;
            officialEmail?: string;
            mobile?: string;
          }> = [];
          const seen = new Set<string>();
          for (const a of existing.assignments) {
            const ids = a.faculty1?.id
              ? [String(a.faculty1.id), ...(a.faculty2?.id ? [String(a.faculty2.id)] : [])]
              : a.facultyIds;
            for (const fid of ids) {
              if (seen.has(fid)) continue;
              seen.add(fid);
              const f = facultyMap.get(fid);
              if (f)
                ordered.push({
                  _id: f._id,
                  name: f.name,
                  employeeCode: f.employeeCode,
                  title: f.title,
                  designation: f.designation,
                  orgUnit: f.orgUnit,
                  employeeGroup: f.employeeGroup,
                  gender: f.gender,
                  personalEmail: f.personalEmail,
                  officialEmail: f.officialEmail,
                  mobile: f.mobile,
                });
            }
          }
          facultiesForDay = ordered;
        } else {
          facultiesForDay = selectFacultiesForGroup({
            group: {
              ...(group as unknown as SelectFacultiesOpts["group"]),
              numberOfFacutlyPerDay: effectiveStaff,
            },
            date: currentDate,
            faculties: filteredFaculties,
            lastAssignmentMap,
            lastRoomRangeMap,
            lastWeekendMap,
            weekendCountMap,
            weekdaysCountMap,
            totalCountMap,
            groupHostels,
            planningDays: Math.max(1, totalDays - dayIndex),
            alreadyAssignedToday,
            alreadyAssignedThisMonth,
            allowDuplicateEntries: !shouldResolveDuplicates,
            teachingPriority,
          });
        }

        // Existing (already saved) assignments may have fewer staff than configured
        // (fitStaffToPool), so only require what was actually saved.
        const required = existing
          ? Math.min(group.numberOfFacutlyPerDay, existing.facultyIds.size)
          : effectiveStaff;
        if (facultiesForDay.length < required) continue;

        facultiesForDay.forEach((f) =>
          alreadyAssignedThisMonth.add(String(f._id))
        );
        facultiesForDay.forEach((f) =>
          alreadyAssignedToday.add(String(f._id))
        );

        const fCount = facultiesForDay.length;

        let groupEntry = response.find((g) => g.groupName === group.name);
        if (!groupEntry) {
          groupEntry = { groupName: group.name, assignments: [] };
          response.push(groupEntry);
        }

        const dayAssignment = {
          date: dateStr,
          facultyAssignments: [] as {
            facultyId: unknown;
            facultyName: string;
            employeeCode: string;
            title?: string;
            designation?: string;
            orgUnit?: string;
            employeeGroup?: string;
            gender?: string;
            personalEmail?: string;
            officialEmail?: string;
            mobile?: string;
            hostel: string;
            roomRange: string;
          }[],
        };

        if (existing && existing.assignments.length > 0) {
          // Use existing: update hostel state, build response, no new inserts
          const facultyMap = new Map(
            faculties.map((f) => [String(f._id), f])
          );
          for (const a of existing.assignments) {
            const hostelObj = hostelState.get(a.hostel);
            if (hostelObj) {
              hostelObj.nextRoom = a.endRoom + 1;
            }
            const totalRooms = a.endRoom - a.startRoom + 1;
            const numFaculty = Math.max(1, a.facultyIds.length);
            const split = Math.max(1, Math.ceil(totalRooms / numFaculty));
            const facultyOrder = a.faculty1?.id
              ? [String(a.faculty1.id), ...(a.faculty2?.id ? [String(a.faculty2.id)] : [])]
              : a.facultyIds;
            let idx = 0;
            for (const fid of facultyOrder) {
              const faculty = facultiesForDay.find(
                (f) => String(f._id) === fid
              ) ?? facultyMap.get(fid);
              if (!faculty) continue;
              const fStart = a.startRoom + idx * split;
              const fEnd = Math.min(
                fStart + split - 1,
                a.endRoom
              );
              idx++;
              const roomRange = `${fStart}-${fEnd}`;
              dayAssignment.facultyAssignments.push({
                facultyId: faculty._id,
                facultyName: faculty.name || "",
                employeeCode: faculty.employeeCode || "",
                title: faculty.title,
                designation: faculty.designation,
                orgUnit: faculty.orgUnit,
                employeeGroup: faculty.employeeGroup,
                gender: faculty.gender,
                personalEmail: faculty.personalEmail,
                officialEmail: faculty.officialEmail,
                mobile: faculty.mobile,
                hostel: a.hostel,
                roomRange,
              });
            }
          }
        } else {
          // New assignment: normal flow
          let hostelBuckets: Array<{
            faculties: typeof facultiesForDay;
            hostels: typeof groupHostels;
          }>;
          if (fCount === 4) {
            const half = Math.floor(groupHostels.length / 2);
            hostelBuckets = [
              {
                faculties: facultiesForDay.slice(0, 2),
                hostels: groupHostels.slice(0, half),
              },
              {
                faculties: facultiesForDay.slice(2, 4),
                hostels: groupHostels.slice(half),
              },
            ];
          } else {
            hostelBuckets = [
              { faculties: facultiesForDay, hostels: groupHostels },
            ];
          }

          for (const bucket of hostelBuckets) {
            for (const hostel of bucket.hostels) {
              const assignedSoFar = hostel.nextRoom - 1;
              const remainingRooms =
                hostel.numberOfRooms - assignedSoFar;

              if (remainingRooms <= 0) continue;

              const remainingDays = Math.max(1, totalDays - dayIndex);
              const roomsToday = Math.max(
                1,
                Math.ceil(remainingRooms / remainingDays)
              );

              const startRoom = hostel.nextRoom;
              const endRoom = Math.min(
                hostel.nextRoom + roomsToday - 1,
                hostel.numberOfRooms
              );

              hostel.nextRoom = endRoom + 1;

              const totalRooms = endRoom - startRoom + 1;
              const numFaculty = bucket.faculties.length;
              const split = Math.max(
                1,
                Math.ceil(totalRooms / numFaculty)
              );

              bucket.faculties.forEach((faculty, idx) => {
                let fStart = startRoom + idx * split;
                let fEnd = Math.min(fStart + split - 1, endRoom);
                if (fStart > fEnd) {
                  fStart = startRoom;
                  fEnd = endRoom;
                }

                const roomRange = `${fStart}-${fEnd}`;
                dayAssignment.facultyAssignments.push({
                  facultyId: faculty._id,
                  facultyName: faculty.name || "",
                  employeeCode: faculty.employeeCode || "",
                  title: faculty.title,
                  designation: faculty.designation,
                  orgUnit: faculty.orgUnit,
                  employeeGroup: faculty.employeeGroup,
                  gender: faculty.gender,
                  personalEmail: faculty.personalEmail,
                  officialEmail: faculty.officialEmail,
                  mobile: faculty.mobile,
                  hostel: hostel.name,
                  roomRange,
                });

                const fid = String(faculty._id);
                const dateMs = currentDate.getTime();
                const weekend = isWeekend(currentDate);

                facultyUpdates.set(fid, {
                  lastDuty: {
                    date: new Date(currentDate),
                    hostel: hostel.name,
                    roomAlloted: roomRange,
                    numberOfRooms: fEnd - fStart + 1,
                  },
                  ...(weekend && {
                    lastWeekEndDuty: { date: new Date(currentDate) },
                  }),
                });
                lastAssignmentMap.set(fid, dateMs);
                lastRoomRangeMap.set(fid, roomRange);
                if (weekend) lastWeekendMap.set(fid, dateMs);

                const empCode = String(faculty.employeeCode || "").trim();
                const dayKey = dutyDayKey(empCode || fid, currentDate);
                if (countedDutyDays.has(dayKey)) return;
                countedDutyDays.add(dayKey);

                if (weekend) {
                  weekendCountMap.set(fid, (weekendCountMap.get(fid) || 0) + 1);
                } else {
                  weekdaysCountMap.set(fid, (weekdaysCountMap.get(fid) || 0) + 1);
                }
                totalCountMap.set(fid, (totalCountMap.get(fid) || 0) + 1);

                if (empCode) {
                  const currentInc = countIncrements.get(empCode) || {
                    weekdaysCount: 0,
                    weekendCount: 0,
                    total: 0,
                  };
                  if (weekend) {
                    currentInc.weekendCount += 1;
                  } else {
                    currentInc.weekdaysCount += 1;
                  }
                  currentInc.total += 1;
                  countIncrements.set(empCode, currentInc);
                }
              });

              const toFacultyDoc = (f: (typeof bucket.faculties)[0] | null) =>
                f
                  ? {
                      id: f._id,
                      employeeCode: f.employeeCode,
                      name: f.name,
                      employeeGroup: f.employeeGroup,
                    }
                  : null;

              const safeStart = Math.floor(toNum(startRoom));
              const safeEnd = Math.floor(toNum(endRoom));
              if (Number.isFinite(safeStart) && Number.isFinite(safeEnd) && safeStart <= safeEnd) {
                bulkDutyOps.push({
                  insertOne: {
                    document: {
                      date: new Date(currentDate),
                      group: group.name,
                      hostel: hostel.name,
                      startRoom: safeStart,
                      endRoom: safeEnd,
                      roomRange: `${safeStart}-${safeEnd}`,
                      faculty1: toFacultyDoc(bucket.faculties[0]),
                      faculty2: toFacultyDoc(bucket.faculties[1]),
                      countedPerDay: true,
                    },
                  },
                });
              }
            }
          }
        }

        if (dayAssignment.facultyAssignments.length) {
          groupEntry.assignments.push(dayAssignment);
        }
      }

      currentDate.setDate(currentDate.getDate() + 1);
    }

    if (!dryRun) {
      if (bulkDutyOps.length) {
        await DutyAssignment.bulkWrite(bulkDutyOps as never[], session ? { session } : {});
      }

      if (facultyUpdates.size) {
        const facultyBulkOps = [];
        for (const [fid, update] of facultyUpdates) {
          facultyBulkOps.push({
            updateOne: {
              filter: { _id: fid },
              update: { $set: update },
            },
          });
        }
        await Faculty.bulkWrite(facultyBulkOps as never[], session ? { session } : {});
      }

      if (countIncrements.size) {
        const countBulkOps = [];
        for (const [empCode, incs] of countIncrements) {
          countBulkOps.push({
            updateOne: {
              filter: { empId: empCode },
              update: {
                $inc: {
                  weekdaysCount: incs.weekdaysCount,
                  weekendCount: incs.weekendCount,
                  total: incs.total,
                },
                $set: {
                  updatedAt: new Date(),
                },
                $setOnInsert: {
                  empId: empCode,
                  createdAt: new Date(),
                },
              },
              upsert: true,
            },
          });
        }
        await Count.bulkWrite(countBulkOps as never[], session ? { session } : {});
      }
    }

    if (session) {
      await session.commitTransaction();
      session.endSession();
    }

    return NextResponse.json(response);
  } catch (err) {
    if (session) {
      await session.abortTransaction();
      session.endSession();
    }
    console.error(err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Unknown error" },
      { status: 500 }
    );
  }
}
