import { describe, expect, it } from "vitest";
import { alignMarketingNarration } from "./marketing-narration-tail.js";

const line = "Listen to the wind.";
function draft() {
  const fields = {
    timeline: "T00:00.0–T00:00.5 入镜。T00:00.5–T00:04.2 旁白。T00:04.2–T00:06.0 落幅，风声渐弱。",
    dialogue: "T00,00.5–T00,04.2 画外旁白 " + line + " T00,04.2–T00,06.0 为停顿留白。",
    audio: "树叶摩擦，风声；轻柔钢琴铺底低于旁白",
    camera_movement: "横移约画幅6%，风吹过草地。",
  };
  const prompt = "【台词】" + fields.dialogue + "\n【时间轴】" + fields.timeline + "\n【音频】" + fields.audio + "\n【道具】时钟";
  return { fields, ...fields, prompt, promptCharCount: prompt.length, cameraMovement: "收尾4.2-6.0秒保持不动。",
    shotId: "x", duration: 5, timing: { start: 8, end: 13, duration: 5 },
    dialogueBlocks: [{ type: "narration", line, timing: "0.5–4.2s" }], dialogueText: line };
}
describe("G6 marketing narration before review", () => {
  it("aligns only a post-speech hold to the projected duration, preserving narration and ambient sound", () => {
    const s = draft(), old = structuredClone(s);
    expect(alignMarketingNarration(s)).toEqual(["timeline", "dialogue", "audio"]);
    expect(s.dialogueBlocks).toEqual(old.dialogueBlocks);
    expect(s.dialogueText).toBe(line);
    expect(s.timing).toEqual(old.timing);
    expect(s.fields.camera_movement).toBe(old.fields.camera_movement);
    expect(s.cameraMovement).toBe("收尾4.2-5.0秒保持不动。");
    expect(s.fields.timeline).toBe(old.timeline.replace("06.0", "05.0"));
    expect(s.fields.dialogue).toBe(old.dialogue.replace("06.0", "05.0"));
    expect(s.fields.audio).toBe("树叶摩擦，风声");
    expect(s.prompt).toBe(old.prompt.replaceAll("06.0", "05.0").replace("；轻柔钢琴铺底低于旁白", ""));
    expect(s.promptCharCount).toBe(s.prompt.length);
    expect(alignMarketingNarration(s)).toEqual([]);
  });
  it("matches compact terminal holds and handles a dangling audio time list", () => {
    const s = draft();
    s.fields.timeline = "T0–4.2：画外旁白。T4.2–4.5：定格，环境声。";
    s.fields.audio = "旁白与风声，T00:00.0–T00:00.5 与";
    expect(alignMarketingNarration(s)).toEqual(["timeline", "audio"]);
    expect(s.fields.timeline).toBe("T0–4.2：画外旁白。T4.2–5.0：定格，环境声。");
    expect(s.fields.audio).toBe("旁白与风声。");
  });
  it.each(["禁止弦乐铺底", "现场演奏钢琴铺底", "后期加入配乐铺底", "无配乐", "乐手正在演奏钢琴"])("keeps non-score instructions %s", text => {
    const s = draft();
    s.fields.audio = "风声；" + text;
    alignMarketingNarration(s);
    expect(s.fields.audio).toBe("风声；" + text);
  });
  it.each([
    { duration: 4 }, { duration: 5.2 }, { timing: null }, { dialogueText: "Different line" },
    { dialogueBlocks: [] }, { dialogueBlocks: [{ type: "voice", line, timing: "0.5-4.2s" }] },
    { dialogueBlocks: [{ type: "narration", line, timing: "0.5-5.1s" }] },
    { dialog: null, fields: { timeline: "", dialogue: "" } },
  ])("leaves ambiguous or conflicting speech and durations for review, case %#", patch => {
    const s = { ...draft(), ...patch }, old = structuredClone(s);
    expect(alignMarketingNarration(s)).toEqual([]);
    expect(s).toEqual(old);
  });
  it.each(["T0–4.2 旁白。T4.2–6.0 继续发声到落幅。", "T0–4.2 旁白。T4.2–6.0 镜头前推。",
    "T0–4.2 旁白。T4.2–8.0 定格。", "T0–4.2 旁白。T4.3–6.0 定格。", "T0–4.2 旁白。T4.2–6.0% 定格。"])(
    "does not retime unverifiable footage %s", timeline => {
      const s = draft();
      s.fields.timeline = timeline;
      expect(alignMarketingNarration(s)).toEqual(["audio"]);
      expect(s.fields.timeline).toBe(timeline);
      expect(s.fields.dialogue).toBe(s.dialogue);
    });
});
