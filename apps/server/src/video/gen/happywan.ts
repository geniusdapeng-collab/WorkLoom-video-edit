/** Beijing standard text or G6-bound reference images. No generic endpoint, automatic duration or implicit resolution. */
import { promptFieldPolicy, validScenePortraits, SCENE_NO_PORTRAIT, SCENE_PROMPT_LABEL as sceneLabel, PRODUCT_PROMPT_LABEL as productLabel, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { HAPPY_WAN_MAX_REFERENCE_IMAGES, happyWanReferences } from "./happywan-reference.js";
import type { VideoGenParams } from "./types.js";
import { SubmissionError } from "./submission-ledger.js";

export function happyWanWorkspace(id?: string): boolean {
  return typeof id === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(id);
}

export function happyWanConfigured(env: NodeJS.ProcessEnv): boolean {
  const key = env.DASHSCOPE_API_KEY?.trim();
  return Boolean(key && !/\s|^sk-sp-/i.test(key) && happyWanWorkspace(env.HAPPYWAN_WORKSPACE_ID?.trim()));
}

export function happyWanBase(workspaceId?: string): string {
  if (!happyWanWorkspace(workspaceId)) throw new SubmissionError("HAPPYWAN_WORKSPACE", "需要北京地域百炼业务空间 ID");
  return "https://" + workspaceId + ".cn-beijing.maas.aliyuncs.com/api/v1";
}

export const HAPPY_WAN_CREATE = "/services/aigc/video-generation/video-synthesis";
const staticFields = new Set(["scene", "lighting", "composition", "color_palette", "depth_of_field", "consistency",
  "bright_constraint", "character_constraint", "costume", "props", "makeup", "mood"]);

/** Before qualification only. Preserve each label and every unique value. Never guess at multiline user text. */
export function compactHappyWanPrompt(prompt: string): string {
  const lines = prompt.split("\n");
  const definitions = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, true).fields;
  const count = lines[25]?.startsWith("26.【主标题内容】") ? 30 : 25;
  if (lines.length < count || lines.slice(count).some(line => !line.startsWith("【编译纪律】"))) return prompt;
  const groups: Array<{ labels: string[]; text: string }> = [];
  const shared = new Map<string, string[]>();
  for (const [index, field] of definitions.slice(0, count).entries()) {
    const label = "【" + field.label + "】";
    const prefix = String(index + 1).padStart(2, "0") + "." + label;
    const line = lines[index]!;
    if (!line.startsWith(prefix)) return prompt;
    const text = line.slice(prefix.length);
    if (!text.trim()) return prompt;
    const repeated = staticFields.has(field.key) && !/[\d０-９]+(?:\.\d+)?\s*(?:秒|s\b)|\d+:\d+/i.test(text);
    const previous = repeated ? shared.get(text) : undefined;
    if (previous) previous.push(label);
    else {
      const labels = [label];
      groups.push({ labels, text });
      if (repeated) shared.set(text, labels);
    }
  }
  return [...groups.map(group => group.labels.join("") + group.text), ...lines.slice(count)].join("\n");
}

/** Keep the original wire wording for existing approvals. Extra views must belong to the same portrait version. */
function portraitDescription(values: string[]): string {
  if (values.length < 4) return "";
  if (values.length === 4) return "（同一角色，依次为正面、四分之三侧面、近景、侧面）";
  if (!validScenePortraits(values)) {
    throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "多图须来自同一角色同一版本，前四张按规定顺序排列且不得重复视角");
  }
  return "（同一人，前四张依次为正面全身、斜侧面、正脸近照、侧面全身，其余为本人的其他角度和表情。动作和道具以本镜场景为准，不带入参考图背景。）";
}

type ScenePurpose = NonNullable<VideoGenParams["sceneReference"]>;

/** No other renderer may silently change a scene into an actor or a text-only request. */
export function assertSceneProvider(provider: string, source: string, params: VideoGenParams): void {
  if (params.extra?.productReference !== undefined || params.extra?.productReferences !== undefined
    || (provider !== "happywan" && (params.productReference !== undefined || source.includes(productLabel)))) {
    throw new SubmissionError("PRODUCT_MODEL_UNSUPPORTED", "商品图只能通过 HappyWan 的受审商品参数提交");
  }
  if (params.extra?.sceneReference !== undefined || params.extra?.sceneReferences !== undefined
    || (provider !== "happywan" && (params.sceneReference !== undefined || source.includes(sceneLabel)))) {
    throw new SubmissionError("SCENE_MODEL_UNSUPPORTED", "场景图只能通过 HappyWan 的受审场景参数提交");
  }
}

