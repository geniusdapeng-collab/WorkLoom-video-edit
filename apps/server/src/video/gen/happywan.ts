/** Beijing standard text-only profile. No generic endpoint, automatic duration or implicit resolution. */
import { promptFieldPolicy, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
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

export function happyWanBody(model: string, source: string, p: VideoGenParams): Record<string, unknown> {
  const reject = (message: string): never => { throw new SubmissionError("HAPPYWAN_REQUEST_INVALID", message); };
  if (model !== "happywan" || !source.trim() || !Number.isInteger(p.durationSec) || p.durationSec! < 2 || p.durationSec! > 45
    || p.resolution !== "480p" || !["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(p.aspectRatio ?? "")) {
    reject("标准版纯文本档须指定 2–45 整秒、480p 和明确画幅");
  }
  const allowed = new Set(["providerModel", "durationSec", "resolution", "aspectRatio", "generateAudio", "watermark",
    "returnLastFrame", "outputFormat", "cameraFixed", "negativePrompt", "referenceImageUrls", "referenceVideoUrls", "referenceAudioUrls"]);
  for (const [key, value] of Object.entries(p)) {
    if (value !== undefined && !allowed.has(key)) reject("请求含有该档位不支持的参数");
  }
  if ([p.referenceImageUrls, p.referenceAudioUrls, p.referenceVideoUrls].some(v => v !== undefined && (!Array.isArray(v) || v.length))
    || /(?:asset|image):\/\//i.test(source)) reject("纯文生视频不接受引用素材");
  if (p.cameraFixed !== undefined && p.cameraFixed !== false) reject("固定机位必须由受审提示词表达");
  if (p.outputFormat !== undefined && p.outputFormat !== "mp4") reject("仅接受 MP4");
  if ([p.generateAudio, p.watermark, p.returnLastFrame].some(v => v !== undefined && typeof v !== "boolean")) reject("音轨、水印和尾帧开关必须是布尔值");
  const prompt = compactHappyWanPrompt(source);
  if (p.negativePrompt !== undefined && (!p.negativePrompt.trim() || !prompt.includes("【负面约束】" + p.negativePrompt))) {
    reject("负面约束须完整出现在受审提示词中");
  }
  if (Array.from(prompt).length > 25_000) throw new SubmissionError("PROMPT_TOO_LONG", "HappyWan 提示词超出 25000 字符，禁止截断");
  return { model, input: { prompt }, parameters: {
    reference_task_type: "auto", duration: p.durationSec, resolution: "480P", ratio: p.aspectRatio, audio: p.generateAudio ?? true,
    ...(p.watermark === undefined ? {} : { watermark: p.watermark }),
    ...(p.returnLastFrame === undefined ? {} : { return_last_frame: p.returnLastFrame }),
    ...(p.outputFormat === undefined ? {} : { output_format: p.outputFormat }),
  } };
}
