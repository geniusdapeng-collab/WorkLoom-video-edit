/** A Studio run is immutable history. Only the scoped archive can link it
 * to a more recent run, and only a complete, signed batch opens local post. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hasCinematographyProof, verifyServiceSignature } from "./service-film-receipt.mts";
import { WorkflowError } from "./edit-service-session.mjs";
import { continueNativeFilm, readFilmContinuation } from "./codex-video-film.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const id = value => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(value) && !value.includes("..");
const requireMatch = (value, code) => { if (!value) throw new WorkflowError(code); };
const statuses = new Set(["unsubmitted", "review_blocked", "approval_pending", "approval_expired", "qualified", "reserved", "rendering",
  "ingesting", "reconciliation_required", "failed", "ingested", "unverified"]);

export function requireRenderSigning(service) {
  if (service.videoStudio?.serviceFilm !== 1) return;
  const signing = service.videoStudio.renderSigning;
  requireMatch(signing?.ready === true && typeof signing.publicKey === "string"
    && /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/u.test(signing.publicKey), "QUALIFICATION_SIGNING_UNAVAILABLE");
}

// A producer retry can keep the worker runId. Only distinct consecutive
// attempt numbers after a failed attempt establish such a continuation.
function attemptHistory(archive, originalRunId, currentRunId) {
  if (archive?.archiveExists !== true || !Array.isArray(archive.stages)) return null;
  const history = archive.stages.filter(row => row?.stageId === "preproduction").sort((a,b) => a.attempt - b.attempt);
  if (history.some((r,i) => !Number.isSafeInteger(r.attempt) || r.attempt < 1 || r.attempt === history[i-1]?.attempt)) return null;
  const first = history.findIndex(row => row.runId === originalRunId);
  if (first < 0 || history.at(-1)?.runId !== currentRunId) return null;
  const seen = new Set(history.slice(0,first).map(row => row.runId));
  const rows = history.slice(first);
  for (const [i, row] of rows.entries()) {
    const previous = rows[i-1];
    if (!id(row.runId) || (previous && previous.attempt + 1 !== row.attempt)
      || (seen.has(row.runId) && (previous?.runId !== row.runId || previous.status !== "failed"))
      || (!["failed", "interrupted", "done"].includes(row.status) && !(row.status === "running" && i === rows.length - 1))) {
      return null;
    }
    seen.add(row.runId);
  }
  return rows;
}

/** Restrict the denominator to runs between this job and the current run.
 * Success followed by revision is not a failed first generation. */
export function preproductionMetrics(archive, originalRunId, currentRunId) {
  const rows = attemptHistory(archive, originalRunId, currentRunId);
  if (!rows) return "unknown";
  const failed = rows.filter(r => r.status === "failed");
  const prior = rows.slice(0,-1);
  return { attempts: rows.length, failed: failed.length, interrupted: rows.filter(r => r.status === "interrupted").length,
    retriesAfterFailure: prior.filter(r => ["failed", "interrupted"].includes(r.status)).length,
    revisionsAfterSuccess: prior.filter(r => r.status === "done").length,
    gateRejections: failed.every(r => typeof r.errorClass === "string" && !!r.errorClass)
      ? failed.filter(r => r.errorClass === "GATE_REJECTED").length : "unknown",
    firstPass: rows[0].status === "running" ? "unknown" : rows[0].status === "done" };
}

// Only project counts can cross the CLI boundary. Missing evidence stays unknown.
function renderMetrics(raw) {
  const fields = ["approvalPending", "approvalExpired", "approvalConsumed", "dispatchStarts", "additionalDispatches",
    "acceptedTasks", "uncertainSubmissions", "ingestedShots"];
  if (!raw || ![true, false, "unknown"].includes(raw.firstPass)
    || fields.some(key => !Number.isSafeInteger(raw[key]) || raw[key] < 0)) return "unknown";
  return { ...Object.fromEntries(fields.map(key => [key, raw[key]])), firstPass: raw.firstPass };
}

export async function latestProjectRun(receipt, initial, call) {
  const { projectId } = receipt;
  const archive = await call("video.studio.archive", { projectId });
  requireMatch(archive?.projectId === projectId && Array.isArray(archive.stages), "STUDIO_ARCHIVE_MISMATCH");
  const stages = archive.stages.filter(row => row?.stageId === "preproduction").sort((a, b) => b.attempt - a.attempt);
  const latest = stages[0];
  if (!latest) return { archive, actual: initial, link: {} };
  const history = attemptHistory(archive, receipt.runId, latest.runId);
  requireMatch(history, "STUDIO_RETRY_UNVERIFIED");
  const original = history[0];
  if (latest.runId === receipt.runId) return { archive, actual: initial, link: {
    originalAttempt: original.attempt, currentAttempt: latest.attempt } };
  const actual = await call("video.studio.status", { runId: latest.runId });
  requireMatch(actual?.runId === latest.runId && actual.projectId === projectId, "STUDIO_RETRY_UNVERIFIED");
  return { archive, actual, link: { originalRunId: receipt.runId, originalAttempt: original.attempt,
    originalStudioStatus: initial.status, runId: latest.runId, currentAttempt: latest.attempt } };
}

