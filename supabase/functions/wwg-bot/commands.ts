// Slash command definitions registered with Discord.
// Option types: 1 subcommand, 3 string, 4 integer, 5 boolean, 6 user, 7 channel, 9 mentionable, 10 number

const MANAGE_GUILD = "32"; // only people with Manage Server see/use these by default

const board = (name = "board", description = "Scoreboard name", required = true) =>
  ({ type: 3, name, description, required, autocomplete: true });
const target = { type: 9, name: "target", description: "A member or a role", required: true };
const DAY_CHOICES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
  .map((d, i) => ({ name: d, value: i }));

export const COMMANDS = [
  { name: "help", description: "How to use the WWG bot" },
  { name: "create", description: "Create a scoreboard",
    options: [{ type: 3, name: "name", description: "Scoreboard name", required: true, max_length: 50 }] },
  { name: "list", description: "List all scoreboards in this server" },
  { name: "show", description: "Show a scoreboard", options: [board()] },
  { name: "rename", description: "Rename a scoreboard", default_member_permissions: MANAGE_GUILD,
    options: [board(), { type: 3, name: "new_name", description: "New name", required: true, max_length: 50 }] },
  { name: "remove_scoreboard", description: "Delete a scoreboard and its history", default_member_permissions: MANAGE_GUILD,
    options: [board()] },
  { name: "reset_scoreboard", description: "Reset all scores on a scoreboard to 0 (history is saved)",
    default_member_permissions: MANAGE_GUILD,
    options: [board(), { type: 5, name: "award", description: "Give the leader a point on the award board (default no)" }] },
  { name: "member", description: "Add or remove members on a scoreboard", options: [
    { type: 1, name: "add", description: "Add a member, or everyone with a role", options: [target, board()] },
    { type: 1, name: "remove", description: "Remove a member, or everyone with a role", options: [target, board()] },
    { type: 1, name: "remove_position", description: "Remove whoever is at a position (1 = top)", options: [
      { type: 4, name: "position", description: "Position on the board", required: true, min_value: 1 }, board()] },
  ] },
  { name: "points", description: "Add, remove or set points", options: ["add", "remove", "set"].map((action) => ({
    type: 1, name: action, description: `${action[0].toUpperCase()}${action.slice(1)} points for a member or role`,
    options: [target, { type: 10, name: "amount", description: "Number of points", required: true }, board()],
  })) },
  { name: "autoreset", description: "Schedule a weekly automatic reset for one board", default_member_permissions: MANAGE_GUILD,
    options: [
      { type: 1, name: "set", description: "Set the weekly reset for a board", options: [
        board(),
        { type: 4, name: "day", description: "Day of the week", required: true, choices: DAY_CHOICES },
        { type: 4, name: "hour", description: "Hour, 0-23 (23 = 11 PM)", required: true, min_value: 0, max_value: 23 },
        { type: 7, name: "channel", description: "Where to post the weekly results", required: true, channel_types: [0, 5] },
        board("award_board", "Board where the weekly winner gets +1 (e.g. championship)", false),
        { type: 3, name: "timezone", description: "IANA time zone (default America/New_York)" },
      ] },
      { type: 1, name: "off", description: "Turn off auto reset for a board", options: [board()] },
      { type: 1, name: "show", description: "Show auto reset settings for every board" },
    ] },
  { name: "history", description: "Past results for a board", options: [
    board(), { type: 4, name: "count", description: "How many past resets (default 5)", min_value: 1, max_value: 15 }] },
  { name: "stats", description: "A member's points on every board and weekly wins",
    options: [{ type: 6, name: "user", description: "Defaults to you" }] },
  { name: "addquote", description: "Save a quote to the quote book",
    options: [{ type: 3, name: "text", description: 'The quote, with who said it, e.g. "hello -Alex"', required: true, max_length: 1000 }] },
  { name: "quote", description: "Post a random quote from the quote book" },
  { name: "workouts", description: "Weekly workout check from your Garmin, with a callout if you miss it", options: [
    { type: 1, name: "setup", description: "Track your Garmin workouts (you need the bot's Garmin key set up)", options: [
      { type: 7, name: "channel", description: "Where the callout posts", required: true, channel_types: [0, 5] },
      { type: 4, name: "target", description: "Workouts per week (default 2)", min_value: 1, max_value: 14 },
      { type: 4, name: "day", description: "Check day (default Thursday)", choices: DAY_CHOICES },
      { type: 4, name: "hour", description: "Check hour, 0-23 (default 20 = 8 PM)", min_value: 0, max_value: 23 },
      { type: 4, name: "minute", description: "Check minute (default 30)", min_value: 0, max_value: 59 },
    ] },
    { type: 1, name: "status", description: "Your workouts so far this week" },
    { type: 1, name: "off", description: "Stop the weekly check" },
  ] },
];
