import { describe, expect, it } from "vitest";
import { approvedStorySilence, assertSpeechPackage, resolveSpeechDirection, speechLines } from "./speech-direction.js";

describe("directing speech before production", () => {
  const cast = { audio: true, productionRequirements: { nativeAudio: true, subtitleMode: "none" } };
  const ordinary = resolveSpeechDirection(cast, "《我的家乡沂蒙山》");
  it("does not infer silence from a portrait, title or absent subtitles", () => {
    expect(ordinary).toMatchObject({ mode: "preferred", narration: true, dialogue: true });
    expect(ordinary.instruction).toContain("禁止模仿本人");
  });
  it.each(["全片无人声", "禁止任何人声", "不要有任何人声", "No human voices", "只保留环境音", "无对白、无旁白", "全程静音", "No dialogue or narration"])("respects %s", intent => {
    expect(resolveSpeechDirection(cast, intent).mode).toBe("silent");
  });
  it.each([{ audio: false }, { productionRequirements: { nativeAudio: false } }, { productionRequirements: { speechPolicy: "none" } }])("respects audio flags", brief => {
    expect(resolveSpeechDirection(brief, "安排对白").mode).toBe("silent");
  });
  it.each(["开场无对白，片尾保留对白", "最后一镜只保留环境音", "无旁白限制", "不要求全片有台词", "可选无对白版本"])("keeps local pauses local %s", intent => {
    expect(resolveSpeechDirection(cast, intent).mode).not.toBe("silent");
  });
  it("allows narration without an on-screen person and speech without voice cloning", () => {
    expect(resolveSpeechDirection({ character: "none" }, "用英语介绍沂蒙山山羊")).toMatchObject({ mode: "required", narration: true, dialogue: false, language: "en" });
    expect(resolveSpeechDirection({ language: "fr" }, "不要旁白")).toMatchObject({ language: "fr", narration: false, dialogue: true });
    expect(resolveSpeechDirection(cast, "不要人物说话，保留画外音")).toMatchObject({ mode: "required", narration: true, dialogue: false });
  });
  it.each(["G6_PROMPT", "G7_FINAL"])("blocks a silent package, permits a motivated pause at %s", gate => {
    const shot = { fields: { dialogue: "无台词。" } };
    expect(() => assertSpeechPackage([shot, shot], ordinary, gate)).toThrow("SPEECH_REQUIRED");
    expect(() => assertSpeechPackage([shot, {fields: { dialogue: "我回来了。" }}], ordinary, gate)).not.toThrow();
    const prd = (reason: string) => ({ scenePlan: { scenes: [{ dialogue: "", audioRequirements: "剧情留白：" + reason }] } });
    expect(approvedStorySilence(prd("用户未提供台词"))).toBe(false);
    const justified = approvedStorySilence(prd("等待脚步声从门外消失来揭示离别"));
    expect(justified).toBe(true);
    expect(() => assertSpeechPackage([shot], ordinary, gate, justified)).not.toThrow();
    const english = resolveSpeechDirection({ character: "none", language: "en" }, "必须有英文旁白");
    expect(() => assertSpeechPackage([shot], english, gate, true)).toThrow("SPEECH_REQUIRED");
    expect(() => assertSpeechPackage([{fields:{dialogue:"这里是沂蒙。"}}], english, gate)).toThrow("SPEECH_LANGUAGE_MISMATCH");
    expect(() => assertSpeechPackage([{fields:{dialogue:"Here in the Yimeng Mountains."}}], english, gate)).not.toThrow();
    expect(() => speechLines({ ...shot, dialogueBlocks: [{ text: "Come home." }] })).toThrow("SPEECH_FIELD_CONFLICT");
  });

  it.each(["G6_PROMPT", "G7_FINAL"])("checks native narration blocks and keeps the original lines at %s", gate => {
    const english = resolveSpeechDirection({ character: "none", language: "en" }, "必须有英文旁白");
    const line = "Meet the Yimeng Black Goat.";
    const blocks = [{ speaker: "旁白", type: "narration", line }];
    for (const shot of [
      { dialogueBlocks: blocks },
      { fields: { dialogue_blocks: blocks } },
      { dialogue: { has_dialogue: true, lines: [], blocks } },
      { fields: { dialogue: { lines: [{ text: line }], blocks } } },
      { fields: { dialogue: line }, dialogueBlocks: blocks },
    ]) {
      const before = structuredClone(shot);
      expect(speechLines(shot)).toEqual([line]);
      expect(() => assertSpeechPackage([shot], english, gate)).not.toThrow();
      expect(shot).toEqual(before);
    }
    expect(speechLines({ dialogueBlocks: [{ speaker: "小林", line: "无台词" }] })).toEqual(["无台词"]);
    expect(speechLines({ dialogueBlocks: [{ line: "无台词" }, { line: "  " }, { speaker: "旁白" }] })).toEqual([]);
  });

  it.each(["G6_PROMPT", "G7_FINAL"])("rejects hidden block speech under a silent primary field at %s", gate => {
    const blocks = [{ speaker: "旁白", line: "See the mountains." }];
    for (const shot of [
      { fields: { dialogue: "无台词。" }, dialogueBlocks: blocks },
      { dialogue: "", fields: { dialogue_blocks: blocks } },
      { dialogue: { has_dialogue: false, lines: [], blocks } },
    ]) {
      expect(() => assertSpeechPackage([{ dialogue: "Welcome." }, shot], ordinary, gate, true))
        .toThrow("SPEECH_FIELD_CONFLICT");
    }
    expect(approvedStorySilence({ scenePlan: { scenes: [{ dialogueBlocks: blocks,
      audioRequirements: "剧情留白：等待山路尽头的脚步远去" }] } })).toBe(false);
  });

  it.each(["G6_PROMPT", "G7_FINAL"])("checks the language of the block used for playback at %s", gate => {
    const english = resolveSpeechDirection({ language: "en" }, "需要英文旁白");
    const chinese = resolveSpeechDirection({ language: "zh" }, "需要中文旁白");
    const blocks = [{ speaker: "旁白", line: "这里是沂蒙。" }];
    for (const shot of [
      { dialogueBlocks: blocks },
      { fields: { dialogue: "Welcome home." }, dialogueBlocks: blocks },
      { dialogue: { lines: [{ text: "Welcome home." }], blocks } },
    ]) {
      expect(() => assertSpeechPackage([shot], english, gate)).toThrow("SPEECH_LANGUAGE_MISMATCH");
    }
    expect(() => assertSpeechPackage([{ fields: { dialogue_blocks: [{ line: "Welcome home." }] } }], chinese, gate))
      .toThrow("SPEECH_LANGUAGE_MISMATCH");
  });
});
