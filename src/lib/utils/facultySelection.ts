/**
 * Faculty selection utilities for duty assignment.
 * Handles LRU, school matching, weekend fairness, room range avoidance, and teaching/non-teaching pairing.
 */

import mongoose, { type Types } from "mongoose";

// --- Teaching / Non-Teaching classification ---
// TEACHING = teaching; anything else = non-teaching
const isTeaching = (faculty: { employeeGroup?: string }) =>
  (faculty.employeeGroup || "")
    .toString()
    .trim()
    .toUpperCase() === "TEACHING";

const isNonTeaching = (faculty: { employeeGroup?: string }) =>
  !isTeaching(faculty);

// --- Weekend check ---
export const isWeekend = (date: Date) => {
  const d = new Date(date).getDay();
  return d === 0 || d === 6; // Sunday=0, Saturday=6
};

// --- Leave check ---
const isOnLeave = (
  faculty: { leave?: { startDate: Date; endDate: Date }[] },
  date: Date
) =>
  (faculty.leave || []).some(
    (l) =>
      date >= new Date(l.startDate) && date <= new Date(l.endDate)
  );

// --- Simulate room ranges for a bucket (without mutating hostel state) ---
const simulateRoomRangesForBucket = (
  bucketHostels: { nextRoom: number; numberOfRooms: number }[],
  numFaculty: number,
  planningDays: number
) => {
  const rangesPerFacultyIndex = Array.from(
    { length: numFaculty },
    () => [] as string[]
  );

  for (const hostel of bucketHostels) {
    const assignedSoFar = hostel.nextRoom - 1;
    const remainingRooms = hostel.numberOfRooms - assignedSoFar;
    if (remainingRooms <= 0) continue;

    const roomsToday = Math.ceil(remainingRooms / planningDays);
    const startRoom = hostel.nextRoom;
    const endRoom = Math.min(
      hostel.nextRoom + roomsToday - 1,
      hostel.numberOfRooms
    );
    const totalRooms = endRoom - startRoom + 1;
    const split = Math.ceil(totalRooms / numFaculty);

    for (let idx = 0; idx < numFaculty; idx++) {
      const fStart = startRoom + idx * split;
      const fEnd = Math.min(fStart + split - 1, endRoom);
      if (fStart <= fEnd) {
        rangesPerFacultyIndex[idx].push(`${fStart}-${fEnd}`);
      }
    }
  }

  return rangesPerFacultyIndex;
};

// --- Check if faculty's last room range would conflict with any of the simulated ranges ---
const hasSameRoomRangeAsLast = (
  faculty: { _id: Types.ObjectId | { toString(): string } | unknown },
  simulatedRanges: string[] | string | null,
  lastRoomRangeMap: Map<string, string>
) => {
  const lastRange = lastRoomRangeMap.get(String(faculty._id));
  if (!lastRange) return false;

  const ranges = Array.isArray(simulatedRanges)
    ? simulatedRanges
    : simulatedRanges
      ? [simulatedRanges]
      : [];
  return ranges.some((r) => r === lastRange);
};

interface FacultyDoc {
  _id: Types.ObjectId | { toString(): string } | unknown;
  employeeGroup?: string;
  orgUnit?: string;
  name?: string;
  employeeCode?: string;
  title?: string;
  designation?: string;
  gender?: string;
  personalEmail?: string;
  officialEmail?: string;
}

// --- Build faculty pools by school match and type ---
const buildFacultyPools = (
  faculties: FacultyDoc[],
  groupSchool: string
) => {
  const teaching: FacultyDoc[] = [];
  const nonTeaching: FacultyDoc[] = [];

  for (const f of faculties) {
    if (isTeaching(f)) teaching.push(f);
    else if (isNonTeaching(f)) nonTeaching.push(f);
  }

  const matchSchool = (f: FacultyDoc) =>
    (f.orgUnit || "").toString().trim().toLowerCase() ===
    (groupSchool || "").toString().trim().toLowerCase();

  const teachingSameSchool = teaching.filter(matchSchool);
  const teachingOther = teaching.filter((f) => !matchSchool(f));
  const nonTeachingSameSchool = nonTeaching.filter(matchSchool);
  const nonTeachingOther = nonTeaching.filter((f) => !matchSchool(f));

  return {
    teachingSameSchool,
    teachingOther,
    nonTeachingSameSchool,
    nonTeachingOther,
    teaching: teachingSameSchool.length
      ? teachingSameSchool.concat(teachingOther)
      : teaching,
    nonTeaching: nonTeachingSameSchool.length
      ? nonTeachingSameSchool.concat(nonTeachingOther)
      : nonTeaching,
    all: faculties,
  };
};

