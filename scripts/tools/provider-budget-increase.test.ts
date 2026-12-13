import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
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

  it.each(["increase", "allocation"])("requires a separate %s pin on the CLI and replays under the original environment amount", async mode => {
    const unique = fixture();
    const token = randomBytes(24).toString("hex");
    const server = await startProviderBudgetGateway({ task, port: 0, scope, journalPath: unique.path + ".port",
      clientToken: token, profile: "workflow-v2", deepSeekApiKey: "fake-provider", approvedMicroCny: limit });
    await server.close();
    const allocation = mode === "allocation" ? allocationFixture(server.port) : undefined;
    const f = allocation?.f ?? fixture("held", server.port);
    const scopePath = f.path + ".scope";
    writeFileSync(scopePath, JSON.stringify(scope));
    const env = { PATH: process.env.PATH, WORKLOOM_BUDGET_GATEWAY_TOKEN: token,
      WORKLOOM_BUDGET_DEEPSEEK_API_KEY: "fake-provider", WORKLOOM_BUDGET_APPROVED_MICRO_CNY: String(limit),
      WORKLOOM_BUDGET_INCREASE_SHA256: allocation?.increase.sha256 };
    const args = ["--import", "tsx", "--import", "data:text/javascript,Date.now=()=>" + now(),
      "scripts/tools/provider-budget-gateway.mts", "--port", String(server.port),
      "--task", task, "--scope", scopePath, "--profile", "workflow-v2", "--journal", f.path];
    const flags = allocation
      ? ["--allocate-task-budget", allocation.args.decisionPath, "--allocation-approval", f.proof, "--serialize-text", "1", "--flash-weekend-cst", "2026-12-13"]
      : ["--increase-text-budget", f.file, "--increase-approval", f.proof];
    const invalid = spawnSync(process.execPath, [...args, ...flags], { env, timeout: 4_000 });
    expect(invalid.status).toBe(1);
    expect(String(invalid.stderr)).toContain(allocation ? "BUDGET_ALLOCATION" : "BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(allocation?.bytes ?? f.before);
    for (const extra of [flags, []]) {
      const child = spawn(process.execPath, [...args, ...extra], {
        env: { ...env, WORKLOOM_BUDGET_INCREASE_SHA256: f.args.sha256,
          WORKLOOM_BUDGET_ALLOCATION_SHA256: allocation?.args.sha256 }, timeout: 5_000 });
      const closed = once(child, "close");
      try {
        expect(String((await Promise.race([once(child.stdout, "data"), closed]))[0])).toContain('"ready":true');
        const response = await fetch(server.baseUrl + "/budget/status", { headers: { authorization: "Bearer " + token } });
        const status = await response.json();
        expect(status).toMatchObject({ retained: { hash: f.hash }, increase: { addMicroCny: 2_000_000 },
          ...(allocation ? { approvedMicroCny: text, remainingMicroCny: text - maximum - 4_803_000,
            allocation: { totalMicroCny: 30_000_000, textMicroCny: text, videoMicroCny: text } }
            : { approvedMicroCny: increased, remainingMicroCny: increased - maximum - 2_402_000 }) });
        if (allocation && extra.length) expect(status).toMatchObject({ flashWeekendCst: "2026-12-13", textQueue: { waiting: 0 } });
        if (!allocation) expect(status).not.toHaveProperty("allocation");
      } finally {
        child.kill();
        await closed;
      }
    }
  }, 15_000);
});

