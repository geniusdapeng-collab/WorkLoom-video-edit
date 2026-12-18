import { DEEPSEEK_CHAT_PATH, DEEPSEEK_RESPONSES_PATH } from "./provider-budget-policy.ts";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { verifyA1Budget } from "./a1-restart-budget.mjs";

export async function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "a1-ledger-"));
  const journal = join(dir, "journal"), scopePath = join(dir, "scope.json");
  const task = "isolated-a1", approvedMicroCny = 8_000_000, token = "a".repeat(64);
  const control = { calls: 0 };
  const server = createServer((req, res) => {
    control.calls++;
    if (req.method !== "GET" || req.url !== "/budget/status" || req.headers.authorization !== "Bearer " + token) {
      res.writeHead(401).end();
      return;
    }
    if (control.change) control.change();
    if (control.redirect) res.writeHead(302, { location: "/other" }).end();
    else res.writeHead(200, { "content-type": "application/json" }).end(control.body ?? JSON.stringify(control.live));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const { port } = server.address();
  const scope = { video: { seconds: 30, ratio: "9:16", resolution: "480p" }, inlineImageSha256: [] };
  const caps = { llmCalls: null, llmGrossTokens: null, imageCalls: null, videoCalls: null, minVideoSeconds: 4,
    maxVideoSeconds: 30, totalVideoSeconds: null, microCny: null, windowMs: null, llmEstimatedMaxMicroCny: null, mediaMicroCny: null };
  const openedAt = Date.now() - 60_000;
  const journalSchema = "workloom.provider-budget-wal/v2", profile = "workflow-v2";
  const rows = [{ schema: journalSchema, type: "open", task, port, at: openedAt, scope, profile, caps,
    approval: { approvedMicroCny, textOnly: true } }];
  const receipts = [];
  for (const [i, path] of [DEEPSEEK_CHAT_PATH, DEEPSEEK_RESPONSES_PATH].entries()) {
    const wireSha256 = String(i).repeat(64), at = openedAt + 1000 * (i + 1);
    const hash = createHash("sha256").update(path + "\n" + wireSha256).digest("hex");
    rows.push({ type: "reserve", hash, wireSha256, at,
      claim: { kind: "llm", inputTokens: 104, maxOutputTokens: 393216, microCny: 4456448 } });
    rows.push({ type: "settle", hash, usage: { kind: "llm", inputTokens: 100, outputTokens: 50, cachedInputTokens: 26, microCny: 550 }, at: at + 500 });
    receipts.push({ wireSha256, kind: "llm", state: "settled", taskId: null });
  }
  control.live = { schema: "workloom.provider-budget-wal/v1", task, openedAt, deadlineAt: null, journalSchema, textOnly: true,
    approvedMicroCny, remainingMicroCny: approvedMicroCny - 1100, state: "live", live: true, expired: false, frozen: null,
    held: false, scope, caps, profile, receipts, tasks: [], textQueue: { active: false, waiting: 0 },
    usage: { llmCalls: 2, llmGrossTokens: 300, settledLlmGrossTokens: 300, imageCalls: 0, videoCalls: 0, videoSeconds: 0,
      microCny: 1100, settledMicroCny: 1100, reservedMicroCny: 0 },
    estimatedCost: { llm: { settledMicroCny: 1100, reservedMicroCny: 0 }, media: { settledMicroCny: 0, reservedMicroCny: 0 } },
    settledLlmTokens: { input: 200, output: 100 }, consumed: { llmGrossTokens: 300, microCny: 1100 },
    reserved: { llmGrossTokens: 0, microCny: 0, calls: 0 }, phaseRelays: {
      llm: { model: "deepseek-flash", configured: true, admitted: 2 },
      image: { configured: false, admitted: 0 }, video: { configured: false, admitted: 0 } } };
  const save = (data = rows) => writeFileSync(journal, data.map(x => JSON.stringify(x) + "\n").join(""), { mode: 0o600 });
  save();
  writeFileSync(scopePath, JSON.stringify(scope), { mode: 0o600 });
  const env = { LLM_BASE_URL: "http://127.0.0.1:" + port, WORKLOOM_BUDGET_GATEWAY_TOKEN: token, CODEX_VIDEO_RUN_ID: task,
    WORKLOOM_BUDGET_TASK_ID: task, WORKLOOM_BUDGET_APPROVED_MICRO_CNY: String(approvedMicroCny) };
  const verify = params => verifyA1Budget({ journal, scopePath, taskId: task, approvedMicroCny, scopeVideo: scope.video,
    attemptStartedAt: new Date(openedAt + 1000).toISOString(), attemptFailedAt: new Date(openedAt + 2500).toISOString(), env, ...params });
  return { control, rows, verify, save, env, dir, journal, scopePath };
}
