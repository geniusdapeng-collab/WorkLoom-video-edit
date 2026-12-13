import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { BudgetJournal, type IncreaseOptions } from "./lib/provider-budget-journal.js";
import {
  ARK_VIDEO_PATH, DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, digest, normalizeBudgetScope, type Claim,
} from "./lib/provider-budget-policy.js";

const task = "rebalance-fixture";
const scope = normalizeBudgetScope({ video: { seconds: 30, ratio: "16:9", resolution: "480p" } }, true);
const original = 11_000_000, prior = 15_000_000, total = 30_000_000, videoCap = 9_000_000;
const hold = 4_456_448, paid = 2_402_000, spent = hold + 3 * paid, remaining = prior - spent;
const exact = spent + hold;
const reason = "BUDGET_UPSTREAM_TRANSPORT_UNKNOWN";
const now = () => Date.parse("2026-12-13T12:00:00+08:00");
const token = randomBytes(24).toString("hex");
const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
const claim: Claim = { kind: "llm", inputTokens: 1000, maxOutputTokens: 393_216, microCny: 3_147_728 };
const receipt = { kind: "llm", inputTokens: 1000, outputTokens: 300_000, microCny: paid } as const;
const evidence = "仅用于隔离测试，不构成真实批准。\n";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reserve(journal: BudgetJournal, value: string) {
  const wire = digest(value), hash = digest(DEEPSEEK_CHAT_PATH + "\n" + wire);
  journal.reserve(hash, wire, claim);
  return hash;
}

function fixture(port = 12347, state: "idle" | "pending" | "frozen" = "idle") {
  const root = mkdtempSync(join(tmpdir(), "edit-rebalance-"));
  roots.push(root);
  const path = join(root, "journal"), approvalPath = join(root, "approval"), keep = join(root, "keep");
  writeFileSync(approvalPath, evidence, { mode: 0o600 });
  const save = (value: unknown, name = "rebalance") => {
    const raw = JSON.stringify(value), decisionPath = join(root, name);
    writeFileSync(decisionPath, raw, { mode: 0o600 });
    return { decisionPath, approvalPath, sha256: digest(raw) };
  };
  const first = BudgetJournal.open(path, port, task, scope, now, "workflow-v2", original, true);
  const hash = reserve(first, "unknown");
  first.freeze(hash, reason);
  first.close();
  const prefix = () => digest(readFileSync(path));
  writeFileSync(keep, JSON.stringify({ schema: "workloom.retain-unknown-llm-cost/v1", task, hash,
    journalSha256: prefix(), maxMicroCny: hold, decisionSha256: digest("isolated retention evidence") }), { mode: 0o600 });
  const retained = BudgetJournal.open(path, port, task, scope, now, "workflow-v2", original, true, keep);
  retained.settle(reserve(retained, "one"), receipt);
  retained.close();
  const common = { task, hash, operatorUid: process.getuid!(), approvalSha256: digest(evidence), at: now() };
  const inc = save({ schema: "workloom.increase-text-budget/v1", ...common, journalSha256: prefix(),
    fromMicroCny: original, addMicroCny: 2_000_000, toMicroCny: 13_000_000 }, "increase");
  const increase = { sha256: inc.sha256 };
  const increased = BudgetJournal.open(path, port, task, scope, now, "workflow-v2", original, true, undefined, undefined, inc);
  increased.settle(reserve(increased, "two"), receipt);
  increased.close();
  const preAllocation = readFileSync(path);
  const alloc = save({ schema: "workloom.allocate-task-budget/v1", ...common, journalSha256: prefix(),
    fromMicroCny: 13_000_000, totalMicroCny: total, textMicroCny: prior, videoMicroCny: prior }, "allocation");
  const allocation = { sha256: alloc.sha256 };
  const allocated = BudgetJournal.open(path, port, task, scope, now, "workflow-v2", original, true,
    undefined, undefined, increase, alloc);
  const third = reserve(allocated, "three");
  if (state === "idle") allocated.settle(third, receipt);
  if (state === "frozen") allocated.freeze(third, reason);
  const before = readFileSync(path);
  const decision = { schema: "workloom.rebalance-task-budget/v1", ...common, journalSha256: digest(before),
    allocationSha256: alloc.sha256, fromMicroCny: prior, remainingMicroCny: allocated.status().remainingMicroCny,
    totalMicroCny: total, textMicroCny: exact, videoMicroCny: total - exact, videoCapMicroCny: videoCap };
  allocated.close();
  const args = save(decision);
  const open = (rebalance?: IncreaseOptions, day?: string) => BudgetJournal.open(path, port, task, scope, now,
    "workflow-v2", original, true, undefined, day, increase, allocation, rebalance);
  return { path, approvalPath, hash, keep, before, decision, args, pin: { sha256: args.sha256 },
    inc, increase, alloc, allocation, preAllocation, save, open };
}

