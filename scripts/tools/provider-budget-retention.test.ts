import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { BudgetJournal } from "./lib/provider-budget-journal.js";
import {
  approvedReservation, DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, digest, normalizeBudgetScope, type Claim,
} from "./lib/provider-budget-policy.js";

const task = "retain-fixture";
const scope = normalizeBudgetScope({ video: { seconds: 30, resolution: "480p", ratio: "16:9" } }, true);
const claim: Claim = { kind: "llm", inputTokens: 1000, maxOutputTokens: 393_216, microCny: 3_147_728 };
const maxMicroCny = approvedReservation(claim);
const cap = maxMicroCny * 2;
const reason = "BUDGET_UPSTREAM_TRANSPORT_UNKNOWN";
const now = () => 5_000;
const roots: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function paths() {
  const root = mkdtempSync(join(tmpdir(), "edit-retain-test-"));
  roots.push(root);
  return { path: join(root, "journal"), file: join(root, "decision.json") };
}

function request(id: string) {
  const wire = digest(id);
  return { wire, hash: digest(DEEPSEEK_CHAT_PATH + "\n" + wire) };
}

function decision(path: string, hash: string) {
  return { schema: "workloom.retain-unknown-llm-cost/v1", task, hash, journalSha256: digest(readFileSync(path)),
    maxMicroCny, decisionSha256: digest("test-only human decision fixture") };
}

function fixture(opts: { why?: string; cap?: number | null; profile?: "workflow" | "workflow-v2"; media?: boolean;
  extra?: boolean; noFreeze?: boolean } = {}) {
  const { path, file } = paths();
  const open = (retain?: string) => BudgetJournal.open(path, 12347, task, scope, now, opts.profile ?? "workflow-v2",
    opts.cap === undefined ? cap : opts.cap, !opts.media, retain);
  const { hash, wire } = request("first");
  const journal = open();
  journal.reserve(hash, wire, claim);
  if (opts.extra) journal.reserve(request("second").hash, request("second").wire, claim);
  if (!opts.noFreeze) journal.freeze(hash, opts.why ?? reason);
  journal.close();
  const before = readFileSync(path);
  const data = decision(path, hash);
  writeFileSync(file, JSON.stringify(data) + "\n", { mode: 0o600 });
  return { path, file, hash, data, before, open };
}

