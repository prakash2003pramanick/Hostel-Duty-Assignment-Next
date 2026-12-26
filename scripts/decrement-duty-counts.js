import mongoose from "mongoose";

/**
 * Script: Reduce duty counts for staff who had hostel duty in a date range
 *
 * Default range is 2026-12-23 to 2026-12-31 (both inclusive).
 *
 * Takes back exactly what assigning those duties added to the counts: 1 for every
 * duty record a staff member holds in the range (one per hostel per day), from
 * weekdaysCount or weekendCount according to the duty date, and from total.
 * Counts never go below 0.
 *
 * Only the `counts` collection is changed. Duty assignments, lastDuty and
 * lastWeekEndDuty are left as they are.
 *
 * Usage:
 *   DRY RUN (default, no DB changes):
 *     node --env-file=.env.local scripts/decrement-duty-counts.js
 *     node --env-file=.env.local scripts/decrement-duty-counts.js --dry-run
 *   APPLY CHANGES (take a backup first: npm run backup-db):
 *     node --env-file=.env.local scripts/decrement-duty-counts.js --apply
 *
 * Options:
 *   --from 2026-12-23 --to 2026-12-31   Other date range (inclusive)
 *   --force      Apply again even if this range was already applied
 */

// --dry-run wins if both flags are passed
const APPLY = process.argv.includes("--apply") && !process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");

function getArgumentValue(argName, defaultValue) {
  const idx = process.argv.indexOf(argName);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return defaultValue;
}

const FROM = getArgumentValue("--from", "2026-12-23");
const TO = getArgumentValue("--to", "2026-12-31");