interface PickOneOpts {
  pool: FacultyDoc[];
  date: Date;
  excludeIds: Set<string>;
  lastRoomRanges: Map<string, string>;
  simulatedRangesForPosition: string[] | null;
  lastAssignmentMap: Map<string, number>;
  lastWeekendMap: Map<string, number>;
  weekendCountMap?: Map<string, number>;
  weekdaysCountMap?: Map<string, number>;
  totalCountMap?: Map<string, number>;
  preferWeekendFairness: boolean;
  alreadyAssignedThisMonth: Set<string>;
  allowDuplicateEntries?: boolean;
}

// --- Pick one faculty from pool (LRU + weekend fairness + counts + filters) ---
const pickOne = (opts: PickOneOpts): FacultyDoc | null => {
  const {
    pool,
    date,
    excludeIds,
    lastRoomRanges,
    simulatedRangesForPosition,
    lastAssignmentMap,
    lastWeekendMap,
    weekendCountMap,
    weekdaysCountMap,
    totalCountMap,
    preferWeekendFairness,
    alreadyAssignedThisMonth = new Set(),
    allowDuplicateEntries = false,
  } = opts;

  const weekend = isWeekend(date);

  let eligible = pool.filter((f) => {
    const fid = String(f._id);
    if (excludeIds.has(fid)) return false;
    if (isOnLeave(f as { leave?: { startDate: Date; endDate: Date }[] }, date))
      return false;
    if (
      simulatedRangesForPosition &&
      hasSameRoomRangeAsLast(f, simulatedRangesForPosition, lastRoomRanges)
    )
      return false;

    return true;
  });

  const assignedThisMonth = alreadyAssignedThisMonth || new Set();
  if (!allowDuplicateEntries) {
    eligible = eligible.filter(
      (f) => !assignedThisMonth.has(String(f._id))
    );
  }
  if (!eligible.length) return null;

  if (weekend && preferWeekendFairness) {
    // Weekend fairness with Count model + fallback to lastWeekendMap:
    // If some eligible candidates have lower weekend count (e.g. 0), exclude higher weekend count candidates
    const getWeekendCount = (f: FacultyDoc) => {
      const fid = String(f._id);
      if (weekendCountMap && weekendCountMap.has(fid)) {
        return weekendCountMap.get(fid)!;
      }
      return lastWeekendMap.has(fid) ? 1 : 0;
    };

    const minWeekendCount = Math.min(...eligible.map(getWeekendCount));
    eligible = eligible.filter((f) => getWeekendCount(f) <= minWeekendCount);
  }

  if (!eligible.length) return null;

  const allEligibleAssigned =
    allowDuplicateEntries &&
    eligible.every((f) => assignedThisMonth.has(String(f._id)));

  eligible.sort((a, b) => {
    const aId = String(a._id);
    const bId = String(b._id);

    if (!allEligibleAssigned) {
      const aAssigned = assignedThisMonth.has(aId);
      const bAssigned = assignedThisMonth.has(bId);
      if (aAssigned !== bAssigned) return aAssigned ? 1 : -1;
    }

    const aWeekendCount =
      weekendCountMap?.get(aId) ?? (lastWeekendMap.has(aId) ? 1 : 0);
    const bWeekendCount =
      weekendCountMap?.get(bId) ?? (lastWeekendMap.has(bId) ? 1 : 0);
    const aWeekdayCount = weekdaysCountMap?.get(aId) ?? 0;
    const bWeekdayCount = weekdaysCountMap?.get(bId) ?? 0;
    const aTotalCount =
      totalCountMap?.get(aId) ?? (aWeekendCount + aWeekdayCount);
    const bTotalCount =
      totalCountMap?.get(bId) ?? (bWeekendCount + bWeekdayCount);

    if (weekend && preferWeekendFairness) {
      // 1. Lowest weekend count first
      if (aWeekendCount !== bWeekendCount) return aWeekendCount - bWeekendCount;
      // 2. Lowest total count (prioritize faculty not assigned in previous months)
      if (aTotalCount !== bTotalCount) return aTotalCount - bTotalCount;
      // 3. Oldest last weekend duty (LRU)
      const aWd = lastWeekendMap.get(aId) || 0;
      const bWd = lastWeekendMap.get(bId) || 0;
      if (aWd !== bWd) return aWd - bWd;
      // 4. Oldest last duty overall (LRU)
      const aDate = lastAssignmentMap.get(aId) || 0;
      const bDate = lastAssignmentMap.get(bId) || 0;
      if (aDate !== bDate) return aDate - bDate;
    } else {
      // 1. Lowest total count (prioritize faculty not assigned in previous months)
      if (aTotalCount !== bTotalCount) return aTotalCount - bTotalCount;
      // 2. Lowest weekday count
      if (aWeekdayCount !== bWeekdayCount) return aWeekdayCount - bWeekdayCount;
      // 3. Oldest last duty overall (LRU)
      const aDate = lastAssignmentMap.get(aId) || 0;
      const bDate = lastAssignmentMap.get(bId) || 0;
      if (aDate !== bDate) return aDate - bDate;
    }

    return 0;
  });

  return eligible[0];
};