// The optional camera trace is separate from technical delivery. Only
// exact matches to signed shot/payload identities may claim retained text.
function cameraEvidence(result, shots, bytes, publicKey) {
  const trace = result.cinematography;
  if (!Array.isArray(trace)) return {};
  const signed = hasCinematographyProof(bytes, publicKey, trace, result.cinematographySignature);
  const hash = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
  const cinematography = shots.map(({ shotId, payloadHash }, i) => {
    const row = trace[i];
    const base = { shotId, payloadHash, visualReview: "unverified" };
    const missing = { ...base, status: "unverified", skills: [] };
    if (!signed || trace.length !== shots.length || row?.shotId !== shotId || row.payloadHash !== payloadHash
      || row.visualReview !== "unverified" || !Array.isArray(row.skills)) return missing;
    if (row.status === "not_applicable" && !row.skills.length) return { ...missing, status: "not_applicable" };
    if (row.status !== "retained" || row.skills.length < 1 || row.skills.length > 2
      || !row.skills.every(v => id(v?.skillId) && hash(v.instructionHash) && hash(v.techniqueHash))
      || new Set(row.skills.map(v => v.skillId)).size !== row.skills.length) return missing;
    return { ...base, status: "retained", skills: row.skills.map(({ skillId, instructionHash, techniqueHash }) =>
      ({ skillId, instructionHash, techniqueHash })) };
  });
  return { cinematography };
}

export async function readServiceProgress({ call, service, receipt, source }) {
  const { projectId, runId } = receipt, { attempt } = source;
  const result = await call("video.production.serviceFilm", { projectId, runId, attempt });
  requireMatch(result?.projectId === projectId && result.runId === runId && result.attempt === attempt
    && result.outputSha256 === source.outputSha256 && id(result.stageRunId)
    && Array.isArray(result.progress) && result.progress.length > 0
    && result.progress.every(shot => id(shot.shotId) && statuses.has(shot.state))
    && new Set(result.progress.map(shot => shot.shotId)).size === result.progress.length,
  "SERVICE_SOURCE_UNVERIFIED");
  const progress = result.progress.map(({ shotId, state }) => ({ shotId, state }));
  const metrics = renderMetrics(result.renderMetrics);
  const has = (...states) => progress.some(row => states.includes(row.state));
  if (!result.receipt) {
    const state = has("unverified", "reconciliation_required", "reserved") ? "render_unverified"
      : has("failed", "review_blocked", "approval_expired") ? "render_failed"
      : has("approval_pending") ? "awaiting_approval"
      : has("rendering", "ingesting") ? "rendering"
      : has("ingested", "qualified") ? "render_partial" : "preproduction_archived";
    return { state, progress, metrics };
  }
  requireRenderSigning(service);
  const bytes = Buffer.from(JSON.stringify(result.receipt) + "\n");
  const publicKey = service.videoStudio.renderSigning.publicKey;
  let p;
  try { p = verifyServiceSignature(bytes, publicKey); }
  catch { throw new WorkflowError("SERVICE_SOURCE_SIGNATURE_INVALID"); }
  requireMatch(progress.every(shot => shot.state === "ingested") && p?.projectId === projectId && id(p.workspaceId)
    && p.runId === runId && p.attempt === attempt && p.stageRunId === result.stageRunId && p.outputSha256 === result.outputSha256
    && p.promptsSha256 === result.promptsSha256 && Array.isArray(p.shots) && p.shots.length === progress.length
    && p.shots.every((shot, i) => shot.shotId === progress[i].shotId && /^[0-9a-f]{64}$/u.test(shot.payloadHash)),
  "SERVICE_SOURCE_MISMATCH");
  return { state: "service_post_ready", progress, metrics, workspaceId: p.workspaceId,
    postAllowed: result.postAllowed === true, ...cameraEvidence(result, p.shots, bytes, publicKey),
    serviceProof: { bytes, publicKey, mediaRootSha256: result.mediaRootSha256 } };
}

