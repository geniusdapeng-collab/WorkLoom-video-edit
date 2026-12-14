/** Reuse only the content decision. An expired token is never decoded, renewed or consumed. */
import path from "node:path";
import type pg from "pg";
import { eventHash } from "@workloom/base/workdata";
import type { ProducerVerdict } from "@hyperreality/video-studio";
import { g8ApprovalBinding, g8ApprovalBindingHash } from "./g8-approval.js";
import { canonicalRenderJson, renderSha256, type CompiledProviderRequest } from "./gen/compiled-request.js";
import type { Scope } from "./gen/db.js";
import { SubmissionError } from "./gen/submission-ledger.js";
import type { RenderScriptLike } from "./gen/submit.js";
import type { VideoGenParams } from "./gen/types.js";

type Json = Record<string, unknown>;
interface ReviewPin {
  shotId: string; qualificationId: string; approvalId: string; requestHash: string; payloadHash: string;
  qualificationSha256: string; reviewSha256: string; qualificationEventHash: string; approvalEventHash: string;
}
const ISSUER = "workloom.production-authority";
const sha = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
const text = (x: unknown): x is string => typeof x === "string" && Boolean(x.trim());
const same = (a: unknown, b: unknown) => a !== undefined && b !== undefined && canonicalRenderJson(a) === canonicalRenderJson(b);
function reject(reason: string): never { throw new SubmissionError("PRODUCTION_REVIEW_REUSE_UNVERIFIED", reason); }
function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) reject("原监制证据结构不完整");
  return value as Json;
}

/** Service-owned pins must come from an independent pre-expiry receipt and its verified
 * read-back. Never infer a pin from a client request or auto-select a passing row. */
export function productionReviewPin(env: NodeJS.ProcessEnv, projectId: string, shotId: string): ReviewPin | undefined {
  if (!projectId || env.WORKLOOM_RENDER_REUSE_REVIEW_PROJECT !== projectId) return;
  let values: unknown;
  try { values = JSON.parse(env.WORKLOOM_RENDER_REVIEW_PINS_JSON ?? ""); }
  catch { reject("服务缺少有效的原监制证据清单"); }
  if (!Array.isArray(values) || !values.length) reject("原监制证据清单为空");
  const pins = values.map(value => {
    const row = object(value);
    if (Object.keys(row).length !== 9 || !text(row.shotId) || !text(row.qualificationId) || !/^PQ-[a-f0-9]{8}$/.test(row.qualificationId)
      || !text(row.approvalId) || !/^apr-[a-f0-9]{20}$/.test(row.approvalId)
      || ![row.requestHash, row.payloadHash, row.qualificationSha256, row.reviewSha256, row.qualificationEventHash, row.approvalEventHash].every(sha)) {
      reject("原监制证据清单字段或摘要无效");
    }
    return row as unknown as ReviewPin;
  });
  for (const key of ["shotId", "qualificationId", "approvalId"] as const) {
    if (new Set(pins.map(pin => pin[key])).size !== pins.length) reject("原监制证据清单含重复身份");
  }
  return pins.find(pin => pin.shotId === shotId) ?? reject("本镜没有绑定原始监制证据");
}

interface CurrentRequest {
  scope: Scope; actor: string; root: string; script: RenderScriptLike;
  modelId: string; params: VideoGenParams; estimatedCny: number | null;
  mode: "manual" | "auto" | "batch"; compiled: CompiledProviderRequest;
  evidence: Json; reviewView: Json; reviewSha256: string;
  compile: (script: RenderScriptLike) => { requestHash: string; compiled: CompiledProviderRequest };
  read: (root: string, ref: string, hash: string) => Promise<Buffer>;
}
interface ReviewRow {
  id: string; seq: string; tenant_id: string; workspace_id: string; project_id: string; shot_id: string;
  source_stage_run_id: string; source_attempt: number; source_output_sha256: string; prompts_sha256: string;
  script_id: string | null; script_version: number | null; status: string; signature: string | null;
  issued_at: Date; expires_at: Date; issuer: string; created_by: string;
  model_id: string; provider: string; provider_model: string; request_hash: string; payload_hash: string;
  mode: string; params: VideoGenParams; compiled_request: CompiledProviderRequest; producer_verdict: ProducerVerdict;
  qualification_sha256: string;
}
interface NativeEvent {
  event_id: string; seq: string; prev_hash: string; hash: string; payload: Json;
}

