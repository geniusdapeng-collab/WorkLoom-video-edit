import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./render-project.mts", import.meta.url));

describe("service render command scope", () => {
  it.each([
    ["--only="], ["--only", " "], ["--only", "A,"], ["--only", "A", "--only", "B"],
    ["--only", "--no-audio"], ["--resume-g8-from=x"], ["--max-estimated-cny=1"],
    ["--max-estimated-cny", "1", "--max-estimated-cny", "2"], ["--max-estimated-cny", "0x20"],
    ["--resume-g8-from"], ["--unknwon"], ["--seed", "NaN"], ["--resume-g8-from", "x", "--dry-run"],
  ])("rejects ambiguous argv before creating the client (%s)", (...args) => {
    const run = spawnSync(process.execPath, ["--import", "tsx", script, "--project", "P", "--model", "happywan", ...args],
      { encoding: "utf8", env: { PATH: process.env.PATH, WORKLOOM_API: "http://127.0.0.1:1", WORKLOOM_TOKEN: "" }, timeout: 15_000 });
    expect(run.error).toBeUndefined();
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("RENDER_ARGUMENT_INVALID");
  }, 20_000);
});