function sceneError(): never {
  throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "场景须为已审末图，人物、商品和场景声明必须唯一且与图片顺序一致");
}

export function verifyScenePurpose(scene: ScenePurpose, lastSha256: string | undefined): void {
  const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (!scene || typeof scene !== "object" || Array.isArray(scene)
    || Object.keys(scene).sort().join(",") !== "bindingSha256,sha256"
    || !digest(scene.sha256) || !digest(scene.bindingSha256) || scene.sha256 !== lastSha256) sceneError();
}

/** Only the compiler assigns ordinals. A product is never a portrait or a scene. */
function mediaWirePrompt(source: string, count: number, portrait: RegExpExecArray | null, scene: boolean, product: boolean): string {
  const actors = count - Number(scene) - Number(product);
  if (actors < 0 || !portrait || source.match(/【定妆照】/gu)?.length !== 1
    || /[\r\u2028\u2029]|[@＠]\s*(?:图|image)\s*[\d０-９一二三四五六七八九十]/iu.test(source)) sceneError();
  const takeLast = (label: string, limit: number) => {
    const marker = source.lastIndexOf("\n") + 1;
    const last = source.slice(marker);
    const description = last.slice(label.length);
    if (!marker || !last.startsWith(label) || source.indexOf(label) !== marker
      || !description || description.length > limit || description.trim() !== description
      || /[\p{C}\p{Zl}\p{Zp}@＠\/\\【】]/u.test(description)) sceneError();
    source = source.slice(0, marker - 1);
    return description;
  };
  const space = scene ? takeLast(sceneLabel, 300) : "";
  const goods = product ? takeLast(productLabel, 674) : "";
  const value = portrait[1]!.trim();
  if (actors === 0) {
    if (value !== "NONE" && value !== SCENE_NO_PORTRAIT) sceneError();
  } else {
    const values = value.split(/[,，；;]/u);
    if (values.length !== actors || !validScenePortraits(values)) sceneError();
    const ordinals = values.map((_, index) => "@图" + (index + 1)).join("、");
    const extra = values.length > 4 ? "，其余为本人的其他角度和表情" : "";
    const referenceScope = product
      ? "。定妆照只参考人物身份、发型和服装；不采用定妆照中的眼镜等随身物件，商品外观以商品参考图为准，不带入定妆照背景。"
      : "。只参考人物身份和造型，不带入定妆照背景。";
    source = source.replace(portrait[0], "09.【定妆照】" + ordinals
      + "（同一人，前四张依次为正面全身、斜侧面、正脸近照、侧面全身" + extra + referenceScope + "）");
  }
  if (product) source += "\n" + productLabel + "@图" + (actors + 1)
    + " " + goods + "。仅锁定实物的外形、色彩、比例及细节，不引入参考图背景和人物。";
  if (scene) source += "\n" + sceneLabel + "@图" + count
    + " 仅用于锁定空间布局、固定陈设和视角，不引入人物。动作以本镜为准。" + space;
  return source;
}

