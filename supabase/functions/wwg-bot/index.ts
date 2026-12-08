// WWG bot: a Discord interactions endpoint (scoreboards with weekly auto reset, quote book), running as a Supabase Edge Function.
// Routes:
//   POST /wwg-bot            Discord interactions (slash commands, autocomplete)
//   POST /wwg-bot/cron       hourly call from pg_cron (needs x-cron-secret header)
//   POST /wwg-bot/workout-check  pg_cron every 15 min, weekly workout check (same secret)
//   GET  /wwg-bot/register?secret=...  (re)register slash commands with Discord
//   POST /wwg-bot/admin      hidden admin page API (needs x-admin-password, see admin.ts)
// The cron secret lives in Supabase Vault (sb_cron_secret) and is checked with sb_check_cron_secret().
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { COMMANDS } from "./commands.ts";
import {
  discordApi, displayName, editOriginal, membersWithRole, Person, registerCommands, sendMessage, verifySignature,
} from "./discord.ts";
import { DAYS, formatHour, isDue, isValidTimeZone } from "./schedule.ts";
import { handleAdmin } from "./admin.ts";
import { runWorkoutChecks, workoutsCommand } from "./workouts.ts";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const COLOR = 0xf5a623;
const EPHEMERAL = 64;

type Board = {
  id: number; guild_id: string; name: string; reset_weekday: number | null; reset_hour: number | null;
  reset_tz: string; announce_channel_id: string | null; award_board_id: number | null; last_reset_at: string | null;
};
type Score = { user_id: string; display_name: string | null; points: number };
// deno-lint-ignore no-explicit-any
type Any = any;

class UserError extends Error {}

async function cronSecretOk(secret: string | null): Promise<boolean> {
  if (!secret) return false;
  const { data, error } = await db.rpc("sb_check_cron_secret", { p_secret: secret });
  return !error && data === true;
}

// ---------- HTTP entry ----------

Deno.serve(async (req) => {
  const url = new URL(req.url);
  try {
    if (url.pathname.endsWith("/admin")) return await handleAdmin(req, db);
    if (url.pathname.endsWith("/register")) {
      if (!(await cronSecretOk(url.searchParams.get("secret")))) return new Response("forbidden", { status: 403 });
      const result = await registerCommands(COMMANDS);
      return new Response(`Registered ${result.length} commands ✅`);
    }
    if (url.pathname.endsWith("/members")) {
      // Admin helper: servers the bot is in, with their members (for backfilling scores by name).
      if (!(await cronSecretOk(url.searchParams.get("secret")))) return new Response("forbidden", { status: 403 });
      const guilds: Any[] = await discordApi("GET", "/users/@me/guilds");
      const out = [];
      for (const g of guilds) {
        const members: Any[] = await discordApi("GET", `/guilds/${g.id}/members?limit=1000`);
        out.push({
          guild_id: g.id, guild_name: g.name,
          members: members.filter((m) => !m.user.bot).map((m) => ({
            id: m.user.id, username: m.user.username, global_name: m.user.global_name, nick: m.nick,
          })),
        });
      }
      return Response.json(out);
    }
    if (url.pathname.endsWith("/workout-check")) {
      if (!(await cronSecretOk(req.headers.get("x-cron-secret")))) return new Response("forbidden", { status: 403 });
      return Response.json(await runWorkoutChecks(db));
    }
    if (url.pathname.endsWith("/cron")) {
      if (!(await cronSecretOk(req.headers.get("x-cron-secret")))) return new Response("forbidden", { status: 403 });
      return Response.json(await runAutoResets());
    }
    if (req.method !== "POST") return new Response("WWG bot is running.");

    const body = await req.text();
    if (!verifySignature(body, req.headers.get("x-signature-ed25519"), req.headers.get("x-signature-timestamp"))) {
      return new Response("invalid request signature", { status: 401 });
    }
    const interaction = JSON.parse(body);
    if (interaction.type === 1) return Response.json({ type: 1 }); // PING
    if (interaction.type === 4) return Response.json({ type: 8, data: { choices: await autocomplete(interaction) } });
    if (interaction.type === 2) return await handleCommand(interaction);
    return new Response("unhandled", { status: 400 });
  } catch (err) {
    console.error(err);
    return new Response("error", { status: 500 });
  }
});

