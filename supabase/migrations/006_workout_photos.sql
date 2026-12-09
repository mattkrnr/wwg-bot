-- Count Fitbod screenshots logged in Splits (splits_photo_workouts, same Supabase project) toward the
-- weekly workout check. /workouts setup fills in the Splits account; the bot reads it with the service role.
alter table public.sb_workout_goals add column if not exists splits_user_id uuid;
