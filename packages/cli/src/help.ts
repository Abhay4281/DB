/** One server command, for `help` and tab completion. */
export interface CommandHelp {
  name: string;
  args: string;
  summary: string;
}

/** The commands the server knows (Stage 5), in the order `help` lists them. */
export const COMMANDS: readonly CommandHelp[] = [
  { name: "PING", args: "", summary: "Check the server is alive. Replies PONG." },
  { name: "GET", args: "key", summary: "Get the value of a key, or (nil) if missing." },
  { name: "SET", args: "key value", summary: "Set a key to a value." },
  { name: "DEL", args: "key [key ...]", summary: "Delete keys. Replies how many existed." },
  { name: "EXISTS", args: "key [key ...]", summary: "Count how many of the keys exist." },
  { name: "STATS", args: "", summary: "Show the database's statistics." },
  { name: "COMPACT", args: "", summary: "Run compaction and show what it did." },
  { name: "METRICS", args: "", summary: "Show live metrics: commands, latency, connections." },
  { name: "QUIT", args: "", summary: "Ask the server to close the connection." },
];

/** Words the CLI handles itself; they are never sent to the server. */
export const LOCAL_COMMANDS: readonly CommandHelp[] = [
  { name: "help", args: "[command]", summary: "Show this help, or one command's." },
  { name: "exit", args: "", summary: "Leave the CLI (also: quit, Ctrl+D)." },
];

const usage = (c: CommandHelp): string => (c.args ? `${c.name} ${c.args}` : c.name);

/** The text `help` prints: every command, or one if `name` is given. */
export function helpText(name?: string): string {
  if (name !== undefined) {
    const wanted = name.toUpperCase();
    const found = [...COMMANDS, ...LOCAL_COMMANDS].find((c) => c.name.toUpperCase() === wanted);
    return found ? `${usage(found)}\n  ${found.summary}` : `no such command: ${name}`;
  }
  const lines = [...COMMANDS, ...LOCAL_COMMANDS].map((c) => `  ${usage(c).padEnd(24)}${c.summary}`);
  return [
    "Commands:",
    ...lines,
    "",
    'Quote values with spaces: SET greeting "hello world". Inside double quotes,',
    "\\n \\r \\t \\\" \\\\ and \\xHH (any byte) are escapes; 'single quotes' are literal.",
  ].join("\n");
}

/**
 * Tab completion for readline: completes the command name (the first word) only.
 * Returns [matches, the text being completed], the shape readline expects.
 */
export function complete(line: string): [string[], string] {
  if (/\s/.test(line)) return [[], line]; // past the first word: nothing to suggest
  const prefix = line.toUpperCase();
  const names = [...COMMANDS.map((c) => c.name), ...LOCAL_COMMANDS.map((c) => c.name)];
  // Keep the case the user typed in: "ge" completes to "get", "GE" to "GET".
  const lower = line !== "" && line === line.toLowerCase();
  const matches = names
    .filter((n) => n.toUpperCase().startsWith(prefix))
    .map((n) => (lower ? n.toLowerCase() : n));
  return [matches, line];
}
