/**
 * The content of the dashboard's Guide ("the kvdb book"): what the database offers, every
 * command, how it works, how it performs. Kept as data, apart from the component that draws it,
 * so tests can check it against the server (test/guide.test.ts): every command the server knows
 * is documented, and every example is a line the console can run.
 */

export interface CommandDoc {
  name: string;
  /** How to write it. Words in <angle brackets> are placeholders. */
  syntax: string;
  summary: string;
  /** What comes back. */
  reply: string;
  /** Lines to try, exactly as typed in the console. */
  examples: string[];
  notes?: string[];
  /** Changes or removes data: the guide marks it so nobody runs it by accident. */
  writes?: boolean;
}

export const COMMAND_DOCS: CommandDoc[] = [
  {
    name: "SET",
    syntax: "SET <key> <value>",
    summary: "Stores a value under a key. If the key already has a value, it is replaced.",
    reply: "OK, once the value is safely on disk (fsynced, with the default sync mode).",
    examples: [
      "SET greeting hello",
      'SET user:1:name "Abhay Tiwari"',
      'SET config \'{"theme":"dark","lang":"en"}\'',
      'SET bytes "a\\x00\\xffb"',
    ],
    notes: [
      "Values are bytes: text, JSON, images, anything up to 1 MiB.",
      "Replacing a value doesn't free its old bytes on disk until COMPACT runs.",
    ],
    writes: true,
  },
  {
    name: "GET",
    syntax: "GET <key>",
    summary: "Reads the value stored under a key.",
    reply: 'The value, shown quoted ("hello"), or (nil) if the key doesn\'t exist.',
    examples: ["GET greeting", "GET user:1:name", "GET does-not-exist"],
    notes: [
      'Bytes that aren\'t printable text are shown escaped, e.g. "a\\x00\\xffb": the console never prints raw control bytes.',
      "Every read is checked against the record's CRC32 checksum: damaged data is reported, never returned.",
    ],
  },
  {
    name: "DEL",
    syntax: "DEL <key> [<key> ...]",
    summary: "Deletes one or more keys.",
    reply: "(integer) how many of the keys existed and were deleted.",
    examples: ["DEL greeting", "DEL user:1:name user:2:name"],
    notes: [
      "A delete is written to the log as a tombstone record, so it survives a restart.",
      "Deleting a key that doesn't exist isn't an error: it just isn't counted.",
    ],
    writes: true,
  },
  {
    name: "EXISTS",
    syntax: "EXISTS <key> [<key> ...]",
    summary: "Counts how many of the given keys exist.",
    reply: "(integer) the number of keys found.",
    examples: ["EXISTS greeting", "EXISTS user:1:name user:2:name user:3:name"],
  },
  {
    name: "PING",
    syntax: "PING [<message>]",
    summary: "Checks that the server is alive and answering.",
    reply: "PONG, or your message back.",
    examples: ["PING", "PING hello"],
    notes: [
      "Docker's health check runs exactly this. Clients that stay quiet for long use it to keep their connection open (idle timeout: 5 minutes).",
    ],
  },
  {
    name: "STATS",
    syntax: "STATS",
    summary: "Describes the storage: keys, bytes on disk, how much is live, the segment files.",
    reply:
      "JSON: keys, totalBytes, liveBytes, segments [{ id, bytes, liveBytes, active }], commits { batches, writes }.",
    examples: ["STATS"],
    notes: [
      "totalBytes − liveBytes is dead space: old values and deleted keys that COMPACT would reclaim.",
    ],
  },
  {
    name: "COMPACT",
    syntax: "COMPACT",
    summary:
      "Rewrites the closed segment files keeping only live records, then deletes the old files.",
    reply: "JSON: segmentsCompacted, bytesBefore, bytesAfter.",
    examples: ["COMPACT"],
    notes: [
      "The active segment (the one being written) is never compacted, so a database with a single segment has nothing to compact.",
      "Reads and writes keep working while it runs. It is crash-safe: the new file only replaces the old ones once it is complete and fsynced.",
      "The Compact button in the Segments panel runs this same command.",
    ],
    writes: true,
  },
  {
    name: "METRICS",
    syntax: "METRICS",
    summary:
      "Live counters from the server: uptime, connections, bytes, per-command calls, errors and latency histograms, plus STATS.",
    reply:
      "JSON. Everything is a total since the server started; this dashboard turns it into rates.",
    examples: ["METRICS"],
    notes: ["This dashboard calls it once a second, and leaves its own calls out of every chart."],
  },
  {
    name: "QUIT",
    syntax: "QUIT",
    summary: "Closes your connection (from kvdb-cli or your own client).",
    reply: "OK, then the server closes the connection.",
    examples: [],
    notes: [
      "The dashboard's console refuses it: it would only close the dashboard's own connection.",
    ],
  },
];

export interface ErrorDoc {
  code: string;
  meaning: string;
  example?: string;
}