export interface SelectFacultiesOpts {
  group: { numberOfFacutlyPerDay: number; school?: string; hostelName?: string[] };
  date: Date;
  faculties: FacultyDoc[];
  lastAssignmentMap: Map<string, number>;
  lastRoomRangeMap: Map<string, string>;
  lastWeekendMap: Map<string, number>;
  weekendCountMap?: Map<string, number>;
  weekdaysCountMap?: Map<string, number>;
  totalCountMap?: Map<string, number>;
  groupHostels: { nextRoom: number; numberOfRooms: number; name: string }[];
  planningDays: number;
  alreadyAssignedToday: Set<string>;
  alreadyAssignedThisMonth?: Set<string>;
  allowDuplicateEntries?: boolean;
  teachingPriority?: boolean;
}

/**
 * Select faculties for a group based on all rules.
 */
export const selectFacultiesForGroup = (
  opts: SelectFacultiesOpts
): FacultyDoc[] => {
  const {
    group,
    date,
    faculties,
    lastAssignmentMap,
    lastRoomRangeMap,
    lastWeekendMap,
    weekendCountMap,
    weekdaysCountMap,
    totalCountMap,
    groupHostels,
    planningDays,
    alreadyAssignedToday,
    alreadyAssignedThisMonth = new Set(),
    allowDuplicateEntries = false,
    teachingPriority = false,
  } = opts;

  const n = group.numberOfFacutlyPerDay;
  const weekend = isWeekend(date);
  const pools = buildFacultyPools(faculties, group.school || "");

  const excludeIds = new Set(alreadyAssignedToday);
  const selected: FacultyDoc[] = [];
  const addToExclude = (f: FacultyDoc | null) => {
    if (f) {
      const fid = String(f._id);
      excludeIds.add(fid);
      alreadyAssignedToday.add(fid);
    }
  };

  const pickWithFallbackHelper = (
    preferPool: FacultyDoc[],
    fallbackPool: FacultyDoc[],
    ranges: string[] | null
  ) => {
    let f = pickOne({
      pool: preferPool,
      date,
      excludeIds,
      lastRoomRanges: lastRoomRangeMap,
      simulatedRangesForPosition: ranges,
      lastAssignmentMap,
      lastWeekendMap,
      weekendCountMap,
      weekdaysCountMap,
      totalCountMap,
      preferWeekendFairness: weekend,
      alreadyAssignedThisMonth,
      allowDuplicateEntries,
    });
    if (!f && fallbackPool.length && preferPool !== fallbackPool) {
      f = pickOne({
        pool: fallbackPool,
        date,
        excludeIds,
        lastRoomRanges: lastRoomRangeMap,
        simulatedRangesForPosition: ranges,
        lastAssignmentMap,
        lastWeekendMap,
        weekendCountMap,
        weekdaysCountMap,
        totalCountMap,
        preferWeekendFairness: weekend,
        alreadyAssignedThisMonth,
        allowDuplicateEntries,
      });
    }
    if (!f && preferPool !== pools.all && fallbackPool !== pools.all) {
      f = pickOne({
        pool: pools.all,
        date,
        excludeIds,
        lastRoomRanges: lastRoomRangeMap,
        simulatedRangesForPosition: ranges,
        lastAssignmentMap,
        lastWeekendMap,
        weekendCountMap,
        weekdaysCountMap,
        totalCountMap,
        preferWeekendFairness: weekend,
        alreadyAssignedThisMonth,
        allowDuplicateEntries,
      });
    }
    return f;
  };

  if (teachingPriority) {
    const ranges =
      n === 1
        ? simulateRoomRangesForBucket(groupHostels, 1, planningDays)
        : n === 2
          ? simulateRoomRangesForBucket(groupHostels, 2, planningDays)
          : n === 4
            ? (() => {
                const half = Math.floor(groupHostels.length / 2);
                return [
                  ...simulateRoomRangesForBucket(
                    groupHostels.slice(0, half),
                    2,
                    planningDays
                  ),
                  ...simulateRoomRangesForBucket(
                    groupHostels.slice(half),
                    2,
                    planningDays
                  ),
                ];
              })()
            : [];

    for (let idx = 0; idx < n; idx++) {
      const faculty = pickWithFallbackHelper(
        pools.teaching,
        pools.nonTeaching,
        ranges[idx]?.length ? ranges[idx] : null
      );
      addToExclude(faculty);
      if (faculty) selected.push(faculty);
    }
    return selected;
  }

  if (n === 1) {
    const preferPool = weekend ? pools.nonTeaching : pools.teaching;
    const fallbackPool = weekend ? pools.teaching : pools.nonTeaching;
    const rangesForSingle = simulateRoomRangesForBucket(
      groupHostels,
      1,
      planningDays
    );
    const allRanges = rangesForSingle[0] || [];

    const pool = preferPool.length
      ? preferPool
      : fallbackPool.length
        ? fallbackPool
        : pools.all;
    const f = pickWithFallbackHelper(
      pool,
      fallbackPool,
      allRanges.length ? allRanges : null
    );
    if (f) {
      addToExclude(f);
      selected.push(f);
    }
    return selected;
  }

  if (n === 2) {
    const bucketHostels = groupHostels;
    const rangesPerIndex = simulateRoomRangesForBucket(
      bucketHostels,
      2,
      planningDays
    );

    const t = pickWithFallbackHelper(
      pools.teaching,
      pools.nonTeaching,
      rangesPerIndex[0]
    );
    addToExclude(t);
    if (t) selected.push(t);

    const nt = pickWithFallbackHelper(
      pools.nonTeaching,
      pools.teaching,
      rangesPerIndex[1]
    );
    addToExclude(nt);
    if (nt) selected.push(nt);

    return selected;
  }

  if (n === 4) {
    const half = Math.floor(groupHostels.length / 2);
    const bucket1Hostels = groupHostels.slice(0, half);
    const bucket2Hostels = groupHostels.slice(half);

    const ranges1 = simulateRoomRangesForBucket(
      bucket1Hostels,
      2,
      planningDays
    );
    const ranges2 = simulateRoomRangesForBucket(
      bucket2Hostels,
      2,
      planningDays
    );

    const t1 = pickWithFallbackHelper(
      pools.teaching,
      pools.nonTeaching,
      ranges1[0]
    );
    addToExclude(t1);
    if (t1) selected.push(t1);

    const nt1 = pickWithFallbackHelper(
      pools.nonTeaching,
      pools.teaching,
      ranges1[1]
    );
    addToExclude(nt1);
    if (nt1) selected.push(nt1);

    const t2 = pickWithFallbackHelper(
      pools.teaching,
      pools.nonTeaching,
      ranges2[0]
    );
    addToExclude(t2);
    if (t2) selected.push(t2);

    const nt2 = pickWithFallbackHelper(
      pools.nonTeaching,
      pools.teaching,
      ranges2[1]
    );
    addToExclude(nt2);
    if (nt2) selected.push(nt2);

    return selected;
  }

  return [];
};