const text = 15_000_000;
function allocationFixture(port = 12347, state: "idle" | "pending" | "frozen" = "idle") {
  const f = fixture("held", port);
  const increase = { sha256: f.args.sha256 };
  const previous = f.open(f.args);
  const paid = reserve(previous, "before split");
  if (state === "idle") previous.settle(paid, { kind: "llm", inputTokens: 500, outputTokens: 300_000, microCny: 2_401_000 });
  if (state === "frozen") previous.freeze(paid, fail);
  previous.close();
  const bytes = readFileSync(f.path);
  const decision = { schema: "workloom.allocate-task-budget/v1", task, hash: f.hash, journalSha256: digest(bytes),
    operatorUid: process.getuid!(), fromMicroCny: increased, totalMicroCny: 30_000_000, textMicroCny: text,
    videoMicroCny: 15_000_000, approvalSha256: f.decision.approvalSha256, at: now() };
  const save = (value: unknown) => {
    const raw = JSON.stringify(value), file = f.file + ".allocation";
    writeFileSync(file, raw, { mode: 0o600 });
    return { decisionPath: file, approvalPath: f.proof, sha256: digest(raw) };
  };
  const args = save(decision);
  const launch = (allocation?: Partial<typeof args>, old?: Partial<typeof args>, day?: string) =>
    BudgetJournal.open(f.path, port, task, scope, now, "workflow-v2", limit, true, undefined, day, old, allocation);
  return { f, bytes, decision, increase, args, pin: { sha256: args.sha256 }, launch, save };
}

