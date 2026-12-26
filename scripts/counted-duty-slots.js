/**
 * Works out which duty slots actually added to the counts, so scripts that
 * subtract counts take back the same amount.
 *
 * Duty records saved with `countedPerDay` added 1 per staff per day. Older
 * records added 1 per record (one per hostel per day).
 *
 * Returns a list of { faculty, duty }, one for each +1.
 */
export function countedSlots(duties) {
  const slots = [];
  const countedDays = new Set();
  const older = duties.filter((d) => !d.countedPerDay);
  const perDay = duties.filter((d) => d.countedPerDay);

  // Older records first: a per-day record on the same date added nothing extra
  for (const duty of [...older, ...perDay]) {
    for (const faculty of [duty.faculty1, duty.faculty2]) {
      if (!faculty || (!faculty.id && !faculty.employeeCode)) continue;
      const staff = String(faculty.employeeCode ?? "").trim() || String(faculty.id);
      const day = `${staff}__${duty.date.toISOString().slice(0, 10)}`;
      if (duty.countedPerDay && countedDays.has(day)) continue;
      countedDays.add(day);
      slots.push({ faculty, duty });
    }
  }
  return slots;
}
