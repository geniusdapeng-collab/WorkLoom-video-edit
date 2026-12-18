import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildStudioInput } from "./codex-video-workflow.mjs";
import { fixture as budgetFixture } from "./lib/a1-budget-test-support.mjs";
import { quoteIndexedSources, resolveMarketingExtraction } from "../../apps/server/src/video/marketing-quote-index.ts";
import { filterUnsafeMarketingExtraction, validateStageFacts } from "../../apps/server/src/video/marketing-facts.ts";

const execute = promisify(execFile);
const sha = text => createHash("sha256").update(text).digest("hex");
const canonical = obj => JSON.stringify(obj, (_, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const save = (file, data) => writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data), { mode: 0o600 });
const read = file => JSON.parse(readFileSync(file));
function folder(...parts) {
  const dir = join(...parts);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function fixture(t) {
  const { dir, env: gateway, journal, scopePath, control } = await budgetFixture(t);
  const taskId = gateway.CODEX_VIDEO_RUN_ID;
  const at = ms => new Date(control.live.openedAt + ms).toISOString();
  const projectId = "VID-1", tenantId = "tenant", workspaceId = "workspace", runId = "RUN-1", attempt = 1;
  const root = folder(dir, "studio"), jobs = folder(dir, "jobs"), workDir = folder(root, "workspaces", workspaceId);
  const archiveRoot = folder(root, "archive", workspaceId, projectId);
  const stageDir = folder(archiveRoot, "stages", "preproduction"), sourcesDir = folder(stageDir, "attempt-1.marketing-sources");
  const intent = "测试商品演示 30 秒", modelId = "happywan", character = "actor-a";
  const portraitPath = join(dir, "portrait.json");
  save(portraitPath, { schemaVersion: "workloom.portrait-reuse-manifest/v1", realPersonConsent: {
    schemaVersion: "workloom.real-portrait-consent/v1", tenantId, workspaceId, taskId, modelId,
    purpose: "video-reference-only", ownerStatement: "synthetic-test" },
    approvedSelection: { rawIntent: intent }, characters: [{ id: character, authorization: { status: "real-authorized" } }] });
  const manifestSha256 = sha(readFileSync(portraitPath)), claim = join(dir, ".real-portrait-" + sha(taskId) + ".json");
  save(claim, { schemaVersion: "workloom.real-portrait-project/v1", tenantId, workspaceId, taskId, modelId, projectId, workDir, manifestSha256 });
  const brief = { videoModelId: modelId, duration: 30, aspectRatio: "9:16", product: "风扇", character,
    constraints: { portraitReuseSha256: manifestSha256 }, audio: true, productionRequirements: {
      resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true, openWithCover: false,
      titleCard: false, durationToleranceFrames: 1 } };
  const selector = { kind: "product", assetId: "fan", revisionId: sha("v1"), truth: "factual" }, view = "front";
  const original = buildStudioInput(intent, brief);
  const metadata = { brief, _requiredProductSelection: sha(canonical({ selector, view, purpose: "edit.reference" })) };
  const snapshot = { schemaVersion: "workloom.preproduction-resume-input/v1", projectCreatedAt: at(100),
    scope: { tenantId, workspaceId, projectId, runId }, request: { intent, rawIntent: intent, isMarketing: true, metadata } };
  const stageId = "preproduction", pipelineKind = "marketing";
  const inputFile = join(stageDir, "attempt-1.input.json");
  save(inputFile, { stageId, attempt, startedAt: at(500), input: { pipelineKind, isMarketing: true, intent,
    resumeSnapshot: { ...snapshot, sha256: sha(canonical(snapshot)) } } });
  const scope = { ...snapshot.scope, attempt }, productQuery = { name: brief.product }, text = "风扇，9档";
  const finalUrl = "https://example.test/fan", textSha256 = sha(text), sourceId = "SRC-" + sha(finalUrl + "\n" + textSha256).slice(0, 24);
  const sources = [{ sourceId, text, finalUrl, requestedUrl: finalUrl, rawSha256: sha(text), textSha256, bytes: Buffer.byteLength(text) }];
  const raw = join(sourcesDir, sourceId + ".raw"), txt = join(sourcesDir, sourceId + ".txt");
  save(raw, text);
  save(txt, text);
  const indexed = quoteIndexedSources(sources, true), quoteId = indexed[0].textFragments[0].quoteId;
  const data = { payload: { identity: { name: "风扇", specs: { 风量: "9档", Z: "完美体验", A: "绝对安静" } }, images: [] },
    citations: ["/identity/name", "/identity/specs/风量"].map(pointer => ({ pointer, sourceId, quoteId })) };
  const filtered = filterUnsafeMarketingExtraction("A1", data, { productQuery });
  const resolved = resolveMarketingExtraction(filtered.value, sources, true);
  assert.equal(filtered.exclusions.length, 2);
  const extraction = join(stageDir, "attempt-1.marketing-A1.extraction-1.json");
  save(extraction, { schemaVersion: "workloom.marketing-extraction/v6", scope, stage: "A1", attempt,
    prompt: "提取\n本次查询线索（不是事实）：" + canonical(productQuery) + "\n当前阶段：A1\n" + canonical({ sources: indexed }),
    response: { data: JSON.parse(canonical(data)), success: true, content: JSON.stringify(data) }, citationBindings: resolved.bindings,
    status: "accepted", hostPolicyExclusions: filtered.exclusions, error: null });
  const review = join(stageDir, "attempt-1.marketing-A1.review.json");
  save(review, { scope, productQuery, facts: validateStageFacts("A1", resolved.extraction, sources), sources });
  const errorClass = "GATE_REJECTED", errorMsg = "MARKETING_SUPPORT_REJECTED: 原文支持关系未通过：存在条件遗漏（所有证据批次需通过且评分≥85）";
  const stage = { stageId, attempt, runId, status: "failed", errorClass, errorMsg, outputRef: null, outputSha256: null };
  const status = { projectId, runId, status: "failed", error: errorMsg, pendingApprovalId: null };
  const manifest = { schemaVersion: "production-archive/v1", projectId, workspaceId, pipelineKind,
    projectIdentity: { kind: pipelineKind, createdAt: at(100) }, ledger: { preproduction: { status: "failed", attempt } } };
  save(join(archiveRoot, "manifest.json"), manifest);
  const recentEvents = [{ kind: "run.started", pipelineKind, ts: at(300), runId },
    { kind: "stage.start", stageId, attempt, runId, ts: at(600) },
    { kind: "stage.failed", stageId, attempt, ts: at(3000), errorClass, errorMsg }];
  const archive = { archiveRoot, manifest, projectId, archiveExists: true, stages: [stage], recentEvents, pendingApprovalId: null };
  const meta = join(stageDir, "attempt-1.meta.json");
  function rejection(message) {
    status.error = stage.errorMsg = recentEvents[2].errorMsg = message;
    save(meta, { errorClass, stack: "SubmissionError: " + message + "\n    at reviewer", failedAt: at(2900) });
    save(join(archiveRoot, "events.jsonl"), recentEvents.map(event => JSON.stringify(event) + "\n").join(""));
  }
  rejection(errorMsg);
  const token = randomUUID(), writes = [], productId = "workloom-ai-video-edit";
  const product = { schemaVersion: "workloom.service-product/v1", productId, repository: "workloom-ai/WorkLoom-video-edit",
    videoStudio: { deferRender: true, serviceFilm: 1, preproductionCheckpoint: 1, workDirSha256: sha(root) } };
  const server = createServer(async (req, res) => {
    const send = data => res.end(JSON.stringify({ result: { data } }));
    if (req.url === "/health/product") return res.end(JSON.stringify(product));
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(403).end();
    if (req.method === "GET" && req.url.startsWith("/trpc/video.studio.status?")) return send(status);
    if (req.method === "GET" && req.url.startsWith("/trpc/video.studio.archive?")) return send(archive);
    let body = "";
    for await (const chunk of req) body += chunk;
    writes.push({ url: req.url, body: JSON.parse(body), marker: read(sidecar).state });
    if (control.deny) return res.writeHead(403).end();
    send({ kind: "resumed", mode: "restart", stage: stageId, runId: "RUN-2", sourceAttempt: 1, sourceRunId: runId });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const api = "http://127.0.0.1:" + server.address().port;
  const idempotencyKey = randomUUID(), jobId = "JOB-" + sha(idempotencyKey), jobDir = folder(jobs, jobId);
  const path = join(jobDir, "studio-start.json"), sidecar = path + ".preproduction-1.json";
  const action = "start", authorization = { textGeneration: true };
  const job = { action, input: { intent, brief, authorization, idempotencyKey }, binding: { api, studioRoot: root } };
  save(join(jobDir, "job.json"), { ...job, jobId, schemaVersion: "workloom.edit-agent-job/v1", requestSha256: sha(canonical(job)) });
  save(join(jobDir, "start-dispatch.json"), { jobId, action, authorization, state: "dispatch_unknown" });
  save(join(jobDir, "brief.json"), brief);
  const receipt = { schemaVersion: "workloom.codex-video-workflow/v1", productId, projectId, runId, pipeline: "marketing",
    state: "studio_started", api, requestSha256: sha(JSON.stringify(original)), durationSeconds: 30, delivered: false, videoModelId: modelId };
  save(path, receipt);
  save(join(jobDir, "start-result.json"), receipt);
  const env = { ...gateway, WORKLOOM_EDIT_STUDIO_ROOT: root, WORKLOOM_EDIT_JOBS_ROOT: jobs, WORKLOOM_ACCESS_TOKEN: token,
    HR_REAL_PORTRAIT_TASK_ID: taskId, HR_REAL_PORTRAIT_MANIFEST_SHA256: manifestSha256, HR_PORTRAIT_REUSE_MANIFEST: portraitPath,
    EDIT_PRODUCT_ASSET_ID: selector.assetId, EDIT_PRODUCT_REVISION_ID: selector.revisionId, EDIT_PRODUCT_VIEW: view,
    HOME: dir, PATH: process.env.PATH, PII_SALT: randomUUID() };
  const flags = ["--a1-budget-journal", journal, "--a1-budget-scope", scopePath, "--a1-approved-micro-cny", gateway.WORKLOOM_BUDGET_APPROVED_MICRO_CNY];
  const restart = ["--continue", "--restart-preproduction", "--receipt", path];
  const cli = async (args = [...restart, ...flags], changes = {}) => {
    let output;
    try {
      output = await execute(process.execPath, ["--import", "tsx", "scripts/tools/codex-video-workflow.mjs", ...args],
        { timeout: 30000, env: { ...env, ...changes } });
    } catch (error) { output = error; }
    for (const secret of [token, gateway.WORKLOOM_BUDGET_GATEWAY_TOKEN, errorMsg, dir, intent]) {
      assert.equal((output.stdout + output.stderr).includes(secret), false);
    }
    return JSON.parse(output.stdout || output.stderr.trim().split("\n").at(-1));
  };
  return { cli, path, receipt, sidecar, archive, writes, control, flags, restart, jobDir, status, stageDir, inputFile, rejection,
    workDir, claim, extraction, review, meta, raw, txt };
}

test("A1 explicit restart shares the first receipt fence under contention and never leaks private evidence", async t => {
  const f = await fixture(t);
  const outcomes = await Promise.all([f.cli(), f.cli()]);
  assert.deepEqual(outcomes.map(r => r.state).sort(), ["preproduction_dispatch_exists", "preproduction_restarted"]);
  assert.deepEqual(f.writes, [{ url: "/trpc/video.studio.resume", body: { projectId: "VID-1", expectedRunId: "RUN-1",
    expectedAttempt: 1, restartPreproduction: true }, marker: "preproduction_dispatch_unknown" }]);
  assert.deepEqual(read(f.path), f.receipt);
  assert.equal(read(f.sidecar).delivered, false);
  assert.equal((await f.cli()).state, "preproduction_dispatch_exists");
  assert.equal(f.writes.length, 1);
});

test("A1 keyed policy exclusions survive canonical ordering but duplicate, changed or mismatched originals cannot pass", async t => {
  const f = await fixture(t);
  const original = read(f.extraction);
  for (const change of [
    x => { x.hostPolicyExclusions[0] = x.hostPolicyExclusions[1]; },
    x => { x.hostPolicyExclusions.pop(); },
    x => { x.hostPolicyExclusions[0].reason = "different"; },
    x => { x.hostPolicyExclusions[0].value = "changed"; },
    x => { x.hostPolicyExclusions[0].extra = true; },
    x => { x.response.content = "{"; },
    x => { x.response.content = "{}"; },
    x => { x.response.data.payload.identity.specs.A = "different"; },
  ]) {
    const item = structuredClone(original);
    change(item);
    save(f.extraction, item);
    assert.equal((await f.cli()).code, "A1_RESTART_EVIDENCE_UNVERIFIED");
  }
  assert.equal(f.control.calls, 0);
  assert.equal(f.writes.length, 0);
  original.hostPolicyExclusions.reverse();
  save(f.extraction, original);
  assert.equal((await f.cli()).state, "preproduction_restarted");
  assert.deepEqual(read(f.extraction), original);
});

test("A1 read-only status, missing options, unset root and normal resume never open a new slot", async t => {
  const f = await fixture(t);
  const status = ["--status", "--receipt", f.path];
  assert.equal((await f.cli(status)).checkpoint.action, "inspect");
  for (const args of [[...status, ...f.flags], [...f.restart, ...f.flags.slice(0, 4)], [...f.restart, ...f.flags.slice(0, 5), "1e6"],
    ["--continue", "--resume-preproduction", "--receipt", f.path, ...f.flags]]) {
    assert.equal((await f.cli(args)).code, "ARGUMENTS_INVALID");
  }
  assert.equal((await f.cli(["--continue", "--resume-preproduction", "--receipt", f.path])).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  assert.equal((await f.cli(f.restart, { WORKLOOM_EDIT_STUDIO_ROOT: undefined })).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  assert.equal((await f.cli(undefined, { WORKLOOM_EDIT_STUDIO_ROOT: undefined })).code, "A1_RESTART_EVIDENCE_UNVERIFIED");
  assert.equal(f.control.calls, 0);
  assert.equal(existsSync(f.sidecar), false);
  assert.equal(f.writes.length, 0);
});

test("A1 foreign scope, repaired proofs, later actions, source drift and non-private originals fail closed before budget", async t => {
  const f = await fixture(t);
  const blocked = async (...args) => assert.equal((await f.cli(...args)).code, "A1_RESTART_EVIDENCE_UNVERIFIED");
  for (const [file, mutate] of [
    [f.inputFile, x => { x.input.resumeSnapshot.request.rawIntent = "other"; }],
    [f.extraction, x => { x.status = "rejected"; }], [f.extraction, x => { x.response.data.citations.pop(); }],
    [f.review, x => { x.scope.runId = "other"; }], [f.review, x => { x.facts.claims[0].quote += "!"; }],
    [f.claim, x => { x.projectId = "other"; }], [f.meta, x => { x.stack += "!"; x.errorClass = "BUG"; }],
    [join(f.jobDir, "job.json"), x => { x.input.authorization.textGeneration = false; }],
    [join(f.jobDir, "start-result.json"), x => { x.requestSha256 = sha("other"); }],
  ]) {
    const original = readFileSync(file, "utf8"), data = JSON.parse(original);
    mutate(data); save(file, data); await blocked(); save(file, original);
  }
  await blocked(undefined, { EDIT_PRODUCT_VIEW: "other" });
  const a2 = join(f.stageDir, "attempt-1.marketing-A2.review.json");
  save(a2, {}); await blocked(); rmSync(a2);
  chmodSync(f.review, 0o644); await blocked(); chmodSync(f.review, 0o600);
  rmSync(f.raw); symlinkSync(f.txt, f.raw); await blocked(); rmSync(f.raw);
  save(f.raw, "other"); await blocked(); save(f.raw, readFileSync(f.txt, "utf8"));
  folder(f.workDir, "gates", "VID-1", "attempt-1"); await blocked();
  assert.equal(f.control.calls, 0);
  assert.equal(f.writes.length, 0);
  assert.equal(existsSync(f.sidecar), false);
});

test("A1 transport or inconclusive outcomes, mismatched reports, live holds and racing originals are never restart authority", async t => {
  const f = await fixture(t);
  const original = f.status.error;
  for (const message of ["MARKETING_SUPPORT_REJECTED: 原文支持关系未通过：超时", "OTHER",
    "MARKETING_SUPPORT_REJECTED: 原文支持关系未通过：RECEIPT_UNVERIFIED（所有证据批次需通过且评分≥85）"]) {
    f.rejection(message);
    assert.equal((await f.cli()).code, "A1_RESTART_EVIDENCE_UNVERIFIED");
  }
  f.rejection(original);
  f.status.error = "OTHER";
  assert.equal((await f.cli()).code, "A1_RESTART_EVIDENCE_UNVERIFIED");
  f.status.error = original;
  f.control.live.held = true;
  assert.equal((await f.cli()).code, "A1_RESTART_BUDGET_UNVERIFIED");
  f.control.live.held = false;
  f.control.change = () => save(f.review, read(f.review));
  assert.equal((await f.cli()).code, "A1_RESTART_EVIDENCE_UNVERIFIED");
  assert.equal(f.writes.length, 0);
  assert.equal(existsSync(f.sidecar), false);
});

test("A1 access denial persists the unknown dispatch and prevents replay", async t => {
  const f = await fixture(t);
  f.control.deny = true;
  const denied = await f.cli();
  assert.equal(denied.state, "preproduction_dispatch_unknown");
  assert.equal(denied.errorCode, "STUDIO_ACCESS_DENIED");
  assert.equal((await f.cli()).state, "preproduction_dispatch_exists");
  assert.equal(f.writes.length, 1);
  assert.deepEqual(read(f.sidecar), denied);
});
