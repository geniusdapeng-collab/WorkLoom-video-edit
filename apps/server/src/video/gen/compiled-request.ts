/** 最终供应商请求的唯一编译器：监制看到的 JSON 字节就是适配器 POST 的字节。 */
import { createHash } from "node:crypto";
import type { GenRequest } from "@workloom/base/model-router";
import { providerRejectsCameraFixed, SCENE_PROMPT_LABEL, PRODUCT_PROMPT_LABEL } from "@hyperreality/video-studio";
import type { MediaModel, VideoGenParams } from "./types.js";
import type { Scope } from "./db.js";
import type { RenderScriptLike } from "./submit.js";
import { SubmissionError, submissionRequestHash } from "./submission-ledger.js";
import { assertSceneProvider, HAPPY_WAN_CREATE, happyWanWirePrompt, happyWanBase, happyWanBody, verifyScenePurpose } from "./happywan.js";
import { happyWanReferences } from "./happywan-reference.js";
import { resolveProviderModel } from "./catalog.js";

export interface CompiledProviderRequest {
  schemaVersion: "workloom.provider-request/v1";
  provider: string;
  providerModel: string;
  endpoint: string;
  method: "POST";
  body: Record<string, unknown>;
  bodyJson: string;
  /** Authorization only. Identical wire bytes can belong to different scene revisions. */
  sceneReference?: VideoGenParams["sceneReference"];
  productReference?: VideoGenParams["productReference"];
  payloadHash: string;
}
export interface ProviderEndpointOptions { workspaceId?: string; baseUrl?: string; webhookUrl?: string }

/** 数组保序、对象键排序；拒绝 JSON 不能忠实表达的输入。 */
export function canonicalRenderJson(value: unknown): string {
  submissionRequestHash(value); // 与幂等账本共享输入有效性规则。
  const sort = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(entry => entry === undefined ? null : sort(entry));
    if (item && typeof item === "object") {
      const out: Record<string, unknown> = Object.create(null);
      for (const key of Object.keys(item).sort()) {
        const entry = (item as Record<string, unknown>)[key];
        if (entry !== undefined) out[key] = sort(entry);
      }
      return out;
    }
    return item;
  };
  return JSON.stringify(sort(value));
}
export function renderSha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
export function supportsCompiledRequest(provider: string): boolean { return ["happywan", "seedance", "seedream", "higgsfield", "muapi"].includes(provider); }

function providerPayloadHash(
  { provider, providerModel, endpoint, method, sceneReference, productReference }: Pick<CompiledProviderRequest,
    "provider" | "providerModel" | "endpoint" | "method" | "sceneReference" | "productReference">,
  body: Record<string, unknown>,
): string {
  return renderSha256(canonicalRenderJson({ provider, providerModel, endpoint, method, body, sceneReference, productReference }));
}

/** Read the prompt actually in the POST, not a script label or a negative
 * prompt. Qualify only a body preserving the entire approved prompt. */
export function verifiedProviderPrompt(request: CompiledProviderRequest, payloadHash: string, source: string): string {
  const body = request.body;
  const text = request.provider === "happywan" ? (body.input as Record<string, unknown> | undefined)?.prompt
    : request.provider === "seedance" ? (Array.isArray(body.content) && body.content[0]?.type === "text" ? body.content[0].text : null)
    : body.prompt;
  const media = (body.input as { media?: unknown } | undefined)?.media;
  const scene = request.sceneReference;
  const product = request.productReference;
  assertSceneProvider(request.provider, source, { sceneReference: scene, productReference: product });
  if (scene !== undefined || product !== undefined) {
    if (request.providerModel !== "happywan" || body.model !== "happywan" || !Array.isArray(media)
      || (body.parameters as { reference_task_type?: unknown })?.reference_task_type !== "reference"
      || Object.hasOwn(body, "productReference") || Object.hasOwn(body.input as object, "productReference")
      || Object.hasOwn(body, "sceneReference") || Object.hasOwn(body.input as object, "sceneReference")) {
      throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "场景请求缺少受审图片或模型不符");
    }
    const refs = happyWanReferences(media.map(item =>
      item?.type === "reference_image" && Object.keys(item).length === 2 ? item.url : undefined));
    if (scene !== undefined) verifyScenePurpose(scene, refs.at(-1)?.sha256);
    if (product !== undefined) verifyScenePurpose(product, refs.at(scene ? -2 : -1)?.sha256);
  }
  const expected = request.provider === "happywan" ? happyWanWirePrompt(source, Array.isArray(media) ? media.length : 0, scene, product) : source;
  if (!expected || text !== expected || request.method !== "POST" || request.schemaVersion !== "workloom.provider-request/v1"
    || request.payloadHash !== payloadHash || request.bodyJson !== canonicalRenderJson(body)
    || providerPayloadHash(request, body) !== payloadHash) {
    throw new SubmissionError("PROVIDER_TEXT_MISMATCH", "最终请求正文、模型或请求摘要与授权内容不符");
  }
  return expected;
}