export interface FacultyRef {
  _id: Types.ObjectId | { toString(): string } | unknown;
  employeeCode?: string;
}

interface DutyAssignmentDoc {
  faculty1?: { id?: Types.ObjectId; employeeCode?: string };
  faculty2?: { id?: Types.ObjectId; employeeCode?: string };
  date: Date;
  startRoom: number;
  endRoom: number;
  createdAt?: Date;
}

/**
 * Load last assignment and room range data per faculty from DutyAssignment.
 * Returns { lastAssignmentMap, lastRoomRangeMap, lastWeekendMap }.
 */
export const loadFacultyLastAssignmentData = async (
  facultyList: (FacultyRef | Types.ObjectId)[],
  DutyAssignment: mongoose.Model<unknown>
) => {
  const lastAssignmentMap = new Map<string, number>();
  const lastRoomRangeMap = new Map<string, string>();
  const lastWeekendMap = new Map<string, number>();

  if (!facultyList.length)
    return { lastAssignmentMap, lastRoomRangeMap, lastWeekendMap };

  const idToFid = new Map<string, string>();
  const codeToFid = new Map<string, string>();
  const facultyIds: Types.ObjectId[] = [];
  const employeeCodes: string[] = [];

  for (const item of facultyList) {
    if (item && typeof item === "object" && "_id" in item) {
      const f = item as FacultyRef;
      const fid = String(f._id);
      idToFid.set(fid, fid);
      facultyIds.push(f._id as Types.ObjectId);
      if (f.employeeCode) {
        const code = String(f.employeeCode).trim();
        codeToFid.set(code, fid);
        employeeCodes.push(code);
      }
    } else if (item) {
      const fid = String(item);
      idToFid.set(fid, fid);
      facultyIds.push(item as Types.ObjectId);
    }
  }

  const orConditions: Record<string, unknown>[] = [];
  if (employeeCodes.length) {
    orConditions.push({ "faculty1.employeeCode": { $in: employeeCodes } });
    orConditions.push({ "faculty2.employeeCode": { $in: employeeCodes } });
  }
  if (facultyIds.length) {
    orConditions.push({ "faculty1.id": { $in: facultyIds } });
    orConditions.push({ "faculty2.id": { $in: facultyIds } });
  }

  const rawDocs = orConditions.length
    ? await DutyAssignment.find({ $or: orConditions })
        .sort({ date: -1, createdAt: -1 })
        .lean()
    : [];

  const docs = rawDocs as unknown as DutyAssignmentDoc[];
  for (const d of docs) {
    const totalRooms = d.endRoom - d.startRoom + 1;
    const hasF2 = d.faculty2?.id || d.faculty2?.employeeCode;
    const numFaculty = hasF2 ? 2 : 1;
    const split = Math.ceil(totalRooms / numFaculty);
    const f1Range = `${d.startRoom}-${Math.min(
      d.startRoom + split - 1,
      d.endRoom
    )}`;
    const f2Start = d.startRoom + split;
    const f2Range =
      hasF2 && f2Start <= d.endRoom ? `${f2Start}-${d.endRoom}` : null;

    const dateMs = new Date(d.date).getTime();
    const weekend =
      new Date(d.date).getDay() === 0 || new Date(d.date).getDay() === 6;

    // Check faculty 1 match
    let fid1: string | undefined;
    if (d.faculty1?.employeeCode && codeToFid.has(String(d.faculty1.employeeCode).trim())) {
      fid1 = codeToFid.get(String(d.faculty1.employeeCode).trim());
    } else if (d.faculty1?.id && idToFid.has(d.faculty1.id.toString())) {
      fid1 = idToFid.get(d.faculty1.id.toString());
    }

    if (fid1) {
      if (!lastAssignmentMap.has(fid1)) lastAssignmentMap.set(fid1, dateMs);
      if (!lastRoomRangeMap.has(fid1)) lastRoomRangeMap.set(fid1, f1Range);
      if (weekend && !lastWeekendMap.has(fid1))
        lastWeekendMap.set(fid1, dateMs);
    }

    // Check faculty 2 match
    let fid2: string | undefined;
    if (d.faculty2?.employeeCode && codeToFid.has(String(d.faculty2.employeeCode).trim())) {
      fid2 = codeToFid.get(String(d.faculty2.employeeCode).trim());
    } else if (d.faculty2?.id && idToFid.has(d.faculty2.id.toString())) {
      fid2 = idToFid.get(d.faculty2.id.toString());
    }

    if (fid2) {
      if (!lastAssignmentMap.has(fid2)) lastAssignmentMap.set(fid2, dateMs);
      if (f2Range && !lastRoomRangeMap.has(fid2))
        lastRoomRangeMap.set(fid2, f2Range);
      if (weekend && !lastWeekendMap.has(fid2))
        lastWeekendMap.set(fid2, dateMs);
    }
  }

  return { lastAssignmentMap, lastRoomRangeMap, lastWeekendMap };
};

