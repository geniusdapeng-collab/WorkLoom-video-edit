import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { BudgetJournal } from "./lib/provider-budget-journal.js";
import { DEEPSEEK_CHAT_PATH, digest, normalizeBudgetScope, type Claim } from "./lib/provider-budget-policy.js";

const task = "isolated-increase";
const scope = normalizeBudgetScope({ video: { seconds: 30, ratio: "16:9", resolution: "720p" } }, true);
const limit = 11_000_000, increased = 13_000_000, maximum = 4_456_448;
const now = () => Date.parse("2026-12-13T12:00:00+08:00");
const claim: Claim = { kind: "llm", inputTokens: 1000, maxOutputTokens: 393_216, microCny: 3_147_728 };
const fail = "BUDGET_UPSTREAM_TRANSPORT_UNKNOWN";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reserve(journal: BudgetJournal, content: string) {
  const wire = digest(content), hash = digest(DEEPSEEK_CHAT_PATH + "\n" + wire);
  journal.reserve(hash, wire, claim);
  return hash;
}

function fixture(state: "held" | "unretained" | "frozen" | "pending" = "held", port = 12347) {
  const root = mkdtempSync(join(tmpdir(), "edit-increase-test-"));
  roots.push(root);
  const path = join(root, "journal"), keep = join(root, "retain"), file = join(root, "decision"), proof = join(root, "approval");
  const open = (extra?: { decisionPath?: string; approvalPath?: string; sha256?: string }, cap = limit, retention?: string) =>
    BudgetJournal.open(path, port, task, scope, now, "workflow-v2", cap, true, retention, undefined, extra);
  const first = open();
  const hash = reserve(first, "unknown");
  if (state !== "unretained") first.freeze(hash, fail);
  else first.settle(hash, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 });
  first.close();
  const retainedConsent = digest("isolated retention decision");
  writeFileSync(keep, JSON.stringify({ schema: "workloom.retain-unknown-llm-cost/v1", task, hash, maxMicroCny: maximum,
    journalSha256: digest(readFileSync(path)), decisionSha256: retainedConsent }), { mode: 0o600 });
  const journal = open(undefined, limit, state === "unretained" ? undefined : keep);
  const paid = reserve(journal, "paid");
  journal.settle(paid, { kind: "llm", inputTokens: 1000, outputTokens: 300_000, microCny: 2_402_000 });
  if (state === "pending" || state === "frozen") {
    // Only a smaller legal native window fits after the previous settlement.
    const wire = digest("later"), pending = digest(DEEPSEEK_CHAT_PATH + "\n" + wire);
    journal.reserve(pending, wire, { kind: "llm", inputTokens: 1_000_000, maxOutputTokens: 48_576, microCny: 2_388_608 });
    if (state === "frozen") journal.freeze(pending, fail);
  }
  journal.close();
  const before = readFileSync(path);
  const evidence = "Isolated test evidence only. No production approval.";
  writeFileSync(proof, evidence, { mode: 0o600 });
  const decision = { schema: "workloom.increase-text-budget/v1", task, hash, journalSha256: digest(before),
    operatorUid: process.getuid!(), fromMicroCny: limit, addMicroCny: 2_000_000, toMicroCny: increased,
    approvalSha256: digest(evidence), at: now() };
  const save = (value: unknown) => {
    const raw = JSON.stringify(value);
    writeFileSync(file, raw, { mode: 0o600 });
    return { decisionPath: file, approvalPath: proof, sha256: digest(raw) };
  };
  const args = save(decision);
  return { path, open, hash, keep, before, file, proof, decision, args, save, retainedConsent };
}