/** Used only to find a previously dispatched job for reconciliation. */
export function previousSeedanceCameraFixedPayloadHash(compiled: CompiledProviderRequest, params: VideoGenParams): string | null {
  if (compiled.provider !== "seedance" || !providerRejectsCameraFixed(compiled.provider, compiled.providerModel)) return null;
  const original = Object.hasOwn(params.extra ?? {}, "camera_fixed") ? params.extra?.camera_fixed : params.cameraFixed;
  return original === false ? providerPayloadHash(compiled, { ...compiled.body, camera_fixed: false }) : null;
}

export function providerEndpointOptions(provider: string, env: NodeJS.ProcessEnv): ProviderEndpointOptions {
  if (provider === "happywan") return { workspaceId: env.HAPPYWAN_WORKSPACE_ID?.trim() };
  if (provider === "seedance") return { baseUrl: env.SEEDANCE_ENDPOINT?.trim() || undefined };
  if (provider === "seedream") return { baseUrl: env.SEEDREAM_ENDPOINT?.trim() || env.SEEDANCE_ENDPOINT?.trim() || undefined };
  if (provider === "higgsfield") return { baseUrl: env.HF_BASE_URL?.trim() || undefined, webhookUrl: env.HF_WEBHOOK_URL?.trim() || undefined };
  if (provider === "muapi") return { baseUrl: env.MUAPI_BASE_URL?.trim() || undefined };
  throw new SubmissionError("PROVIDER_COMPILER_UNAVAILABLE", "该供应商尚无正式生成请求编译器");
}