// ---------- helpers ----------

const reply = (data: Any) => Response.json({ type: 4, data: { allowed_mentions: { parse: [] }, ...data } });
const oops = (content: string) => reply({ content: `⚠️ ${content}`, flags: EPHEMERAL });
const fmt = (n: number) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
const plural = (n: number, word: string) => `${fmt(n)} ${word}${Math.abs(n) === 1 ? "" : "s"}`;

function readOptions(data: Any): { sub?: string; opts: Record<string, Any> } {
  let options = data.options ?? [];
  let sub: string | undefined;
  if (options[0]?.type === 1) {
    sub = options[0].name;
    options = options[0].options ?? [];
  }
  return { sub, opts: Object.fromEntries(options.map((o: Any) => [o.name, o.value])) };
}

async function guildBoards(guildId: string): Promise<Board[]> {
  const { data, error } = await db.from("sb_boards").select("*").eq("guild_id", guildId).order("name");
  if (error) throw error;
  return data as Board[];
}

async function findBoard(guildId: string, name: string | undefined): Promise<Board> {
  const boards = await guildBoards(guildId);
  const wanted = (name ?? "").trim().toLowerCase();
  const match = boards.find((b) => b.name.toLowerCase() === wanted);
  if (!match) {
    throw new UserError(boards.length
      ? `No scoreboard called **${name}**. Boards: ${boards.map((b) => `\`${b.name}\``).join(", ")}`
      : "There are no scoreboards yet. Make one with `/create`.");
  }
  return match;
}

async function scores(boardId: number): Promise<Score[]> {
  const { data, error } = await db.from("sb_scores").select("user_id, display_name, points")
    .eq("board_id", boardId).order("points", { ascending: false }).order("display_name");
  if (error) throw error;
  return (data as Score[]).map((s) => ({ ...s, points: Number(s.points) }));
}

/** Ranked lines with shared ranks for ties. */
function rankLines(rows: Score[], limit = 50): string {
  if (!rows.length) return "_No one here yet. Add people with `/member add` or `/points add`._";
  const medals = ["🥇", "🥈", "🥉"];
  let rank = 0;
  return rows.slice(0, limit).map((r, i) => {
    if (i === 0 || r.points !== rows[i - 1].points) rank = i + 1;
    const label = rank <= 3 && r.points > 0 ? medals[rank - 1] : `\`${String(rank).padStart(2)}.\``;
    return `${label} <@${r.user_id}> — **${fmt(r.points)}**`;
  }).join("\n") + (rows.length > limit ? `\n…and ${rows.length - limit} more` : "");
}

function boardEmbed(board: Board, rows: Score[]) {
  const footer = board.reset_weekday !== null
    ? { text: `Resets every ${DAYS[board.reset_weekday]} at ${formatHour(board.reset_hour!)} (${board.reset_tz})` }
    : undefined;
  return { title: `📊 ${board.name}`, description: rankLines(rows), color: COLOR, footer };
}

/** Turn the command's `target` option (member or role) into a list of people. */
async function resolveTarget(interaction: Any, id: string): Promise<{ people: Person[]; label: string }> {
  const resolved = interaction.data.resolved ?? {};
  if (resolved.roles?.[id]) {
    const people = await membersWithRole(interaction.guild_id, id);
    return { people, label: `${people.length} member${people.length === 1 ? "" : "s"} of <@&${id}>` };
  }
  const user = resolved.users?.[id];
  if (user?.bot) throw new UserError("Bots can't be on a scoreboard.");
  return { people: [{ id, name: displayName(resolved.members?.[id], user) }], label: `<@${id}>` };
}

