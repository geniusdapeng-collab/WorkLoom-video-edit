import { describe, expect, it } from "vitest";
import { g8ApprovalBinding, requireOrConsumeG8Approval } from "./g8-approval.js";
import { renderSha256 } from "./gen/compiled-request.js";
import { matchRenderTask, type RenderTask } from "./g8-task.js";

const scope = { tenantId: "T", workspaceId: "W" };
const origin = { sourceStageRunId: "SR", promptsSha256: "a".repeat(64) };
const input = { scope, actor: "M", actorRole: "owner",
  script: { id: "RS", project_id: "P", shot_id: "S", script_key: "qualified:Q", version: 1,
    status: "draft", md: "荷叶", fields: { production: { qualificationId: "Q", ...origin } } } };
const binding = g8ApprovalBinding({ qualificationId: "Q", requestHash: "b".repeat(64), payloadHash: "c".repeat(64),
  modelId: "happywan", shotId: "S", durationSec: 5, estimatedCny: 1.50, allowOverage: false });
const grant: RenderTask = {
  schemaVersion: "workloom.video-render-grant/v1", ...scope, ...origin, memberNo: "M", projectId: "P",
  modelId: "happywan", decisionSha256: "d".repeat(64), expiresAt: new Date(Date.now() + 600_000).toISOString(),
  capFen: 150, shots: [{ shotId: "S", seconds: 5, fen: 150, promptSha256: renderSha256(input.script.md), payloadHash: binding.payloadHash }],
};
const config = JSON.stringify(grant);
describe("G8 task scope", () => {
  it("keeps the individual flow without a matching server-side task", () => {
    for (const raw of [undefined, "", " ", ...["tenantId","workspaceId","projectId"].map(k => JSON.stringify({ ...grant, [k]: "other" }))]) {
      expect(matchRenderTask(raw, input, binding)).toBeNull();
    }
  });
  it("uses one stable ID for each project shot across credential changes", () => {
    const result = matchRenderTask(config, input, binding);
    expect(result?.grantSha256).toMatch(/^[a-f0-9]{64}$/);
    const changed = { ...input, script: { ...input.script, id: "RS2", fields: { production: { ...origin, qualificationId: "Q2" } } } };
    expect(matchRenderTask(config, changed, { ...binding, requestHash: "f".repeat(64), qualificationId: "Q2" })?.approvalId)
      .toEqual(result?.approvalId);
  });
  it.each([["invalid", "{"], ["empty", "{}"], ["array", "[]"]])("rejects %s documents", (_, raw) => {
    expect(() => matchRenderTask(raw, input, binding)).toThrow();
  });
  it.each([
    { capFen: 149 }, { capFen: 150.01 }, { capFen: Number.MAX_SAFE_INTEGER + 1 }, { extra: true }, { shots: [] },
    { expiresAt: "2022-01-01T00:00:00Z" }, { expiresAt: "2099-01-01T00:00:00Z" },
    { decisionSha256: "missing" }, { shots: [...grant.shots, ...grant.shots], capFen: 300 },
    { memberNo: "other" }, { sourceStageRunId: "SR2" }, { promptsSha256: "f".repeat(64) },
    { shots: [{ ...grant.shots[0], shotId: "other" }] }, { shots: [{ ...grant.shots[0], seconds: 6 }] },
    { modelId: "other" }, { shots: [{ ...grant.shots[0], fen: 0 }] },
  ])("rejects invalid or different task %#", delta => {
    expect(() => matchRenderTask(JSON.stringify({ ...grant, ...delta }), input, binding)).toThrow();
  });
  it.each([
    { actor: "other" }, { actorRole: "staff" }, { actorRole: undefined }, { approvalId: "manual" },
    { script: { ...input.script, md: "荷叶 " } }, { script: { ...input.script, fields: {} } },
  ])("rejects different authority or script %#", delta => {
    expect(() => matchRenderTask(config, { ...input, ...delta }, binding)).toThrow();
  });
  it.each([
    { allowOverage: true }, { payloadHash: "e".repeat(64) }, { shotId: "other" }, { estimatedCny: 1.501 },
    { estimatedCny: 1.49 }, { durationSec: 6 }, { requestHash: "" }, { qualificationId: "Q2" },
  ])("rejects changed binding %#", delta => {
    expect(() => matchRenderTask(config, input, { ...binding, ...delta })).toThrow();
  });
  it("refuses invalid configuration before opening a transaction without leaking details", async () => {
    await expect(requireOrConsumeG8Approval({
      ...binding, ...input, app: {} as never, params: { durationSec: 5 },
      env: { WORKLOOM_RENDER_TASK_AUTHORIZATION: "bad" }, compiled: { payloadHash: binding.payloadHash } as never,
    })).rejects.toMatchObject({ code: "G8_TASK_INVALID" });
  });
});