/** Use provider ordinals only for the reviewed metadata field. Never send local file paths to the renderer. */
export function happyWanWirePrompt(source: string, count: number, scene?: ScenePurpose, product?: VideoGenParams["productReference"]): string {
  const portrait = /^09\.【定妆照】([^\n]+)$/mu.exec(source);
  if (!Number.isSafeInteger(count) || count < 0 || count > HAPPY_WAN_MAX_REFERENCE_IMAGES
    || (count > 4 && (!portrait || source.match(/^09\.【定妆照】/gmu)?.length !== 1))) {
    throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "参考图数量无效或多图缺少唯一的定妆照字段");
  }
  if (source.includes(sceneLabel) !== (scene !== undefined) || source.includes(productLabel) !== (product !== undefined)) sceneError();
  if (scene !== undefined || product !== undefined) {
    source = mediaWirePrompt(source, count, portrait, scene !== undefined, product !== undefined);
  } else if (portrait) {
    const value = portrait[1]!.trim();
    const none = /^(?:NONE(?:（本镜明确无人物，不绑定参考图）)?|N\/?A|NOT_APPLICABLE|不适用|无|全片无人|无角色)$/iu.test(value);
    if (none !== (count === 0)) throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "定妆照字段与参考图数量不一致");
    if (count) {
      const values = value.split(/[,，；;]/u);
      if (values.length !== count || values.some(item => !item.trim())) {
        throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "定妆照声明数量与参考图不一致");
      }
      const ordinals = values.map((_, index) => "图" + (index + 1)).join("、");
      const description = portraitDescription(values);
      source = source.replace(portrait[0], "09.【定妆照】" + ordinals + description);
    }
  }
  if (/(?:asset|image|portrait-set|file):\/\/|data:image\//i.test(source)) {
    throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "正文含未解析的素材标识或内联字节");
  }
  return compactHappyWanPrompt(source);
}

export function happyWanBody(model: string, source: string, p: VideoGenParams): Record<string, unknown> {
  const reject = (message: string): never => { throw new SubmissionError("HAPPYWAN_REQUEST_INVALID", message); };
  if (model !== "happywan" || !source.trim() || !Number.isInteger(p.durationSec) || p.durationSec! < 2 || p.durationSec! > 45
    || p.resolution !== "480p" || !["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(p.aspectRatio ?? "")) {
    reject("标准版须指定 2–45 整秒、480p 和明确画幅");
  }
  const allowed = new Set(["providerModel", "durationSec", "resolution", "aspectRatio", "generateAudio", "watermark",
    "returnLastFrame", "outputFormat", "cameraFixed", "negativePrompt", "referenceImageUrls", "referenceVideoUrls", "referenceAudioUrls", "sceneReference", "productReference"]);
  for (const [key, value] of Object.entries(p)) {
    if (value !== undefined && !allowed.has(key)) reject("请求含有该档位不支持的参数");
  }
  if ([p.referenceAudioUrls, p.referenceVideoUrls].some(v => v !== undefined && (!Array.isArray(v) || v.length))) {
    reject("不接受视频或音频参考");
  }
  if (p.referenceImageUrls !== undefined && !Array.isArray(p.referenceImageUrls)) reject("参考图参数格式无效");
  const images = p.referenceImageUrls ?? [];
  const refs = images.length ? happyWanReferences(images) : [];
  if (p.productReference !== undefined) verifyScenePurpose(p.productReference, refs.at(p.sceneReference ? -2 : -1)?.sha256);
  if (p.sceneReference !== undefined) verifyScenePurpose(p.sceneReference, refs.at(-1)?.sha256);
  if (p.cameraFixed !== undefined && p.cameraFixed !== false) reject("固定机位必须由受审提示词表达");
  if (p.outputFormat !== undefined && p.outputFormat !== "mp4") reject("仅接受 MP4");
  if ([p.generateAudio, p.watermark, p.returnLastFrame].some(v => v !== undefined && typeof v !== "boolean")) reject("音轨、水印和尾帧开关必须是布尔值");
  const prompt = happyWanWirePrompt(source, images.length, p.sceneReference, p.productReference);
  if (p.negativePrompt !== undefined && (!p.negativePrompt.trim() || !prompt.includes("【负面约束】" + p.negativePrompt))) {
    reject("负面约束须完整出现在受审提示词中");
  }
  if (Array.from(prompt).length > 25_000) throw new SubmissionError("PROMPT_TOO_LONG", "HappyWan 提示词超出 25000 字符，禁止截断");
  const media = images.map(url => ({ type: "reference_image", url }));
  return { model, input: { prompt, ...(media.length ? { media } : {}) }, parameters: {
    reference_task_type: media.length ? "reference" : "auto", duration: p.durationSec, resolution: "480P", ratio: p.aspectRatio, audio: p.generateAudio ?? true,
    ...(p.watermark === undefined ? {} : { watermark: p.watermark }),
    ...(p.returnLastFrame === undefined ? {} : { return_last_frame: p.returnLastFrame }),
    ...(p.outputFormat === undefined ? {} : { output_format: p.outputFormat }),
  } };
}
