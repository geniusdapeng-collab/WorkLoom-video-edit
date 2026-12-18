/** Read-only proof for a first A1 rejection before Studio emitted a stage output.
 * Intentionally accepts only the isolated two-call, peak-rate text journal.
 * No journal replay, writes, media access, fresh authority or automatic retry. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { request } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";

const code = "A1_RESTART_BUDGET_UNVERIFIED";
const requireProof = ok => { if (!ok) throw new Error(code); };
const integer = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const privateOwner = stat => stat.uid === process.getuid?.() && !(stat.mode & 0o077);
const parse = bytes => JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));

function privateRecord(file) {
  requireProof(isAbsolute(file) && realpathSync(file) === file);
  const parent = lstatSync(dirname(file));
  requireProof(parent.isDirectory() && privateOwner(parent));
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireProof(stat.isFile() && privateOwner(stat) && stat.nlink === 1 && stat.size > 0 && stat.size <= 65536);
    const bytes = readFileSync(fd);
    const current = lstatSync(file);
    requireProof(current.ino === stat.ino && current.dev === stat.dev && current.size === bytes.length
      && stat.size === current.size && privateOwner(current) && current.nlink === 1 && realpathSync(file) === file);
    return { bytes, ino: current.ino, dev: current.dev, ctimeMs: current.ctimeMs };
  } finally { closeSync(fd); }
}

async function liveStatus(port, token) {
  // Literal loopback, no redirect, proxy or shared socket. Do not log local credentials.
  const response = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/budget/status", agent: false,
      signal: AbortSignal.timeout(5000), headers: { authorization: "Bearer " + token, accept: "application/json" } }, resolve);
    req.once("error", reject);
    req.end();
  });
  try {
    requireProof(response.statusCode === 200);
    const parts = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      requireProof(size <= 65536);
      parts.push(chunk);
    }
    requireProof(response.complete);
    return parse(Buffer.concat(parts, size));
  } finally { response.destroy(); }
}

// Fixed WAL v2 peak-rate subset of provider-budget-policy.ts. Reject weekend,
// amendment, retained-cost and future formats instead of converting old receipts.
const context = 1_048_576, maxOutput = 393_216;
const peak = (input, output, cached = 0) => 2 * (input - cached) + 8 * output + Math.ceil(cached / 25);
const reserveCost = peak(context - maxOutput, maxOutput);
const caps = { llmCalls: null, llmGrossTokens: null, imageCalls: null, videoCalls: null, minVideoSeconds: 4,
  maxVideoSeconds: 30, totalVideoSeconds: null, microCny: null, windowMs: null, llmEstimatedMaxMicroCny: null, mediaMicroCny: null };

function replay(bytes, expected, start, end, textPaths) {
  const lines = new TextDecoder("utf8", { fatal: true }).decode(bytes).split("\n");
  requireProof(lines.pop() === "" && lines.length === 5);
  const [open, ...events] = lines.map(line => {
    const row = JSON.parse(line);
    requireProof(JSON.stringify(row) === line && integer(row.at, 1));
    return row;
  });
  requireProof(open.at <= start && equal(open, { ...expected, at: open.at }));
  let input = 0, output = 0, cost = 0, previous = start;
  const receipts = [];
  for (let i = 0; i < events.length; i += 2) {
    const reserve = events[i], settle = events[i + 1], claim = reserve.claim, usage = settle.usage;
    const { wireSha256, hash } = reserve;
    requireProof(typeof wireSha256 === "string" && /^[a-f0-9]{64}$/u.test(wireSha256)
      && !receipts.some(item => item.wireSha256 === wireSha256)
      && textPaths.some(path => sha(path + "\n" + wireSha256) === hash)
      && previous <= reserve.at && reserve.at <= settle.at && settle.at <= end
      && equal(reserve, { type: "reserve", hash, wireSha256, at: reserve.at, claim })
      && equal(settle, { type: "settle", hash, at: settle.at, usage }));
    requireProof(integer(claim.inputTokens, 1) && claim.inputTokens <= context - maxOutput
      && equal(claim, { kind: "llm", inputTokens: claim.inputTokens, maxOutputTokens: maxOutput, microCny: reserveCost })
      && cost + reserveCost <= expected.approval.approvedMicroCny);
    const { inputTokens, outputTokens, cachedInputTokens = 0 } = usage;
    requireProof(integer(inputTokens, 1) && integer(outputTokens, 1) && integer(cachedInputTokens)
      && cachedInputTokens <= inputTokens && outputTokens <= maxOutput && inputTokens + outputTokens <= context
      && equal(usage, { kind: "llm", inputTokens, outputTokens, microCny: peak(inputTokens, outputTokens, cachedInputTokens),
        ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens }) }));
    cost += usage.microCny;
    input += inputTokens;
    output += outputTokens;
    receipts.push({ wireSha256, kind: "llm", state: "settled", taskId: null });
    previous = settle.at;
  }
  return { openedAt: open.at, receipts, input, output, cost };
}

export async function verifyA1Budget({ journal, scopePath, scopeVideo, taskId, approvedMicroCny,
  attemptStartedAt, attemptFailedAt, env = process.env }) {
  try {
    const start = Date.parse(attemptStartedAt), end = Date.parse(attemptFailedAt);
    const port = Number(env.LLM_BASE_URL?.split(":").at(-1));
    const token = env.WORKLOOM_BUDGET_GATEWAY_TOKEN;
    requireProof(new Date(start).toISOString() === attemptStartedAt && new Date(end).toISOString() === attemptFailedAt
      && start <= end && end <= Date.now() && integer(port, 1024) && port <= 65535
      && env.LLM_BASE_URL === "http://127.0.0.1:" + port && /^[A-Za-z0-9_-]{32,256}$/u.test(token ?? "")
      && typeof taskId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(taskId)
      && env.CODEX_VIDEO_RUN_ID === taskId && env.WORKLOOM_BUDGET_TASK_ID === taskId
      && integer(approvedMicroCny, 1) && env.WORKLOOM_BUDGET_APPROVED_MICRO_CNY === String(approvedMicroCny));
    const ledger = privateRecord(journal), source = privateRecord(scopePath);
    const scope = parse(source.bytes);
    requireProof(integer(scopeVideo.seconds, 1) && ["9:16", "16:9", "1:1"].includes(scopeVideo.ratio)
      && scopeVideo.resolution === "480p" && equal(scope, { video: scopeVideo, inlineImageSha256: [] }));
    const schema = "workloom.provider-budget-wal/v2", profile = "workflow-v2";
    const { DEEPSEEK_CHAT_PATH, DEEPSEEK_RESPONSES_PATH } = await import("./provider-budget-policy.ts");
    const facts = replay(ledger.bytes, { schema, type: "open", task: taskId, port, scope, profile, caps,
      approval: { approvedMicroCny, textOnly: true } }, start, end, [DEEPSEEK_CHAT_PATH, DEEPSEEK_RESPONSES_PATH]);
    const { openedAt, receipts, cost, input, output } = facts;
    const live = await liveStatus(port, token);
    const tokens = input + output;
    requireProof(live.schema === "workloom.provider-budget-wal/v1" && live.journalSchema === schema
      && live.openedAt === openedAt && live.task === taskId && live.profile === profile && live.textOnly === true
      && live.approvedMicroCny === approvedMicroCny && live.remainingMicroCny === approvedMicroCny - cost
      && live.remainingMicroCny >= reserveCost && live.state === "live" && live.live === true && live.expired === false
      && live.deadlineAt === null && live.frozen === null && live.held === false && equal(live.scope, scope)
      && equal(live.caps, caps) && equal(live.receipts, receipts) && equal(live.tasks, [])
      && equal(live.settledLlmTokens, { input, output })
      && equal(live.usage, { llmCalls: 2, llmGrossTokens: tokens, settledLlmGrossTokens: tokens,
        imageCalls: 0, videoCalls: 0, videoSeconds: 0, microCny: cost, settledMicroCny: cost, reservedMicroCny: 0 })
      && equal(live.consumed, { llmGrossTokens: tokens, microCny: cost })
      && equal(live.reserved, { llmGrossTokens: 0, microCny: 0, calls: 0 })
      && equal(live.estimatedCost, { llm: { settledMicroCny: cost, reservedMicroCny: 0 },
        media: { settledMicroCny: 0, reservedMicroCny: 0 } })
      && live.textQueue?.waiting === 0 && live.textQueue.active === false
      && live.phaseRelays?.llm?.admitted === 2 && live.phaseRelays.llm.configured === true
      && live.phaseRelays.llm.model === "deepseek-flash"
      && ["image", "video"].every(k => live.phaseRelays[k]?.admitted === 0 && live.phaseRelays[k].configured === false)
      && equal(privateRecord(journal), ledger) && equal(privateRecord(scopePath), source));
    return true;
  } catch { throw new Error(code); }
}