export function compileProviderRequest(provider: string, req: GenRequest, options: ProviderEndpointOptions = {}): CompiledProviderRequest {
  submissionRequestHash({ prompt: req.prompt, params: req.params ?? {} });
  const p = (req.params ?? {}) as VideoGenParams & { providerModel?: string };
  assertSceneProvider(provider, req.prompt, p);
  const model = p.providerModel?.trim();
  if (!model) throw new SubmissionError("REQUEST_INVALID", "缺少供应商模型标识");
  let endpoint: string;
  let body: Record<string, unknown>;
  if (provider === "happywan") {
    endpoint = happyWanBase(options.workspaceId) + HAPPY_WAN_CREATE;
    body = happyWanBody(model, req.prompt, p);
  } else if (provider === "seedance") {
    const omitCameraFixed = providerRejectsCameraFixed(provider, model);
    if (omitCameraFixed && [p.cameraFixed, p.extra?.camera_fixed].some((value) => value !== undefined && value !== false)) {
      throw new SubmissionError("SEEDANCE_CAMERA_FIXED_UNSUPPORTED", "Seedance 2.5 不支持 camera_fixed，当前请求不能保持固定机位意图");
    }
    const content: Array<Record<string, unknown>> = [{ type: "text", text: req.prompt }];
    if (p.firstFrameUrl?.trim()) content.push({ type: "image_url", image_url: { url: p.firstFrameUrl.trim() }, role: "first_frame" });
    for (const [urls, type, role] of [
      [p.referenceImageUrls, "image_url", "reference_image"],
      [p.referenceVideoUrls, "video_url", "reference_video"],
      [p.referenceAudioUrls, "audio_url", "reference_audio"],
    ] as const) for (const url of urls ?? []) {
      if (url?.trim()) content.push({ type, [type]: { url }, role });
    }
    endpoint = `${(options.baseUrl ?? "https://ark.cn-beijing.volces.com/api/v3").replace(/\/$/, "")}/contents/generations/tasks`;
    body = {
      model, content,
      ...(p.durationSec ? { duration: Math.round(p.durationSec) } : {}),
      ...(p.frames ? { frames: Math.round(p.frames) } : {}),
      ...(p.aspectRatio ? { ratio: p.aspectRatio } : {}),
      ...(p.resolution ? { resolution: p.resolution } : {}),
      ...(p.generateAudio === undefined ? {} : { generate_audio: p.generateAudio }),
      ...(p.seed === undefined ? {} : { seed: p.seed }),
      watermark: p.watermark ?? false,
      ...(p.cameraFixed === undefined ? {} : { camera_fixed: p.cameraFixed }),
      ...(p.returnLastFrame === undefined ? {} : { return_last_frame: p.returnLastFrame }),
      ...(p.serviceTier ? { service_tier: p.serviceTier } : {}),
      ...(p.priority === undefined ? {} : { priority: p.priority }),
      ...(p.executionExpiresAfter === undefined ? {} : { execution_expires_after: p.executionExpiresAfter }),
      ...(p.outputFormat ? { output_format: p.outputFormat } : {}),
      ...(p.callbackUrl ? { callback_url: p.callbackUrl } : {}),
      ...(p.extra ?? {}),
    };
    // Remove the inactive default from both parameter paths before hashing the provider body.
    if (omitCameraFixed) delete body.camera_fixed;
  } else if (provider === "seedream") {
    endpoint = `${(options.baseUrl ?? "https://ark.cn-beijing.volces.com/api/v3").replace(/\/$/, "")}/images/generations`;
    body = { model, prompt: req.prompt, response_format: "url", ...(p.resolution ? { size: p.resolution } : {}),
      ...(p.seed === undefined ? {} : { seed: p.seed }), ...(p.extra ?? {}) };
  } else if (provider === "higgsfield" || provider === "muapi") {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(model) || model.split("/").includes("..")) throw new SubmissionError("REQUEST_INVALID", "供应商模型路径非法");
    const base = (options.baseUrl ?? (provider === "higgsfield" ? "https://api.higgsfield.ai" : "https://api.muapi.ai")).replace(/\/$/, "");
    endpoint = provider === "higgsfield"
      ? `${base}/${model}${options.webhookUrl ? `?hf_webhook=${encodeURIComponent(options.webhookUrl)}` : ""}`
      : `${base}/api/v1/${model}`;
    body = { prompt: req.prompt,
      ...(p.durationSec ? { duration: Math.round(p.durationSec) } : {}),
      ...(p.resolution ? { resolution: p.resolution } : {}),
      ...(p.aspectRatio ? { aspect_ratio: p.aspectRatio } : {}),
      ...(p.firstFrameUrl ? { image_url: p.firstFrameUrl } : {}),
      ...(provider === "higgsfield" ? {
        ...(p.generateAudio === undefined ? {} : { generate_audio: p.generateAudio }),
        ...(p.referenceImageUrls?.length ? { reference_images: p.referenceImageUrls } : {}),
        ...(p.seed === undefined ? {} : { seed: p.seed }),
      } : {}), ...(p.extra ?? {}),
    };
  } else throw new SubmissionError("PROVIDER_COMPILER_UNAVAILABLE", "该供应商尚无正式生成请求编译器");
  const target = new URL(endpoint);
  if (!["https:", "http:"].includes(target.protocol) || target.username || target.password || target.hash) throw new SubmissionError("REQUEST_INVALID", "供应商地址非法或含秘密");
  const bodyJson = canonicalRenderJson(body);
  const targetRequest = { provider, providerModel: model, endpoint, method: "POST" as const,
    ...(p.productReference ? { productReference: { ...p.productReference } } : {}),
    ...(p.sceneReference ? { sceneReference: { ...p.sceneReference } } : {}) };
  const canonicalBody = JSON.parse(bodyJson) as Record<string, unknown>;
  return { schemaVersion: "workloom.provider-request/v1", ...targetRequest, body: canonicalBody, bodyJson,
    payloadHash: providerPayloadHash(targetRequest, canonicalBody) };
}

export function buildRenderPrompt(script: Pick<RenderScriptLike, "md">, model: MediaModel): string {
  const prompt = script.md;
  const max = model.limits?.maxPromptChars ?? 4000;
  if (!prompt.trim()) throw new SubmissionError("REQUEST_INVALID", "镜头提示词为空");
  if (prompt.length > max) throw new SubmissionError("PROMPT_TOO_LONG", `完整提示词 ${prompt.length} 字符超过模型上限 ${max}，必须重新编译并审核，禁止截断`);
  return prompt;
}

