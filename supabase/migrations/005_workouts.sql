-- Workout accountability: /workouts setup tracks one person's Garmin workouts. At the check time
-- (default Thursday 8:30 PM Eastern) the bot posts a callout if they're under the weekly target.
-- Only the bot (service role) reads or writes this table.

create table if not exists public.sb_workout_goals (
  user_id           text primary key,                 -- Discord user id
  guild_id          text not null,
  channel_id        text not null,                    -- where the callout posts
  target            int  not null default 2 check (target between 1 and 14),
  week_start_day    int  not null default 6 check (week_start_day between 0 and 6),   -- 6 = Saturday
  check_weekday     int  not null default 4 check (check_weekday between 0 and 6),    -- 4 = Thursday
  check_hour        int  not null default 20 check (check_hour between 0 and 23),
  check_minute      int  not null default 30 check (check_minute between 0 and 59),
  tz                text not null default 'America/New_York',
  enabled           boolean not null default true,
  last_checked_week date,                              -- start date of the last week that was checked
  created_at        timestamptz not null default now()
);
comment on table public.sb_workout_goals is 'WWG bot (Discord): weekly Garmin workout goal and callout settings.';
alter table public.sb_workout_goals enable row level security;

-- Every 15 minutes; the bot only acts on the check day once the check time has passed.
select cron.schedule(
  'wwg-workout-check',
  '*/15 * * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'sb_project_url')
           || '/functions/v1/wwg-bot/workout-check',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'sb_cron_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  );
  $$
);
