/** Trusted service configuration only. Never take this document from a render RPC. */
import { z } from "zod";
import { canonicalRenderJson, renderSha256 } from "./gen/compiled-request.js";
import type { RenderScriptLike } from "./gen/submit.js";
import type { Scope } from "./gen/db.js";
import type { G8ApprovalBinding } from "./g8-approval.js";

const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const positive = z.number().int().positive();
export const renderTaskSchema = z.strictObject({
  schemaVersion: z.literal("workloom.video-render-grant/v1"),
  tenantId: id, workspaceId: id, projectId: id, memberNo: id, modelId: id,
  sourceStageRunId: id, promptsSha256: digest, decisionSha256: digest,
  expiresAt: z.iso.datetime(), capFen: positive,
  shots: z.array(z.strictObject({
    shotId: id, seconds: positive, fen: positive, promptSha256: digest, payloadHash: digest,
  })).min(1).max(256),
}).refine(task => {
  const total = task.shots.reduce((sum, item) => sum + item.fen, 0);
  return Number.isSafeInteger(total) && total <= task.capFen
    && new Set(task.shots.map(item => item.shotId)).size === task.shots.length;
});
export type RenderTask = z.infer<typeof renderTaskSchema>;

export function matchRenderTask(config: string | undefined, input: {
  scope: Scope; actor: string; actorRole?: string; script: RenderScriptLike; approvalId?: string;
}, binding: G8ApprovalBinding) {
  if (!config?.trim()) return null;
  const task = renderTaskSchema.parse(JSON.parse(config));
  if (task.tenantId !== input.scope.tenantId || task.workspaceId !== input.scope.workspaceId
    || task.projectId !== input.script.project_id) return null;
  const production = input.script.fields?.production as Record<string, unknown> | undefined;
  const shot = task.shots.find(item => item.shotId === input.script.shot_id);
  const ttl = Date.parse(task.expiresAt) - Date.now();
  if (!shot || input.approvalId !== undefined || ttl <= 0 || ttl > 86_400_000
    || input.actorRole !== "owner" || task.memberNo !== input.actor
    || task.modelId !== binding.modelId || binding.allowOverage !== false
    || task.sourceStageRunId !== production?.sourceStageRunId || task.promptsSha256 !== production?.promptsSha256
    || production?.qualificationId !== binding.qualificationId
    || shot.shotId !== binding.shotId || shot.promptSha256 !== renderSha256(input.script.md)
    || shot.seconds !== binding.durationSec || shot.fen / 100 !== binding.estimatedCny
    || shot.payloadHash !== binding.payloadHash || !digest.safeParse(binding.requestHash).success) {
    throw new Error("render task mismatch");
  }
  const scopeKey = canonicalRenderJson([task.tenantId, task.workspaceId, task.projectId]);
  const approvalId = "apr-task-" + renderSha256(canonicalRenderJson([scopeKey, shot.shotId])).slice(0, 32);
  return { task, shot, approvalId, scopeKey, grantSha256: renderSha256(canonicalRenderJson(task)) };
}
