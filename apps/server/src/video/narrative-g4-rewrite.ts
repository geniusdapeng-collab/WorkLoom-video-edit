/**
 * A rejected G6 is not an approved source. This server-only path recovers
 * the complete G4 plan and the edit points of its first writing pass for
 * a NEW reviewed composition. No client input, accepted fields, approvals,
 * render payload, historical semantic fixes or qualifications are returned.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import {
  promptContractManifestHash, promptFieldPolicy, SHOT_FIELD_SCHEMA_V2, validatePromptContract, type PromptContract,
} from "@hyperreality/video-studio";
import { verifiedResumeRequest } from "./archive-resume.js";
import { scopedQuery } from "./gen/db.js";
import type { readNarrativeDraftSource } from "./narrative-draft-source.js";

type Source = Parameters<typeof readNarrativeDraftSource>[0];
type Row = Record<string, unknown>;
const identifier = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,120}$/u.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
class RewriteError extends Error {}
function need(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new RewriteError("NARRATIVE_PLAN_" + reason);
}
function obj(v: unknown): Row {
  need(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function list(v: unknown, length: number) {
  need(Array.isArray(v) && v.length === length, "COUNT");
  return v.map(obj);
}
const json = (s: string) => obj(JSON.parse(s, (key, value) => {
  need(!["__proto__", "constructor", "prototype"].includes(key), "KEY");
  return value;
}));
async function bytes(file: string, hash: unknown) {
  need(await realpath(file) === file && digest(hash), "PATH");
  const h = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await h.stat();
    need(stat.isFile() && stat.size > 0 && stat.size <= 8_000_000 && stat.nlink === 1, "FILE");
    const data = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < data.length) {
      const r = await h.read(data, n, data.length - n, n);
      if (!r.bytesRead) break;
      n += r.bytesRead;
    }
    const raw = data.subarray(0, n);
    need(n === stat.size && createHash("sha256").update(raw).digest("hex") === hash
      && await realpath(file) === file, "DIGEST");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } finally { await h.close(); }
}

const steps = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"] as const;
const actions = ["theme.confirm", "insight.confirm", "prd.confirm", "prompt.confirm"];
async function report(root: string, relative: string, gate: Row, i: number) {
  const gateKey = steps[i]!, approved = i < 3, outcome = approved ? "passed" : "blocked";
  need(gate.gate === gateKey && gate.via === "llm" && gate.model === "deepseek-flash"
    && gate.approved === approved && gate.status === outcome && gate.rerun === false && gate.degraded === false, "GATE");
  const proof = assertSystemAutoApprovalReceipt(gate.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey, outcome,
  });
  const name = gateKey + ".md", sha256 = proof.artifactSha256;
  need(proof.action === actions[i] && proof.factHash === sha256 && proof.expectedFactHash === sha256
    && equal(proof.evidenceRefs, [{ id: "gate:" + gateKey, kind: "file", sha256, ref: relative + "/" + name }]), "PROOF");
  const file = path.join(root, name);
  if (approved) {
    need(equal(gate.hardFailures, []) && equal(gate.evidence, [{ path: file, sha256, scope: "complete-text" }])
      && proof.checks.every(c => c.status === "passed" || c.status === "not_applicable")
      && obj(gate.dispatchEvidence).receiptUnverified === false && Array.isArray(gate.receipts) && gate.receipts.length
      && gate.receipts.map(obj).every(r => r.finishReason === "stop" && digest(r.requestHash) && digest(r.responseHash)), "APPROVAL");
  }
  return bytes(file, sha256);
}

/** Parse only the complete unmodified native pre-review report. No reconstruction
 * from a partial field patch or local timed-writing scratch directory. */
