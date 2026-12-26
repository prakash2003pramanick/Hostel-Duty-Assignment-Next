import mongoose from "mongoose";
import { countedSlots } from "./counted-duty-slots.js";

/**
 * Script: Roll back a generated month's duty assignments
 *
 * For the target month this script:
 *  1. Deletes every DutyAssignment dated in the month.
 *  2. Decrements each faculty's Count (weekdaysCount / weekendCount / total) by
 *     what those duties added: 1 per day for duties saved with countedPerDay,
 *     1 per record for older ones (weekday or weekend bucket, from the duty date).
 *  3. Recomputes each affected faculty's lastDuty / lastWeekEndDuty from the duty
 *     history that remains (unsets them if nothing remains).
 *
 * Everything runs in one transaction. Counts never go below 0 (reported if a
 * count would have gone negative, and clamped).
 *
 * Usage:
 *   DRY RUN (default, no DB changes):
 *     node --env-file=.env.local scripts/rollback-month-assignments.js
 *   APPLY CHANGES (take a backup first: npm run backup-db):
 *     node --env-file=.env.local scripts/rollback-month-assignments.js --apply
 *   Other month:
 *     node --env-file=.env.local scripts/rollback-month-assignments.js --year 2026 --month 12
 *   Only one hostel type (add to any of the above): --hostel-type GIRLS
 *   Only a date range (inclusive):
 *     node --env-file=.env.local scripts/rollback-month-assignments.js --from 2026-12-24 --to 2026-12-31
 */

const APPLY = process.argv.includes("--apply");

function getArgumentValue(argName, defaultValue) {
  const idx = process.argv.indexOf(argName);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return defaultValue;
}

const YEAR = parseInt(getArgumentValue("--year", "2026"), 10);
const MONTH = parseInt(getArgumentValue("--month", "12"), 10);

const isWeekend = (date) => {
  const d = new Date(date).getDay();
  return d === 0 || d === 6;
};

// Faculty's own room share in a duty doc: faculty1 gets the first half, faculty2 the rest.
function ownRoomShare(doc, position) {
  const totalRooms = doc.endRoom - doc.startRoom + 1;
  const hasF2 = doc.faculty2?.id || doc.faculty2?.employeeCode;
  const split = Math.ceil(totalRooms / (hasF2 ? 2 : 1));
  const f1End = Math.min(doc.startRoom + split - 1, doc.endRoom);
  if (position === 1) {
    return { range: `${doc.startRoom}-${f1End}`, rooms: f1End - doc.startRoom + 1 };
  }
  return { range: `${f1End + 1}-${doc.endRoom}`, rooms: doc.endRoom - f1End };
}

