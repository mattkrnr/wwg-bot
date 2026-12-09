import { weekStart, workoutCheckDue, workoutsSince, localClock, formatTime } from "../supabase/functions/wwg-bot/schedule.ts";
import assert from "node:assert/strict";

const tz = "America/New_York";
const goal = (last: string | null) => ({
  check_weekday: 4, check_hour: 20, check_minute: 30, tz, week_start_day: 6, last_checked_week: last,
});

// Thu Dec 10 2026, 20:30 EST = Fri Dec 11 01:30 UTC
const thu830 = new Date("2026-12-11T01:30:00Z");
assert.equal(localClock(thu830, tz).date, "2026-12-10");
assert.equal(weekStart(thu830, tz), "2026-12-05"); // Saturday
assert.equal(weekStart(new Date("2026-12-05T05:30:00Z"), tz), "2026-12-05"); // Sat 00:30 starts a week
assert.equal(weekStart(new Date("2026-12-05T04:30:00Z"), tz), "2026-11-28"); // Fri 23:30 is last week
assert.equal(workoutCheckDue(thu830, goal(null)), true);
assert.equal(workoutCheckDue(thu830, goal("2026-11-28")), true); // last week's check
assert.equal(workoutCheckDue(thu830, goal("2026-12-05")), false); // already checked
assert.equal(workoutCheckDue(new Date("2026-12-11T01:15:00Z"), goal(null)), false); // 8:15, too early
assert.equal(workoutCheckDue(new Date("2026-12-11T03:00:00Z"), goal(null)), true); // 10 PM catch-up
assert.equal(workoutCheckDue(new Date("2026-12-12T01:30:00Z"), goal(null)), false); // Friday
assert.equal(workoutCheckDue(new Date("2026-07-10T00:30:00Z"), goal(null)), true); // Thu 8:30 EDT

const acts = [
  { activityType: { typeKey: "running" }, startTimeLocal: "2026-12-06 09:00:00" },          // Sun, counts
  { activityType: { typeKey: "walking" }, startTimeLocal: "2026-12-08 12:00:00" },          // walk, no
  { activityType: { typeKey: "strength_training" }, startTimeLocal: "2026-12-08 18:10:00" }, // counts
  { activityType: { typeKey: "running" }, startTimeLocal: "2026-12-04 18:00:00" },          // last week
];
assert.equal(workoutsSince(acts, "2026-12-05").length, 2);
assert.equal(formatTime(20, 30), "8:30 PM");
console.log("workout tests passed");

import { countedPhotoDates } from "../supabase/functions/wwg-bot/schedule.ts";
const garmin = workoutsSince(acts, "2026-12-05"); // Sun run, Tue strength
assert.deepEqual(countedPhotoDates(garmin, ["2026-12-06", "2026-12-08", "2026-12-09"]), ["2026-12-06", "2026-12-09"]);
console.log("photo workout tests passed");