// ---------- commands ----------

async function handleCommand(interaction: Any): Promise<Response> {
  if (!interaction.guild_id) return oops("Use this bot inside a server.");
  const { name } = interaction.data;
  const { sub, opts } = readOptions(interaction.data);
  const guild = interaction.guild_id as string;

  // Role targets may need to page through the member list, which can exceed Discord's
  // 3-second limit, so those reply "thinking…" first and finish in the background.
  // Garmin can take a few seconds too, so /workouts also replies "thinking…" first.
  const targetsRole = opts.target && interaction.data.resolved?.roles?.[opts.target];
  if (targetsRole || name === "workouts") {
    EdgeRuntime.waitUntil((async () => {
      let payload: Any;
      try {
        payload = (await (await runCommand(interaction, name, sub, opts, guild)).json()).data;
      } catch (err) {
        payload = { content: `⚠️ ${err instanceof UserError ? err.message : "Something went wrong."}` };
      }
      await editOriginal(interaction.token, payload);
    })());
    return Response.json({ type: 5 });
  }

  try {
    return await runCommand(interaction, name, sub, opts, guild);
  } catch (err) {
    if (err instanceof UserError) return oops(err.message);
    console.error(err);
    return oops("Something went wrong. Try again in a moment.");
  }
}

async function runCommand(interaction: Any, name: string, sub: string | undefined, opts: Record<string, Any>, guild: string) {
  switch (name) {
    case "help":
      return reply({ embeds: [{ title: "WWG bot", color: COLOR, description: HELP }], flags: EPHEMERAL });

    case "create": {
      const boardName = String(opts.name).trim();
      const { error } = await db.from("sb_boards").insert({ guild_id: guild, name: boardName });
      if (error?.code === "23505") throw new UserError(`**${boardName}** already exists.`);
      if (error) throw error;
      return reply({ content: `✅ Created **${boardName}**. Add people with \`/member add\` or just give them points.` });
    }

    case "list": {
      const boards = await guildBoards(guild);
      if (!boards.length) return reply({ content: "No scoreboards yet. Make one with `/create`." });
      const lines = boards.map((b) => `• **${b.name}**` +
        (b.reset_weekday !== null ? ` — resets ${DAYS[b.reset_weekday]}s ${formatHour(b.reset_hour!)}` : ""));
      return reply({ embeds: [{ title: "Scoreboards", color: COLOR, description: lines.join("\n") }] });
    }

    case "show": {
      const board = await findBoard(guild, opts.board);
      return reply({ embeds: [boardEmbed(board, await scores(board.id))] });
    }

    case "rename": {
      const board = await findBoard(guild, opts.board);
      const newName = String(opts.new_name).trim();
      const { error } = await db.from("sb_boards").update({ name: newName }).eq("id", board.id);
      if (error?.code === "23505") throw new UserError(`**${newName}** already exists.`);
      if (error) throw error;
      return reply({ content: `✏️ Renamed **${board.name}** to **${newName}**.` });
    }

    case "remove_scoreboard": {
      const board = await findBoard(guild, opts.board);
      const { error } = await db.from("sb_boards").delete().eq("id", board.id);
      if (error) throw error;
      return reply({ content: `🗑️ Deleted **${board.name}**.` });
    }

    case "reset_scoreboard": {
      const board = await findBoard(guild, opts.board);
      const { data, error } = await db.rpc("sb_reset_board", { p_board: board.id, p_award: !!opts.award, p_automatic: false });
      if (error) throw error;
      const award = data.awarded ? ` Leader${data.winners.length > 1 ? "s" : ""} got +1 on the award board.` : "";
      return reply({ content: `🔄 Reset **${board.name}** to 0. Final standings are saved in \`/history\`.${award}` });
    }

    case "member": {
      const board = await findBoard(guild, opts.board);
      if (sub === "remove_position") {
        const rows = await scores(board.id);
        const row = rows[opts.position - 1];
        if (!row) throw new UserError(`**${board.name}** only has ${rows.length} member(s).`);
        await db.from("sb_scores").delete().eq("board_id", board.id).eq("user_id", row.user_id).throwOnError();
        return reply({ content: `➖ Removed <@${row.user_id}> (position ${opts.position}) from **${board.name}**.` });
      }
      const { people, label } = await resolveTarget(interaction, opts.target);
      if (!people.length) throw new UserError("Nobody has that role.");
      if (sub === "add") {
        await db.from("sb_scores").upsert(
          people.map((p) => ({ board_id: board.id, user_id: p.id, display_name: p.name, points: 0 })),
          { onConflict: "board_id,user_id", ignoreDuplicates: true },
        ).throwOnError();
        return reply({ content: `➕ Added ${label} to **${board.name}**.` });
      }
      await db.from("sb_scores").delete().eq("board_id", board.id).in("user_id", people.map((p) => p.id)).throwOnError();
      return reply({ content: `➖ Removed ${label} from **${board.name}**.` });
    }

    case "points": {
      const board = await findBoard(guild, opts.board);
      const amount = Number(opts.amount);
      const { people, label } = await resolveTarget(interaction, opts.target);
      if (!people.length) throw new UserError("Nobody has that role.");
      if (sub === "set") {
        await db.from("sb_scores").upsert(people.map((p) => ({
          board_id: board.id, user_id: p.id, display_name: p.name, points: amount, updated_at: new Date().toISOString(),
        })), { onConflict: "board_id,user_id" }).throwOnError();
      } else {
        const delta = sub === "remove" ? -amount : amount;
        const { error } = await db.rpc("sb_add_points", {
          p_board: board.id, p_users: people.map((p) => ({ id: p.id, name: p.name })), p_delta: delta,
        });
        if (error) throw error;
      }
      const verb = sub === "set" ? `Set ${label} to ${plural(amount, "point")}` :
        sub === "add" ? `Gave ${label} ${plural(amount, "point")}` : `Took ${plural(amount, "point")} from ${label}`;
      let now = "";
      if (people.length === 1) {
        const row = (await scores(board.id)).find((r) => r.user_id === people[0].id);
        if (row && sub !== "set") now = ` (now **${fmt(row.points)}**)`;
      }
      return reply({ content: `${sub === "remove" ? "📉" : "📈"} ${verb} on **${board.name}**${now}.` });
    }

    case "workouts":
      return reply(await workoutsCommand(db, guild, interaction.member?.user?.id, sub!, opts));

    case "autoreset":
      return autoresetCommand(guild, sub!, opts);

    case "history": {
      const board = await findBoard(guild, opts.board);
      const { data, error } = await db.from("sb_history").select("*").eq("board_id", board.id)
        .order("reset_at", { ascending: false }).limit(opts.count ?? 5);
      if (error) throw error;
      if (!data.length) return reply({ content: `**${board.name}** hasn't been reset yet, so there's no history.` });
      const fields = data.map((h: Any) => {
        const top = (h.standings as Score[]).slice(0, 3)
          .map((s, i) => `${i + 1}. <@${s.user_id}> — ${fmt(Number(s.points))}`).join("\n") || "_empty_";
        const when = new Date(h.reset_at).toLocaleDateString("en-US", { timeZone: board.reset_tz, month: "short", day: "numeric", year: "numeric" });
        const winners = h.winners.length ? h.winners.map((w: string) => `<@${w}>`).join(" & ") : "no winner";
        return { name: `${when}${h.automatic ? "" : " (manual)"}`, value: `👑 ${winners}\n${top}` };
      });
      return reply({ embeds: [{ title: `📜 ${board.name} history`, color: COLOR, fields }] });
    }

    case "stats": {
      const userId = opts.user ?? interaction.member?.user?.id;
      const boards = await guildBoards(guild);
      if (!boards.length) return reply({ content: "No scoreboards yet." });
      const ids = boards.map((b) => b.id);
      const [{ data: allScores }, { data: wins }] = await Promise.all([
        db.from("sb_scores").select("board_id, user_id, points").in("board_id", ids),
        db.from("sb_history").select("board_id").in("board_id", ids).contains("winners", [userId]),
      ]);
      const lines = boards.map((b) => {
        const rows = (allScores ?? []).filter((s: Any) => s.board_id === b.id)
          .map((s: Any) => Number(s.points)).sort((a: number, c: number) => c - a);
        const mine = (allScores ?? []).find((s: Any) => s.board_id === b.id && s.user_id === userId);
        const w = (wins ?? []).filter((x: Any) => x.board_id === b.id).length;
        const rank = mine ? rows.indexOf(Number(mine.points)) + 1 : null;
        const pts = mine ? `${fmt(Number(mine.points))} pts (#${rank})` : "not on this board";
        return `**${b.name}**: ${pts}${w ? ` · ${plural(w, "win")}` : ""}`;
      });
      return reply({ embeds: [{ title: "📈 Stats", color: COLOR, description: `<@${userId}>\n\n${lines.join("\n")}` }] });
    }

    case "addquote": {
      const text = String(opts.text ?? "").trim();
      if (!text) throw new UserError("The quote can't be empty.");
      const user = interaction.member?.user;
      const { data, error } = await db.from("sb_quotes").insert({
        guild_id: guild, text, added_by: user?.id ?? null, added_by_name: displayName(interaction.member, user),
      }).select("id").single();
      if (error) throw error;
      return reply({ content: `${quoteBig(text)}\n-# 💬 Saved as quote #${data.id}` });
    }

    case "quote": {
      const { data, error } = await db.rpc("sb_random_quote", { p_guild: guild });
      if (error) throw error;
      const q = (data as Any[])[0];
      if (!q) return reply({ content: "The quote book is empty. Add one with `/addquote`." });
      return reply({ content: `${quoteBig(q.text)}\n-# #${q.id}` });
    }
  }
  throw new UserError("Unknown command. Try `/help`.");
}