describe("retaining an unverified text cost", () => {
  it("preserves the exact prefix, keeps the worst case reserved through restarts, and admits only distinct requests", () => {
    const { open, file, before, path, hash } = fixture();
    const frozen = open();
    expect(frozen.status()).toMatchObject({ frozen: reason, live: false, remainingMicroCny: maxMicroCny });
    expect(() => frozen.reserve(request("later").hash, request("later").wire, claim)).toThrow("BUDGET_FROZEN");
    frozen.close();
    const kept = open(file);
    expect(kept.status()).toMatchObject({ live: true, held: true, frozen: null,
      retained: { hash, maxMicroCny, usageVerified: false }, remainingMicroCny: maxMicroCny,
      reserved: { calls: 1, microCny: maxMicroCny }, consumed: { microCny: 0 }, receipts: [{ state: "retained_unknown" }] });
    expect(readFileSync(path).subarray(0, before.length)).toEqual(before);
    expect(() => kept.settle(hash, {kind:"llm",inputTokens:1,outputTokens:1,microCny:10})).toThrow("BUDGET_COST_PERMANENTLY_HELD");
    expect(() => kept.reserve(hash, request("first").wire, claim)).toThrow("BUDGET_DUPLICATE_REQUEST");
    const b = request("second");
    kept.reserve(b.hash, b.wire, claim);
    expect(kept.status().remainingMicroCny).toBe(0);
    expect(() => kept.reserve(request("third").hash, request("third").wire, claim)).toThrow("BUDGET_CNY_EXCEEDED");
    kept.settle(b.hash, { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 });
    kept.close();
    const after = readFileSync(path);
    expect(() => open(file)).toThrow("BUDGET_RETENTION");
    const restored = open();
    expect(restored.status()).toMatchObject({ remainingMicroCny: maxMicroCny - 10, consumed: { microCny: 10 }, live: true });
    restored.close();
    expect(readFileSync(path)).toEqual(after);
  });

  it.each([
    { task: "other" }, { hash: digest("another request") }, { maxMicroCny: maxMicroCny - 1 },
    { maxMicroCny: maxMicroCny + 1 }, { journalSha256: digest("different bytes") },
    { schema: "other" }, { decisionSha256: "unverified" }, { decisionSha256: undefined }, { extra: 1 },
  ])("rejects mismatched decision data %j without writing to disk", patch => {
    const { open, file, data, path, before } = fixture();
    writeFileSync(file, JSON.stringify({ ...data, ...patch }));
    expect(() => open(file)).toThrow("BUDGET_RETENTION");
    expect(readFileSync(path)).toEqual(before);
  });

  it.each([
    { why: "BUDGET_UPSTREAM_EXCEEDED_RESERVATION" }, { why: "BUDGET_INTERRUPTED_WITHOUT_RECEIPT" },
    { why: "BUDGET_UPSTREAM_USAGE_UNVERIFIED" }, { cap: null }, { profile: "workflow" as const },
    { media: true }, { extra: true }, { noFreeze: true },
  ])("does not extend consent to other cases %j", opts => {
    const { open, file, before, path } = fixture(opts);
    expect(() => open(file)).toThrow("BUDGET_RETENTION");
    expect(readFileSync(path)).toEqual(before);
  });

  it("cannot create a journal, follow a symlink or use a shared, malformed or duplicate-key decision", () => {
    const { open, file, data, path, before } = fixture();
    const missing = path + "-missing";
    expect(() => BudgetJournal.open(missing, 12347, task, scope, now, "workflow-v2", cap, true, file)).toThrow();
    expect(existsSync(missing)).toBe(false);
    symlinkSync(file, file + "-link");
    expect(() => open(file + "-link")).toThrow("BUDGET_RETENTION");
    chmodSync(file, 0o644);
    expect(() => open(file)).toThrow("BUDGET_RETENTION");
    chmodSync(file, 0o600);
    for (const value of ["{", "", " ".repeat(4_097), '{"task":"another",' + JSON.stringify(data).slice(1)]) {
      writeFileSync(file, value);
      expect(() => open(file)).toThrow("BUDGET_RETENTION");
    }
    expect(readFileSync(path)).toEqual(before);
  });

  it("does not reuse a decision for a later failure", () => {
    const { open, file, path } = fixture();
    const kept = open(file);
    const b = request("second");
    kept.reserve(b.hash, b.wire, claim);
    kept.freeze(b.hash, reason);
    kept.close();
    writeFileSync(file, JSON.stringify(decision(path, b.hash)));
    expect(() => open(file)).toThrow("BUDGET_RETENTION");
    const after = open();
    expect(after.status()).toMatchObject({ live: false, frozen: reason, remainingMicroCny: 0 });
    after.close();
  });

  it("detects altered prior bytes and artificial releases on replay", () => {
    const { open, file, hash, path } = fixture();
    open(file).close();
    const kept = readFileSync(path, "utf8");
    writeFileSync(path, kept.replace('"at":5000', '"at":4999'));
    expect(() => open()).toThrow();
    writeFileSync(path, kept);
    appendFileSync(path, JSON.stringify({ type: "settle", hash, at: now(), usage:
      { kind: "llm", inputTokens: 1, outputTokens: 1, microCny: 10 } }) + "\n");
    expect(() => open()).toThrow();
  });

  it("enforces the same conditions through a loopback gateway with isolated transport", async () => {
    const { path, file } = paths();
    const send = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("simulated timeout"))
      .mockImplementation(async () => Response.json({ model: DEEPSEEK_MODEL, choices: [{}],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    const clientToken = "offline_fixture_authority_0123456789";
    const start = async (port: number, retainUnknownCostPath?: string) => {
      const gateway = await startProviderBudgetGateway({ journalPath: path, port, task, profile: "workflow-v2", scope,
        clientToken, deepSeekApiKey: "isolated-test-only", approvedMicroCny: cap, fetchImpl: send, retainUnknownCostPath });
      cleanup.push(() => gateway.close());
      return gateway;
    };
    const server = await start(0);
    const post = (content: string) => fetch(server.baseUrl + DEEPSEEK_CHAT_PATH, {
      method: "POST", headers: { authorization: "Bearer " + clientToken, "content-type": "application/json" },
      body: JSON.stringify({ model: DEEPSEEK_MODEL, max_tokens: 393_216, messages: [{ role: "user", content }] }),
    });
    expect((await post("first")).status).toBe(502);
    expect((await post("new")).status).toBe(423);
    await server.close();
    const row = JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)!);
    writeFileSync(file, JSON.stringify(decision(path, row.hash)), { mode: 0o600 });
    await start(server.port, file);
    expect((await post("first")).status).toBe(409);
    expect((await post("new")).status).toBe(200);
    expect((await post("more")).status).toBe(429);
    expect(send).toHaveBeenCalledTimes(2);
    const status = await fetch(server.baseUrl + "/budget/status", { headers: { authorization: "Bearer " + clientToken } });
    expect(await status.json()).toMatchObject({ remainingMicroCny: maxMicroCny - 10,
      receipts: [{ state: "retained_unknown" }, { state: "settled" }] });
  });
});
