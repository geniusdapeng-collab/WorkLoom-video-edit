import { matchRenderTask } from "./g8-task.js";
import { canonicalRenderJson, renderSha256, type CompiledProviderRequest } from "./gen/compiled-request.js";
import type { AppPool, Scope } from "./gen/db.js";
import type { RenderScriptLike } from "./gen/submit.js";
import type { VideoGenParams } from "./gen/types.js";
import { gatewayAppendOnClient } from "@workloom/base/workdata";

export const G8_APPROVAL_SCHEMA = "workloom.video-g8-approval/v1" as const;

export interface G8ApprovalBinding {
  schemaVersion: typeof G8_APPROVAL_SCHEMA;
  qualificationId: string;
  requestHash: string;
  payloadHash: string;
  modelId: string;
  shotId: string;
  durationSec: number;
  estimatedCny: number;
  allowOverage: boolean;
}

export type G8ApprovalResult =
  | { status: "approved"; via?: "task-authorization"; approvalId: string; bindingSha256: string }
  | { status: "awaiting_approval"; approvalId: string; bindingSha256: string; expiresAt: string };

export class G8ApprovalError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "G8ApprovalError";
  }
}

export function g8ApprovalBinding(input: {
  qualificationId: string;
  requestHash: string;
  payloadHash: string;
  modelId: string;
  shotId: string;
  durationSec: number;
  estimatedCny: number;
  allowOverage: boolean;
}): G8ApprovalBinding {
  return { schemaVersion: G8_APPROVAL_SCHEMA, ...input };
}

export function g8ApprovalBindingHash(binding: G8ApprovalBinding): string {
  return renderSha256(canonicalRenderJson(binding));
}

/**
 * In enforce mode a real provider submission needs an individual or task approval whose
 * snapshot is bound to the exact qualification and canonical request. The
 * approval is consumed atomically before the provider boundary, so a second
 * request with a different payload cannot reuse it.
 */
