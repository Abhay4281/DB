import { parseArgs } from "node:util";

/**
 * One option of a program: its flag is `--<name>`, its environment variable `env`.
 * Where a value comes from, in order: the flag, then the environment variable, then the default
 * (journal concept 6). A value that is set but invalid is an error, never silently replaced.
 */
export type OptionSpec =
  | { type: "string"; env: string; default: string; help: string }
  | { type: "integer"; env: string; default: number; min: number; max: number; help: string }
  | { type: "choice"; env: string; default: string; choices: readonly string[]; help: string }
  /** Repeatable flag (`--x a --x b`); in the environment, comma-separated (`X=a,b`). */
  | { type: "list"; env: string; default: readonly string[]; help: string };

export type Spec = Record<string, OptionSpec>;

/** The values a spec produces: numbers for integers, lists for lists, strings otherwise. */
export type Config<S extends Spec> = {
  [K in keyof S]: S[K] extends { type: "integer" }
    ? number
    : S[K] extends { type: "list" }
      ? string[]
      : string;
};

/** A configuration mistake: the message names the flag or variable and what was wrong. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface Sources {
  /** Command-line arguments, without `node` and the script. Default `process.argv.slice(2)`. */
  argv?: readonly string[];
  /** Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Reads every option of `spec` from flags, environment and defaults. Throws ConfigError. */
export function loadConfig<S extends Spec>(spec: S, sources: Sources = {}): Config<S> {
  const argv = sources.argv ?? process.argv.slice(2);
  const env = sources.env ?? process.env;

  let flags: Record<string, string | string[] | undefined>;
  try {
    const options: Record<string, { type: "string"; multiple?: boolean }> = {};
    for (const [name, option] of Object.entries(spec)) {
      options[name] =
        option.type === "list" ? { type: "string", multiple: true } : { type: "string" };
    }
    flags = parseArgs({ args: [...argv], options, strict: true, allowPositionals: false })
      .values as Record<string, string | string[] | undefined>;
  } catch (err) {
    // parseArgs explains unknown flags, missing values and stray words well; keep its words.
    throw new ConfigError(err instanceof Error ? err.message : String(err));
  }

  const out: Record<string, number | string | string[]> = {};
  for (const [name, option] of Object.entries(spec)) {
    const flag = flags[name];
    // An empty variable (KVDB_PORT=) counts as unset, as it does in most tools.
    const fromEnv = env[option.env] === "" ? undefined : env[option.env];

    if (option.type === "list") {
      if (Array.isArray(flag)) out[name] = flag;
      else if (fromEnv !== undefined) out[name] = splitList(fromEnv);
      else out[name] = [...option.default];
      continue;
    }

    let raw: string;
    let source: string;
    if (typeof flag === "string") {
      raw = flag;
      source = `--${name}`;
    } else if (fromEnv !== undefined) {
      raw = fromEnv;
      source = option.env;
    } else {
      out[name] = option.default;
      continue;
    }
    out[name] = parseValue(option, raw, source);
  }
  return out as Config<S>;
}

function parseValue(option: OptionSpec, raw: string, source: string): number | string {
  switch (option.type) {
    case "string":
      return raw;
    case "choice":
      if (!option.choices.includes(raw)) {
        throw new ConfigError(
          `${source} must be one of ${option.choices.join(", ")}, got "${raw}"`,
        );
      }
      return raw;
    case "integer": {
      // Number("") is 0 and Number("1e3") is 1000: accept plain digits only.
      const n = /^-?\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(n) || n < option.min || n > option.max) {
        throw new ConfigError(
          `${source} must be a whole number from ${option.min} to ${option.max}, got "${raw}"`,
        );
      }
      return n;
    }
    case "list":
      return raw; // handled by the caller
  }
}

function splitList(text: string): string[] {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

/** `--help` text: one block per option, with its variable and default. */
export function formatHelp(usage: string, spec: Spec): string {
  const lines = [usage, "", "Options (flag, then environment variable, then default):"];
  for (const [name, option] of Object.entries(spec)) {
    const fallback =
      option.type === "list"
        ? option.default.length === 0
          ? "none"
          : option.default.join(",")
        : String(option.default);
    const choices = option.type === "choice" ? ` (${option.choices.join(" | ")})` : "";
    lines.push(`  --${name} <value>${choices}`);
    lines.push(`      ${option.help}`);
    lines.push(`      env ${option.env}, default ${fallback}`);
  }
  return lines.join("\n");
}
