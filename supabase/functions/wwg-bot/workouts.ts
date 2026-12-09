// Workout accountability: every week the bot counts one person's Garmin workouts and, at the check time
// (default Thursday 8:30 PM Eastern), posts a callout in Discord if they're under their weekly target.
// Weeks start on Saturday by default, so weekend workouts count toward the next Thursday.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { sendMessage } from "./discord.ts";
import { garminActivities, GarminError } from "./garmin.ts";
import {
  addDays, countedPhotoDates, DAYS, formatTime, localClock, typeKeyOf, weekStart, workoutCheckDue, workoutsSince,
} from "./schedule.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

export type Goal = {
  guild_id: string; user_id: string; channel_id: string; target: number; enabled: boolean;
  check_weekday: number; check_hour: number; check_minute: number; tz: string; week_start_day: number;
  last_checked_week: string | null; splits_user_id: string | null;
};

/**
 * This week's workouts: Garmin, plus Fitbod screenshots logged in Splits (splits_photo_workouts)
 * on days Garmin has no strength workout.
 */
export async function thisWeek(db: SupabaseClient, goal: Goal, now = new Date()) {
  const from = weekStart(now, goal.tz, goal.week_start_day);
  const today = localClock(now, goal.tz).date;
  // One extra day on each side covers time zone edges; workoutsSince filters by local start date.
  const acts = await garminActivities(addDays(from, -1), addDays(today, 1));
  const garmin = workoutsSince(acts, from);
  let photos: string[] = [];
  if (goal.splits_user_id) {
    const { data, error } = await db.from("splits_photo_workouts").select("workout_date")
      .eq("user_id", goal.splits_user_id).gte("workout_date", from).lte("workout_date", today);
    if (error) throw error;
    photos = countedPhotoDates(garmin, (data ?? []).map((r: Any) => String(r.workout_date)));
  }
  return { from, garmin, photos, count: garmin.length + photos.length };
}

export const calloutText = (userId: string, count: number, target: number) =>
  `🚨 <@${userId}> failed to complete his workouts this week (${count} of ${target}).`;

/** Called every 15 minutes by pg_cron. Posts the callout when a goal's check time has come. */
export async function runWorkoutChecks(db: SupabaseClient) {
  const { data, error } = await db.from("sb_workout_goals").select("*").eq("enabled", true);
  if (error) throw error;
  const now = new Date();
  const results: Any[] = [];
  for (const goal of data as Goal[]) {
    if (!workoutCheckDue(now, goal)) continue;
    const week = weekStart(now, goal.tz, goal.week_start_day);
    try {
      const { from, count } = await thisWeek(db, goal, now);
      const failed = count < goal.target;
      if (failed) {
        await sendMessage(goal.channel_id, {
          content: calloutText(goal.user_id, count, goal.target),
          allowed_mentions: { users: [goal.user_id] },
        });
      }
      await db.from("sb_workout_goals").update({ last_checked_week: from }).eq("user_id", goal.user_id).throwOnError();
      results.push({ user: goal.user_id, count, target: goal.target, posted: failed });
    } catch (err) {
      if (err instanceof GarminError) {
        // Garmin is down or blocked: skip this week quietly instead of calling anyone out on missing data.
        console.error("workout check skipped, Garmin unavailable", err);
        await db.from("sb_workout_goals").update({ last_checked_week: week }).eq("user_id", goal.user_id);
        results.push({ user: goal.user_id, skipped: true, reason: err.message });
        continue;
      }
      // Anything else (e.g. Discord hiccup): not marked as checked, so the next run tries again.
      console.error("workout check failed", err);
      results.push({ user: goal.user_id, ok: false, error: String(err) });
    }
  }
  return { checked: data.length, results };
}

function describe(goal: Goal) {
  return `${goal.target} workouts a week (weeks start ${DAYS[goal.week_start_day]}), checked ` +
    `${DAYS[goal.check_weekday]}s at ${formatTime(goal.check_hour, goal.check_minute)} (${goal.tz}). ` +
    `Callouts go in <#${goal.channel_id}>.`;
}

/** /workouts setup | status | off. Returns the message payload (the caller sends it). */
export async function workoutsCommand(db: SupabaseClient, guild: string, userId: string, sub: string, opts: Record<string, Any>) {
  if (sub === "setup") {
    // The Garmin key belongs to one person, so only one person can be tracked.
    const { data: other } = await db.from("sb_workout_goals").select("user_id").neq("user_id", userId).limit(1);
    if (other?.length) {
      return { content: `⚠️ The bot's Garmin account belongs to <@${other[0].user_id}>, so only they can be tracked.` };
    }
    // Splits is single-user: link its one account so screenshot workouts logged there count too.
    const { data: splitsUsers } = await db.from("splits_activities").select("user_id").limit(1);
    const row = {
      guild_id: guild, user_id: userId, channel_id: String(opts.channel), enabled: true,
      splits_user_id: splitsUsers?.[0]?.user_id ?? null,
      target: opts.target ?? 2, check_weekday: opts.day ?? 4, check_hour: opts.hour ?? 20, check_minute: opts.minute ?? 30,
    };
    await db.from("sb_workout_goals").upsert(row, { onConflict: "user_id" }).throwOnError();
    const { data } = await db.from("sb_workout_goals").select("*").eq("user_id", userId).single();
    return { content: `💪 Tracking <@${userId}>: ${describe(data as Goal)}` };
  }

  const { data: goal } = await db.from("sb_workout_goals").select("*").eq("user_id", userId).maybeSingle();
  if (!goal) return { content: "⚠️ You don't have a workout goal yet. Set one with `/workouts setup`." };

  if (sub === "off") {
    await db.from("sb_workout_goals").update({ enabled: false }).eq("user_id", userId).throwOnError();
    return { content: "⏹️ Workout check is off. `/workouts setup` turns it back on." };
  }

  // status
  let week;
  try {
    week = await thisWeek(db, goal as Goal);
  } catch (err) {
    return { content: `⚠️ ${err instanceof Error ? err.message : "Couldn't reach Garmin."}` };
  }
  const { from, garmin, photos, count } = week;
  const list = [
    ...garmin.map((a: Any) => `• ${String(a.startTimeLocal).slice(0, 10)} ${typeKeyOf(a).replace(/_/g, " ")}` +
      (a.activityName ? ` (${a.activityName})` : "")),
    ...photos.map((d) => `• ${d} logged from a screenshot in Splits`),
  ].join("\n");
  const status = count >= goal.target ? "✅ Goal met." : `${goal.target - count} to go.`;
  return {
    content: `🏋️ <@${userId}>: **${count} of ${goal.target}** workouts since ${from}. ${status}\n` +
      (list ? `${list}\n` : "") + `-# ${describe(goal as Goal)}${goal.enabled ? "" : " (turned off)"}`,
  };
}