interface FacultyWithLastDuty {
  _id: Types.ObjectId | { toString(): string } | unknown;
  lastDuty?: { date?: Date; roomAlloted?: string };
  lastWeekEndDuty?: { date?: Date };
}

/**
 * Merge Faculty.lastDuty and Faculty.lastWeekEndDuty into the maps.
 */
export const mergeFacultyLastDutyIntoMaps = (
  faculties: FacultyWithLastDuty[],
  lastAssignmentMap: Map<string, number>,
  lastRoomRangeMap: Map<string, string>,
  lastWeekendMap: Map<string, number>
) => {
  for (const f of faculties) {
    const fid = String(f._id);
    if (f.lastDuty?.date) {
      const d = new Date(f.lastDuty.date).getTime();
      if (!lastAssignmentMap.has(fid) || lastAssignmentMap.get(fid)! < d)
        lastAssignmentMap.set(fid, d);
    }
    if (f.lastDuty?.roomAlloted) {
      if (!lastRoomRangeMap.has(fid))
        lastRoomRangeMap.set(fid, f.lastDuty.roomAlloted);
    }
    if (f.lastWeekEndDuty?.date) {
      const d = new Date(f.lastWeekEndDuty.date).getTime();
      if (!lastWeekendMap.has(fid) || lastWeekendMap.get(fid)! < d)
        lastWeekendMap.set(fid, d);
    }
  }
};