describe("one pre-authorized text/video rebalance within the pinned allocation", () => {
  it("does not transfer automatically and appends a single auditable event for future reservations only", () => {
    const f = fixture();
    const old = f.open();
    expect(old.status()).not.toHaveProperty("rebalance");
    expect(old.status().remainingMicroCny).toBe(remaining);
    expect(() => reserve(old, "new")).toThrow("BUDGET_CNY_EXCEEDED");
    old.close();
    expect(() => f.open(f.pin)).toThrow("BUDGET_REBALANCE");
    expect(readFileSync(f.path)).toEqual(f.before);
    const journal = f.open(f.args);
    const after = readFileSync(f.path);
    expect(after.subarray(0, f.before.length)).toEqual(f.before);
    expect(after.subarray(f.before.length).toString()).toBe(JSON.stringify({ type: "rebalance-task-budget", ...f.decision }) + "\n");
    expect(after.toString()).not.toContain(evidence.trim());
    expect(journal.status()).toMatchObject({ approvedMicroCny: exact, remainingMicroCny: hold, held: true,
      live: true, frozen: null, textOnly: true, increase: { toMicroCny: 13_000_000 },
      retained: { hash: f.hash, maxMicroCny: hold, usageVerified: false },
      reserved: { calls: 1, microCny: hold }, consumed: { microCny: 3 * paid },
      allocation: { textMicroCny: prior, videoMicroCny: prior, totalMicroCny: total },
      rebalance: { fromMicroCny: prior, remainingMicroCny: remaining, totalMicroCny: total,
        textMicroCny: exact, videoMicroCny: total - exact, videoCapMicroCny: videoCap, at: now() } });
    expect(() => journal.settle(f.hash, receipt)).toThrow("BUDGET_COST_PERMANENTLY_HELD");
    expect(() => reserve(journal, "unknown")).toThrow("BUDGET_DUPLICATE_REQUEST");
    const next = reserve(journal, "new");
    expect(journal.status().remainingMicroCny).toBe(0);
    expect(() => reserve(journal, "over")).toThrow("BUDGET_CNY_EXCEEDED");
    journal.settle(next, receipt);
    journal.close();
    const replay = f.open(f.pin);
    expect(replay.status()).toMatchObject({ approvedMicroCny: exact, remainingMicroCny: hold - paid,
      retained: { hash: f.hash, usageVerified: false }, consumed: { microCny: paid * 4 } });
    expect(() => reserve(replay, "new")).toThrow("BUDGET_DUPLICATE_REQUEST");
    replay.close();
  });

  it.each([prior + 1, exact - 1, 18_765_432, total - videoCap - 1])("supports arbitrary approved text limits %i", text => {
    const f = fixture();
    const signed = f.save({ ...f.decision, textMicroCny: text, videoMicroCny: total - text });
    const journal = f.open(signed);
    expect(journal.status()).toMatchObject({ approvedMicroCny: text, remainingMicroCny: text - spent });
    if (text < exact) expect(() => reserve(journal, "short")).toThrow("BUDGET_CNY_EXCEEDED");
    journal.close();
    f.open({ sha256: signed.sha256 }).close();
  });

  it.each([
    { schema: "other" }, { task: "other" }, { hash: digest("other") }, { journalSha256: digest("different") },
    { allocationSha256: digest("wrong allocation") }, { allocationSha256: undefined }, { approvalSha256: digest("other") },
    { operatorUid: process.getuid!() + 1 }, { at: now() - 1 }, { at: now() + 1 }, { extra: "not allowed" },
    { fromMicroCny: prior - 1 }, { remainingMicroCny: remaining - 1 }, { remainingMicroCny: remaining + hold },
    { remainingMicroCny: -1 }, { totalMicroCny: total + 1, textMicroCny: exact + 1 }, { totalMicroCny: total - 1, textMicroCny: exact - 1 },
    { videoCapMicroCny: videoCap + 1 }, { videoCapMicroCny: videoCap - 1 }, { videoMicroCny: total - exact - 1 },
    { videoMicroCny: videoCap, textMicroCny: total - videoCap }, { videoMicroCny: videoCap - 1, textMicroCny: total - videoCap + 1 },
    { textMicroCny: prior, videoMicroCny: prior }, { textMicroCny: prior - 1, videoMicroCny: prior + 1 },
    { textMicroCny: exact + 0.5, videoMicroCny: total - exact - 0.5 }, { textMicroCny: String(exact) },
    { textMicroCny: Number.MAX_SAFE_INTEGER + 1 }, { videoMicroCny: 0 }, { videoMicroCny: null },
  ])("rejects a signed but inconsistent decision %j before modifying any bytes", patch => {
    const f = fixture();
    expect(() => f.open(f.save({ ...f.decision, ...patch }))).toThrow("BUDGET_REBALANCE");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it.each(["pending", "frozen"] as const)("does not clear another %s reservation even with its current balance", state => {
    const f = fixture(12347, state);
    expect(() => f.open(f.args)).toThrow("BUDGET_REBALANCE");
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it("requires private, bounded, canonical, unrelated decision and original evidence files", () => {
    const f = fixture();
    for (const patch of [{ decisionPath: undefined }, { approvalPath: undefined }, { sha256: undefined },
      { sha256: digest("wrong pin") }, { sha256: f.increase.sha256 }, { sha256: f.allocation.sha256 }, { sha256: "" }]) {
      expect(() => f.open({ ...f.args, ...patch })).toThrow("BUDGET_REBALANCE");
    }
    for (const key of ["decisionPath", "approvalPath"] as const) {
      const file = f.args[key];
      symlinkSync(file, file + ".link");
      expect(() => f.open({ ...f.args, [key]: file + ".link" })).toThrow("BUDGET_REBALANCE");
      chmodSync(file, 0o644);
      expect(() => f.open(f.args)).toThrow("BUDGET_REBALANCE");
      chmodSync(file, 0o600);
      linkSync(file, file + ".hard");
      expect(() => f.open(f.args)).toThrow("BUDGET_REBALANCE");
      rmSync(file + ".hard");
    }
    const raw = JSON.stringify(f.decision);
    for (const bad of [raw + "\n", "{", "", "x".repeat(4097), '{"task":"ignored",' + raw.slice(1)]) {
      writeFileSync(f.args.decisionPath, bad);
      expect(() => f.open({ ...f.args, sha256: digest(bad) })).toThrow("BUDGET_REBALANCE");
    }
    for (const bad of ["", "  ", "a".repeat(65537), Buffer.from([0xff]), "different approval"]) {
      writeFileSync(f.approvalPath, bad);
      expect(() => f.open(f.save({ ...f.decision, approvalSha256: digest(bad) }))).toThrow("BUDGET_REBALANCE");
    }
    expect(readFileSync(f.path)).toEqual(f.before);
  });

  it("requires the exact original context and both prior pins, never creating or combining changes", () => {
    const f = fixture(), missing = f.path + ".missing";
    const launch = (patch: { inc?: IncreaseOptions; alloc?: IncreaseOptions; retain?: string; only?: boolean;
      profile?: "case" | "workflow"; limit?: number; port?: number; path?: string; name?: string; differentScope?: boolean }) =>
      BudgetJournal.open(patch.path ?? f.path, patch.port ?? 12347, patch.name ?? task,
        patch.differentScope ? { ...scope, video: { ...scope.video, seconds: 20 } } : scope, now, patch.profile ?? "workflow-v2",
        patch.limit ?? original, patch.only ?? true, patch.retain, undefined, patch.inc, patch.alloc, f.args);
    for (const patch of [{ inc: undefined }, { alloc: undefined }, { inc: f.inc }, { alloc: f.alloc }, { retain: f.keep },
      { only: false }, { profile: "case" as const }, { profile: "workflow" as const }, { limit: prior },
      { port: 12348 }, { name: "other" }, { differentScope: true }, { path: missing },
      { inc: { sha256: digest("wrong") } }, { alloc: { sha256: digest("wrong") } }]) {
      expect(() => launch({ inc: f.increase, alloc: f.allocation, ...patch })).toThrow();
    }
    expect(existsSync(missing)).toBe(false);
    expect(readFileSync(f.path)).toEqual(f.before);
    writeFileSync(f.path, f.preAllocation);
    expect(() => f.open(f.args)).toThrow("BUDGET_ALLOCATION");
    expect(readFileSync(f.path)).toEqual(f.preAllocation);
  });

  it("rejects stale decisions, missing pins, deletion, repetition, changed history and event substitution", () => {
    const f = fixture();
    const changed = f.before.toString().replaceAll('"inputTokens":1000,"outputTokens":300000,"microCny":2402000',
      '"inputTokens":1001,"outputTokens":300000,"microCny":2402002');
    expect(changed).not.toBe(f.before.toString());
    const alteredSuffix = f.before.toString().replace(/"at":(\d+)\}\n$/, (_, n) => '"at":' + (Number(n) - 1) + '}\n');
    expect(alteredSuffix).not.toBe(f.before.toString());
    writeFileSync(f.path, alteredSuffix);
    expect(() => f.open(f.args)).toThrow("BUDGET_REBALANCE");
    writeFileSync(f.path, f.before);
    f.open(f.args).close();
    const full = readFileSync(f.path, "utf8"), row = full.slice(f.before.length);
    for (const invalid of [undefined, f.args, { sha256: digest("wrong") }]) {
      expect(() => f.open(invalid)).toThrow("BUDGET_REBALANCE");
    }
    expect(readFileSync(f.path, "utf8")).toBe(full);
    for (const altered of [f.before.toString(), full + row, changed + row, alteredSuffix + row,
      f.before.toString() + row.replace('"type":', '"type":"ignored","type":'),
      f.before.toString() + JSON.stringify({ type: "rebalance-task-budget", ...f.decision,
        textMicroCny: exact + 1, videoMicroCny: total - exact - 1 }) + "\n"]) {
      writeFileSync(f.path, altered);
      expect(() => f.open(f.pin)).toThrow();
    }
  });

  it("preserves weekend accounting and later freezes on replay", () => {
    const f = fixture();
    const weekend = f.open(f.args, "2026-12-13");
    const a = reserve(weekend, "weekend");
    weekend.settle(a, { ...receipt, microCny: paid / 2 });
    const b = reserve(weekend, "unverified");
    weekend.freeze(b, reason);
    weekend.close();
    const replay = f.open(f.pin);
    expect(replay.status()).toMatchObject({ live: false, frozen: reason, approvedMicroCny: exact,
      remainingMicroCny: hold / 2 - paid / 2, reserved: { calls: 2, microCny: hold + hold / 2 } });
    expect(() => reserve(replay, "more")).toThrow("BUDGET_FROZEN");
    replay.close();
  });

  it("charges simultaneous loopback requests against the updated cap without opening media or another gateway", async () => {
    const seed = fixture();
    const opts = { task, scope, clientToken: token, deepSeekApiKey: "test-only", approvedMicroCny: original,
      profile: "workflow-v2", now };
    const probe = await startProviderBudgetGateway({ ...opts, port: 0, journalPath: seed.path + ".port" });
    await probe.close();
    const f = fixture(probe.port);
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const send = vi.fn<typeof fetch>().mockImplementation(async () => {
      await blocked;
      return Response.json({ model: DEEPSEEK_MODEL, choices: [{}], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    const launch = () => startProviderBudgetGateway({ ...opts, port: probe.port, journalPath: f.path,
      fetchImpl: send, increase: f.increase, allocation: f.allocation, rebalance: f.args });
    const server = await launch();
    const post = (content: string, path = DEEPSEEK_CHAT_PATH) => fetch(server.baseUrl + path, { method: "POST", headers,
      body: JSON.stringify({ model: DEEPSEEK_MODEL, messages: [{ role: "user", content }], max_tokens: 393_216 }) });
    try {
      await expect(launch()).rejects.toMatchObject({ code: "EADDRINUSE" });
      expect((await fetch(server.baseUrl + "/budget/status")).status).toBe(401);
      expect((await post("media", ARK_VIDEO_PATH)).status).toBe(403);
      const pending = post("first");
      try {
        await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
        expect((await post("concurrent")).status).toBe(429);
        expect((await post("first")).status).toBe(409);
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        finish();
        await pending;
      }
      expect((await pending).status).toBe(200);
      expect((await post("still short")).status).toBe(429);
      const status = await (await fetch(server.baseUrl + "/budget/status", { headers })).json();
      expect(status).toMatchObject({ approvedMicroCny: exact, remainingMicroCny: hold - 10,
        phaseRelays: { image: { configured: false }, video: { configured: false } } });
      expect(JSON.stringify(status)).not.toContain(f.args.sha256);
    } finally {
      finish();
      await server.close();
    }
  });

  it("requires explicit CLI evidence once and all three external pins on recovery", async () => {
    const seed = fixture();
    const probe = await startProviderBudgetGateway({ task, scope, clientToken: token, deepSeekApiKey: "test-only",
      profile: "workflow-v2", port: 0, journalPath: seed.path + ".port" });
    await probe.close();
    const f = fixture(probe.port);
    const scopePath = f.path + ".scope";
    writeFileSync(scopePath, JSON.stringify(scope));
    const args = ["--import", "tsx", "--import", "data:text/javascript,Date.now=()=>" + now(),
      "scripts/tools/provider-budget-gateway.mts", "--port", String(probe.port), "--journal", f.path,
      "--scope", scopePath, "--profile", "workflow-v2", "--task", task];
    const files = ["--rebalance-task-budget", f.args.decisionPath, "--rebalance-approval", f.approvalPath];
    const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, WORKLOOM_BUDGET_GATEWAY_TOKEN: token,
      WORKLOOM_BUDGET_DEEPSEEK_API_KEY: "test-only", WORKLOOM_BUDGET_APPROVED_MICRO_CNY: String(original),
      WORKLOOM_BUDGET_INCREASE_SHA256: f.increase.sha256, WORKLOOM_BUDGET_ALLOCATION_SHA256: f.allocation.sha256 };
    const pinned = { ...env, WORKLOOM_BUDGET_REBALANCE_SHA256: f.pin.sha256 };
    for (const argv of [[...args, ...files], [...args.slice(0, -2), ...files], [...args, ...files, ...files]]) {
      const invalid = spawnSync(process.execPath, argv, { env, timeout: 4000 });
      expect(invalid.status).toBe(1);
      expect(String(invalid.stderr)).toContain(argv.length === args.length + files.length
        ? "BUDGET_REBALANCE_INVALID" : "BUDGET_GATEWAY_ARGUMENTS_INVALID");
      expect(readFileSync(f.path)).toEqual(f.before);
    }
    for (const extra of [[...files, "--flash-weekend-cst", "2026-12-13", "--serialize-text", "1"], []]) {
      const child = spawn(process.execPath, [...args, ...extra], { env: pinned, timeout: 5000 });
      const closed = once(child, "close");
      try {
        expect(String((await Promise.race([once(child.stdout, "data"), closed]))[0])).toContain('"ready":true');
        const status = await (await fetch(probe.baseUrl + "/budget/status", { headers })).json();
        expect(status).toMatchObject({ live: true, textOnly: true, approvedMicroCny: exact, remainingMicroCny: hold,
          allocation: { textMicroCny: prior }, retained: { usageVerified: false }, rebalance: { videoCapMicroCny: videoCap } });
        if (extra.length) expect(status).toMatchObject({ flashWeekendCst: "2026-12-13", textQueue: { waiting: 0 } });
      } finally {
        child.kill();
        await closed;
      }
    }
    const invalid = spawnSync(process.execPath, args, { env, timeout: 4000 });
    expect(invalid.status).toBe(1);
    expect(String(invalid.stderr)).toContain("BUDGET_REBALANCE_MISMATCH");
  }, 20_000);
});

describe("explicit last native text reservation with an immutable overall cap", () => {
  function finalFixture(port = 12347) {
    const f = fixture(port);
    const j = f.open(f.args);
    j.settle(reserve(j, "four"), receipt);
    j.close();
    const before = readFileSync(f.path);
    const balance = hold - paid;
    const text = exact + hold / 2 - balance;
    const decision = { ...f.decision, schema: "workloom.final-text-window/v1", rebalanceSha256: f.pin.sha256,
      journalSha256: digest(before), fromMicroCny: exact, remainingMicroCny: balance,
      textMicroCny: text, videoMicroCny: total - text };
    const opts = f.save(decision, "last");
    const open = (last?: IncreaseOptions, day: string | undefined = "2026-12-13", priorPin = f.pin) =>
      BudgetJournal.open(f.path, port, task, scope, now, "workflow-v2", original, true, undefined,
        day, f.increase, f.allocation, priorPin, last);
    return { f, opts, open, before, decision, text };
  }

  it("preserves the prefix, permits one full native reservation and closes on settlement and replay", () => {
    const { f, opts, open, before, text } = finalFixture();
    const old = open();
    expect(() => reserve(old, "short")).toThrow("BUDGET_CNY_EXCEEDED");
    old.close();
    const journal = open(opts);
    expect(readFileSync(f.path).subarray(0, before.length)).toEqual(before);
    expect(journal.status()).toMatchObject({ approvedMicroCny: text, remainingMicroCny: hold / 2,
      rebalance: { textMicroCny: exact }, finalWindow: { used: false, videoMicroCny: total - text },
      reserved: { calls: 1, microCny: hold } });
    const last = reserve(journal, "fifth");
    expect(() => reserve(journal, "another")).toThrow("BUDGET_FINAL_WINDOW_USED");
    journal.settle(last, { ...receipt, microCny: paid / 2 });
    journal.close();
    expect(() => open()).toThrow("BUDGET_FINAL_WINDOW");
    expect(() => open(opts)).toThrow("BUDGET_FINAL_WINDOW");
    const replay = open({ sha256: opts.sha256 });
    expect(replay.status()).toMatchObject({ finalWindow: { used: true }, retained: { usageVerified: false } });
    expect(() => reserve(replay, "once more")).toThrow("BUDGET_FINAL_WINDOW_USED");
    replay.close();
  });

  it.each([{ rebalanceSha256: digest("x") }, { journalSha256: digest("x") }, { approvalSha256: digest("x") },
    { hash: digest("x") }, { totalMicroCny: total + 1 }, { videoCapMicroCny: videoCap - 1 }, { task: "foreign" },
    { remainingMicroCny: hold - paid - 1 }, { allocationSha256: digest("x") }, { extra: true },
    { at: now() - 1 }, { at: now() + 1 }, { fromMicroCny: exact - 1 }, { operatorUid: process.getuid!() + 1 },
    { textMicroCny: exact + 1, videoMicroCny: total - exact - 1 },
    { textMicroCny: total - videoCap, videoMicroCny: videoCap },
  ])("rejects mismatched final decision %j", patch => {
    const { f, open, before, decision } = finalFixture();
    expect(() => open(f.save({ ...decision, ...patch }, "last"))).toThrow("BUDGET_FINAL_WINDOW");
    expect(readFileSync(f.path)).toEqual(before);
  });

  it("fails closed on an interrupted final reservation and rejects other rates or missing proof", () => {
    const { f, open, before, opts } = finalFixture();
    for (const bad of [{ sha256: opts.sha256 }, { ...opts, approvalPath: undefined }, { ...opts, sha256: digest("wrong") }]) {
      expect(() => open(bad)).toThrow("BUDGET_FINAL_WINDOW");
    }
    expect(() => open(opts, "2026-12-13", f.args)).toThrow("BUDGET_FINAL_WINDOW");
    expect(() => BudgetJournal.open(f.path, 12347, task, scope, now, "workflow-v2", original, true, undefined,
      undefined, f.increase, f.allocation, f.pin, opts)).toThrow("BUDGET_FINAL_WINDOW");
    expect(readFileSync(f.path)).toEqual(before);
    const j = open(opts);
    reserve(j, "disconnect");
    j.close();
    const restored = open({ sha256: opts.sha256 });
    expect(restored.frozen).toBe("BUDGET_INTERRUPTED_WITHOUT_RECEIPT");
    expect(restored.status().reserved).toMatchObject({ calls: 2, microCny: hold * 1.5 });
    restored.close();
  });

  it("pins the final decision across CLI restarts and leaves the media route closed", async () => {
    const seed = fixture();
    const probe = await startProviderBudgetGateway({ task, scope, clientToken: token, deepSeekApiKey: "test-only",
      profile: "workflow-v2", port: 0, journalPath: seed.path + ".port" });
    await probe.close();
    const { f, opts, text } = finalFixture(probe.port);
    const path = f.path + ".scope";
    writeFileSync(path, JSON.stringify(scope));
    const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, WORKLOOM_BUDGET_GATEWAY_TOKEN: token,
      WORKLOOM_BUDGET_DEEPSEEK_API_KEY: "test-only", WORKLOOM_BUDGET_APPROVED_MICRO_CNY: String(original),
      WORKLOOM_BUDGET_INCREASE_SHA256: f.increase.sha256, WORKLOOM_BUDGET_ALLOCATION_SHA256: f.allocation.sha256,
      WORKLOOM_BUDGET_REBALANCE_SHA256: f.pin.sha256, WORKLOOM_BUDGET_FINAL_WINDOW_SHA256: opts.sha256 };
    for (const extra of [["--final-text-window", opts.decisionPath, "--final-window-approval", opts.approvalPath], []]) {
      const child = spawn(process.execPath, ["--import", "tsx", "--import", "data:text/javascript,Date.now=()=>" + now(),
        "scripts/tools/provider-budget-gateway.mts", "--port", String(probe.port), "--journal", f.path,
        "--scope", path, "--profile", "workflow-v2", "--task", task, "--serialize-text", "1",
        "--flash-weekend-cst", "2026-12-13", ...extra], { env, timeout: 5000 });
      const closed = once(child, "close");
      try {
        expect(String((await Promise.race([once(child.stdout, "data"), closed]))[0])).toContain('"ready":true');
        const status = await (await fetch(probe.baseUrl + "/budget/status", { headers })).json();
        expect(status).toMatchObject({ approvedMicroCny: text, finalWindow: { used: false },
          retained: { usageVerified: false }, remainingMicroCny: hold / 2, textQueue: { active: false, waiting: 0 } });
        expect((await fetch(probe.baseUrl + ARK_VIDEO_PATH, { method: "POST", headers, body: "{}" })).status).toBe(403);
      } finally {
        child.kill();
        await closed;
      }
    }
  }, 15_000);
  function expiredFixture() {
    const { f, open, opts, decision, text } = finalFixture();
    const j = open(opts);
    const last = reserve(j, "last");
    j.settle(last, { ...receipt, microCny: paid / 2 });
    j.close();
    const consentPath = f.path + ".human";
    const consent = "offline new instruction";
    writeFileSync(consentPath, consent, { mode: 0o600 });
    const before = readFileSync(f.path);
    const shots = [1, 2].map(i => ({ shotId: "shot" + i, payloadHash: digest("payload" + i),
      bodyJsonSha256: digest("body" + i), expiredAt: now(), approvalId: "apr-" + String(i).repeat(20) }));
    const change = { ...decision, schema: "workloom.expired-prompt-review/v1", finalSha256: opts.sha256,
      consentSha256: digest(consent), projectId: "test", sourceStageRunId: "stage", sourceOutputSha256: digest("source"),
      shots, journalSha256: digest(before), fromMicroCny: text, remainingMicroCny: hold / 2 - paid / 2,
      textMicroCny: 19_000_000, videoMicroCny: total - 19_000_000 };
    const pin = { sha256: opts.sha256 };
    const authorize = (patch: object = {}) => ({ ...f.save({ ...change, ...patch }, "renew"), consentPath });
    const start = (options?: IncreaseOptions & { consentPath?: string }, correction?: IncreaseOptions & { failurePath?: string }) =>
      BudgetJournal.open(f.path, 12347, task, scope, now, "workflow-v2", original, true, undefined, "2026-12-13",
        f.increase, f.allocation, f.pin, pin, options, correction);
    function packet(i: number, patch: object = {}) {
      const target = shots[i-1]!;
      const view = { shotId: target.shotId, script: { shot_id: target.shotId, project_id: "test" },
        compiledRequest: { provider: "happywan", providerModel: "happywan", bodyJson: "body" + i, payloadHash: target.payloadHash },
        wireRequest: { bodyJsonSha256: target.bodyJsonSha256, payloadHash: target.payloadHash },
        sourceStageRunId: "stage", sourceOutputSha256: change.sourceOutputSha256, ...patch };
      return { messages: [{ role: "user", content: ["", [
        "你是视频监制。项目 test，环节 prompt，证据批次 1/1。", "source-current: passed ok", "request-complete: passed ok",
        JSON.stringify({ qualificationId: "PQ-test", shotId: target.shotId, sourceStageRunId: "stage",
          payloadHash: target.payloadHash, requestHash: digest("new" + i) }),
        '只输出 JSON: {"approved":true|false,"score":0-100}',
      ].join("\n"),
        "以下是产物正文（完整）：review.json\n" + JSON.stringify(view)].map(text => ({ type: "text", text })) }] };
    }
    function submit(journal: BudgetJournal, request: object, endpoint = DEEPSEEK_CHAT_PATH) {
      const wire = digest(JSON.stringify(request)), key = digest(endpoint + "\n" + wire);
      journal.reserve(key, wire, claim, request);
      return key;
    }
    return { f, before, change, authorize, start, packet, submit, consentPath };
  }

  function correctedFixture() {
    const { f, authorize, change, start, packet, submit, consentPath } = expiredFixture();
    const op = authorize({ textMicroCny: 20_900_000, videoMicroCny: 9_100_000 });
    const journal = start(op);
    const reservation = submit(journal, packet(1));
    journal.settle(reservation, { ...receipt, microCny: paid / 2 });
    journal.settle(submit(journal, packet(2)), { ...receipt, microCny: paid / 2 });
    journal.close();
    const prefix = readFileSync(f.path);
    const failurePath = f.path + ".rejected";
    const prompt = "locked camera";
    const failed = { mode: "service-production", modelId: "happywan", projectId: "test", sourceStageRunId: "stage",
      status: "unverified", shots: [{ shotId: "shot1", promptSha256: digest(prompt), status: "unverified",
        sourceStageRunId: "stage", error: "SERVICE_REJECTED: PRODUCTION_REVIEW_REJECTED: cameraFixed=false" }] };
    writeFileSync(failurePath, JSON.stringify(failed), { mode: 0o600 });
    const correction = { schema: "workloom.camera-review-evidence/v1", task, at: now(), operatorUid: process.getuid!(),
      projectId: "test", sourceStageRunId: "stage", shotId: "shot1", payloadHash: change.shots[0]!.payloadHash,
      journalSha256: digest(prefix), reviewSha256: op.sha256, approvalSha256: digest(readFileSync(consentPath)),
      failureSha256: digest(JSON.stringify(failed)), promptSha256: digest(prompt), verificationSha256: digest("description"),
      qualificationId: "PQ-01234567", hash: reservation };
    const decide = (patch: object = {}) => ({ ...f.save({ ...correction, ...patch }, "camera"), approvalPath: consentPath, failurePath });
    const reopen = (change?: IncreaseOptions & { failurePath?: string }) => start({ sha256: op.sha256 }, change);
    const body = (extra: object = {}) => packet(1, { params: { cameraFixed: false },
      cameraControl: { wireParameter: null, mode: "prompt-only", verification: "description" },
      script: { shot_id: "shot1", project_id: "test", md: prompt }, ...extra });
    return { f, failed, failurePath, decide, reopen, body, packet, submit, prefix };
  }

  it("admits exactly one new camera evidence view while preserving the original money and spent slots", () => {
    const { f, decide, reopen, body, packet, submit, prefix } = correctedFixture();
    const options = decide();
    const j = reopen(options);
    expect(j.status()).toMatchObject({ approvedMicroCny: 20_900_000, expiredReview: { admitted: 2, total: 2 },
      cameraEvidence: { used: false, shotId: "shot1" }, reserved: { microCny: hold, calls: 1 } });
    for (const bad of [packet(1), packet(2), body({ cameraControl: null }), body({ params: { cameraFixed: true } }),
      body({ script: { shot_id: "shot1", project_id: "test", md: "changed" } }), body({ compiledRequest: null })]) {
      expect(() => submit(j, bad)).toThrow("BUDGET_REVIEW_SCOPE");
    }
    const key = submit(j, body());
    expect(() => submit(j, body())).toThrow("BUDGET_REVIEW_EXHAUSTED");
    j.settle(key, { ...receipt, microCny: paid / 2 });
    j.close();
    expect(() => reopen()).toThrow("BUDGET_CORRECTION");
    expect(() => reopen(options)).toThrow("BUDGET_CORRECTION");
    const replay = reopen({ sha256: options.sha256 });
    expect(replay.status().cameraEvidence?.used).toBe(true);
    expect(() => submit(replay, body())).toThrow("BUDGET_REVIEW_EXHAUSTED");
    replay.close();
    expect(readFileSync(f.path).subarray(0, prefix.length)).toEqual(prefix);
  });

  it("requires a real rejection record without an existing job and refuses an unbound decision", () => {
    const { f, decide, reopen, failed, failurePath, prefix } = correctedFixture();
    for (const patch of [{ at: now() + 1 }, { shotId: "shot2" }, { projectId: "elsewhere" },
      { hash: digest("other") }, { reviewSha256: digest("other") }, { payloadHash: digest("other") },
      { task: "other" }, { journalSha256: digest("other") }, { totalMicroCny: total + 1 }]) {
      expect(() => reopen(decide(patch))).toThrow("BUDGET_CORRECTION");
    }
    for (const patch of [{ jobId: "existing" }, { error: "timeout" }, { approvalId: "pending" }, { status: "done" }]) {
      const raw = JSON.stringify({ ...failed, shots: [{ ...failed.shots[0], ...patch }] });
      writeFileSync(failurePath, raw);
      expect(() => reopen(decide({ failureSha256: digest(raw) }))).toThrow("BUDGET_CORRECTION");
    }
    expect(readFileSync(f.path)).toEqual(prefix);
  });

  it("keeps an interrupted correction frozen on restart", () => {
    const { decide, reopen, submit, body } = correctedFixture();
    const opts = decide();
    const j = reopen(opts);
    submit(j, body());
    j.close();
    const replay = reopen({ sha256: opts.sha256 });
    expect(replay.frozen).toBe("BUDGET_INTERRUPTED_WITHOUT_RECEIPT");
    replay.close();
  });

  it("requires a distinct instruction and never restores general writing or a prior slot", () => {
    const { start, authorize, packet, submit, f } = expiredFixture();
    const noChange = start();
    expect(() => submit(noChange, packet(1))).toThrow("BUDGET_FINAL_WINDOW_USED");
    noChange.close();
    const op = authorize();
    const j = start(op);
    expect(j.status()).toMatchObject({ finalWindow: { used: true }, expiredReview: { admitted: 0, total: 2 } });
    expect(() => submit(j, packet(2))).toThrow("BUDGET_REVIEW_SCOPE");
    const first = submit(j, packet(1));
    expect(() => submit(j, packet(2))).toThrow("BUDGET_REVIEW_SCOPE");
    j.settle(first, { ...receipt, microCny: paid / 2 });
    j.close();
    expect(() => start()).toThrow("BUDGET_REVIEW");
    expect(() => start(op)).toThrow("BUDGET_REVIEW");
    const replay = start({ sha256: op.sha256 });
    expect(() => submit(replay, packet(1))).toThrow("BUDGET_REVIEW_SCOPE");
    const second = submit(replay, packet(2));
    replay.settle(second, { ...receipt, microCny: paid / 2 });
    expect(() => submit(replay, packet(2))).toThrow("BUDGET_REVIEW_EXHAUSTED");
    expect(() => replay.settle(f.hash, receipt)).toThrow("BUDGET_COST_PERMANENTLY_HELD");
    replay.close();
    const closed = start({ sha256: op.sha256 });
    expect(closed.status().expiredReview?.admitted).toBe(2);
    closed.close();
  });

  it.each([{ task: "wrong" }, { consentSha256: digest("fake") }, { journalSha256: digest("fake") },
    { finalSha256: digest("fake") }, { totalMicroCny: total + 1 }, { videoMicroCny: 0 }, { remainingMicroCny: 0 },
    { shots: [] }, { extra: true }, { textMicroCny: total - videoCap, videoMicroCny: videoCap },
    { at: now() - 1 }, { at: now() + 1 }, { projectId: "" }, { sourceOutputSha256: "" }
  ])("denies invalid renewal %j without writing", patch => {
    const { start, authorize, f, before } = expiredFixture();
    expect(() => start(authorize(patch))).toThrow("BUDGET_REVIEW");
    expect(readFileSync(f.path)).toEqual(before);
  });

  it("denies changed materials, invalid evidence, another endpoint, live tickets, and duplicate ids", () => {
    const { start, authorize, change, submit, packet, before, f } = expiredFixture();
    const [first, second] = change.shots;
    for (const a of [{ ...first, expiredAt: now() + 1 }, { ...first, shotId: second!.shotId },
      { ...first, approvalId: second!.approvalId }, { ...first, payloadHash: second!.payloadHash }]) {
      expect(() => start(authorize({ shots: [a, second] }))).toThrow("BUDGET_REVIEW");
    }
    expect(() => start({ ...authorize(), consentPath: undefined })).toThrow("BUDGET_REVIEW");
    expect(readFileSync(f.path)).toEqual(before);
    const op = authorize();
    const j = start(op);
    for (const patch of [{ sourceStageRunId: "new" }, { shotId: "shot2" }, { sourceOutputSha256: digest("different") },
      { wireRequest: null }, { compiledRequest: {} }, { script: {} }]) {
      expect(() => submit(j, packet(1, patch))).toThrow("BUDGET_REVIEW_SCOPE");
    }
    expect(() => submit(j, packet(1), "/responses")).toThrow("BUDGET_REVIEW_SCOPE");
    expect(() => submit(j, {})).toThrow("BUDGET_REVIEW_SCOPE");
    const changed = packet(1);
    changed.messages[0]!.content[1]!.text = changed.messages[0]!.content[1]!.text.replace("shot1", "shot2");
    expect(() => submit(j, changed)).toThrow("BUDGET_REVIEW_SCOPE");
    submit(j, packet(1));
    j.close();
    const restored = start({ sha256: op.sha256 });
    expect(restored.frozen).toBe("BUDGET_INTERRUPTED_WITHOUT_RECEIPT");
    restored.close();
  });
});
