import { assertNoSpokenPromptPackage } from "./frozen-speech-policy.js";
import { requirementRecord } from "./requirement-contract.js";
import { prdFail } from "./prd-authority.js";

const FROZEN_FUSION_SPEECH_RULE = "禁止可辨识人声，包括对白、独白、口播、旁白、画外音及可辨识的背景话语。按原制作要求保留实际环境声和动作声。";

function bindFusionSpeechRule(prompt: string, native: string, scoped: string): string {
  const pieces = prompt.split(native);
  if (pieces.length !== 2) prdFail("PRD_VENDOR_UNAVAILABLE", "原生提示词声音策略模板边界已经变化");
  return pieces.join(scoped);
}

function fusionSpeechTemplate(value: unknown, boundary: string): [string, string] {
  if (typeof value !== "string") prdFail("PRD_VENDOR_UNAVAILABLE", "原生提示词不是文本");
  // Native creative and source context can contain any user-provided wording.
  // Bind only the suffix after the final pinned template boundary.
  const split = value.lastIndexOf(boundary);
  if (split < 0) prdFail("PRD_VENDOR_UNAVAILABLE", "原生提示词声音策略模板缺少边界");
  return [value.slice(0, split), value.slice(split)];
}

export function bindSilentFusionSystem(prompt: string): string {
  const fields = bindFusionSpeechRule(prompt,
    "\n15. dialogue: 角色台词(纯台词,不要旁白)\n",
    '\n15. dialogue: 固定输出"无台词"。\n');
  const sound = bindFusionSpeechRule(fields, "\n20. audio: 音频(环境音+音乐风格+BPM)\n",
    "\n20. audio: 仅环境声与真实动作音效，禁止背景音乐、配乐和可辨识人声。\n");
  return bindFusionSpeechRule(sound, "\n- 台词必须是角色直接对话,不要画外音/旁白\n",
    `\n- ${FROZEN_FUSION_SPEECH_RULE}\n`);
}

export function bindSilentFusionBatch(prompt: unknown): string {
  const [source, template] = fusionSpeechTemplate(prompt, "\n【字段最低字符数 - 硬性要求");
  const min = bindFusionSpeechRule(template, "\n 其余字段 ≥ 30 字符\n",
    '\n dialogue 固定为"无台词"，该字段不计入字符下限；其余字段 ≥ 30 字符\n');
  const dialogue = bindFusionSpeechRule(min,
    "\n5. dialogue 字段只放角色嘴里的台词（原样保留钉子台词），情绪用副词，触发用物理动作；旁白出现即废稿。\n",
    `\n5. dialogue 固定为"无台词"。已授权的叙事信息通过物理动作、画面或后期画面文字传达。${FROZEN_FUSION_SPEECH_RULE}\n`);
  const example = bindFusionSpeechRule(dialogue, '示例角色站立讲台前,自然手势讲解',
    "示例角色站立讲台前,转身提起道具并示意");
  const fused = source + bindFusionSpeechRule(example, '\n3. 【台词】字段必须独立,角色直接对镜头说话,不要写"画外音""旁白"\n',
    '\n3. 【台词】字段必须独立，值为"无台词"，其余字段同样不得安排说话或口型同步。\n');
  return fused;
}

export function bindSilentFusionFill(prompt: unknown, missing: unknown): string {
  const [source, template] = fusionSpeechTemplate(prompt, "\n## 本次只补齐以下字段");
  const fields = Array.isArray(missing) && missing.includes("dialogue")
    ? bindFusionSpeechRule(template, "\n- dialogue:string,台词/旁白原文\n", '\n- dialogue:string,固定为"无台词"\n')
    : template;
  const sound = Array.isArray(missing) && missing.includes("audio")
    ? bindFusionSpeechRule(fields, "- audio:string,≥100字符,环境音/配乐/音效", "- audio:string,≥100字符,仅环境声与真实动作音效，禁止背景音乐和配乐")
    : fields;
  return source + sound + `\n${FROZEN_FUSION_SPEECH_RULE}`;
}

export function bindSilentSemanticHeader(header: string): string {
  const nativeDialogue = header.includes("【台词】字段逐字保留，时间戳不动。")
    ? "【台词】字段逐字保留，时间戳不动。" : "【台词】字段不存在则禁止虚构添加。";
  header = bindFusionSpeechRule(header, nativeDialogue,
    `【台词】字段若存在则保留"无台词"原值，缺省时不得虚构。${FROZEN_FUSION_SPEECH_RULE}`);
  header = bindFusionSpeechRule(header, "（如台词引号缺失、半句话）", "（如可见物件描述被截断）");
  return header;
}

/** Bind only the private per-run view. The shared vendor objects remain untouched. */
export function bindSilentNarrativeFusion(scoped: Record<string, unknown>): void {
  const method = (target: Record<string, unknown>, key: string) => {
    const native = target[key];
    if (typeof native !== "function") prdFail("PRD_VENDOR_UNAVAILABLE", `原生提示词方法缺失：${key}`);
    return (...args: unknown[]) => Reflect.apply(native, target, args);
  };
  const system = method(scoped, "_getSystemPrompt");
  const batch = method(scoped, "_buildBatchPrompt");
  const fill = method(scoped, "_buildFillPrompt");
  scoped._getSystemPrompt = (...args: unknown[]) => {
    const text = system(...args);
    if (typeof text !== "string") prdFail("PRD_VENDOR_UNAVAILABLE", "PromptFusion 系统提示词不是文本");
    return bindSilentFusionSystem(text);
  };
  scoped._buildBatchPrompt = (...args: unknown[]) => {
    assertNoSpokenPromptPackage(args[0], "PromptFusion.batch");
    return bindSilentFusionBatch(batch(...args));
  };
  scoped._buildFillPrompt = (...args: unknown[]) => {
    assertNoSpokenPromptPackage([args[0], { fields: args[2] }], "PromptFusion.fill");
    return bindSilentFusionFill(fill(...args), args[1]);
  };
  const checker = Object.create(requirementRecord(scoped.consistencyChecker, "原生字段一致性检查器")) as Record<string, unknown>;
  const check = method(checker, "_checkDialogueAudio");
  checker._checkDialogueAudio = (fields: unknown, ...args: unknown[]) => {
    assertNoSpokenPromptPackage([{ fields }], "PromptFusion.audio");
    const row = requirementRecord(fields, "跨字段台词及音频一致性");
    // A declaration of absence is metadata. The checker still runs with the
    // verified spoken content, and the real field remains intact for review.
    return check({ ...row, dialogue: "" }, ...args);
  };
  scoped.consistencyChecker = checker;
  const semantic = Object.create(requirementRecord(scoped._semanticPass, "原生语义精炼器")) as Record<string, unknown>;
  const refine = method(semantic, "_buildPrompt");
  semantic._buildPrompt = (...args: unknown[]) => {
    assertNoSpokenPromptPackage([args[1]], "PromptFusion.semantic");
    const prompt = refine(...args);
    const boundary = typeof prompt === "string" ? prompt.indexOf("\n【待精炼提示词】\n") : -1;
    if (boundary < 0) prdFail("PRD_VENDOR_UNAVAILABLE", "语义精炼提示词边界已经变化");
    return bindSilentSemanticHeader(prompt.slice(0, boundary)) + prompt.slice(boundary);
  };
  scoped._semanticPass = semantic;
}