export async function requireOrConsumeG8Approval(input: {
  app: AppPool;
  scope: Scope;
  actor: string;
  actorRole?: string;
  script: RenderScriptLike;
  modelId: string;
  params: VideoGenParams;
  compiled: CompiledProviderRequest;
  qualificationId: string;
  requestHash: string;
  estimatedCny: number;
  allowOverage: boolean;
  approvalId?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<G8ApprovalResult> {
  const binding = g8ApprovalBinding({
    qualificationId: input.qualificationId,
    requestHash: input.requestHash,
    payloadHash: input.compiled.payloadHash,
    modelId: input.modelId,
    shotId: input.script.shot_id,
    durationSec: Number(input.params.durationSec ?? 0),
    estimatedCny: input.estimatedCny,
    allowOverage: input.allowOverage,
  });
  const bindingSha256 = g8ApprovalBindingHash(binding);
  if (input.params.durationSec === undefined || !Number.isFinite(input.params.durationSec) || input.params.durationSec <= 0) {
    throw new G8ApprovalError("G8_BINDING_INVALID", "审批必须绑定有效镜头时长");
  }
  let grant: ReturnType<typeof matchRenderTask>;
  try {
    grant = matchRenderTask((input.env ?? process.env).WORKLOOM_RENDER_TASK_AUTHORIZATION, input, binding);
  } catch {
    // Never echo configuration or request details in a user-facing error.
    throw new G8ApprovalError("G8_TASK_INVALID", "任务授权无效、已过期或与逐镜请求不符");
  }
  const client = await input.app.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [input.scope.tenantId]);
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [input.scope.workspaceId]);
    if (grant) {
      const { task, shot, approvalId, scopeKey, grantSha256 } = grant;
      // One atomic spend per shot, across processes, restarts and re-issued credentials.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scopeKey]);
      const current = await client.query<{ expires_at: Date | string }>(`SELECT q.expires_at
        FROM production_qualifications q JOIN members m
          ON m.workspace_id=q.workspace_id AND m.member_no=q.created_by
        WHERE q.tenant_id=$1 AND q.workspace_id=$2 AND q.project_id=$3 AND q.shot_id=$4
          AND q.id=$5 AND q.script_id=$6 AND q.request_hash=$7 AND q.payload_hash=$8
          AND q.status='passed' AND q.expires_at>clock_timestamp()
          AND m.member_no=$9 AND m.role='owner' AND m.status='active'
          AND q.source_stage_run_id=$10 AND q.prompts_sha256=$11 AND q.model_id=$12
          AND NOT EXISTS (SELECT 1 FROM production_qualifications newer
            WHERE newer.tenant_id=q.tenant_id AND newer.workspace_id=q.workspace_id
              AND newer.project_id=q.project_id AND newer.shot_id=q.shot_id AND newer.seq>q.seq)`,
        [task.tenantId, task.workspaceId, task.projectId, shot.shotId, binding.qualificationId, input.script.id,
          binding.requestHash, shot.payloadHash, task.memberNo, task.sourceStageRunId, task.promptsSha256, task.modelId]);
      const expires = Math.min(Date.parse(task.expiresAt), new Date(current.rows[0]?.expires_at ?? "").getTime(),
        Date.now() + 30 * 60_000);
      if (!Number.isFinite(expires) || expires <= Date.now()) {
        throw new G8ApprovalError("G8_TASK_NOT_CURRENT", "任务、成员或逐镜资格已失效");
      }
      const previous = await client.query(`SELECT a.approval_id FROM approvals a
        JOIN production_qualifications q ON q.tenant_id=a.tenant_id AND q.workspace_id=a.workspace_id
          AND q.id=a.snapshot->'params'->>'qualificationId'
        WHERE a.tenant_id=$1 AND a.workspace_id=$2 AND q.project_id=$3 AND a.snapshot->>'gate'='G8'
          AND ((a.snapshot ? 'grant_sha256' AND a.snapshot->>'grant_sha256' IS DISTINCT FROM $4)
            OR (q.shot_id=$5 AND (a.consumed_at IS NOT NULL OR a.status NOT IN ('pending','expired')
              OR (a.status='pending' AND COALESCE((a.snapshot->>'expires_at')::timestamptz,'infinity')>clock_timestamp()))))
        LIMIT 1 FOR UPDATE OF a`, [task.tenantId, task.workspaceId, task.projectId, grantSha256, shot.shotId]);
      if (previous.rows.length) {
        throw new G8ApprovalError("G8_TASK_CONFLICT", "已有不同任务、拒绝、待决或消费记录，禁止重复授权");
      }
      const expiresAt = new Date(expires).toISOString();
      const actor = { type: "system" as const, id: "model-router" };
      const event = await gatewayAppendOnClient(client, { ...input.scope, actor }, {
        who: actor,
        context: { tenant_id: task.tenantId, workspace_id: task.workspaceId, time: new Date().toISOString(), channel: "inapp" },
        object: { type: "render_script", id: input.script.id },
        decision: {
          action: "render.submit.approval.task",
          after: { ...binding, bindingSha256, grantSha256, expiresAt, projectId: task.projectId,
            decisionSha256: task.decisionSha256, capFen: task.capFen, memberNo: task.memberNo },
          basis: ["Owner-authorized production task, exact provider request, one use"],
        },
        rule_impact: [],
      });
      const inserted = await client.query(
        `INSERT INTO approvals
          (approval_id,tenant_id,workspace_id,event_id,channel,status,snapshot,tier,decided_by,decided_at,consumed_at)
         SELECT $1,$2,$3,$4,'inapp','approved',$5::jsonb,'l4_chairman','system:model-router',now(),now()
           WHERE clock_timestamp()<$6::timestamptz ON CONFLICT DO NOTHING`,
        [approvalId, task.tenantId, task.workspaceId, event.eventId, JSON.stringify({
          title: "G8 任务授权自动核验 · " + shot.shotId,
          action: "render.submit", object_type: "render_script", object_id: input.script.id,
          params: binding, binding_sha256: bindingSha256, expires_at: expiresAt, high_risk: true,
          irreversible: false, gate: "G8", via: "task-authorization", grant_sha256: grantSha256,
          decision_sha256: task.decisionSha256, project_id: task.projectId, cap_fen: task.capFen,
        }), expiresAt],
      );
      if (inserted.rowCount !== 1) throw new G8ApprovalError("G8_TASK_CONSUMED", "任务过期或当前镜头已消费");
      await client.query("COMMIT");
      return { status: "approved", approvalId, bindingSha256, via: "task-authorization" };
    }
    if (input.approvalId) {
      const found = await client.query<{
        approval_id: string; status: string; snapshot: Record<string, unknown> | null; consumed_at: string | null;
      }>(`SELECT approval_id,status,snapshot,consumed_at FROM approvals
          WHERE approval_id=$1 AND tenant_id=$2 AND workspace_id=$3 FOR UPDATE`,
      [input.approvalId, input.scope.tenantId, input.scope.workspaceId]);
      const row = found.rows[0];
      if (!row) throw new G8ApprovalError("G8_APPROVAL_NOT_FOUND", "审批单不存在或不属于当前租户/工作区");
      if (row.status !== "approved") throw new G8ApprovalError("G8_APPROVAL_NOT_APPROVED", `审批状态为 ${row.status}`);
      if (row.consumed_at) throw new G8ApprovalError("G8_APPROVAL_CONSUMED", "审批单已被消费");
      const snapshot = row.snapshot ?? {};
      const expires = typeof snapshot.expires_at === "string" ? Date.parse(snapshot.expires_at) : NaN;
      if (!Number.isFinite(expires) || expires <= Date.now()) throw new G8ApprovalError("G8_APPROVAL_EXPIRED", "审批单已过期");
      if (snapshot.binding_sha256 !== bindingSha256 || snapshot.action !== "render.submit"
        || snapshot.object_type !== "render_script" || snapshot.object_id !== input.script.id) {
        throw new G8ApprovalError("G8_APPROVAL_PAYLOAD_MISMATCH", "审批单未绑定当前证书、请求和脚本");
      }
      const consumed = await client.query(
        `UPDATE approvals SET consumed_at=now()
          WHERE approval_id=$1 AND tenant_id=$2 AND workspace_id=$3
            AND status='approved' AND consumed_at IS NULL`,
        [row.approval_id, input.scope.tenantId, input.scope.workspaceId],
      );
      if ((consumed.rowCount ?? 0) !== 1) throw new G8ApprovalError("G8_APPROVAL_CONSUMED", "审批单已被并发消费");
      await client.query("COMMIT");
      return { status: "approved", approvalId: row.approval_id, bindingSha256 };
    }

    const existing = await client.query<{ approval_id: string }>(`SELECT approval_id FROM approvals
      WHERE tenant_id=$1 AND workspace_id=$2 AND status='pending'
        AND snapshot->>'binding_sha256'=$3 ORDER BY created_at DESC LIMIT 1`,
    [input.scope.tenantId, input.scope.workspaceId, bindingSha256]);
    const approvalId = existing.rows[0]?.approval_id ?? `apr-${renderSha256(`${input.scope.workspaceId}:${bindingSha256}`).slice(0, 20)}`;
    if (!existing.rows[0]) {
      const expiresAt = new Date(Date.now() + 30 * 60_000).toISOString();
      const event = await gatewayAppendOnClient(client, {
        ...input.scope,
        actor: { id: input.actor, type: "human" },
      }, {
        who: { type: "human", id: input.actor },
        context: {
          tenant_id: input.scope.tenantId, workspace_id: input.scope.workspaceId,
          time: new Date().toISOString(), channel: "inapp",
        },
        object: { type: "render_script", id: input.script.id },
        decision: {
          action: "render.submit.approval.request",
          after: {
            bindingSha256,
            qualificationId: input.qualificationId,
            requestHash: input.requestHash,
            payloadHash: input.compiled.payloadHash,
            modelId: input.modelId,
            shotId: input.script.shot_id,
            durationSec: input.params.durationSec,
            estimatedCny: input.estimatedCny,
            allowOverage: input.allowOverage,
            expiresAt,
          },
          basis: ["G8 human paid-submission authorization requested by the production boundary"],
        },
        rule_impact: [],
      });
      await client.query(
        `INSERT INTO approvals
          (approval_id, tenant_id, workspace_id, event_id, channel, status, snapshot, tier)
         VALUES ($1,$2,$3,$4,'inapp','pending',$5::jsonb,'l4_chairman')
         ON CONFLICT (event_id, channel) DO NOTHING`,
        [approvalId, input.scope.tenantId, input.scope.workspaceId, event.eventId, JSON.stringify({
          title: `G8 付费渲染授权 · ${input.script.shot_id}`,
          action: "render.submit",
          object_type: "render_script",
          object_id: input.script.id,
          params: binding,
          binding_sha256: bindingSha256,
          expires_at: expiresAt,
          high_risk: true,
          irreversible: false,
          gate: "G8",
        })],
      );
      await client.query("COMMIT");
      return { status: "awaiting_approval", approvalId, bindingSha256, expiresAt };
    }
    await client.query("COMMIT");
    return { status: "awaiting_approval", approvalId, bindingSha256, expiresAt: "" };
  } catch (error) {
    try { await client.query("ROLLBACK"); }
    catch (rollback) { throw new AggregateError([error, rollback], "G8 authorization rollback failed"); }
    throw error;
  } finally {
    client.release();
  }
}