function verifyEvent(event: NativeEvent | undefined, current: CurrentRequest, hash: string, who: Json, target: Json,
  action: string, after: Json): number {
  if (!event || !/^E-\d+$/.test(event.event_id) || event.hash !== hash
    || eventHash(event.prev_hash, event.payload) !== hash || event.payload.event_id !== event.event_id) {
    reject("原签发或授权请求事件摘要不一致");
  }
  const context = object(event.payload.context), decision = object(event.payload.decision);
  const time = Date.parse(String(context.time));
  if (context.tenant_id !== current.scope.tenantId || context.workspace_id !== current.scope.workspaceId
    || context.channel !== "inapp" || !Number.isFinite(time) || !same(event.payload.who, who)
    || !same(event.payload.object, target) || decision.action !== action || !same(decision.after, after)) {
    reject("原签发或授权请求事件未绑定同一执行与镜头");
  }
  return time;
}

function verifyPassed(row: ReviewRow, pin: ReviewPin) {
  const v = row.producer_verdict;
  const r = v?.receipts?.[0];
  if (row.id !== pin.qualificationId || row.qualification_sha256 !== pin.qualificationSha256
    || row.request_hash !== pin.requestHash || row.status !== "passed" || row.script_version !== 1
    || !row.signature || !/^[a-zA-Z0-9_-]{43}$/.test(row.signature)
    || !(row.issued_at < row.expires_at && row.expires_at.getTime() <= Date.now())
    || !v || "reviewReuse" in v || v.stage !== "prompt" || v.status !== "passed" || v.approved !== true
    || v.rerun !== false || v.degraded !== false || v.via !== "llm" || !text(v.model) || !text(v.reason)
    || typeof v.score !== "number" || !(v.score >= 80 && v.score <= 100) || !same(v.hardFailures, [])
    || v.evidence?.[0]?.sha256 !== pin.reviewSha256 || v.dispatchEvidence?.receiptUnverified !== false
    || v.dispatchEvidence.invocations !== 1 || v.receipts?.length !== 1 || !r || r.modelId !== v.model
    || r.finishReason !== "stop" || !text(r.responseId) || !sha(r.requestHash) || !sha(r.responseHash)
    || ![r.inputTokens, r.outputTokens].every(n => Number.isSafeInteger(n) && n > 0)) {
    reject("原始通过记录、监制理由或原生模型回执不完整");
  }
}

/** A failed call produced no new content judgement. Its budget remains unresolved.
 * Do not skip rejections, missing files, parse errors, partial receipts or unknown verdicts. */
function verifyTransportFailure(row: ReviewRow, original: ReviewRow) {
  const v = row.producer_verdict;
  if (row.status !== "unverified" || row.signature !== null || row.script_id !== null || row.script_version !== null
    || row.issued_at < original.expires_at || !v || v.stage !== "prompt" || v.status !== "unverified" || v.approved !== false
    || v.degraded !== true || v.rerun !== true || v.score !== 0 || v.via !== "fallback" || v.model !== original.producer_verdict.model
    || v.dispatchEvidence?.invocations !== 1 || v.dispatchEvidence.receiptUnverified !== true || v.receipts !== undefined
    || !same(v.hardFailures, []) || !same(v.issues, [v.reason])
    || v.reason !== "模型调用失败：HTTP 502（BUDGET_OUTCOME_UNKNOWN: BUDGET_OUTCOME_UNKNOWN）") {
    reject("原始监制通过后已有新裁决或无法区分的失败，不能沿用旧结论");
  }
}

/** Reconstruct the old request from today's verified G6/G7 source and the old IDs.
 * Changing anything else, including narrative context or reviewer instructions,
 * changes the hash of the complete archived view. */