/** Show a quote big: heading text for short quotes, bold for long ones (headings get hard to read). */
const quoteBig = (text: string) => text.length <= 200
  ? text.split("\n").map((l) => (l.trim() ? `## ${l}` : "")).join("\n")
  : `**${text}**`;

async function autoresetCommand(guild: string, sub: string, opts: Record<string, Any>) {
  if (sub === "show") {
    const boards = await guildBoards(guild);
    const byId = new Map(boards.map((b) => [b.id, b]));
    const lines = boards.filter((b) => b.reset_weekday !== null).map((b) =>
      `• **${b.name}** — ${DAYS[b.reset_weekday!]}s at ${formatHour(b.reset_hour!)} (${b.reset_tz}), posts in <#${b.announce_channel_id}>` +
      (b.award_board_id ? `, winner gets +1 on **${byId.get(b.award_board_id)?.name}**` : ""));
    return reply({ content: lines.length ? lines.join("\n") : "No boards have auto reset turned on." });
  }

  const board = await findBoard(guild, opts.board);
  if (sub === "off") {
    await db.from("sb_boards").update({ reset_weekday: null, reset_hour: null }).eq("id", board.id).throwOnError();
    return reply({ content: `⏹️ Auto reset is off for **${board.name}**.` });
  }

  const tz = opts.timezone ?? "America/New_York";
  if (!isValidTimeZone(tz)) throw new UserError(`\`${tz}\` isn't a time zone I know. Try one like \`America/New_York\`.`);
  let award: Board | null = null;
  if (opts.award_board) {
    award = await findBoard(guild, opts.award_board);
    if (award.id === board.id) throw new UserError("The award board has to be a different board.");
  }
  await db.from("sb_boards").update({
    reset_weekday: opts.day, reset_hour: opts.hour, reset_tz: tz,
    announce_channel_id: opts.channel, award_board_id: award?.id ?? null,
  }).eq("id", board.id).throwOnError();
  return reply({
    content: `⏰ **${board.name}** will reset every **${DAYS[opts.day]} at ${formatHour(opts.hour)}** (${tz}). ` +
      `Final standings post in <#${opts.channel}>` +
      (award ? `, and the leader gets **+1 on ${award.name}**.` : ".") +
      " Other boards aren't affected.",
  });
}

