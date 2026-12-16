/** Beijing standard text or G6-bound reference images. No generic endpoint, automatic duration or implicit resolution. */
import { promptFieldPolicy, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { happyWanReferences } from "./happywan-reference.js";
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

/** Use provider ordinals only for the reviewed metadata field. Never send local file paths to the renderer. */
export function happyWanWirePrompt(source: string, count: number): string {
  const portrait = /^09\.【定妆照】([^\n]+)$/mu.exec(source);
  if (portrait) {
    const value = portrait[1]!.trim();
    const none = /^(?:NONE(?:（本镜明确无人物，不绑定参考图）)?|N\/?A|NOT_APPLICABLE|不适用|无|全片无人|无角色)$/iu.test(value);
    if (none !== (count === 0)) throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "定妆照字段与参考图数量不一致");
    if (count) {
      const values = value.split(/[,，；;]/u);
      if (values.length !== count || values.some(item => !item.trim())) {
        throw new SubmissionError("HAPPYWAN_REFERENCE_INVALID", "定妆照声明数量与参考图不一致");
      }
      const ordinals = values.map((_, index) => "图" + (index + 1)).join("、");
      const description = count === 4 ? "（同一角色，依次为正面、四分之三侧面、近景、侧面）" : "";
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
    "returnLastFrame", "outputFormat", "cameraFixed", "negativePrompt", "referenceImageUrls", "referenceVideoUrls", "referenceAudioUrls"]);
  for (const [key, value] of Object.entries(p)) {
    if (value !== undefined && !allowed.has(key)) reject("请求含有该档位不支持的参数");
  }
  if ([p.referenceAudioUrls, p.referenceVideoUrls].some(v => v !== undefined && (!Array.isArray(v) || v.length))) {
    reject("不接受视频或音频参考");
  }
  if (p.referenceImageUrls !== undefined && !Array.isArray(p.referenceImageUrls)) reject("参考图参数格式无效");
  const images = p.referenceImageUrls ?? [];
  if (images.length) happyWanReferences(images);
  if (p.cameraFixed !== undefined && p.cameraFixed !== false) reject("固定机位必须由受审提示词表达");
  if (p.outputFormat !== undefined && p.outputFormat !== "mp4") reject("仅接受 MP4");
  if ([p.generateAudio, p.watermark, p.returnLastFrame].some(v => v !== undefined && typeof v !== "boolean")) reject("音轨、水印和尾帧开关必须是布尔值");
  const prompt = happyWanWirePrompt(source, images.length);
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