export function reviewCuts(source: string, scenes: Row[], contracts: PromptContract[], brief: Row) {
  const [head, ...parts] = source.split("\n\n### ");
  const schema = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields;
  need(head === "# 提示词审核报告\n\n本次不制作片头卡。保留开场动作及每镜 20 个内容字段，以下是逐镜提示词原文。"
    && parts.length > 0 && parts.length === scenes.length && scenes.length === contracts.length, "REPORT");
  let total = 0;
  const shots = parts.map((part, i) => {
    const match = /^(S[1-9]\d*)（([a-z_]+)，([1-9]\d*) 秒）\n\n~~~text\n\n([^~]+)\n\n~~~$/u.exec(part);
    const ct = contracts[i]!, scene = scenes[i]!;
    need(match && match[1] === "S" + (i + 1) && ct.shotId === match[1] && match[0] === part
      && scene.sequence === i + 1 && !scene.dialogue && Number(match[3]) === scene.duration, "EDIT");
    const prompt = match[4]!, duration = Number(match[3]), rows = prompt.split("\n");
    need(rows.length === schema.length && !/[\r\0]|:\/\/|data:|PENDING_GENERATION/iu.test(prompt), "TEXT");
    const fields: Record<string, string> = {};
    for (const [k, field] of schema.entries()) {
      const marker = String(k + 1).padStart(2, "0") + ".【" + field.label + "】";
      const line = rows[k]!;
      need(line.startsWith(marker) && line.slice(marker.length).trim() && !/[【】]/u.test(line.slice(marker.length)), "FIELD");
      fields[field.key] = line.slice(marker.length);
    }
    const p = ct.request.parameters;
    need(ct.fieldSchema === SHOT_FIELD_SCHEMA_V2 && ct.fieldCount === 20 && validatePromptContract(ct).valid
      && ct.request.inputMode === "text" && ct.request.provider === "happywan" && ct.request.modelId === "happywan"
      && ct.request.providerModel === "happywan" && ct.request.shotId === ct.shotId
      && ct.bindings.every(b => !b.assets?.length) && p.duration_sec === duration && p.aspect_ratio === brief.aspectRatio
      && p.resolution === "480p" && p.fps === 24 && p.generate_audio === true && p.negative_prompt === fields.negative
      && fields.constraint === brief.aspectRatio + "画幅，480p分辨率，24fps，MP4格式"
      && /^无人物出场，/u.test(fields.character!) && fields.dialogue === "无台词。"
      && [fields.portraits, fields.costume, fields.makeup].every(v => /^无角色出场，(?:本字段)?不适用。?$/u.test(v!)), "LOCK");
    total += duration;
    return { shotId: ct.shotId, duration, sceneType: match[2]!, prompt, fields };
  });
  need(total === brief.duration, "DURATION");
  return shots;
}