function parseDay(value) {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date "${value}", expected YYYY-MM-DD`);
  }
  return date;
}

const isWeekend = (date) => {
  const d = new Date(date).getUTCDay();
  return d === 0 || d === 6;
};

/** Staff with a duty in the range, keyed by employee code. */
function collectStaff(duties) {
  const staff = new Map(); // code -> { name, weekdays, weekend }
  const missingCode = [];
  for (const duty of duties) {
    for (const f of [duty.faculty1, duty.faculty2]) {
      if (!f || (!f.id && !f.employeeCode)) continue;
      const code = String(f.employeeCode ?? "").trim();
      if (!code) {
        missingCode.push(`${f.name ?? f.id} (${duty.date.toISOString().slice(0, 10)}, ${duty.hostel})`);
        continue;
      }
      const entry = staff.get(code) || {
        name: String(f.name ?? "").trim(),
        weekdays: 0,
        weekend: 0,
      };
      if (isWeekend(duty.date)) entry.weekend += 1;
      else entry.weekdays += 1;
      staff.set(code, entry);
    }
  }
  return { staff, missingCode };
}

/** New count values for one staff member. */
function planDecrement(entry, count) {
  const before = {
    weekdays: count.weekdaysCount || 0,
    weekend: count.weekendCount || 0,
    total: count.total || 0,
  };

  const takeWeekdays = Math.min(entry.weekdays, before.weekdays);
  const takeWeekend = Math.min(entry.weekend, before.weekend);

  const after = {
    weekdays: before.weekdays - takeWeekdays,
    weekend: before.weekend - takeWeekend,
    total: Math.max(0, before.total - takeWeekdays - takeWeekend),
  };
  const wanted = entry.weekdays + entry.weekend;
  return { before, after, wanted, removed: takeWeekdays + takeWeekend };
}

const fmt = (c) => `wd ${c.weekdays} / we ${c.weekend} / total ${c.total}`;

/** Reads duties and counts and works out every change. Writes nothing. */
async function buildPlan(db, filter, session) {
  const duties = await db
    .collection("dutyassignments")
    .find(filter, { session })
    .sort({ date: 1 })
    .toArray();
  const { staff, missingCode } = collectStaff(duties);

  const counts = await db
    .collection("counts")
    .find({ empId: { $in: [...staff.keys()] } }, { session })
    .toArray();
  const countByEmp = new Map(counts.map((c) => [String(c.empId).trim(), c]));

  const changes = [];
  const warnings = missingCode.map((m) => `No employee code, skipped: ${m}`);
  for (const [code, entry] of staff) {
    const count = countByEmp.get(code);
    if (!count) {
      warnings.push(`${code} ${entry.name}: no count record, skipped`);
      continue;
    }
    const change = planDecrement(entry, count);
    if (change.removed < change.wanted) {
      warnings.push(`${code} ${entry.name}: can only remove ${change.removed} of ${change.wanted} (count would go below 0)`);
    }
    if (change.removed > 0) changes.push({ code, entry, id: count._id, ...change });
  }

  return { duties, staff, changes, warnings };
}

function printPlan({ duties, staff, changes, warnings }) {
  console.log(` Duty records in range: ${duties.length}`);
  console.log(` Staff with duty in range: ${staff.size}`);
  console.log(` Count records to update: ${changes.length}`);
  console.log(` Total to remove from counts: ${changes.reduce((s, c) => s + c.removed, 0)}`);

  if (changes.length) {
    console.log("");
    console.table(
      changes.map((c) => ({
        empId: c.code,
        name: c.entry.name,
        weekdayDuties: c.entry.weekdays,
        weekendDuties: c.entry.weekend,
        before: fmt(c.before),
        after: fmt(c.after),
      }))
    );
  }

  if (warnings.length) {
    console.log(`\n ⚠️  ${warnings.length} warning(s):`);
    warnings.forEach((w) => console.log("   - " + w));
  }
}

async function run() {
  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.error("❌ MONGO_URI not found in environment. Please supply via --env-file=.env.local");
    process.exit(1);
  }

  const start = parseDay(FROM);
  const end = new Date(parseDay(TO).getTime() + 86400000); // exclusive
  if (start >= end) throw new Error("--from must be on or before --to");
  const filter = { date: { $gte: start, $lt: end } };

  console.log("==================================================");
  console.log(`- Decrement duty counts (${APPLY ? "APPLY MODE" : "DRY RUN"})`);
  console.log(` Range: ${FROM} → ${TO} (inclusive)`);
  console.log("==================================================");

  await mongoose.connect(uri);
  try {
    const db = mongoose.connection.db;
    console.log(` Connected to MongoDB: ${mongoose.connection.name}`);

    // Marker so the same range is not subtracted twice by accident
    const runs = db.collection("scriptruns");
    const runId = `decrement-duty-counts:${FROM}:${TO}`;
    const previousRun = await runs.findOne({ _id: runId });
    if (previousRun) {
      console.log(` ⚠️  Already applied for this range on ${previousRun.appliedAt.toISOString()}`);
      if (APPLY && !FORCE) {
        console.log(" Aborting. Use --force to subtract again.");
        process.exitCode = 1;
        return;
      }
    }

    if (!APPLY) {
      printPlan(await buildPlan(db, filter));
      console.log("\n DRY RUN complete, nothing was changed. Re-run with --apply to write (backup first: npm run backup-db).");
      return;
    }

    // Plan and write inside one transaction, so counts cannot change in between
    const session = await mongoose.connection.startSession();
    try {
      let plan;
      await session.withTransaction(async () => {
        plan = await buildPlan(db, filter, session);
        if (!plan.changes.length) return;

        const now = new Date();
        await db.collection("counts").bulkWrite(
          plan.changes.map((c) => ({
            updateOne: {
              filter: { _id: c.id },
              update: {
                $set: {
                  weekdaysCount: c.after.weekdays,
                  weekendCount: c.after.weekend,
                  total: c.after.total,
                  updatedAt: now,
                },
              },
            },
          })),
          { session, ordered: false }
        );
        await runs.updateOne(
          { _id: runId },
          { $set: { appliedAt: now, updated: plan.changes.length } },
          { upsert: true, session }
        );
      });

      printPlan(plan);
      console.log(
        plan.changes.length
          ? `\n✅ Committed. Updated ${plan.changes.length} count records.`
          : "\n Nothing to update."
      );
    } finally {
      await session.endSession();
    }
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error("❌ Fatal error executing script:", err.message || err);
  process.exit(1);
});
