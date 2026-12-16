/** Build a private, bounded service configuration. This command never submits a job. */
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { archiveWorkDir } from "../../apps/server/src/video/archive-host.js";
import { readCurrentPortraitArchiveCopies } from "../../apps/server/src/video/portrait-reuse-acceptance.js";
import { parseArgs } from "node:util";
import { getModel } from "../../apps/server/src/video/gen/catalog.js";
import { estimateCost } from "../../apps/server/src/video/gen/cost.js";
import { canonicalRenderJson, compileProviderRequest, renderSha256 } from "../../apps/server/src/video/gen/compiled-request.js";
import { HAPPY_WAN_MAX_REFERENCE_IMAGES, happyWanReferences, verifyHappyWanMedia, type HappyWanReference } from "../../apps/server/src/video/gen/happywan-reference.js";
import { REQUIRED_PORTRAIT_ANGLES } from "../../packages/video-studio/src/character-archive.js";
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
  // Recover the same G5 project copies from trusted service settings. Never take URLs or image bytes from the grant scope.
  const withPortraits = wan && source.shots.some((row: { happyWanReferenceImages?: unknown }) => row.happyWanReferenceImages !== undefined);
  let referenceUrls: string[] = [];
  let portraitIds: string[] = [];
  if (withPortraits) {
    const path = process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim();
    const sha256 = process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim();
    if (!path || !sha256 || !/^[A-Za-z0-9_.:-]+$/.test(scope.workspaceId) || [".", ".."].includes(scope.workspaceId)) {
      throw new Error("缺少本项目的受信肖像档案");
    }
    const current = readCurrentPortraitArchiveCopies({ projectId: scope.projectId,
      workDir: join(realpathSync(archiveWorkDir()), "workspaces", scope.workspaceId), manifest: { path, sha256 } });
    const consent = current.realPersonConsent;
    const angles = current.character.angles;
    if (!consent || consent.tenantId !== scope.tenantId || consent.workspaceId !== scope.workspaceId
      || consent.modelId !== scope.modelId || consent.purpose !== "video-reference-only"
      || angles.length < REQUIRED_PORTRAIT_ANGLES.length || angles.length > HAPPY_WAN_MAX_REFERENCE_IMAGES
      || REQUIRED_PORTRAIT_ANGLES.some((angle, i) => angle !== angles[i]) || new Set(angles).size !== angles.length
      || current.selectionReceipt.expectedPortraits !== angles.length
      || current.outputs.length !== angles.length || current.sources.length !== angles.length) {
      throw new Error("本项目肖像授权与镜头作用域不符");
    }
    portraitIds = angles.map(angle =>
      `portrait-set://${current.character.id}/v${current.selectionReceipt.selectedVersion}/${angle}`);
    referenceUrls = angles.map((_, i) => {
      const source = current.sources[i], copy = current.outputs[i];
      if (!source || !copy || source.sha256 !== copy.sha256 || source.bytes !== copy.bytes
        || source.path === copy.path || realpathSync(copy.path) !== copy.realPath || copy.path !== copy.realPath) {
        throw new Error("肖像原图与项目副本不一致");
      }
      const bytes = readFileSync(copy.path);
      if (renderSha256(bytes) !== source.sha256 || bytes.length !== source.bytes || realpathSync(copy.path) !== copy.realPath) {
        throw new Error("读取时肖像档案已改变");
      }
      return "data:image/jpeg;base64," + bytes.toString("base64");
    });
  }
  const references = withPortraits ? happyWanReferences(referenceUrls) : [];
  const shots = source.shots.map((row: { shotId: string; prompt: string; durationSec: number; promptSha256: string;
    fields?: { portraits?: unknown; negative?: unknown }; happyWanReferenceImages?: HappyWanReference[] }, i: number) => {
    const { shotId, prompt, durationSec: seconds, promptSha256 } = row;
    const cny = estimateCost(model, { seconds }).cny;
    if (!cny || Math.round(cny * 100) / 100 !== cny || renderSha256(prompt) !== promptSha256) {
      throw new Error("镜头报价或源稿摘要无效");
    }
    let payloadHash = payloads?.[i]?.payloadHash;
    if (payloads && payloads[i]?.shotId !== shotId) throw new Error("锁定清单与源稿镜头不一致");
    if (wan) {
      const hasImages = row.happyWanReferenceImages !== undefined;
      const referenceImageUrls = hasImages ? referenceUrls : [];
      const approved = row.happyWanReferenceImages ?? [];
      const declared = row.fields?.portraits;
      // The provider replaces these identifiers with ordinals. Check the original line before that translation.
      const listed = hasImages ? /^09\.【定妆照】([^\n]+)$/mu.exec(prompt)?.[1]?.split(/[,，；;]/u).map(id => id.trim()) : undefined;
      if (!Array.isArray(approved) || hasImages !== (approved.length > 0)
        || (hasImages && (!Array.isArray(declared) || canonicalRenderJson(declared) !== canonicalRenderJson(portraitIds)))
        || (hasImages && (!listed || listed.length !== portraitIds.length || listed.some((id, i) => id !== portraitIds[i])))
        || (Array.isArray(declared) && declared.length !== approved.length)
        || (typeof declared === "string" && declared !== "NONE" && !hasImages)
        || (hasImages && canonicalRenderJson(references) !== canonicalRenderJson(approved))) {
        throw new Error("参考图的数量、角色、顺序或字节与 G6 不匹配");
      }
      const compiled = compileProviderRequest("happywan", {
        refId: shotId, prompt, estimatedUnits: seconds,
        params: { providerModel: model.providerModel, durationSec: seconds, resolution, aspectRatio, generateAudio, outputFormat: "mp4", referenceImageUrls,
          ...(typeof row.fields?.negative === "string" ? { negativePrompt: row.fields.negative.trim() } : {}) },
      }, { workspaceId: process.env.HAPPYWAN_WORKSPACE_ID });
      verifyHappyWanMedia(JSON.parse(compiled.bodyJson), approved);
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