export interface FacultyCountDoc {
  empId: string;
  weekendCount?: number;
  weekdaysCount?: number;
  total?: number;
}

/**
 * Load duty counts per faculty from the Count collection.
 * Returns { weekendCountMap, weekdaysCountMap, totalCountMap } keyed by faculty _id string.
 */
export const loadFacultyCountData = async (
  facultyList: (FacultyRef | Types.ObjectId)[],
  CountModel: mongoose.Model<any>
) => {
  const weekendCountMap = new Map<string, number>();
  const weekdaysCountMap = new Map<string, number>();
  const totalCountMap = new Map<string, number>();

  if (!facultyList.length)
    return { weekendCountMap, weekdaysCountMap, totalCountMap };

  const codeToFid = new Map<string, string>();
  const employeeCodes: string[] = [];

  for (const item of facultyList) {
    if (item && typeof item === "object" && "_id" in item) {
      const f = item as FacultyRef;
      const fid = String(f._id);
      if (f.employeeCode) {
        const code = String(f.employeeCode).trim();
        codeToFid.set(code, fid);
        employeeCodes.push(code);
      }
    }
  }

  if (!employeeCodes.length) {
    return { weekendCountMap, weekdaysCountMap, totalCountMap };
  }

  const rawDocs = await CountModel.find({
    empId: { $in: employeeCodes },
  }).lean();

  const countDocs = rawDocs as unknown as FacultyCountDoc[];

  for (const doc of countDocs) {
    const code = String(doc.empId ?? "").trim();
    const fid = codeToFid.get(code);
    if (fid) {
      const wEnd = typeof doc.weekendCount === "number" ? doc.weekendCount : 0;
      const wDay = typeof doc.weekdaysCount === "number" ? doc.weekdaysCount : 0;
      const tot =
        typeof doc.total === "number" ? doc.total : wEnd + wDay;

      weekendCountMap.set(fid, wEnd);
      weekdaysCountMap.set(fid, wDay);
      totalCountMap.set(fid, tot);
    }
  }

  return { weekendCountMap, weekdaysCountMap, totalCountMap };
};