async function verifyArtifacts(row: ReviewRow, current: CurrentRequest, storedScript?: Json) {
  const proof = row.producer_verdict.evidence?.[0];
  if (!/^PQ-[a-f0-9]{8}$/.test(row.id) || !proof || row.producer_verdict.evidence?.length !== 1
    || proof.scope !== "complete-text" || !sha(proof.sha256)) reject("监制缺少完整评审文件证据");
  const reviewRef = `qualifications/${row.id}.review.json`, requestRef = `qualifications/${row.id}.request.json`;
  if (proof.path !== path.join(current.root, reviewRef)) reject("监制文件不属于本次项目档案");
  const bytes = await current.read(current.root, reviewRef, proof.sha256);
  // A transport failure does not insert a script. Its temporary ID survives only in the hashed file.
  const scriptId = storedScript ? row.script_id : object(object(JSON.parse(bytes.toString("utf8"))).script).id;
  if (!text(scriptId) || !/^RS-[a-f0-9]{8}$/.test(scriptId)) reject("原评审脚本身份不完整");
  const production = object(current.script.fields?.production);
  const script = { ...current.script, id: scriptId, script_key: `qualified:${row.id}`,
    fields: { ...current.script.fields, production: { ...production, qualificationId: row.id } } };
  if (storedScript && !same(script, storedScript)) reject("原脚本与本次镜头、合同或来源不一致");
  const original = current.compile(script);
  if (row.tenant_id !== current.scope.tenantId || row.workspace_id !== current.scope.workspaceId
    || row.project_id !== script.project_id || row.shot_id !== script.shot_id || row.created_by !== current.actor
    || row.issuer !== ISSUER || row.source_stage_run_id !== production.sourceStageRunId
    || row.source_attempt !== production.sourceAttempt || row.prompts_sha256 !== production.promptsSha256
    || row.source_output_sha256 !== current.evidence.sourceOutputSha256 || !sha(production.promptContractSha256)
    || row.provider !== "happywan" || row.model_id !== current.modelId || row.provider_model !== current.compiled.providerModel
    || row.mode !== current.mode || row.request_hash !== original.requestHash || row.payload_hash !== current.compiled.payloadHash
    || !same(row.params, current.params) || !same(original.compiled, current.compiled) || !same(row.compiled_request, current.compiled)) {
    reject("原资格与当前来源、供应商或生成请求不一致");
  }
  const requestSha256 = renderSha256(canonicalRenderJson({ ...current.evidence, script }));
  await current.read(current.root, requestRef, requestSha256);
  const view = { ...current.reviewView, script,
    wireRequest: { ...object(current.reviewView.wireRequest), ref: requestRef, sha256: requestSha256 } };
  if (!bytes.equals(Buffer.from(canonicalRenderJson(view)))) reject("完整评审视图已改变");
  return requestSha256;
}

/** Run in the signing transaction under the exclusive project lease. This reads
 * the expired G8 request only as independent evidence that the original service
 * had verified the signature before expiry. It confers no payment permission. */
