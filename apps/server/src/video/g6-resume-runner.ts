/** Same-attempt adapter. Neither claims a new stage nor dispatches models. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import { ARCHIVE_SCHEMA_VERSION, ArchiveStore, classifyError, type StageContext, type StageRunner } from "@hyperreality/video-studio";
import { acquireProjectLease, archiveEnabled, archiveWorkDir, type ProjectLease } from "./archive-host.js";
import { verifiedResumeRequest, type PreproductionResumeRequest } from "./archive-resume.js";
import { commitContinuedStage, readContinuationCandidate } from "./continue-stage-commit.js";
import { verifyPortraitArchiveReuseAcceptance } from "./portrait-reuse-acceptance.js";
import { recoverCurrentCards } from "./recover-current-cards.js";

type Row = Record<string, unknown>;
type Scope = { tenantId: string; workspaceId: string };
type Identity = Parameters<typeof readContinuationCandidate>[0];
type Cards = ReturnType<typeof recoverCurrentCards>;
type Runner = Pick<StageRunner, "run" | "currentContext">;
export interface G6ResumeContext {
  lease: ProjectLease;
  projectId: string;
  runId: string;
  attempt: number;
  stageRunId: string;
  request: PreproductionResumeRequest;
  shots: Cards["shots"];
  cards: Cards;
  evidence: Row;
  gates: Row[];
  previousOutput: Row;
  failure: { errorClass: string | null; errorMsg: string | null; decisionId: string; outputSha256: string };
  continuationDir: string;
  runner: Runner;
}
export interface G6ResumeInput {
  projectId: string;
  expectedRunId: string;
  expectedAttempt: number;
  operatorId: string;
}

const component = (s: unknown): s is string => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(s);
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const json = (data: unknown) => Buffer.from(JSON.stringify(data, null, 2));
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error("G6_RESUME_" + code);
}
function row(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function parse(bytes: Buffer) {
  return row(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)));
}
async function read(file: string) {
  check(await realpath(file) === file, "PATH");
  const f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await f.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 8_000_000, "FILE");
    const data = await f.readFile();
    check(data.length === stat.size && await realpath(file) === file, "CHANGED");
    return data;
  } finally { await f.close(); }
}
async function absent(file: string) {
  try { await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("G6_RESUME_ALREADY_CLAIMED");
}
async function syncDir(dir: string) {
  const handle = await open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
async function publish(path: string, bytes: Buffer) {
  check(await realpath(dirname(path)) === dirname(path), "PATH");
  const f = await open(path, "wx", 0o600);
  try { await f.writeFile(bytes); await f.sync(); }
  finally { await f.close(); }
  await syncDir(dirname(path));
}

const actions = new Map([
  ["G2_THEME", "theme.confirm"], ["G3_INSIGHT", "insight.confirm"], ["G4_PRD", "prd.confirm"],
  ["G6_PROMPT", "prompt.confirm"], ["G7_FINAL", "preproduction.finalize"],
]);
async function verifyGate(gate: Row, dir: string, workDir: string, rejected = false) {
  const key = gate.gate;
  check(typeof key === "string" && actions.has(key) && gate.degraded === false
    && gate.approved === !rejected && (rejected ? ["failed", "blocked"].includes(String(gate.status)) : gate.status === "passed"),
    "GATE");
  const receipt = assertSystemAutoApprovalReceipt(gate.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey: key,
    outcome: rejected ? gate.status === "blocked" ? "blocked" : "repair" : "passed",
  });
  const report = join(dir, key + ".md"), hash = digest(await read(report));
  check(receipt.action === actions.get(key) && receipt.artifactSha256 === hash && receipt.expectedFactHash === hash
    && receipt.factHash === hash && equal(receipt.evidenceRefs, [{ id: "gate:" + key, kind: "file", sha256: hash,
      ref: relative(workDir, report) }]), "GATE_BINDING");
  check(!receipt.checks.some(c => c.status === "failed" && (c.repairClass === "reconcile"
    || ["budget", "qualification", "permission", "fence", "fact_hash"].includes(c.category)))
    && (gate.dispatchEvidence === undefined || row(gate.dispatchEvidence).receiptUnverified === false), "RECONCILE_REQUIRED");
  check(Array.isArray(gate.evidence) && gate.evidence.length, "EVIDENCE");
  for (const item of gate.evidence.map(row)) {
    check(item.scope === "complete-text" && typeof item.path === "string" && item.path.startsWith(dir + "/")
      && digest(await read(item.path)) === item.sha256, "EVIDENCE");
  }
  if (key !== "G6_PROMPT" && key !== "G7_FINAL") {
    check(gate.via === "llm" && gate.evidence.some(item => item.path === report && item.sha256 === hash)
      && Array.isArray(gate.receipts) && gate.receipts.length && row(gate.dispatchEvidence).invocations === gate.receipts.length
      && gate.receipts.map(row).every(r => r.finishReason === "stop" && typeof r.responseId === "string" && r.responseId.trim()
        && [r.requestHash, r.responseHash].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)))
      && row(gate.dispatchEvidence).receiptUnverified === false, "PREDECESSOR");
  }
}

async function recover(identity: Identity, expectedClaim?: Buffer) {
  const { scope, projectId, runId, attempt } = identity;
  const prior = await readContinuationCandidate(identity);
  const root = await realpath(archiveWorkDir());
  const store = new ArchiveStore(root, scope.workspaceId, projectId);
  const stem = "stages/preproduction/attempt-" + attempt;
  const main = join(store.root, stem);
  check(component(prior.id) && prior.input_ref === stem + ".input.json" && prior.output_ref === stem + ".output.json"
    && prior.created_at && /^[a-f0-9]{64}$/.test(prior.output_sha256), "SOURCE");
  const createdAt = new Date(prior.created_at).toISOString();
  const archive = await store.readManifest();
  check(archive && archive.schemaVersion === ARCHIVE_SCHEMA_VERSION && archive.pipelineKind === "narrative"
    && archive.projectIdentity?.kind === "narrative" && archive.projectIdentity.createdAt === createdAt
    && archive.ledger.preproduction?.status === "failed" && archive.ledger.preproduction.attempt === attempt, "ARCHIVE");
  const inputBytes = await read(main + ".input.json"), envelope = parse(inputBytes);
  const request = verifiedResumeRequest(envelope, {
    scope: { ...scope, projectId, runId }, isMarketing: false, createdAt, attempt,
  });
  check(request, "SNAPSHOT");
  const outputBytes = await read(main + ".output.json");
  check(digest(outputBytes) === prior.output_sha256, "OUTPUT");
  const previousOutput = parse(outputBytes);
  check(previousOutput.degraded !== true && !previousOutput.promptsRef && !previousOutput.cliShotlistRef
    && !previousOutput.promptContinuation && previousOutput.receiptUnverified !== true
    && (previousOutput.modelCallOutcomes === undefined || (Array.isArray(previousOutput.modelCallOutcomes)
      && previousOutput.modelCallOutcomes.every(call => row(call).dispatchOutcome === "verified-complete"))), "RECONCILE_REQUIRED");
  const workDir = join(root, "workspaces", scope.workspaceId);
  const gateDir = join(workDir, "gates", projectId, "attempt-" + attempt);
  const continuationDir = join(gateDir, "g6-continuation");
  // Presence alone is a barrier, even after a crash before a response was written.
  if (expectedClaim) check((await read(join(continuationDir, "claim.json"))).equals(expectedClaim), "CLAIM_CHANGED");
  else await absent(continuationDir);
  for (const suffix of ["meta", "prompts", "shotlist", "scene-policy-report"]) await absent(main + "." + suffix + ".json");
  const path = process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
  const sha256 = process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim();
  check(path && sha256 && /^[a-f0-9]{64}$/.test(sha256)
    && row(row(request.metadata.brief).constraints).portraitReuseSha256 === sha256, "PORTRAIT_MANIFEST");
  const inputSha256 = digest(inputBytes);
  const cards = recoverCurrentCards({ ...scope, projectId, runId, attempt, workDir, manifest: { path, sha256 },
    inputSha256, outputBytes, outputSha256: prior.output_sha256 });
  check(cards.copies.selectionReceipt.rawIntent === request.rawIntent, "INTENT");
  const evidence = row(previousOutput.productionEvidence);
  check(Array.isArray(evidence.gates), "GATES");
  const gates = evidence.gates.map(row);
  for (const [i, gate] of gates.entries()) await verifyGate(gate, gateDir, workDir, i === 3);
  const decisionId = gates[3]?.decisionId;
  check(typeof decisionId === "string" && decisionId.trim(), "DECISION");
  const failure = { errorClass: prior.error_class, errorMsg: prior.error_msg, decisionId, outputSha256: prior.output_sha256 };
  return { store, stem, workDir, prior, request, cards, evidence, gates, previousOutput, failure, continuationDir,
    stageInput: row(envelope.input), inputSha256 };
}
type Recovery = Awaited<ReturnType<typeof recover>>;

async function validateSuccess(output: Row, recovered: Recovery, identity: Identity) {
  const { continuationDir, workDir, gates, failure, prior } = recovered;
  const { projectId, runId, attempt } = identity;
  check(equal(output.promptContinuation, { runId, stageRunId: prior.id, attempt, sourceOutputSha256: failure.outputSha256,
    sourceDecisionId: failure.decisionId }), "LINEAGE");
  const list = row(output.productionEvidence).gates;
  check(Array.isArray(list) && list.length === 6, "GATES");
  const current = list.map(row);
  for (const old of gates.slice(0, 3)) check(current.some(item => equal(item, old)), "PREDECESSOR_CHANGED");
  const reuse = current.find(g => g.gate === "G5_PORTRAIT");
  check(reuse?.approved === true && reuse.status === "passed" && reuse.degraded === false
    && reuse.via === "archive-reuse-acceptance", "PORTRAITS");
  verifyPortraitArchiveReuseAcceptance({ workDir, projectId, proof: reuse.archiveReuse, evidence: reuse.evidence });
  for (const key of ["G6_PROMPT", "G7_FINAL"]) {
    const gate = current.find(g => g.gate === key);
    check(gate, "GATES");
    await verifyGate(gate, continuationDir, workDir);
    if (key === "G6_PROMPT") check(gate.supersedesDecisionId === failure.decisionId
      && row(gate.promptQuality).g6Eligible === true, "G6");
    else check(row(gate.renderEligibility).eligible === true, "G7");
  }
}

function stageAdapter(identity: Identity, saved: Recovery): Runner {
  let active: StageContext | null = null, used = false;
  const { projectId, attempt, runId, operatorId } = identity;
  const { store, stem, continuationDir: dir, prior } = saved;
  const scope = { stageId: "preproduction", projectId, attempt, runId, operatorId, stageRunId: prior.id, continued: true };
  const local = (file: string, data: unknown) => publish(join(dir, file), json(data));
  const allowed = new Set(["prompts", "shotlist", "scene-policy-report"].map(k => stem + "." + k + ".json"));
  const written = new Map<string, string>();
  const ctx: StageContext = {
    stageId: scope.stageId, attempt,
    async log(level, msg, data) {
      check(active === ctx, "INACTIVE");
      await store.appendJsonl("logs/preproduction.jsonl", { ...data, ...scope, level, msg });
    },
    async heartbeat(data) {
      check(active === ctx, "INACTIVE");
      await store.appendJsonl("events.jsonl", { ...data, ...scope, kind: "stage.heartbeat" });
    },
    async writeArtifact(ref, data, opts) {
      check(active === ctx && allowed.has(ref) && !written.has(ref), "ARTIFACT");
      const bytes = json(data);
      check(bytes.length <= (opts?.maxBytes ?? 4 * 1024 * 1024), "ARTIFACT_TOO_LARGE");
      await publish(join(dir, basename(ref)), bytes);
      const sha256 = digest(bytes);
      written.set(ref, sha256);
      return { sha256, bytes: bytes.length, truncated: false };
    },
  };
  return {
    currentContext: () => active,
    async run(stageId, input, fn) {
      check(stageId === scope.stageId && !used, "ALREADY_CLAIMED");
      used = true;
      const current = await recover(identity);
      check(equal(current.prior, prior) && current.inputSha256 === saved.inputSha256 && current.continuationDir === dir
        && equal(current.cards.shots, saved.cards.shots), "STALE");
      const proposed = typeof input === "function" ? input(ctx) : input;
      check(equal(parse(json(proposed)), current.stageInput), "INPUT_CHANGED");
      await mkdir(dir, { mode: 0o700 });
      try {
        await syncDir(dirname(dir));
        const claim = json({ ...scope, ...identity.scope, inputSha256: current.inputSha256,
          previousFailure: current.failure, claimedAt: new Date().toISOString() });
        await publish(join(dir, "claim.json"), claim);
        active = ctx;
        const result = await fn(ctx);
        active = null;
        const bytes = json(result);
        await publish(join(dir, "result.json"), bytes);
        const output = row(parse(bytes).output);
        if (output.success !== true || (result.outcome && result.outcome.status !== "done")) {
          await publish(join(dir, "failure.json"), bytes);
          await store.appendJsonl("events.jsonl", { ...scope, kind: "stage.continuation_failed", status: result.outcome?.status ?? "failed" });
          check(output.success === false, "OUTCOME");
          return output;
        }
        // A review may run long enough for an operator to revoke a permission or for a file to change.
        // Re-verify every original pin before copying any artifact into the canonical handoff.
        const final = await recover(identity, claim);
        check(equal(final.prior, prior) && final.inputSha256 === current.inputSha256 && final.continuationDir === dir,
          "SOURCE_CHANGED");
        await validateSuccess(output, final, identity);
        check(written.has(stem + ".prompts.json") && written.has(stem + ".shotlist.json")
          && output.promptsSha256 === written.get(stem + ".prompts.json")
          && output.cliShotlistSha256 === written.get(stem + ".shotlist.json"), "HANDOFF");
        for (const [ref, hash] of written) {
          const data = await read(join(dir, basename(ref)));
          check(digest(data) === hash, "ARTIFACT_CHANGED");
          await publish(join(store.root, ref), data);
        }
        await commitContinuedStage({ ...identity, stageRunId: prior.id, expectedOutputSha256: prior.output_sha256, output });
        return output;
      } catch (error) {
        try {
          await local("exception.json", { ...scope, failedAt: new Date().toISOString(), errorClass: classifyError(error),
            message: error instanceof Error ? error.message : String(error), artifacts: Object.fromEntries(written) });
        } catch (cause) { throw new AggregateError([error, cause], "G6_RESUME_FAILURE_ARCHIVE"); }
        throw error;
      } finally { active = null; }
    },
  };
}

/** Ownership of a successful lease transfers to the studio worker, including all asynchronous failure paths. */
export async function prepareG6Resume(scope: Scope, input: G6ResumeInput): Promise<G6ResumeContext> {
  const { projectId, expectedRunId: runId, expectedAttempt: attempt, operatorId } = input;
  check(archiveEnabled() && [scope.tenantId, scope.workspaceId, projectId, runId, operatorId].every(component)
    && Number.isSafeInteger(attempt) && attempt > 0 && operatorId !== "GUEST", "INPUT");
  const tenant = { tenantId: scope.tenantId, workspaceId: scope.workspaceId };
  const lease = await acquireProjectLease(tenant, projectId);
  check(lease, "BUSY");
  try {
    const identity = { scope: tenant, projectId, runId, attempt, operatorId, lease };
    const saved = await recover(identity);
    const { request, cards, gates, evidence, previousOutput, failure, continuationDir } = saved;
    return { lease, projectId, runId, attempt, stageRunId: saved.prior.id, request, cards, shots: cards.shots, gates,
      evidence, previousOutput, failure, continuationDir, runner: stageAdapter(identity, saved) };
  } catch (error) {
    try { await lease.release(); }
    catch (releaseError) { throw new AggregateError([error, releaseError], "G6_RESUME_RELEASE_FAILED"); }
    throw error;
  }
}