async function autocomplete(interaction: Any) {
  const focused = (interaction.data.options ?? []).flatMap((o: Any) => o.type === 1 ? o.options ?? [] : [o])
    .find((o: Any) => o.focused);
  const typed = String(focused?.value ?? "").toLowerCase();
  const boards = await guildBoards(interaction.guild_id);
  return boards.filter((b) => b.name.toLowerCase().includes(typed)).slice(0, 25)
    .map((b) => ({ name: b.name, value: b.name }));
}

// ---------- weekly auto reset ----------

async function runAutoResets() {
  const { data, error } = await db.from("sb_boards").select("*").not("reset_weekday", "is", null);
  if (error) throw error;
  const now = new Date();
  const results: Any[] = [];
  for (const board of data as Board[]) {
    if (!isDue(now, board)) continue;
    try {
      const { data: r, error: e } = await db.rpc("sb_reset_board", { p_board: board.id, p_award: true, p_automatic: true });
      if (e) throw e;
      if (board.announce_channel_id) await sendMessage(board.announce_channel_id, await announcement(board, r));
      results.push({ board: board.name, ok: true });
    } catch (err) {
      console.error(`auto reset failed for ${board.name}`, err);
      results.push({ board: board.name, ok: false, error: String(err) });
    }
  }
  return { checked: data.length, reset: results };
}

