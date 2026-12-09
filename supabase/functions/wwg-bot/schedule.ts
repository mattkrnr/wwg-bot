// Pure helpers for the weekly auto reset (no Deno/Discord imports so they can be unit tested).

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Weekday (0=Sun) and hour (0-23) of `now` in the given IANA time zone. */
export function localParts(now: Date, tz: string): { weekday: number; hour: number } {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "long", hour: "numeric", hourCycle: "h23" });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return { weekday: DAYS.indexOf(parts.weekday), hour: Number(parts.hour) % 24 };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the board should reset now: it's the scheduled weekday in the board's time zone,
 * the scheduled hour has arrived (a later hour the same day catches up a missed run),
 * and the board hasn't been reset in the last 20 hours (so it fires once per week).
 */
export function isDue(
  now: Date,
  board: { reset_weekday: number | null; reset_hour: number | null; reset_tz: string; last_reset_at: string | null },
): boolean {
  if (board.reset_weekday === null || board.reset_hour === null) return false;
  const { weekday, hour } = localParts(now, board.reset_tz);
  if (weekday !== board.reset_weekday || hour < board.reset_hour) return false;
  if (!board.last_reset_at) return true;
  return now.getTime() - new Date(board.last_reset_at).getTime() > 20 * 3600 * 1000;
}

export function formatHour(h: number): string {
  const suffix = h < 12 ? "AM" : "PM";
  return `${h % 12 === 0 ? 12 : h % 12}:00 ${suffix}`;
}

// ---------- weekly workout check ----------

/** Local calendar date (YYYY-MM-DD), weekday (0=Sun), hour and minute of `now` in a time zone. */
export function localClock(now: Date, tz: string): { date: string; weekday: number; hour: number; minute: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", weekday: "long",
    hour: "numeric", minute: "2-digit", hourCycle: "h23",
  });
  const p = Object.fromEntries(fmt.formatToParts(now).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`, weekday: DAYS.indexOf(p.weekday),
    hour: Number(p.hour) % 24, minute: Number(p.minute),
  };
}

/** Add whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** First day (YYYY-MM-DD) of the workout week containing `now`. Weeks start on `startWeekday` (6 = Saturday). */
export function weekStart(now: Date, tz: string, startWeekday = 6): string {
  const { date, weekday } = localClock(now, tz);
  return addDays(date, -((weekday - startWeekday + 7) % 7));
}

/** Garmin activity types that don't count as a workout. Anything else (runs, strength, rides...) counts. */
export const NOT_WORKOUTS = new Set([
  "walking", "casual_walking", "speed_walking", "breathwork", "meditation", "other",
]);

export const isWorkout = (typeKey: string | null | undefined) =>
  !NOT_WORKOUTS.has(String(typeKey ?? "other").toLowerCase());

export type GarminActivity = { activityType?: { typeKey?: string } | string; startTimeLocal?: string };

export const typeKeyOf = (a: GarminActivity) =>
  (typeof a.activityType === "string" ? a.activityType : a.activityType?.typeKey) ?? "other";

/** Workouts that started on or after `fromDate` (local date, YYYY-MM-DD). */
export function workoutsSince(activities: GarminActivity[], fromDate: string): GarminActivity[] {
  return activities.filter((a) =>
    String(a.startTimeLocal ?? "").slice(0, 10) >= fromDate && isWorkout(typeKeyOf(a)));
}

/** True when the weekly check should run: check day, check time reached, not yet checked this week. */
export function workoutCheckDue(
  now: Date,
  goal: { check_weekday: number; check_hour: number; check_minute: number; tz: string; week_start_day: number;
    last_checked_week: string | null },
): boolean {
  const { weekday, hour, minute } = localClock(now, goal.tz);
  if (weekday !== goal.check_weekday) return false;
  if (hour * 60 + minute < goal.check_hour * 60 + goal.check_minute) return false;
  return goal.last_checked_week !== weekStart(now, goal.tz, goal.week_start_day);
}

export function formatTime(h: number, m: number): string {
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** Garmin types that mean a lifting session (a screenshot logged in Splits that day is the same session). */
export const STRENGTH_TYPES = new Set(["strength_training"]);

/**
 * Screenshot workouts logged in Splits that still count: one is skipped when Garmin already has a
 * strength workout on that date (the lift made it to the watch after all). A run that day doesn't cancel it.
 */
export function countedPhotoDates(garminWorkouts: GarminActivity[], photoDates: string[]): string[] {
  const liftDays = new Set(garminWorkouts.filter((a) => STRENGTH_TYPES.has(typeKeyOf(a)))
    .map((a) => String(a.startTimeLocal ?? "").slice(0, 10)));
  return photoDates.filter((d) => !liftDays.has(d));
}