/** Error replies start with a code, as in Redis, so programs can tell them apart. */
export const ERROR_DOCS: ErrorDoc[] = [
  {
    code: "ERR unknown command",
    meaning: "The command name isn't one of the commands above.",
    example: "HELLO",
  },
  {
    code: "ERR wrong number of arguments",
    meaning: "Too few or too many words for the command.",
    example: "GET",
  },
  { code: "INVALID_KEY", meaning: "The key is empty or longer than 1 KiB.", example: 'GET ""' },
  { code: "VALUE_TOO_LARGE", meaning: "The value is over 1 MiB." },
  {
    code: "STORAGE_FAILED",
    meaning:
      "A disk write or fsync failed. The database turns read-only to protect what is already stored; restart it once the disk is fixed.",
  },
  {
    code: "CORRUPTED",
    meaning:
      "A stored record failed its checksum: the data on disk was damaged. Nothing wrong is ever returned as a value.",
  },
  { code: "DB_CLOSED", meaning: "The server is shutting down." },
  {
    code: "ERR max number of clients reached",
    meaning:
      "The server already has its maximum number of connections (1,000 by default). Close unused connections, or raise --max-connections.",
  },
  {
    code: "ERR protocol error",
    meaning:
      "A client sent bytes that aren't valid RESP. The server replies once, then closes that connection.",
  },
];

export interface Fact {
  label: string;
  value: string;
}

export const LIMITS: Fact[] = [
  { label: "Key size", value: "1 byte to 1 KiB (any bytes, including binary)" },
  { label: "Value size", value: "0 bytes to 1 MiB (any bytes)" },
  { label: "Segment file size", value: "64 MiB, then a new segment starts" },
  { label: "Connections", value: "1,000 at once (--max-connections)" },
  {
    label: "Idle connections",
    value: "Closed after 5 minutes of silence (--idle-timeout; 0 = never)",
  },
  {
    label: "Commands queued per connection",
    value: "1,000; beyond that the server stops reading until it catches up",
  },
  {
    label: "Keys",
    value: "As many as fit in memory: every key, with its position on disk, is kept in RAM",
  },
];

/** Numbers from `pnpm bench` on a laptop (Stage 7, docs/benchmarks/RESULTS.md). */
export const PERFORMANCE: Fact[] = [
  { label: "Durable writes, 1 caller", value: "~1,150 / s, p50 0.8 ms" },
  { label: "Durable writes, 16 callers", value: "~18,400 / s, p50 0.8 ms (group commit)" },
  { label: "Durable writes, 64 callers", value: "~68,500 / s, p50 0.9 ms" },
  { label: "SET over TCP, 16 clients", value: "~10,900 / s, p50 1.3 ms" },
  { label: "Open a log of 200,000 records", value: "~0.4 s" },
  { label: "Compact 44 MiB", value: "~1.3 s" },
];

export interface OptionDoc {
  flag: string;
  env: string;
  fallback: string;
  meaning: string;
}

export const SERVER_OPTIONS: OptionDoc[] = [
  { flag: "--dir", env: "KVDB_DIR", fallback: "./data", meaning: "Where the data files live" },
  {
    flag: "--host",
    env: "KVDB_HOST",
    fallback: "127.0.0.1",
    meaning: "Address to listen on (only this machine by default)",
  },
  { flag: "--port", env: "KVDB_PORT", fallback: "7379", meaning: "TCP port" },
  {
    flag: "--sync",
    env: "KVDB_SYNC",
    fallback: "always",
    meaning:
      "always: fsync before OK. none: faster, recent writes can be lost if the machine crashes",
  },
  {
    flag: "--max-connections",
    env: "KVDB_MAX_CONNECTIONS",
    fallback: "1000",
    meaning: "Connections open at once",
  },
  {
    flag: "--idle-timeout",
    env: "KVDB_IDLE_TIMEOUT",
    fallback: "300",
    meaning: "Seconds before a silent connection is closed (0 = never)",
  },
];

/** Not available (yet): what someone used to SQL or Redis may look for. */
export const NOT_YET: Fact[] = [
  {
    label: "Queries (SQL, filters, ranges)",
    value:
      "Not available: you read a key by its exact name. A SQL-like language is planned (extra E5).",
  },
  {
    label: "Listing keys (KEYS, SCAN)",
    value:
      "Not available: keep your own index key, or name keys so you know them (user:1, user:2...).",
  },
  { label: "Expiry (TTL)", value: "Planned next (extra E1)." },
  { label: "Transactions", value: "Planned (extra E4). Each command is atomic on its own." },
  {
    label: "Data types (lists, hashes, numbers)",
    value: "Values are plain bytes. Store JSON if you need structure.",
  },
  {
    label: "Users and passwords",
    value: "None: keep the server on 127.0.0.1, as it is by default.",
  },
  { label: "Replication", value: "Single server. Planned (extra E6)." },
];

export const ROADMAP: Fact[] = [
  { label: "E1 TTL", value: "Keys that expire after a time" },
  { label: "E2 Live internals view", value: "Watch records being appended and compacted" },
  {
    label: "E3 LSM tree + Bloom filters",
    value: "A second engine design, for data bigger than memory",
  },
  { label: "E4 Transactions", value: "Several commands applied all-or-nothing" },
  { label: "E5 SQL-like queries", value: "Ask questions about values, not just keys" },
  { label: "E6 Replication", value: "Copies of the data on other servers" },
];
