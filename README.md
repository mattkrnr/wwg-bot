# wwg-bot

A Discord bot for the group: scoreboards with **weekly auto reset per board** and a **quote book**. Runs serverless on Supabase.

- Everything Scoreboarder does: create, show, list, member add/remove (member, role or position), points add/remove/set (member or role), reset and remove boards, with autocomplete for board names
- **Auto reset** on a schedule you pick, for **one board only** (e.g. `caffeination` every Sunday 11 PM). Other boards are left alone.
- **Award board**: at the reset, the leader (all leaders, if tied) gets +1 on another board (e.g. `championship`). Nobody gets the point if nobody scored.
- Posts the final standings and the championship table to a channel when the reset happens
- `/history`: past weeks' results (every reset is saved before scores go to 0)
- `/stats`: one person's points on every board plus weekly wins
- `/rename` for boards
- **Quote book**: `/addquote text:"hello -Alex"` saves a quote, `/quote` posts a random one. Quotes show on the website; delete them on the admin page.
- **Workout check**: counts one person's Garmin workouts each week (weeks start Saturday; walks don't count) and posts "@you failed to complete his workouts" if they're under their target at the check time (default 2 workouts, Thursday 8:30 PM Eastern). `/workouts setup`, `/workouts status`, `/workouts off`.

## How it works

```
Discord ──slash command──▶ Supabase Edge Function (supabase/functions/wwg-bot) ──▶ Postgres (sb_* tables)
pg_cron (hourly) ──────────▶ same function /cron ──▶ resets boards that are due, posts results
```

Discord sends commands to a web endpoint, so the bot doesn't need a server that's always on.

## Setup

### 1. Discord application
1. Go to https://discord.com/developers/applications and click **New Application** (name it whatever you like).
2. On **General Information**, copy the **Application ID** and the **Public Key**.
3. On **Bot**, click **Reset Token** and copy the token. Under *Privileged Gateway Intents*, turn on **Server Members Intent**. Role targets like `/points add @Role` need it.

### 2. Supabase
1. Run `supabase/migrations/001_scoreboard.sql` and `004_quotes.sql` in the SQL editor.
2. Deploy the edge function `wwg-bot` with **JWT verification off** (see `supabase/config.toml`).
3. Under **Edge Functions → Secrets**, add:
   | Name | Value |
   | --- | --- |
   | `DISCORD_APP_ID` | Application ID |
   | `DISCORD_PUBLIC_KEY` | Public Key |
   | `DISCORD_BOT_TOKEN` | Bot token |

### 3. Scheduler and commands
Fill in the project ref in `supabase/migrations/002_cron.sql` and run it. It turns on the hourly scheduler and
generates the cron secret inside Vault. Then run the commented-out `net.http_get` at the bottom of that file to
register the slash commands (`select * from net._http_response` should say "Registered 15 commands ✅").

### 4. Connect Discord to the function
1. In the Developer Portal → **General Information**, set **Interactions Endpoint URL** to
   `https://<project-ref>.supabase.co/functions/v1/wwg-bot` and save. Discord pings it to check the signature.
2. Invite the bot:
   `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot+applications.commands&permissions=19456`
   (View Channels + Send Messages + Embed Links)

### 5. In Discord
```
/create name:caffeination
/create name:championship
/autoreset set board:caffeination day:Sunday hour:23 channel:#scores award_board:championship
```
To bring over the current Scoreboarder numbers, use `/points set` for each person.

### 6. Workout check (optional)
1. Run `supabase/migrations/005_workouts.sql`. It adds the goal table and a scheduler run every 15 minutes.
2. Under **Edge Functions → Secrets**, add `GARMIN_PERSONAL_API_KEY` (connect.garmin.com → Settings → Personal API; the same key Splits uses).
3. Re-register commands (step 3), then in Discord: `/workouts setup channel:#general`. Check it with `/workouts status`.

If Garmin is down or blocked at check time, that week is skipped with no post.

Everything except these types counts as a workout: walking, casual/speed walking, breathwork, meditation, other
(`NOT_WORKOUTS` in `schedule.ts`). Record lifting on the watch as a strength activity so it counts.

Forgot to record a lift on the watch? Log the Fitbod summary screenshot in Splits (Strength tab). Splits reads the date on the phone and saves only the date, and the bot counts it unless Garmin already has a strength workout that day. Needs `006_workout_photos.sql` and the Splits table from the Splits repo, in the same Supabase project.

## Permissions
`/remove_scoreboard`, `/reset_scoreboard`, `/rename` and `/autoreset` are limited to people with **Manage Server** by default.
Server admins can change that in *Server Settings → Integrations → (bot)*. Everyone can use the points and member commands.

## Notes
- The scheduler runs every hour at :05. A board resets during its scheduled hour, in that board's time zone (DST included). If that run is missed, a later hour the same day catches up.
- Manual `/reset_scoreboard` saves history too. It only gives out the award point if you pass `award:true`.
- Tests: `node --experimental-strip-types tests/schedule.test.ts` and `tests/workouts.test.ts`

## Website (view only)
`index.html` is a single static page for GitHub Pages: tabs for each board, live standings, a countdown to the next reset,
weekly wins and past weeks. It refreshes every minute. Add `?demo` to the URL to see it with sample data.

Setup:
1. Run `supabase/migrations/003_public_read.sql`. It allows **reads only**; the site can't change anything.
2. Repo **Settings → Pages**: deploy from branch `main`, folder `/ (root)`.
3. If the bot lives in a different Supabase project, update `SUPABASE_URL` / `SUPABASE_KEY` at the top of the script
   (use the project's *publishable* key, which is safe to put in a web page).

Link a specific board with `#name`, e.g. `…/wwg-bot/#caffeination`. `help.html` explains the commands for everyone in the server.
