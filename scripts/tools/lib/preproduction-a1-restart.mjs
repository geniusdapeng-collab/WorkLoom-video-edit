/** First A1 support rejection, before a stage output exists. Proof only.
 * This never approves a claim, writes evidence, grants access or starts Studio.
 * The original receipt and its shared exclusive dispatch fence remain mandatory. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { verifyA1Budget } from "./a1-restart-budget.mjs";
import { WorkflowError } from "./edit-service-session.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
const id = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/u.test(value) && !value.includes("..");
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const owned = stat => stat.uid === process.getuid?.() && !(stat.mode & 0o077);
const present = file => lstatSync(file, { throwIfNoEntry: false });
const decode = bytes => new TextDecoder("utf8", { fatal: true }).decode(bytes);
function need(condition) {
  if (!condition) throw new Error("A1_RESTART_EVIDENCE_UNVERIFIED");
}

function directory(dir) {
  need(isAbsolute(dir) && realpathSync(dir) === dir);
  const stat = lstatSync(dir);
  need(stat.isDirectory() && owned(stat));
  return dir;
}

// Limit and pin every original during the gateway round trip. Reject replaced
// files and extra attempts, even when their content is byte-for-byte identical.
function reader() {
  const records = [];
  function bytes(file, limit = 2 * 1024 * 1024) {
    need(isAbsolute(file) && realpathSync(file) === file);
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      need(stat.isFile() && stat.nlink === 1 && owned(stat) && stat.size > 0 && stat.size <= limit);
      const data = readFileSync(fd);
      const current = lstatSync(file);
      need(realpathSync(file) === file && current.nlink === 1 && current.ino === stat.ino && current.dev === stat.dev
        && current.ctimeMs === stat.ctimeMs && owned(current) && current.size === data.length && stat.size === data.length);
      records.push([file, stat.ino, stat.dev, stat.ctimeMs, sha(data)]);
      return data;
    } finally { closeSync(fd); }
  }
  return { bytes, records, json: (path, limit) => JSON.parse(decode(bytes(path, limit))) };
}

function originalJob({ path, receipt, buildStudioInput }, read, root, env) {
  const dir = directory(dirname(path)), jobs = directory(env.WORKLOOM_EDIT_JOBS_ROOT);
  const job = read.json(join(dir, "job.json"), 96 * 1024);
  const { action, input, binding, jobId } = job;
  need(job.schemaVersion === "workloom.edit-agent-job/v1" && action === "start"
    && typeof input.idempotencyKey === "string" && input.idempotencyKey.length >= 8 && input.idempotencyKey.length <= 200
    && jobId === "JOB-" + sha(input.idempotencyKey) && dir === join(jobs, jobId) && path === join(dir, "studio-start.json")
    && equal(binding, { api: receipt.api, studioRoot: root }) && equal(input.authorization, { textGeneration: true })
    && job.requestSha256 === sha(canonical({ action, input, binding })));
  const marker = read.json(join(dir, "start-dispatch.json"));
  need(marker.jobId === jobId && marker.action === action && marker.state === "dispatch_unknown"
    && equal(marker.authorization, input.authorization) && equal(read.json(path), receipt)
    && equal(read.json(join(dir, "start-result.json")), receipt));
  const brief = read.json(join(dir, "brief.json"), 65536);
  const original = buildStudioInput(input.intent, brief);
  need(receipt.state === "studio_started" && receipt.delivered === false && receipt.videoModelId === "happywan"
    && receipt.requestSha256 === sha(JSON.stringify(original)) && receipt.durationSeconds === original.metadata.brief.duration
    && equal(input.brief, brief) && brief.videoModelId === "happywan" && id(brief.character));
  return original;
}

function checkBindings({ root, scope, original, metadata, read, env }) {
  const { tenantId, workspaceId, projectId } = scope;
  const { brief } = metadata;
  const { EDIT_PRODUCT_ASSET_ID: assetId, EDIT_PRODUCT_REVISION_ID: revisionId, EDIT_PRODUCT_VIEW: view,
    CODEX_VIDEO_RUN_ID: taskId, HR_PORTRAIT_REUSE_MANIFEST: file } = env;
  const selector = { kind: "product", assetId, revisionId, truth: "factual" };
  // The fixed ASCII key names have the same ordering as productPin's sha256Json.
  need(typeof assetId === "string" && assetId.trim() && digest(revisionId) && typeof view === "string" && view.trim()
    && metadata._requiredProductSelection === sha(canonical({ selector, view, purpose: "edit.reference" })));
  const manifestSha256 = brief.constraints?.portraitReuseSha256;
  need(digest(manifestSha256) && env.HR_REAL_PORTRAIT_MANIFEST_SHA256 === manifestSha256
    && id(taskId) && env.HR_REAL_PORTRAIT_TASK_ID === taskId);
  const dir = directory(dirname(file)), bytes = read.bytes(file);
  need(sha(bytes) === manifestSha256);
  const portrait = JSON.parse(decode(bytes)), consent = portrait.realPersonConsent;
  need(portrait.schemaVersion === "workloom.portrait-reuse-manifest/v1"
    && consent.schemaVersion === "workloom.real-portrait-consent/v1" && consent.modelId === "happywan"
    && consent.purpose === "video-reference-only" && consent.taskId === taskId && consent.tenantId === tenantId
    && consent.workspaceId === workspaceId && typeof consent.ownerStatement === "string" && consent.ownerStatement.trim()
    && portrait.approvedSelection.rawIntent === original.intent && portrait.characters.length === 1
    && portrait.characters[0].id === brief.character && portrait.characters[0].authorization.status === "real-authorized");
  const workDir = directory(join(root, "workspaces", workspaceId));
  need(equal(read.json(join(dir, ".real-portrait-" + sha(taskId) + ".json")), {
    schemaVersion: "workloom.real-portrait-project/v1", tenantId, workspaceId, taskId,
    modelId: "happywan", projectId, workDir, manifestSha256,
  }));
  need(!present(join(workDir, "gates", projectId)));
}

function checkFailure({ archive, stage, studioError }, read, dir, scope, startedAt) {
  const meta = read.json(join(dir, "attempt-1.meta.json"));
  const errorClass = "GATE_REJECTED", stageId = "preproduction", attempt = 1;
  // Only a completed negative producer verdict has this suffix. Transport,
  // malformed-response and unverified verdicts share the prefix, never the suffix.
  const prefix = "MARKETING_SUPPORT_REJECTED: 原文支持关系未通过：";
  const suffix = "（所有证据批次需通过且评分≥85）";
  need(typeof studioError === "string" && studioError.length <= 500 && studioError.startsWith(prefix)
    && studioError.endsWith(suffix) && studioError.slice(prefix.length, -suffix.length).trim()
    && !/[\r\n]|RECEIPT_UNVERIFIED|unknown_receipt|尚未核实|回执不明|超时|timeout|评审结果结构非法/iu.test(studioError)
    && stage.errorClass === errorClass && stage.errorMsg === studioError && meta.errorClass === errorClass
    && meta.stack.split(/\r?\n/u, 1)[0] === "SubmissionError: " + studioError);
  const lines = decode(read.bytes(join(archive.archiveRoot, "events.jsonl"))).split("\n");
  need(lines.pop() === "" && lines.length === 3);
  const events = lines.map(line => JSON.parse(line));
  const [run, start, failure] = events;
  need(equal(events, archive.recentEvents) && run.kind === "run.started" && run.runId === scope.runId && run.pipelineKind === "marketing"
    && equal(start, { ts: start.ts, kind: "stage.start", stageId, attempt, runId: scope.runId })
    && equal(failure, { ts: failure.ts, kind: "stage.failed", stageId, attempt, errorClass, errorMsg: studioError })
    && Date.parse(run.ts) <= Date.parse(startedAt) && Date.parse(startedAt) <= Date.parse(start.ts)
    && Date.parse(start.ts) <= Date.parse(meta.failedAt) && Date.parse(meta.failedAt) <= Date.parse(failure.ts));
  return meta.failedAt;
}

// JSON canonicalization can change key enumeration order in the parsed data.
// Only the order of *distinct* policy exclusions is immaterial. Preserve each
// original pointer, reason and value, and all ordered citation evidence.
function exclusionsByPointer(items) {
  need(Array.isArray(items));
  const indexed = new Map();
  for (const item of items) {
    need(typeof item.pointer === "string" && item.pointer.startsWith("/") && !indexed.has(item.pointer));
    indexed.set(item.pointer, item);
  }
  return indexed;
}

function checkExtraction({ scope, dir, read, metadata }, validators) {
  const extraction = read.json(join(dir, "attempt-1.marketing-A1.extraction-1.json"));
  const review = read.json(join(dir, "attempt-1.marketing-A1.review.json"));
  const { sources, productQuery, facts } = review;
  const { brief, dataMining } = metadata;
  const query = { name: dataMining?.name ?? brief.product, brand: dataMining?.brand ?? brief.brand?.name,
    category: dataMining?.category ?? brief.category, model: dataMining?.model };
  const expected = Object.fromEntries(Object.entries(query).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [k, v.trim()]));
  need(extraction.schemaVersion === "workloom.marketing-extraction/v6" && extraction.stage === "A1" && extraction.attempt === 1
    && extraction.status === "accepted" && extraction.error === null && extraction.response.success === true
    && equal(extraction.scope, scope) && equal(review.scope, scope) && facts.stage === "A1" && facts.status === "source_bound"
    && expected.name && equal(productQuery, expected) && Array.isArray(sources) && sources.length >= 1 && sources.length <= 3);
  const folder = directory(join(dir, "attempt-1.marketing-sources"));
  need(readdirSync(folder).length === 2 * sources.length);
  for (const source of sources) {
    const { sourceId, finalUrl, rawSha256, textSha256, text } = source;
    need(sourceId === "SRC-" + sha(finalUrl + "\n" + textSha256).slice(0, 24));
    const raw = read.bytes(join(folder, sourceId + ".raw")), excerpt = read.bytes(join(folder, sourceId + ".txt"));
    need(raw.length === source.bytes && sha(raw) === rawSha256 && sha(excerpt) === textSha256 && excerpt.equals(Buffer.from(text)));
  }
  const divider = "本次查询线索（不是事实）：" + canonical(productQuery) + "\n当前阶段：A1\n";
  const parts = extraction.prompt.split(divider);
  need(parts.length === 2 && parts[0].trim());
  const request = JSON.parse(parts[1]);
  const { filterUnsafeMarketingExtraction, validateStageFacts, resolveMarketingExtraction, quoteIndexedSources } = validators;
  need(equal(request.sources, quoteIndexedSources(sources, true)));
  const { content, data } = extraction.response;
  need(typeof content === "string");
  const response = JSON.parse(content);
  need(equal(response, data));
  const filtered = filterUnsafeMarketingExtraction("A1", response, { productQuery });
  const resolved = resolveMarketingExtraction(filtered.value, sources, true);
  need(equal(exclusionsByPointer(filtered.exclusions), exclusionsByPointer(extraction.hostPolicyExclusions))
    && equal(resolved.bindings, extraction.citationBindings));
  const checked = validateStageFacts("A1", resolved.extraction, sources);
  // The support reviewer receives source claims only. Image metadata conveys no grant.
  checked.payload.images = [];
  checked.claims = checked.claims.filter(item => !item.pointer.startsWith("/images/"));
  need(equal(checked, facts));
}

function originals(context, validators) {
  const { service, receipt, archive, stage } = context;
  const env = process.env, root = directory(env.WORKLOOM_EDIT_STUDIO_ROOT), read = reader();
  const { projectId, runId } = receipt, { manifest, archiveRoot } = archive;
  const { workspaceId } = manifest;
  need(service.videoStudio.workDirSha256 === sha(root) && service.videoStudio.serviceFilm === 1
    && service.videoStudio.preproductionCheckpoint === 1 && service.videoStudio.deferRender === true
    && receipt.pipeline === "marketing" && id(projectId) && id(runId) && id(workspaceId)
    && archive.archiveExists === true && archive.projectId === projectId && archive.pendingApprovalId === null
    && archive.stages.length === 1 && equal(archive.stages[0], stage) && stage.runId === runId
    && stage.attempt === 1 && stage.stageId === "preproduction" && stage.status === "failed"
    && stage.outputRef === null && stage.outputSha256 === null
    && archiveRoot === join(root, "archive", workspaceId, projectId));
  directory(archiveRoot);
  need(equal(manifest, read.json(join(archiveRoot, "manifest.json"))) && manifest.schemaVersion === "production-archive/v1"
    && manifest.projectId === projectId && manifest.pipelineKind === "marketing" && manifest.projectIdentity.kind === "marketing"
    && !manifest.identityDrifts?.length && equal(Object.keys(manifest.ledger), ["preproduction"])
    && manifest.ledger.preproduction.attempt === 1 && manifest.ledger.preproduction.status === "failed");
  const dir = directory(join(archiveRoot, "stages/preproduction"));
  need(equal(readdirSync(dir).sort(), ["attempt-1.input.json", "attempt-1.marketing-A1.extraction-1.json",
    "attempt-1.marketing-A1.review.json", "attempt-1.marketing-sources", "attempt-1.meta.json"]));
  const { stageId, attempt, input, startedAt } = read.json(join(dir, "attempt-1.input.json"));
  const { sha256, ...snapshot } = input.resumeSnapshot;
  const { request, scope: baseScope } = snapshot;
  const original = originalJob(context, read, root, env);
  need(stageId === "preproduction" && attempt === 1 && input.pipelineKind === "marketing" && input.isMarketing === true
    && snapshot.schemaVersion === "workloom.preproduction-resume-input/v1" && sha(canonical(snapshot)) === sha256
    && snapshot.projectCreatedAt && snapshot.projectCreatedAt === manifest.projectIdentity.createdAt
    && id(baseScope.tenantId) && equal(baseScope, { tenantId: baseScope.tenantId, workspaceId, projectId, runId })
    && request.isMarketing === true && request.rawIntent === original.intent && typeof request.intent === "string"
    && request.intent.trim() && equal(request.metadata.brief, original.metadata.brief));
  const scope = { ...baseScope, attempt }, { metadata } = request, { brief } = metadata;
  const attemptFailedAt = checkFailure(context, read, dir, scope, startedAt);
  checkBindings({ root, scope, original, metadata, read, env });
  checkExtraction({ scope, dir, read, metadata }, validators);
  return { records: read.records, taskId: env.CODEX_VIDEO_RUN_ID, attemptStartedAt: startedAt, attemptFailedAt,
    scopeVideo: { seconds: brief.duration, ratio: brief.aspectRatio, resolution: brief.productionRequirements.resolution } };
}

export async function verifyA1Restart(context) {
  let proof, validators;
  try {
    // Keep ordinary status, planning and continuation independent of server modules.
    validators = { ...await import("../../../apps/server/src/video/marketing-facts.ts"),
      ...await import("../../../apps/server/src/video/marketing-quote-index.ts") };
    proof = originals(context, validators);
  } catch { throw new WorkflowError("A1_RESTART_EVIDENCE_UNVERIFIED"); }
  const { records, ...bounds } = proof;
  try {
    need(await verifyA1Budget({ ...context.a1, ...bounds, env: process.env }) === true);
  } catch { throw new WorkflowError("A1_RESTART_BUDGET_UNVERIFIED"); }
  try {
    need(equal(originals(context, validators).records, records));
    return true;
  } catch { throw new WorkflowError("A1_RESTART_EVIDENCE_UNVERIFIED"); }
}
