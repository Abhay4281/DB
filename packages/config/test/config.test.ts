import { describe, expect, it } from "vitest";
import { ConfigError, type Spec, formatHelp, loadConfig } from "../src/index.js";

const spec = {
  host: { type: "string", env: "T_HOST", default: "127.0.0.1", help: "Address to listen on." },
  port: { type: "integer", env: "T_PORT", default: 7379, min: 0, max: 65535, help: "Port." },
  sync: {
    type: "choice",
    env: "T_SYNC",
    default: "always",
    choices: ["always", "none"],
    help: "fsync.",
  },
  "allow-origin": { type: "list", env: "T_ORIGINS", default: [], help: "Extra origins." },
} satisfies Spec;

describe("loadConfig", () => {
  it("uses the defaults when nothing is set", () => {
    expect(loadConfig(spec, { argv: [], env: {} })).toEqual({
      host: "127.0.0.1",
      port: 7379,
      sync: "always",
      "allow-origin": [],
    });
  });

  it("takes the flag over the environment, and the environment over the default", () => {
    const env = { T_HOST: "0.0.0.0", T_PORT: "8000" };
    const config = loadConfig(spec, { argv: ["--port", "9000"], env });
    expect(config.port).toBe(9000); // flag beats env
    expect(config.host).toBe("0.0.0.0"); // env beats default
  });

  it("treats an empty variable as unset", () => {
    expect(loadConfig(spec, { argv: [], env: { T_PORT: "" } }).port).toBe(7379);
  });

  it("reads lists from repeated flags or a comma-separated variable", () => {
    expect(
      loadConfig(spec, { argv: [], env: { T_ORIGINS: "http://a:1, http://b:2," } })["allow-origin"],
    ).toEqual(["http://a:1", "http://b:2"]);
    const flags = ["--allow-origin", "http://c:3", "--allow-origin", "http://d:4"];
    expect(
      loadConfig(spec, { argv: flags, env: { T_ORIGINS: "http://a:1" } })["allow-origin"],
    ).toEqual(["http://c:3", "http://d:4"]);
  });

  it("refuses invalid numbers, naming where they came from", () => {
    for (const bad of ["", "abc", "1e3", "7.5", "70000", "-1", "0x10"]) {
      expect(() => loadConfig(spec, { argv: ["--port", bad], env: {} })).toThrow(ConfigError);
    }
    expect(() => loadConfig(spec, { argv: [], env: { T_PORT: "abc" } })).toThrow(
      'T_PORT must be a whole number from 0 to 65535, got "abc"',
    );
    expect(() => loadConfig(spec, { argv: ["--port", "abc"], env: {} })).toThrow(/^--port /);
  });

  it("refuses a value outside the choices", () => {
    expect(() => loadConfig(spec, { argv: ["--sync", "sometimes"], env: {} })).toThrow(
      '--sync must be one of always, none, got "sometimes"',
    );
  });

  it("refuses unknown flags and stray words as ConfigError", () => {
    expect(() => loadConfig(spec, { argv: ["--prot", "1"], env: {} })).toThrow(ConfigError);
    expect(() => loadConfig(spec, { argv: ["extra"], env: {} })).toThrow(ConfigError);
    expect(() => loadConfig(spec, { argv: ["--port"], env: {} })).toThrow(ConfigError);
  });
});

describe("formatHelp", () => {
  it("lists every option with its variable and default", () => {
    const text = formatHelp("usage: test [options]", spec);
    expect(text).toContain("--port <value>");
    expect(text).toContain("env T_PORT, default 7379");
    expect(text).toContain("--sync <value> (always | none)");
    expect(text).toContain("env T_ORIGINS, default none");
  });
});