async function load(input: Source, inputDigest: string) {
  const { scope, app, sourceAttempt: attempt, currentAttempt, projectId, sourceOutputSha256, projectCreatedAt } = input;
  need([scope.tenantId, scope.workspaceId, projectId].every(identifier) && digest(sourceOutputSha256)
    && digest(inputDigest) && Number.isSafeInteger(attempt) && attempt > 0 && Number.isSafeInteger(currentAttempt)
    && currentAttempt > attempt && path.isAbsolute(input.workDir), "SCOPE");
  const rows = await scopedQuery<Row>(app, scope,
    "SELECT r.id,r.run_id,r.input_ref,r.output_ref,r.output_sha256,p.created_at FROM production_stage_runs r " +
    "JOIN video_projects p ON p.workspace_id=r.workspace_id AND p.id=r.project_id " +
    "JOIN workspaces w ON w.id=p.workspace_id AND w.tenant_id=$1 " +
    "JOIN production_stage_runs c ON c.workspace_id=r.workspace_id AND c.project_id=r.project_id " +
    "AND c.stage_id=r.stage_id AND c.attempt=$5 AND c.pipeline_run_id IS NULL AND c.status='running' " +
    "WHERE r.workspace_id=$2 AND r.project_id=$3 AND r.attempt=$4 AND p.kind='narrative' " +
    "AND r.stage_id='preproduction' AND r.pipeline_run_id IS NULL AND r.status='failed' " +
    "AND r.error_class='BUG' AND r.error_msg LIKE 'blocked(G6_PROMPT %' AND r.finished_at IS NOT NULL AND r.output_sha256=$6 " +
    "AND NOT EXISTS (SELECT 1 FROM render_jobs j WHERE j.workspace_id=r.workspace_id AND j.project_id=r.project_id) " +
    "AND NOT EXISTS (SELECT 1 FROM production_qualifications q WHERE q.tenant_id=$1 AND q.workspace_id=r.workspace_id " +
    "AND q.project_id=r.project_id AND q.status <> 'failed') " +
    "AND NOT EXISTS (SELECT 1 FROM production_stage_runs n WHERE n.workspace_id=c.workspace_id " +
    "AND n.project_id=c.project_id AND n.stage_id=c.stage_id AND n.pipeline_run_id IS NULL AND n.id<>c.id " +
    "AND (n.attempt>c.attempt OR n.status IN ('running','interrupted','done') OR n.error_class='RECEIPT_UNVERIFIED'))",
    [scope.tenantId, scope.workspaceId, projectId, attempt, currentAttempt, sourceOutputSha256]);
  const r = rows[0], stem = "stages/preproduction/attempt-" + attempt;
  need(rows.length === 1 && r && identifier(r.id) && identifier(r.run_id) && r.input_ref === stem + ".input.json"
    && r.output_ref === stem + ".output.json" && r.output_sha256 === sourceOutputSha256
    && new Date(r.created_at as Date).toISOString() === projectCreatedAt, "LEDGER");
  const pin = { ...scope, projectId, runId: r.run_id };
  const base = await realpath(input.workDir);
  const archive = path.join(base, "archive", scope.workspaceId, projectId);
  const envelope = json(await bytes(path.join(archive, r.input_ref), inputDigest));
  const request = verifiedResumeRequest(envelope, { scope: pin, attempt, createdAt: projectCreatedAt, isMarketing: false });
  const meta = input.resolvedMetadata, brief = obj(meta.brief), req = obj(brief.productionRequirements);
  const selection = obj(meta.builtinCharacterSelection);
  need(request && equal(request, input.resumeRequest) && equal(request.metadata.brief, brief)
    && equal(request.metadata.pipelineRoute, meta.pipelineRoute) && obj(meta.pipelineRoute).kind === "narrative"
    && request.rawIntent === meta.customerOriginalIntent && equal(obj(envelope.input).scenePolicy, meta.scenePolicySelection)
    && obj(meta.scenePolicySelection).id === null && !meta.scenePolicy && selection.mode === "none"
    && equal(selection.characters, []) && meta.hasPerson === false && meta.noCharacters === true && equal(meta.characters, [])
    && request.metadata.creativeIntensity === meta.creativeIntensity && typeof meta.creativeIntensity === "number"
    && meta.creativeIntensity >= 0 && meta.creativeIntensity <= 1
    && Object.keys(request.metadata).every(k => ["brief", "pipelineRoute", "creativeIntensity"].includes(k))
    && Object.keys(brief).every(k => ["title","description","purpose","tone","platform","aspectRatio","duration",
      "videoModelId","character","audio","requirements","productionRequirements"].includes(k))
    && !/(:\/\/|data:|PENDING_GENERATION)/iu.test(JSON.stringify(brief))
    && brief.videoModelId === "happywan" && brief.audio === true && brief.character === "none"
    && (brief.aspectRatio === "16:9" || brief.aspectRatio === "9:16")
    && equal(req, { resolution: "480p", frameRate: 24, subtitleMode: "burned", nativeAudio: true,
      speechPolicy: "none", openWithCover: false, coverDelivery: "standalone", titleCard: false, durationToleranceFrames: 1 }), "REQUEST");
  const output = json(await bytes(path.join(archive, r.output_ref), sourceOutputSha256));
  const a = obj(output.productionEvidence), gates = list(a.gates, 4);
  need(output.success === false && output.degraded === false && !output.narrativeRevision && !output.promptsRef
    && !output.cliShotlistRef && !output.approvedSourceAdoption && equal(a, { ...pin, attempt,
      schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker", pipelineKind: "narrative", gates }), "AUTHORITY");
  const v = obj(output.vendorConfirmations), prd = obj(obj(v.prd).prd), requirements = obj(obj(v.requirementList).requirementList);
  const cast = obj(obj(requirements._workloomRequirementContract).cast);
  need(obj(v.creativeTheme).approved === true && obj(v.requirementList).approved === true && obj(v.prd).approved === true
    && obj(v.prompts).approved === false && requirements.creativeIntensity === meta.creativeIntensity
    && equal(requirements.characters, []) && cast.mode === "none" && equal(cast.characters, []) && equal(cast.selection, selection)
    && obj(prd._workloomNarrativeContractNormalization).castMode === "none" && equal(obj(prd.characterSystem).characters, []), "CAST");
  const relative = "gates/" + projectId + "/attempt-" + attempt;
  const root = path.join(base, "workspaces", scope.workspaceId, relative);
  const reports = await Promise.all(gates.map((g, i) => report(root, relative, g, i)));
  const g = gates[3]!, q = obj(g.promptQuality), e = obj(q.evidence), hashes = obj(e.sha256);
  need(q.mode === "enforce" && q.status === "stalled" && q.g6Eligible === false && q.renderEligible === false
    && q.decisionId === g.decisionId && identifier(g.decisionId) && reports[3] === obj(v.prompts).report
    && Array.isArray(e.contracts) && e.contracts.length > 0 && e.contracts.length <= 150, "REFUSAL");
  const dir = path.join(root, "prompt-quality");
  const contracts: PromptContract[] = [];
  for (const ref of e.contracts.map(obj)) {
    need(identifier(ref.shotId) && ref.path === path.join(dir, "prompt-contract-" + ref.shotId + ".json"), "REF");
    const contract = json(await bytes(ref.path, ref.sha256));
    need(equal(contract, ref.contract) && contract.shotId === ref.shotId, "CONTRACT");
    contracts.push(contract as unknown as PromptContract);
  }
  const decision = json(await bytes(path.join(dir, "prompt-quality-decision.json"), hashes.decision));
  need(decision.runId === r.run_id && decision.id === g.decisionId && decision.status === "rejected"
    && decision.authority === "llm_review" && decision.gateId === "G6_PROMPT"
    && decision.artifactManifestHash === promptContractManifestHash(contracts)
    && Array.isArray(decision.findings) && decision.findings.some(f => obj(f).blocking === true), "DECISION");
  const scenes = list(obj(prd.scenePlan).scenes, contracts.length);
  const shots = reviewCuts(reports[3]!, scenes, contracts, brief);
  const notice = "本次为上轮 G6 退稿后的重新创作。下文仅为原始策划依据，原审核结论不沿用。以本轮连戏说明落实光学与运动，原始需求及镜序时长不变。\n";
  return { sourceStageRunId: r.id, runId: r.run_id,
    reports: { G2_THEME: notice + reports[0], G3_INSIGHT: notice + reports[1], G4_PRD: notice + reports[2] },
    shots, stages: { rejectedDecision: decision.id, planningInputSha256: inputDigest } };
}

export async function readG4Rewrite(input: Source, inputDigest: string) {
  try {
    const { app, ...snapshot } = input;
    return await load({ ...structuredClone(snapshot), app }, inputDigest);
  } catch (err) {
    if (err instanceof RewriteError) throw err;
    throw new RewriteError("NARRATIVE_PLAN_UNVERIFIED");
  }
}