function slotOf(doc, facultyId, code) {
  const matches = (f) =>
    f &&
    ((f.id && String(f.id) === facultyId) ||
      (code && String(f.employeeCode ?? "").trim() === code));
  if (matches(doc.faculty1)) return 1;
  if (matches(doc.faculty2)) return 2;
  return 0;
}

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("❌ MONGO_URI not found in environment. Please supply via --env-file=.env.local");
    process.exit(1);
  }

  console.log("==================================================");
  console.log(`⏪ Month rollback (${APPLY ? "APPLY MODE" : "DRY RUN"}) — ${YEAR}-${String(MONTH).padStart(2, "0")}`);
  console.log("==================================================");

  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  console.log(` Connected to MongoDB: ${mongoose.connection.name}`);

  const facultyCol = db.collection("faculties");
  const dutyCol = db.collection("dutyassignments");
  const countCol = db.collection("counts");

  // Default: the whole month. With --from/--to (YYYY-MM-DD, inclusive) only that range.
  const FROM = getArgumentValue("--from", null);
  const TO = getArgumentValue("--to", null);
  const start = FROM ? new Date(`${FROM}T00:00:00Z`) : new Date(Date.UTC(YEAR, MONTH - 1, 1));
  const end = TO
    ? new Date(new Date(`${TO}T00:00:00Z`).getTime() + 86400000)
    : new Date(Date.UTC(YEAR, MONTH, 1));
  console.log(` Range: ${start.toISOString().slice(0, 10)} → ${new Date(end.getTime() - 1).toISOString().slice(0, 10)}`);
  const monthFilter = { date: { $gte: start, $lt: end } };
  // Optional: only duties in hostels of this type (BOYS / GIRLS)
  const HOSTEL_TYPE = getArgumentValue("--hostel-type", null);
  if (HOSTEL_TYPE) {
    const hostelNames = (
      await db.collection("hostels").find({ type: new RegExp(`^${HOSTEL_TYPE}$`, "i") }).toArray()
    ).map((h) => h.name);
    if (!hostelNames.length) throw new Error(`No hostels of type ${HOSTEL_TYPE}`);
    monthFilter.hostel = { $in: hostelNames };
    console.log(` Hostel type: ${HOSTEL_TYPE} (${hostelNames.length} hostels)`);
  }

  const monthDuties = await dutyCol.find(monthFilter).toArray();
  console.log(` Duty records in month: ${monthDuties.length}`);
  if (!monthDuties.length) {
    console.log(" Nothing to roll back.");
    await mongoose.disconnect();
    return;
  }

  // Per-faculty decrements, keyed by employee code
  const perFaculty = new Map(); // code -> { weekdays, weekend, ids:Set }
  const bump = (f, doc) => {
    if (!f || (!f.id && !f.employeeCode)) return;
    const code = String(f.employeeCode ?? "").trim();
    const key = code || String(f.id);
    const e = perFaculty.get(key) || { code, weekdays: 0, weekend: 0, ids: new Set() };
    if (isWeekend(doc.date)) e.weekend += 1;
    else e.weekdays += 1;
    if (f.id) e.ids.add(String(f.id));
    perFaculty.set(key, e);
  };
  for (const { faculty, duty } of countedSlots(monthDuties)) {
    bump(faculty, duty);
  }
  console.log(` Faculty affected: ${perFaculty.size}`);

  const totalSlots = [...perFaculty.values()].reduce((s, e) => s + e.weekdays + e.weekend, 0);
  console.log(` Total duty slots to remove from counts: ${totalSlots}`);

  // ---- Build plan ----
  // Load all duty history outside the month ONCE and index by faculty id / code
  const history = await dutyCol
    .find({ $nor: [monthFilter] })
    .toArray();
  const historyByKey = new Map();
  const index = (key, d) => {
    if (!key) return;
    const arr = historyByKey.get(key);
    if (arr) {
      if (arr[arr.length - 1] !== d) arr.push(d);
    } else historyByKey.set(key, [d]);
  };
  for (const d of history) {
    for (const f of [d.faculty1, d.faculty2]) {
      if (!f) continue;
      index(f.id ? String(f.id) : null, d);
      index(f.employeeCode ? String(f.employeeCode).trim() : null, d);
    }
  }
  console.log(` Duty records outside month (history): ${history.length}`);

  // Preload faculty and count docs once instead of one query per faculty
  const allFaculty = await facultyCol.find({}).toArray();
  const facultyByCode = new Map();
  const facultyById = new Map();
  for (const f of allFaculty) {
    if (f.employeeCode) facultyByCode.set(String(f.employeeCode).trim(), f);
    facultyById.set(String(f._id), f);
  }
  const countByEmp = new Map(
    (await countCol.find({}).toArray()).map((c) => [String(c.empId).trim(), c])
  );

  const plan = [];
  const warnings = [];
  for (const e of perFaculty.values()) {
    const faculty = e.code
      ? facultyByCode.get(e.code)
      : facultyById.get([...e.ids][0]);
    if (!faculty) {
      warnings.push(`Faculty ${e.code || [...e.ids][0]} not found; skipped lastDuty recompute`);
    }
    const countDoc = e.code ? countByEmp.get(e.code) || null : null;
    const curW = countDoc?.weekdaysCount || 0;
    const curE = countDoc?.weekendCount || 0;
    const curT = countDoc?.total || 0;
    if (curW < e.weekdays || curE < e.weekend || curT < e.weekdays + e.weekend) {
      warnings.push(
        `${e.code}: count w${curW}/e${curE}/t${curT} is lower than month duties d${e.weekdays}/e${e.weekend}; will clamp at 0`
      );
    }

    // Remaining history (outside the month) for lastDuty recompute
    let lastDuty = null;
    let lastWeekend = null;
    if (faculty) {
      const fid = String(faculty._id);
      const code = String(faculty.employeeCode ?? "").trim();
      const remaining = [
        ...(historyByKey.get(fid) || []),
        ...(code ? historyByKey.get(code) || [] : []),
      ].sort((a, b) => b.date - a.date);
      for (const d of remaining) {
        const s = slotOf(d, fid, code) || 1;
        if (!lastDuty) {
          const sh = ownRoomShare(d, s);
          lastDuty = { date: d.date, hostel: d.hostel, roomAlloted: sh.range, numberOfRooms: sh.rooms };
        }
        if (!lastWeekend && isWeekend(d.date)) lastWeekend = { date: d.date };
        if (lastDuty && lastWeekend) break;
      }
    }

    plan.push({ e, faculty, countDoc, lastDuty, lastWeekend });
  }

  // ---- Report ----
  console.log("\n Sample (first 10 faculty):");
  for (const p of plan.slice(0, 10)) {
    console.log(
      `   ${p.e.code} ${p.faculty?.name?.trim() ?? "?"} (${p.faculty?.employeeGroup ?? "?"}): ` +
        `weekdays -${p.e.weekdays}, weekend -${p.e.weekend}, total -${p.e.weekdays + p.e.weekend}` +
        ` | lastDuty → ${p.lastDuty ? p.lastDuty.date.toISOString().slice(0, 10) : "(unset)"}`
    );
  }
  if (warnings.length) {
    console.log(`\n ⚠️  ${warnings.length} warning(s):`);
    warnings.slice(0, 30).forEach((w) => console.log("   - " + w));
  }

  if (!APPLY) {
    console.log("\n DRY RUN complete. Re-run with --apply to write changes (take a backup first: npm run backup-db).");
    await mongoose.disconnect();
    return;
  }

  // ---- Apply in one transaction ----
  const session = await mongoose.connection.startSession();
  try {
    await session.withTransaction(async () => {
      const now = new Date();

      // Build all updates in memory, then send as bulk writes (a per-doc loop
      // exceeds Atlas' 60s transaction limit).
      const countOps = [];
      const facultyOps = [];
      for (const p of plan) {
        if (p.e.code && p.countDoc) {
          const newW = Math.max(0, (p.countDoc.weekdaysCount || 0) - p.e.weekdays);
          const newE = Math.max(0, (p.countDoc.weekendCount || 0) - p.e.weekend);
          countOps.push({
            updateOne: {
              filter: { empId: p.e.code },
              update: { $set: { weekdaysCount: newW, weekendCount: newE, total: newW + newE, updatedAt: now } },
            },
          });
        }

        if (p.faculty) {
          const set = {};
          const unset = {};
          if (p.lastDuty) set.lastDuty = p.lastDuty;
          else unset.lastDuty = "";
          if (p.lastWeekend) set.lastWeekEndDuty = p.lastWeekend;
          else unset.lastWeekEndDuty = "";
          facultyOps.push({
            updateOne: {
              filter: { _id: p.faculty._id },
              update: {
                ...(Object.keys(set).length && { $set: set }),
                ...(Object.keys(unset).length && { $unset: unset }),
              },
            },
          });
        }
      }

      if (countOps.length) await countCol.bulkWrite(countOps, { session, ordered: false });
      if (facultyOps.length) await facultyCol.bulkWrite(facultyOps, { session, ordered: false });
      console.log(` Updated ${countOps.length} count docs, ${facultyOps.length} faculty docs`);

      const del = await dutyCol.deleteMany(monthFilter, { session });
      console.log(` Deleted ${del.deletedCount} duty records`);
    });
    console.log("\n✅ Rollback applied and committed.");
  } finally {
    await session.endSession();
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error("❌ Fatal error executing script:", err.message || err);
  process.exit(1);
});