function projectDirectory(studioRoot, progress, receipt, source, create) {
  let folder = studioRoot;
  for (const segment of ["workspaces", progress.workspaceId, "service-film", receipt.projectId, "attempt-" + source.attempt]) {
    requireMatch(id(segment), "SERVICE_POST_SCOPE_INVALID");
    folder = join(folder, segment);
    if (!existsSync(folder) && !create) return null;
    if (create) {
      try { mkdirSync(folder, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const stat = lstatSync(folder);
    requireMatch(stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(folder) === folder
      && stat.uid === process.getuid?.(), "SERVICE_POST_SCOPE_INVALID");
  }
  requireMatch((lstatSync(folder).mode & 0o077) === 0, "SERVICE_POST_SCOPE_INVALID");
  return folder;
}

/** Server-side readback is deliberately opt-in. It never creates a directory,
 * runs the Film producer or exposes the private journal and media paths. */
export async function readProjectDelivery({ root, studioRoot, receipt, workspaceId, source, serviceProof, env }) {
  const stat = lstatSync(studioRoot);
  requireMatch(realpathSync(studioRoot) === studioRoot && stat.isDirectory() && stat.uid === process.getuid?.()
    && (stat.mode & 0o077) === 0, "EDIT_STUDIO_ROOT_INVALID");
  const job = projectDirectory(studioRoot, { workspaceId }, receipt, source, false);
  const journal = job && await readFilmContinuation({ root, env, receipt: { ...receipt, requestSha256: source.outputSha256 },
    receiptPath: join(job, "studio-start.json"), serviceProof });
  if (!journal) return { state: "service_post_ready", delivered: false };
  if (!journal.delivered) return { state: journal.state, delivered: false, errorCode: journal.errorCode };
  const { manifestSha256, durationSeconds, coverMode } = journal.delivery;
  return { state: "finished", delivered: true, manifestSha256, durationSeconds, coverMode,
    serviceReceiptSha256: journal.serviceReceiptSha256 };
}

/** A single, deterministic project+attempt journal is shared by all authorized
 * jobs resolving to the same archive. Original job receipts are never rewritten. */
export async function serviceFilmContinuation({ root, receipt, receiptPath, service, archive, source, progress, call,
  execute, sourceCommit, coverPlan, coverTitleLayer, recheck, env = process.env }) {
  const { serviceProof } = progress;
  const studioRoot = env.WORKLOOM_EDIT_STUDIO_ROOT ?? join(dirname(receiptPath), "studio");
  requireMatch(service.videoStudio.deferRender === true && service.videoStudio.workDirSha256 === sha(studioRoot)
    && realpathSync(studioRoot) === studioRoot && !lstatSync(studioRoot).isSymbolicLink()
    && (lstatSync(studioRoot).mode & 0o077) === 0
    && realpathSync(archive.archiveRoot) === join(studioRoot, "archive", progress.workspaceId, receipt.projectId),
  "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
  if (execute) requireMatch(progress.postAllowed === true, "SERVICE_POST_WRITE_DENIED");
  const job = projectDirectory(studioRoot, progress, receipt, source, execute);
  if (!job) return null;
  const opts = { root, receipt: { ...receipt, requestSha256: source.outputSha256 }, receiptPath: join(job, "studio-start.json"),
    serviceProof, env: { ...env, WORKLOOM_EDIT_STUDIO_ROOT: studioRoot } };
  const prior = await readFilmContinuation(opts);
  const refreshSource = async () => {
    const refreshed = await recheck();
    if (execute) requireMatch(refreshed.postAllowed === true, "SERVICE_POST_WRITE_DENIED");
    requireMatch(isDeepStrictEqual(refreshed.serviceProof, serviceProof), "SERVICE_SOURCE_CHANGED_BEFORE_FILM");
    return refreshed;
  };
  if (!execute || prior && !(coverPlan && prior.errorCode === "DELIVERY_COVER_DRAFT")) {
    if (prior?.delivered) await refreshSource();
    return prior;
  }
  requireMatch(sourceCommit && sourceCommit === service.sourceCommit, "EDIT_SERVICE_REVISION_MISMATCH");
  const production = await call("video.production.shots", { projectId: receipt.projectId });
  const result = await continueNativeFilm({ ...opts, service, archive, archiveReceipt: source, production,
    sourceCommit, refreshSource, coverPlan, coverTitleLayer, designDirectory: realpathSync(dirname(receiptPath)),
    resumeCover: Boolean(prior) });
  // Rendering and decoding may span a new project attempt. An older master
  // stays in that attempt's journal but cannot be reported as current.
  if (result?.delivered) await refreshSource();
  return result;
}
