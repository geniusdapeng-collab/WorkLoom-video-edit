/** Build a private, bounded service configuration. This command never submits a job. */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getModel } from "../../apps/server/src/video/gen/catalog.js";
import { estimateCost } from "../../apps/server/src/video/gen/cost.js";
import { canonicalRenderJson, compileProviderRequest, renderSha256 } from "../../apps/server/src/video/gen/compiled-request.js";
import { renderTaskSchema } from "../../apps/server/src/video/g8-task.js";

const { values } = parseArgs({ options: {
  source: { type: "string" }, scope: { type: "string" }, decision: { type: "string" },
} });
function createGrant() {
  if (!values.source || !values.scope || !values.decision) throw new Error("需要 --source、--scope、--decision");
  const raw = JSON.parse(readFileSync(values.source, "utf8"));
  const source = raw.result ?? raw;
  const { payloads, aspectRatio, resolution, generateAudio, ...scope } = JSON.parse(readFileSync(values.scope, "utf8"));
  const decision = readFileSync(values.decision);
  const model = getModel(scope.modelId);
  if (!model || model.kind !== "video" || model.availability !== "wired" || !decision.toString().trim()
    || !Array.isArray(source.shots) || source.projectId !== scope.projectId
    || !(Date.parse(scope.expiresAt) > Date.now() && Date.parse(scope.expiresAt) <= Date.now() + 86_400_000)) {
    throw new Error("授权依据、时间、项目或模型无效");
  }
  if (payloads !== undefined && (!Array.isArray(payloads) || payloads.length !== source.shots.length)) {
    throw new Error("缺失已锁定的供应商请求");
  }
  const wan = model.id === "happywan";
  if (wan && (resolution !== "480p" || !aspectRatio || typeof generateAudio !== "boolean")) {
    throw new Error("须明确受支持的规格、画幅与原声选择");
  }
  const shots = source.shots.map((row: { shotId: string; prompt: string; durationSec: number; promptSha256: string }, i: number) => {
    const { shotId, prompt, durationSec: seconds, promptSha256 } = row;
    const cny = estimateCost(model, { seconds }).cny;
    if (!cny || Math.round(cny * 100) / 100 !== cny || renderSha256(prompt) !== promptSha256) {
      throw new Error("镜头报价或源稿摘要无效");
    }
    let payloadHash = payloads?.[i]?.payloadHash;
    if (payloads && payloads[i]?.shotId !== shotId) throw new Error("锁定清单与源稿镜头不一致");
    if (wan) {
      const compiled = compileProviderRequest("happywan", {
        refId: shotId, prompt, estimatedUnits: seconds,
        params: { providerModel: model.providerModel, durationSec: seconds, resolution, aspectRatio, generateAudio, outputFormat: "mp4" },
      }, { workspaceId: process.env.HAPPYWAN_WORKSPACE_ID });
      if (payloads && payloadHash !== compiled.payloadHash) throw new Error("供应商请求已变化");
      payloadHash = compiled.payloadHash;
    }
    return { shotId, seconds, fen: Math.round(cny * 100), promptSha256, payloadHash };
  });
  const validated = renderTaskSchema.safeParse({ ...scope, schemaVersion: "workloom.video-render-grant/v1",
    sourceStageRunId: source.sourceStageRunId, promptsSha256: source.promptsSha256,
    decisionSha256: renderSha256(decision), shots });
  if (!validated.success) throw new Error("任务字段、载荷摘要、镜头唯一性或总费用不合规");
  return canonicalRenderJson(validated.data);
}
try {
  process.stdout.write(createGrant() + "\n");
} catch (error) {
  process.stderr.write("RENDER_TASK_INVALID: " + (error instanceof SyntaxError ? "JSON 无效"
    : error instanceof Error ? error.message : "无法读取授权") + "\n");
  process.exitCode = 1;
}