export async function reuseProductionReview(client: pg.PoolClient, pin: ReviewPin, current: CurrentRequest) {
  const { scope, script, params, compiled } = current;
  const ids = [scope.tenantId, scope.workspaceId, script.project_id, script.shot_id, pin.qualificationId];
  if (compiled.provider !== "happywan" || compiled.payloadHash !== pin.payloadHash || script.shot_id !== pin.shotId
    || !params.durationSec || !current.estimatedCny || current.estimatedCny <= 0) reject("本次请求未匹配已固定的供应商内容");
  // Use the exact same UTC full-row digest as the deployment's independent pins.
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  const { rows } = await client.query<ReviewRow>(`SELECT q.*,
      encode(sha256(convert_to(to_jsonb(q)::text,'UTF8')), 'hex') AS qualification_sha256
    FROM production_qualifications q
    WHERE q.tenant_id=$1 AND q.workspace_id=$2 AND q.project_id=$3 AND q.shot_id=$4
      AND q.seq >= (SELECT p.seq FROM production_qualifications p
        WHERE p.tenant_id=$1 AND p.workspace_id=$2 AND p.project_id=$3 AND p.shot_id=$4 AND p.id=$5)
    ORDER BY q.seq LIMIT 3`, ids);
  const [original, later] = rows;
  if (!original || rows.length > 2) reject("原资格不可见或已有多次后续审核");
  verifyPassed(original, pin);
  if (later) verifyTransportFailure(later, original);

  const tickets = await client.query<{
    approval_id: string; event_id: string; status: string; consumed_at: Date | null; snapshot: Json;
    script: Json; has_submission: boolean; has_job: boolean;
  }>(`SELECT a.approval_id,a.event_id,a.status,a.consumed_at,a.snapshot,
      jsonb_build_object('id',s.id,'project_id',s.project_id,'shot_id',s.shot_id,'script_key',s.script_key,
        'version',s.version,'status',s.status,'md',s.md,'fields',s.fields) AS script,
      EXISTS (SELECT 1 FROM generation_submissions g JOIN render_scripts r ON r.id=g.script_id
        WHERE g.tenant_id=$1 AND g.workspace_id=$2 AND r.workspace_id=$2 AND r.project_id=$3 AND r.shot_id=$4) AS has_submission,
      EXISTS (SELECT 1 FROM render_jobs j JOIN render_scripts r ON r.id=j.script_id
        WHERE j.workspace_id=$2 AND r.workspace_id=$2 AND r.project_id=$3 AND r.shot_id=$4) AS has_job
    FROM approvals a JOIN render_scripts s ON s.id=a.snapshot->>'object_id' AND s.workspace_id=a.workspace_id
    WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND s.project_id=$3 AND s.shot_id=$4
      AND a.snapshot->'params'->>'qualificationId'=$5 AND a.tier='l4_chairman' AND a.channel='inapp'
      AND s.created_by=$6 AND a.decided_by IS NULL AND a.gesture IS NULL
    LIMIT 2 FOR UPDATE OF a`, [...ids, current.actor]);
  const approval = tickets.rows[0];
  if (tickets.rows.length !== 1 || !approval || approval.approval_id !== pin.approvalId || approval.consumed_at !== null
    || !["pending", "expired"].includes(approval.status) || approval.has_submission !== false || approval.has_job !== false) {
    reject("原审批缺失、有决策或镜头存在派发记录");
  }
  const snapshot = object(approval.snapshot), expiresAt = snapshot.expires_at;
  const binding = g8ApprovalBinding({ qualificationId: original.id, requestHash: pin.requestHash,
    payloadHash: pin.payloadHash, modelId: current.modelId, shotId: pin.shotId, durationSec: params.durationSec,
    estimatedCny: current.estimatedCny, allowOverage: false });
  const bindingSha256 = g8ApprovalBindingHash(binding);
  if (!text(expiresAt) || !(Date.parse(expiresAt) <= Date.now()) || snapshot.gate !== "G8" || snapshot.action !== "render.submit"
    || snapshot.object_type !== "render_script" || snapshot.object_id !== original.script_id || snapshot.high_risk !== true
    || snapshot.irreversible !== false || !same(snapshot.params, binding) || snapshot.binding_sha256 !== bindingSha256
    || pin.approvalId !== `apr-${renderSha256(`${scope.workspaceId}:${bindingSha256}`).slice(0, 20)}`) {
    reject("原授权请求尚未过期或不匹配");
  }
  const events = await client.query<NativeEvent>(`SELECT event_id,seq,prev_hash,hash,payload FROM biz_events
    WHERE tenant_id=$1 AND workspace_id=$2 AND hash IN ($3,$4) ORDER BY seq LIMIT 3`,
    [scope.tenantId, scope.workspaceId, pin.qualificationEventHash, pin.approvalEventHash]);
  const [issued, requested] = events.rows;
  if (events.rows.length !== 2 || !issued || !requested || requested.event_id !== approval.event_id) {
    reject("原资格与审批事件缺失或签发顺序无效");
  }
  const issuedAt = verifyEvent(issued, current, pin.qualificationEventHash, { type: "system", id: ISSUER },
    { type: "video_project", id: script.project_id }, "render.qualification", {
      qualificationId: original.id, shotId: pin.shotId, sourceStageRunId: original.source_stage_run_id,
      sourceAttempt: original.source_attempt, approved: true, status: "passed", requestHash: pin.requestHash,
      payloadHash: pin.payloadHash, actor: current.actor, model: original.producer_verdict.model });
  const { schemaVersion: _schema, ...bound } = binding;
  const requestedAt = verifyEvent(requested, current, pin.approvalEventHash, { type: "human", id: current.actor },
    { type: "render_script", id: original.script_id }, "render.submit.approval.request", { ...bound, bindingSha256, expiresAt });
  if (issuedAt !== original.issued_at.getTime() || requestedAt < issuedAt || requestedAt >= original.expires_at.getTime()
    || requestedAt >= Date.parse(expiresAt)) reject("原授权请求没有在资格有效期内发起");

  const archivedRequestSha256 = await verifyArtifacts(original, current, approval.script);
  if (later) await verifyArtifacts(later, current);
  const reviewReuse = { schemaVersion: "workloom.render-content-review-reuse/v1", ...pin,
    qualificationEventId: issued.event_id, approvalEventId: requested.event_id, archivedRequestSha256,
    currentReviewSha256: current.reviewSha256, newModelCalls: 0, paidAuthorizationReused: false,
    ...(later ? { unresolvedReview: { qualificationId: later.id, qualificationSha256: later.qualification_sha256 } } : {}) };
  return { ...original.producer_verdict, reviewReuse };
}