/** 正式参数不得用 extra 替换源提示词、模型、素材或渲染身份。所有剩余值仍进入完整审核。 */
export function validateProductionParams(params: VideoGenParams): void {
  submissionRequestHash(params);
  if (params.extra?.productReference !== undefined || params.extra?.productReferences !== undefined) {
    throw new SubmissionError("REQUEST_INVALID", "extra 不能声明商品参考图");
  }
  if (params.extra?.sceneReference !== undefined || params.extra?.sceneReferences !== undefined) {
    throw new SubmissionError("REQUEST_INVALID", "extra 不能声明场景参考图");
  }
  if (params.prompt !== undefined) throw new SubmissionError("REQUEST_INVALID", "正式提示词只能来自服务预生产档案");
  const reserved = new Set(["model", "prompt", "content", "duration", "frames", "ratio", "aspect_ratio", "resolution", "size", "seed", "generate_audio", "image_url", "reference_images", "image", "video", "audio", "providerModel", "jobDir", "__proto__", "constructor", "prototype"]);
  if (params.extra) for (const key of Object.keys(params.extra)) {
    if (reserved.has(key)) throw new SubmissionError("REQUEST_INVALID", `extra.${key} 不能覆盖已绑定的生成内容`);
  }
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "number" && !Number.isFinite(value)) throw new SubmissionError("REQUEST_INVALID", `参数 ${key} 不是有限数`);
  }
  if (params.durationSec !== undefined && (!Number.isFinite(params.durationSec) || params.durationSec <= 0)) throw new SubmissionError("REQUEST_INVALID", "时长必须为正数");
}

export function compileRenderRequest(input: {
  script: RenderScriptLike; model: MediaModel; params: VideoGenParams; scope: Scope;
  mode: "manual" | "batch" | "auto"; env: NodeJS.ProcessEnv;
}): { compiled: CompiledProviderRequest; requestHash: string; prompt: string } {
  validateProductionParams(input.params);
  const prompt = buildRenderPrompt(input.script, input.model);
  const scene = input.params.sceneReference;
  const product = input.params.productReference;
  const fields = input.script.fields;
  if (fields?.productReferences !== undefined && !product) {
    throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "镜头已绑定商品，不得移除参考图");
  }
  if (fields?.sceneReferences !== undefined && !scene) {
    throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "镜头已绑定场景，不得移除参考图");
  }
  if ((scene || product) && fields) {
    const count = input.params.referenceImageUrls?.length ?? 0;
    const portraits = count === Number(!!product) + Number(!!scene) ? "NONE" : /^09\.【定妆照】([^\n]+)$/mu.exec(prompt)?.[1]?.split(/[,，；;]/u).map(name => name.trim());
    const description = prompt.slice(prompt.lastIndexOf("\n") + 1 + SCENE_PROMPT_LABEL.length);
    if (product) {
      const line = prompt.split("\n").at(scene ? -2 : -1);
      const projection = { description: line?.slice(PRODUCT_PROMPT_LABEL.length), bindingSha256: product.bindingSha256 };
      if (!fields.productReferences || canonicalRenderJson(fields.productReferences) !== canonicalRenderJson(projection)) {
        throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "商品声明与镜头字段不一致");
      }
    }
    if ((fields.portraits !== undefined && canonicalRenderJson(fields.portraits) !== canonicalRenderJson(portraits ?? null))
      || (fields.sceneReferences !== undefined && canonicalRenderJson(fields.sceneReferences) !== canonicalRenderJson({ description, bindingSha256: scene?.bindingSha256 }))) {
      throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "人物或场景声明与镜头字段不一致");
    }
  }
  const compiled = compileProviderRequest(input.model.provider, {
    prompt, estimatedUnits: input.params.durationSec ?? 5, refId: input.script.id,
    params: { ...input.params, providerModel: resolveProviderModel(input.model, input.env) },
  }, providerEndpointOptions(input.model.provider, input.env));
  verifiedProviderPrompt(compiled, compiled.payloadHash, prompt);
  const script = input.script;
  const requestHash = submissionRequestHash({ version: 2, scope: input.scope,
    script: { id: script.id, projectId: script.project_id, shotId: script.shot_id, key: script.script_key,
      version: script.version, md: script.md, fields: script.fields ?? {} },
    modelId: input.model.id, compiled, params: input.params, mode: input.mode, mock: false });
  return { compiled, requestHash, prompt };
}