describe("separately pinned allocation under one approved total", () => {
  it("applies only once after a prior increase, preserving its evidence and the retained maximum", () => {
    const { f, launch, args, bytes, pin, increase } = allocationFixture();
    const prior = launch(undefined, increase);
    expect(prior.status().approvedMicroCny).toBe(increased);
    expect(() => reserve(prior, "additional")).toThrow("BUDGET_CNY_EXCEEDED");
    prior.close();
    expect(() => launch(pin, increase)).toThrow("BUDGET_ALLOCATION");
    expect(() => launch(args, f.args)).toThrow("BUDGET_ALLOCATION");
    expect(() => launch(args)).toThrow("BUDGET_ALLOCATION");
    expect(readFileSync(f.path)).toEqual(bytes);
    const journal = launch(args, increase);
    const expected = { approvedMicroCny: text,
      retained: { hash: f.hash, maxMicroCny: maximum, usageVerified: false },
      increase: { fromMicroCny: limit, addMicroCny: 2_000_000, toMicroCny: increased },
      allocation: { fromMicroCny: increased, totalMicroCny: 30_000_000, textMicroCny: text, videoMicroCny: text, at: now() } };
    expect(journal.status()).toMatchObject(expected);
    const after = readFileSync(f.path);
    expect(after.subarray(0, bytes.length)).toEqual(bytes);
    expect(after.subarray(bytes.length).toString().trim().split("\n")).toHaveLength(1);
    expect(after.toString()).not.toContain("Isolated test evidence");
    expect(() => reserve(journal, "unknown")).toThrow("BUDGET_DUPLICATE_REQUEST");
    expect(() => journal.settle(f.hash, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 })).toThrow("BUDGET_COST_PERMANENTLY_HELD");
    const next = reserve(journal, "additional");
    expect(() => reserve(journal, "over")).toThrow("BUDGET_CNY_EXCEEDED");
    journal.settle(next, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 });
    journal.close();
    const saved = readFileSync(f.path);
    for (const invalid of [undefined, args, { sha256: digest("wrong") }, increase]) {
      expect(() => launch(invalid, increase)).toThrow("BUDGET_ALLOCATION");
    }
    expect(() => launch(pin, pin)).toThrow();
    const resumed = launch(pin, increase, "2026-12-13");
    expect(resumed.status()).toMatchObject({ ...expected, remainingMicroCny: text - maximum - 4_803_010 });
    expect(readFileSync(f.path)).toEqual(saved);
    const more = reserve(resumed, "weekend");
    resumed.freeze(more, fail);
    resumed.close();
    const frozen = launch(pin, increase);
    expect(frozen.status()).toMatchObject({ ...expected, frozen: fail, reserved: { calls: 2, microCny: maximum + maximum / 2 } });
    expect(() => reserve(frozen, "blocked")).toThrow("BUDGET_FROZEN");
    frozen.close();
  });

  it.each([{ hash: digest("other") }, { schema: "different" }, { task: "other" }, { journalSha256: digest("prefix") },
    { operatorUid: process.getuid!() + 1 }, { at: now() + 1 }, { at: now() - 1 }, { arbitrary: true },
    { totalMicroCny: 31_000_000 }, { fromMicroCny: limit }, { textMicroCny: text + 1 }, { videoMicroCny: text - 1 },
    { textMicroCny: text + 1, videoMicroCny: text - 1 }, { videoMicroCny: text + 1, textMicroCny: text - 1 },
  ])("rejects a pinned but invalid allocation %j without touching history", patch => {
    const { f, decision, launch, increase, save, bytes } = allocationFixture();
    expect(() => launch(save({ ...decision, ...patch }), increase)).toThrow("BUDGET_ALLOCATION");
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it.each(["pending", "frozen"] as const)("rejects a second %s reservation", state => {
    const { f, launch, args, bytes, increase } = allocationFixture(12347, state);
    expect(() => launch(args, increase)).toThrow("BUDGET_ALLOCATION");
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it("rejects replaced consent even with fresh matching files and enforces private decisions", () => {
    const { f, args, launch, decision, save, increase, bytes } = allocationFixture();
    for (const invalid of [{ ...args, sha256: undefined }, { ...args, decisionPath: undefined }, { ...args, approvalPath: undefined }]) {
      expect(() => launch(invalid, increase)).toThrow("BUDGET_ALLOCATION");
    }
    chmodSync(args.decisionPath, 0o644);
    expect(() => launch(args, increase)).toThrow("BUDGET_ALLOCATION");
    chmodSync(args.decisionPath, 0o600);
    symlinkSync(f.proof, f.proof + ".alias");
    expect(() => launch({ ...args, approvalPath: f.proof + ".alias" }, increase)).toThrow("BUDGET_ALLOCATION");
    writeFileSync(f.proof, "different");
    expect(() => launch(save({ ...decision, approvalSha256: digest("different") }), increase)).toThrow("BUDGET_ALLOCATION");
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it("refuses to allocate on a missing journal, different scope, profile, media mode, changed cap or old pin", () => {
    const { f, args, increase, bytes } = allocationFixture();
    const attempt = (port: number, profile: "workflow" | "workflow-v2", cap: number | null, only: boolean,
      path = f.path, prior = increase) =>
      BudgetJournal.open(path, port, task, scope, now, profile, cap, only, undefined, undefined, prior, args);
    const missing = f.path + ".missing";
    expect(() => attempt(12347, "workflow-v2", limit, true, missing)).toThrow("BUDGET_JOURNAL_UNAVAILABLE");
    expect(existsSync(missing)).toBe(false);
    expect(() => attempt(12348, "workflow-v2", limit, true)).toThrow("BUDGET_JOURNAL_SCOPE_MISMATCH");
    expect(() => attempt(12347, "workflow", limit, true)).toThrow("BUDGET_INCREASE_INVALID");
    expect(() => attempt(12347, "workflow-v2", limit, false)).toThrow("BUDGET_INCREASE_INVALID");
    for (const cap of [null, increased, text]) expect(() => attempt(12347, "workflow-v2", cap, true)).toThrow("BUDGET_INCREASE_INVALID");
    expect(() => attempt(12347, "workflow-v2", limit, true, f.path, { sha256: digest("wrong") })).toThrow("BUDGET_INCREASE");
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it("rejects prior event removal, duplicate, changed values or modified history on restart", () => {
    const { f, launch, args, pin, increase, bytes } = allocationFixture();
    launch(args, increase).close();
    const ledger = readFileSync(f.path, "utf8");
    const last = ledger.trim().split("\n").at(-1)!;
    for (const altered of [bytes.toString(), ledger + last + "\n", ledger.replace('"textMicroCny":15000000', '"textMicroCny":15000001'),
      ledger.replace('"inputTokens":500', '"inputTokens":501').replace('"microCny":2401000', '"microCny":2401002')]) {
      writeFileSync(f.path, altered);
      expect(() => launch(pin, increase)).toThrow("BUDGET_ALLOCATION");
    }
  });
});