async function announcement(board: Board, r: Any) {
  const standings: Score[] = r.standings.map((s: Any) => ({ ...s, points: Number(s.points) }));
  const winners: string[] = r.winners;
  const embeds: Any[] = [{
    title: `🏁 ${board.name}: final standings`,
    description: rankLines(standings, 15),
    color: COLOR,
    footer: { text: "Scores are back to 0. New week starts now!" },
  }];
  if (r.awarded && r.award_board_id) {
    const { data: award } = await db.from("sb_boards").select("*").eq("id", r.award_board_id).single();
    if (award) embeds.push({ ...boardEmbed(award as Board, await scores(award.id)), title: `🏆 ${award.name}` });
  }
  const who = winners.map((w) => `<@${w}>`).join(" & ");
  const content = winners.length
    ? `👑 ${who} win${winners.length > 1 ? "" : "s"} the week on **${board.name}**!` +
      (r.awarded ? " +1 championship point." : "")
    : `Nobody scored on **${board.name}** this week, so no winner.`;
  return { content, embeds, allowed_mentions: { users: winners } };
}

const HELP = [
  "**Boards**: `/create` · `/list` · `/show` · `/rename` · `/remove_scoreboard`",
  "**Members**: `/member add|remove` (member or role) · `/member remove_position`",
  "**Points**: `/points add|remove|set` (member or role, decimals OK)",
  "**Resets**: `/reset_scoreboard` · `/autoreset set|off|show` · `/history`",
  "**Stats**: `/stats [user]`: points on every board plus weekly wins",
  "**Quotes**: `/addquote text:\"hello -Alex\"` saves one · `/quote` posts a random one",
  "**Workouts**: `/workouts setup` · `/workouts status` · `/workouts off`: counts your Garmin workouts and " +
    "calls you out if you miss your weekly target",
  "",
  "Auto reset only touches the board you set it on. If you give it an award board, the weekly leader " +
    "(ties included) gets +1 there before scores go back to 0.",
].join("\n");