describe("one separately approved text budget increase", () => {
  it("preserves earlier bytes and the retained hold, then uses the increased ceiling only for future admissions", () => {
    const f = fixture();
    const old = f.open();
    expect(() => reserve(old, "later")).toThrow("BUDGET_CNY_EXCEEDED");
    old.close();
    const journal = f.open(f.args);
    expect(readFileSync(f.path).subarray(0, f.before.length)).toEqual(f.before);
    expect(readFileSync(f.path, "utf8").trim().split("\n").length).toBe(f.before.toString().trim().split("\n").length + 1);
    expect(journal.status()).toMatchObject({ approvedMicroCny: increased, remainingMicroCny: increased - maximum - 2_402_000,
      retained: { hash: f.hash, maxMicroCny: maximum, usageVerified: false },
      increase: { fromMicroCny: limit, addMicroCny: 2_000_000, toMicroCny: increased }, reserved: { calls: 1, microCny: maximum } });
    expect(() => reserve(journal, "unknown")).toThrow("BUDGET_DUPLICATE_REQUEST");
    expect(() => journal.settle(f.hash, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 })).toThrow("BUDGET_COST_PERMANENTLY_HELD");
    const later = reserve(journal, "later");
    expect(() => reserve(journal, "over")).toThrow("BUDGET_CNY_EXCEEDED");
    journal.settle(later, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 });
    journal.close();
    const bytes = readFileSync(f.path);
    expect(bytes.toString()).not.toContain("Isolated test evidence");
    expect(() => f.open()).toThrow("BUDGET_INCREASE");
    expect(() => f.open(f.args)).toThrow("BUDGET_INCREASE");
    expect(() => f.open({ sha256: digest("wrong pin") })).toThrow("BUDGET_INCREASE");
    expect(() => f.open({ sha256: f.args.sha256 }, increased)).toThrow("BUDGET_INCREASE_INVALID");
    const replay = f.open({ sha256: f.args.sha256 });
    expect(replay.status()).toMatchObject({ approvedMicroCny: increased, remainingMicroCny: increased - maximum - 2_402_010,
      retained: { hash: f.hash, usageVerified: false }, live: true });
    replay.close();
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it.each([
    { task: "different" }, { hash: digest("wrong hold") }, { journalSha256: digest("different bytes") },
    { operatorUid: process.getuid!() + 1 }, { fromMicroCny: limit + 1 }, { addMicroCny: 1_999_999 },
    { addMicroCny: 3_000_000, toMicroCny: 14_000_000 }, { toMicroCny: increased + 1 }, { schema: "other" },
    { approvalSha256: digest("wrong evidence") }, { extra: "not allowed" }, { at: now() - 1 }, { at: now() + 1 },
  ])("rejects invalid approval fields %j, even when pinned", patch => {
    const f = fixture();
    expect(() => f.open(f.save({ ...f.decision, ...patch }))).toThrow("BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it.each(["pending", "frozen", "unretained"] as const)("does not amend an ineligible journal: %s", state => {
    const f = fixture(state);
    expect(() => f.open(f.args)).toThrow("BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it("cannot silently activate, change the bound original cap, combine decisions or reuse retention evidence", () => {
    const f = fixture();
    expect(() => f.open(undefined, increased)).toThrow("BUDGET_JOURNAL_SCOPE_MISMATCH");
    expect(() => f.open({ sha256: f.args.sha256 })).toThrow("BUDGET_INCREASE");
    expect(() => f.open({ ...f.args, sha256: undefined })).toThrow("BUDGET_INCREASE");
    expect(() => f.open({ ...f.args, approvalPath: undefined })).toThrow("BUDGET_INCREASE");
    expect(() => f.open({ ...f.args, decisionPath: undefined })).toThrow("BUDGET_INCREASE");
    expect(() => f.open({ ...f.args, sha256: digest("wrong") })).toThrow("BUDGET_INCREASE");
    expect(() => f.open(f.args, limit, f.keep)).toThrow("BUDGET_INCREASE");
    writeFileSync(f.proof, "isolated retention decision");
    expect(() => f.open(f.save({ ...f.decision, approvalSha256: f.retainedConsent }))).toThrow("BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it("never creates an empty journal for an increase or accepts a different original amount or profile", () => {
    const f = fixture();
    const missing = f.path + ".missing";
    const launch = (profile: "workflow" | "workflow-v2", cap: number | null, textOnly: boolean) =>
      BudgetJournal.open(missing, 12347, task, scope, now, profile, cap, textOnly, undefined, undefined, f.args);
    expect(() => launch("workflow-v2", limit, true)).toThrow();
    expect(() => launch("workflow-v2", limit - 1, true)).toThrow("BUDGET_INCREASE");
    expect(() => launch("workflow-v2", null, true)).toThrow("BUDGET_INCREASE");
    expect(() => launch("workflow-v2", limit, false)).toThrow("BUDGET_INCREASE");
    expect(() => launch("workflow", limit, true)).toThrow("BUDGET_INCREASE");
    expect(existsSync(missing)).toBe(false);
  });

  it("rejects malformed, linked, unprotected or empty proof files", () => {
    const f = fixture();
    symlinkSync(f.file, f.file + ".link");
    expect(() => f.open({ ...f.args, decisionPath: f.file + ".link" })).toThrow("BUDGET_INCREASE");
    chmodSync(f.proof, 0o644);
    expect(() => f.open(f.args)).toThrow("BUDGET_INCREASE");
    chmodSync(f.proof, 0o600);
    writeFileSync(f.file, '{"task":"other",' + JSON.stringify(f.decision).slice(1));
    expect(() => f.open({ ...f.args, sha256: digest(readFileSync(f.file)) })).toThrow("BUDGET_INCREASE");
    writeFileSync(f.proof, "");
    expect(() => f.open(f.save({ ...f.decision, approvalSha256: digest("") }))).toThrow("BUDGET_INCREASE");
    writeFileSync(f.proof, "Isolated test evidence only. No production approval.");
    linkSync(f.proof, f.proof + ".hard");
    expect(() => f.open(f.save(f.decision))).toThrow("BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it("rejects a changed prefix, changed event, repeated event or removed event on recovery", () => {
    const f = fixture();
    f.open(f.args).close();
    const text = readFileSync(f.path, "utf8");
    const event = text.trim().split("\n").at(-1)!;
    const replay = () => f.open({ sha256: f.args.sha256 });
    appendFileSync(f.path, event + "\n");
    expect(replay).toThrow("BUDGET_INCREASE");
    writeFileSync(f.path, text.replace('"approvalSha256":"' + f.decision.approvalSha256, '"approvalSha256":"' + digest("changed")));
    expect(replay).toThrow("BUDGET_INCREASE");
    writeFileSync(f.path, text.replace('"outputTokens":300000', '"outputTokens":300001').replace('"microCny":2402000', '"microCny":2402008'));
    expect(replay).toThrow("BUDGET_INCREASE");
    writeFileSync(f.path, f.before);
    expect(replay).toThrow("BUDGET_INCREASE");
  });

  it("replays both tariffs after the increase and never clears a subsequent freeze", () => {
    const f = fixture();
    const weekend = BudgetJournal.open(f.path, 12347, task, scope, now, "workflow-v2", limit, true,
      undefined, "2026-12-13", f.args);
    const hash = reserve(weekend, "new weekend");
    expect(weekend.status()).toMatchObject({ approvedMicroCny: increased, reserved: { microCny: maximum + maximum / 2 } });
    weekend.settle(hash, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 5 });
    weekend.close();
    const pin = { sha256: f.args.sha256 };
    const peak = f.open(pin);
    const next = reserve(peak, "peak");
    peak.freeze(next, fail);
    peak.close();
    const frozen = f.open(pin);
    expect(frozen.status()).toMatchObject({ live: false, approvedMicroCny: increased, frozen: fail,
      reserved: { microCny: 2 * maximum }, consumed: { microCny: 2_402_005 } });
    expect(() => reserve(frozen, "more")).toThrow("BUDGET_FROZEN");
    frozen.close();
  });

  it("rechecks original scope and journal bytes even before a valid increase", () => {
    const f = fixture();
    expect(() => BudgetJournal.open(f.path, 12348, task, scope, now, "workflow-v2", limit, true,
      undefined, undefined, f.args)).toThrow("BUDGET_JOURNAL_SCOPE_MISMATCH");
    expect(() => BudgetJournal.open(f.path, 12347, "other", scope, now, "workflow-v2", limit, true,
      undefined, undefined, f.args)).toThrow("BUDGET_JOURNAL_SCOPE_MISMATCH");
    const changedScope = normalizeBudgetScope({ video: { seconds: 15, ratio: "16:9", resolution: "720p" } }, true);
    expect(() => BudgetJournal.open(f.path, 12347, task, changedScope, now, "workflow-v2", limit, true,
      undefined, undefined, f.args)).toThrow("BUDGET_JOURNAL_SCOPE_MISMATCH");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it("requires a separate pin on the CLI and replays under the original environment amount", async () => {
    const unique = fixture();
    const token = "isolated_test_only_1234567890123456789";
    const server = await startProviderBudgetGateway({ task, port: 0, scope, journalPath: unique.path + ".port",
      clientToken: token, profile: "workflow-v2", deepSeekApiKey: "fake-provider", approvedMicroCny: limit });
    await server.close();
    const f = fixture("held", server.port);
    const scopePath = f.path + ".scope";
    writeFileSync(scopePath, JSON.stringify(scope));
    const env = { PATH: process.env.PATH, WORKLOOM_BUDGET_GATEWAY_TOKEN: token,
      WORKLOOM_BUDGET_DEEPSEEK_API_KEY: "fake-provider", WORKLOOM_BUDGET_APPROVED_MICRO_CNY: String(limit) };
    const args = ["--import", "tsx", "--import", "data:text/javascript,Date.now=()=>" + now(),
      "scripts/tools/provider-budget-gateway.mts", "--port", String(server.port),
      "--task", task, "--scope", scopePath, "--profile", "workflow-v2", "--journal", f.path];
    const flags = ["--increase-text-budget", f.file, "--increase-approval", f.proof];
    const invalid = spawnSync(process.execPath, [...args, ...flags], { env, timeout: 4_000 });
    expect(invalid.status).toBe(1);
    expect(String(invalid.stderr)).toContain("BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(f.before);
    for (const extra of [flags, []]) {
      const child = spawn(process.execPath, [...args, ...extra], {
        env: { ...env, WORKLOOM_BUDGET_INCREASE_SHA256: f.args.sha256 }, timeout: 5_000 });
      const closed = once(child, "close");
      try {
        expect(String((await Promise.race([once(child.stdout, "data"), closed]))[0])).toContain('"ready":true');
        const response = await fetch(server.baseUrl + "/budget/status", { headers: { authorization: "Bearer " + token } });
        expect(await response.json()).toMatchObject({ approvedMicroCny: increased, retained: { hash: f.hash },
          increase: { addMicroCny: 2_000_000 }, remainingMicroCny: increased - maximum - 2_402_000 });
      } finally {
        child.kill();
        await closed;
      }
    }
  }, 15_000);
});
