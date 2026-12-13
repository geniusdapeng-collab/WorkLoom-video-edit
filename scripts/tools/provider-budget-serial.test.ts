import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { riskResponsesJsonSchema } from "../../packages/base/model-router/risk-responses-schema.js";
import { startProviderBudgetGateway } from "./lib/provider-budget-gateway.js";
import { DEEPSEEK_CHAT_PATH, DEEPSEEK_MODEL, DEEPSEEK_RESPONSES_PATH } from "./lib/provider-budget-policy.js";

const clientToken = "serial_fixture_0123456789_0123456789";
const headers = { authorization: "Bearer " + clientToken, "content-type": "application/json" };
const scope = { video: { seconds: 30, resolution: "720p", ratio: "16:9" } };
const max = 4_456_448;
const cleanup: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const body = (content: string) => JSON.stringify({ model: DEEPSEEK_MODEL,
  messages: [{ role: "user", content }], max_tokens: 393_216 });
const structured = JSON.stringify({ model: DEEPSEEK_MODEL, input: "风险", stream: false,
  reasoning: { effort: "high" }, max_output_tokens: 393_216, text: { format: { type: "json_schema", ...riskResponsesJsonSchema } } });

async function fixture(patch: Partial<Parameters<typeof startProviderBudgetGateway>[0]> = {}, failFirst = false) {
  const root = mkdtempSync(join(tmpdir(), "edit-serial-"));
  dirs.push(root);
  const journalPath = join(root, "journal");
  let time = Date.parse("2026-12-13T12:00:00+08:00");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (init?.method === "GET") return Response.json({ data: [] });
    sent.push(String(init?.body));
    if (sent.length === 1) {
      await gate;
      if (failFirst) throw new Error("simulated timeout");
    }
    return String(url).endsWith(DEEPSEEK_RESPONSES_PATH)
      ? Response.json({ model: DEEPSEEK_MODEL, object: "response", id: "res-1", status: "completed", output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
      : Response.json({ model: DEEPSEEK_MODEL, choices: [{}], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  });
  const server = await startProviderBudgetGateway({ clientToken, port: 0, task: "serial", scope, journalPath,
    approvedMicroCny: max + 100, profile: "workflow-v2", deepSeekApiKey: "fake-text", serializeText: true,
    now: () => time, fetchImpl: send, ...patch });
  cleanup.push(async () => { release(); await server.close(); });
  const post = (content: string, signal?: AbortSignal) => fetch(server.baseUrl + (content === structured ? DEEPSEEK_RESPONSES_PATH : DEEPSEEK_CHAT_PATH),
    { method: "POST", body: content, headers, signal });
  const status = async () => (await fetch(server.baseUrl + "/budget/status", { headers })).json();
  const wait = (waiting: number) => vi.waitFor(async () => {
    expect(await status()).toMatchObject({ textQueue: { active: true, waiting } });
  }, { interval: 8 });
  return { server, status, wait, post, release, sent, journalPath, advance: (ms: number) => { time += ms; } };
}

describe("serialized text dispatch", () => {
  it("admits one full-window chat or Responses request at a time and rejects both queued and settled duplicates", async () => {
    const f = await fixture();
    const first = f.post(body("first"));
    await f.wait(0);
    const second = f.post(structured);
    await f.wait(1);
    const third = f.post(body("third"));
    await f.wait(2);
    expect((await fetch(f.server.baseUrl + "/models", { headers })).status).toBe(200);
    expect((await f.post(body("first"))).status).toBe(409);
    expect((await f.post(structured)).status).toBe(409);
    expect((await f.post("bad")).status).toBe(400);
    expect(await f.status()).toMatchObject({ reserved: { calls: 1, microCny: max }, remainingMicroCny: 100 });
    expect(f.sent).toEqual([body("first")]);
    f.release();
    expect((await Promise.all([first, second, third])).map(r => r.status)).toEqual([200, 200, 200]);
    expect(f.sent).toEqual([body("first"), structured, body("third")]);
    expect((await f.post(body("third"))).status).toBe(409);
    expect(readFileSync(f.journalPath, "utf8").trim().split("\n").map(line => JSON.parse(line).type))
      .toEqual(["open", "reserve", "settle", "reserve", "settle", "reserve", "settle"]);
  });

  it("drops a disconnected waiter and never reserves or replays it", async () => {
    const f = await fixture();
    const first = f.post(body("first"));
    await f.wait(0);
    const controller = new AbortController();
    const aborted = f.post(body("dropped"), controller.signal);
    await f.wait(1);
    controller.abort();
    await expect(aborted).rejects.toThrow();
    await f.wait(0);
    const next = f.post(body("next"));
    await f.wait(1);
    f.release();
    expect((await first).status).toBe(200);
    expect((await next).status).toBe(200);
    expect(f.sent).toEqual([body("first"), body("next")]);
    expect(await f.status()).toMatchObject({ usage: { llmCalls: 2 }, live: true });
  });

  it("enforces both queue length and elapsed wait at dispatch, including a delayed timer", async () => {
    const f = await fixture();
    const first = f.post(body("first"));
    await f.wait(0);
    const pending = Array.from({ length: 4 }, (_, index) => f.post(body("pending-" + index)));
    await f.wait(4);
    expect((await f.post(body("overflow"))).status).toBe(429);
    f.advance(90_000);
    f.release();
    expect((await first).status).toBe(200);
    expect((await Promise.all(pending)).map(r => r.status)).toEqual([408, 408, 408, 408]);
    expect(f.sent).toEqual([body("first")]);
    expect(await f.status()).toMatchObject({ usage: { llmCalls: 1 }, live: true });
  });

  it.each([true, false])("rechecks frozen and actual remaining funds after settlement (unknown %s)", async fail => {
    const f = await fixture({ approvedMicroCny: max }, fail);
    const first = f.post(body("first"));
    await f.wait(0);
    const next = f.post(body("next"));
    await f.wait(1);
    f.release();
    expect((await first).status).toBe(fail ? 502 : 200);
    expect((await next).status).toBe(fail ? 423 : 429);
    expect(f.sent).toEqual([body("first")]);
    expect(await f.status()).toMatchObject({ live: !fail, reserved: { calls: fail ? 1 : 0 } });
  });

  it("cancels waiting requests on shutdown and accounts for the already dispatched call", async () => {
    const f = await fixture({ flashWeekendCst: "2026-12-13" });
    const first = f.post(body("first"));
    await f.wait(0);
    const next = f.post(body("next"));
    await f.wait(1);
    const closed = f.server.close();
    expect((await next).status).toBe(503);
    f.release();
    expect((await first).status).toBe(200);
    await closed;
    expect(f.sent).toHaveLength(1);
    expect(JSON.parse(readFileSync(f.journalPath, "utf8").trim().split("\n").at(-1)!)).toMatchObject({ type: "settle-weekend" });
  });

  it("waits for active settlement even when the client disconnects and the gateway stops", async () => {
    const f = await fixture();
    const client = new AbortController();
    const active = f.post(body("interrupted"), client.signal);
    await f.wait(0);
    client.abort();
    await expect(active).rejects.toThrow();
    const closed = f.server.close();
    await new Promise(resolve => setTimeout(resolve, 25));
    f.release();
    await closed;
    expect(f.sent).toEqual([body("interrupted")]);
    expect(JSON.parse(readFileSync(f.journalPath, "utf8").trim().split("\n").at(-1)!)).toMatchObject({
      type: "settle", usage: { microCny: 10 },
    });
  });

  it("expires a queued request while its predecessor is still running", async () => {
    const f = await fixture();
    const first = f.post(body("first"));
    await f.wait(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = f.post(body("too-late"));
      await f.wait(1);
      vi.advanceTimersByTime(90_000);
      const response = await pending;
      expect(response.status).toBe(408);
      expect(await response.json()).toMatchObject({ error: { code: "BUDGET_TEXT_QUEUE_TIMEOUT" } });
      await f.wait(0);
    } finally {
      vi.useRealTimers();
      f.release();
    }
    expect((await first).status).toBe(200);
    expect(f.sent).toEqual([body("first")]);
  });

  it("rechecks the weekend cutoff after waiting", async () => {
    const f = await fixture({ flashWeekendCst: "2026-12-13" });
    f.advance(11 * 3_600_000 - 1000);
    const first = f.post(body("first"));
    await f.wait(0);
    const late = f.post(body("past-cutoff"));
    await f.wait(1);
    f.advance(2000);
    f.release();
    expect((await first).status).toBe(200);
    expect((await late).status).toBe(423);
    expect(f.sent).toEqual([body("first")]);
    expect(await f.status()).toMatchObject({ expired: true, usage: { llmCalls: 1 } });
  });

  it("leaves parallel submission untouched by default", async () => {
    const f = await fixture({ serializeText: undefined });
    const first = f.post(body("first"));
    await vi.waitFor(() => expect(f.sent).toHaveLength(1));
    expect((await f.post(body("parallel"))).status).toBe(429);
    expect(await f.status()).not.toHaveProperty("textQueue");
    f.release();
    expect((await first).status).toBe(200);
  });

  it.each([{ arkApiKey: "fake-media" }, { approvedMicroCny: undefined }])("fails closed outside capped text %j", async patch => {
    await expect(fixture(patch)).rejects.toThrow("BUDGET_TEXT_QUEUE_INVALID");
  });

  it("accepts only CLI value 1, in a child with fake credentials and no provider traffic", async () => {
    const f = await fixture({ profile: "case", scope: undefined });
    await f.server.close();
    const env = { PATH: process.env.PATH, WORKLOOM_BUDGET_GATEWAY_TOKEN: clientToken,
      WORKLOOM_BUDGET_DEEPSEEK_API_KEY: "fake-text", WORKLOOM_BUDGET_APPROVED_MICRO_CNY: String(max + 100) };
    const args = ["--import", "tsx", "scripts/tools/provider-budget-gateway.mts", "--port", String(f.server.port),
      "--task", "serial", "--journal", f.journalPath, "--serialize-text"];
    const invalid = spawnSync(process.execPath, [...args, "2"], { env, timeout: 4_000 });
    expect(invalid.status).toBe(1);
    expect(String(invalid.stderr)).toContain("BUDGET_GATEWAY_ARGUMENTS_INVALID");
    const child = spawn(process.execPath, [...args, "1"], { env, timeout: 5_000 });
    const closed = once(child, "close");
    try {
      const result = await Promise.race([once(child.stdout, "data"), closed]);
      expect(String(result[0])).toContain('"ready":true');
      expect(await f.status()).toMatchObject({ textQueue: { active: false, waiting: 0 } });
    } finally {
      child.kill();
      await closed;
    }
  }, 12_000);
});
