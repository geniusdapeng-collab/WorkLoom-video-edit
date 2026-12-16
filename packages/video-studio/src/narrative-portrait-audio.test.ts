import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { compilePromptShot, type PromptCompileOptions } from "./prompt-compiler.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";

const vendor = createRequire(import.meta.url);
const { PromptFusionAgent } = vendor("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const metadata = { brief: { videoModelId: "happywan", aspectRatio: "16:9",
  productionRequirements: { resolution: "480p", frameRate: 24 } } };
const options: PromptCompileOptions = {
  titleCard: false,
  delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
  model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "fixture",
    modes: ["t2v", "r2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"],
    maxReferenceImages: 4, maxPromptChars: 12000, cameraFixedSupported: false },
};
const audio = "原生环境声与同步动作声随声源距离变化，保留自然的起音和衰减。".repeat(4);
const silentShot = { shotId: "S0", duration: 5, scene: "无人空镜", dialogue: "" };

function fixture() {
  const profile = { path: "/fixture/profile", realPath: "/fixture/profile", sha256: "1".repeat(64), bytes: 2048 };
  const actor = { id: "actor", name: "示例甲" };
  const contract = {
    cast: { characters: [{ ...actor, builtinCharacterSource: { profileSha256: profile.sha256, profilePath: profile.path } }] },
    scenes: [
      { id: "opening", duration: 5, purpose: "空镜", actions: [{ actorId: "$scene", description: "水滴落下" }] },
      { id: "ending", duration: 5, purpose: "人物", actions: [{ actorId: actor.id, description: "示例甲接过杯子" }] },
    ],
  };
  const timing = new NarrativePortraitTiming(() => contract, {
    manifestPath: "/fixture/manifest", manifestSha256: "e".repeat(64),
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", taskId: "offline", tenantId: "test",
      workspaceId: "test", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅离线单元测试" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent: "单人叙事",
      selectedVersion: 1, expectedPortraits: 4, selectedAt: "2026-12-16T00:00:00Z" },
    characters: [{ ...actor, version: 1, authorization: { status: "real-authorized" }, profile,
      files: Object.fromEntries(["front", "threeQuarter", "closeup", "side"].map((angle, i) => {
        const path = "/fixture/" + angle + ".jpg";
        return [angle, { path, realPath: path, sha256: String(i + 2).repeat(64), bytes: 2048 }];
      })) }],
  });
  timing.link(contract.scenes.map(({ id }, index) => ({ scene_id: "S" + index, source_scene_id: id })), ["S0", "S1"]);
  // Keep the native fusion, field checker and prompt assembler. No model transport is used.
  const agent = new PromptFusionAgent({ semanticRefinement: false });
  return { timing, agent, view: Object.create(agent) };
}

describe("HappyWan portrait fusion with per-shot speech", () => {
  it("passes the native checker and compiler without repairing an absence into audible speech", async () => {
    const { timing, agent, view } = fixture();
    timing.bindFusion(view, metadata);
    let calls = 0;
    view._callLLM = async (_prompt: string, schema: { shots: [{ fields: Record<string, string> }] }) => {
      calls++;
      const fields = Object.fromEntries(Object.keys(schema.shots[0].fields).map(key => [key, "窗下水滴落入杯中。".repeat(25)]));
      Object.assign(fields, { audio, dialogue: "无台词", portraits: "NONE", character: "无人物出场，水滴落下",
        costume: "无角色出场，不适用", constraint: "16:9画幅，480p分辨率，24fps，MP4格式" });
      return { result: { shots: [{ shotId: silentShot.shotId, fields }] }, degraded: false };
    };
    const fused = await view._fuseSingleShot({ ...silentShot }, "16:9", [], {});
    expect(calls).toBe(1);
    expect(fused.degraded).toBe(false);
    expect(fused.fields).toMatchObject({ audio, dialogue: "无台词" });
    expect(fused.prompt).not.toContain("人声对话清晰可辨");
    const compiled = compilePromptShot(fused, options);
    expect(compiled.hardErrors).toEqual([]);
    expect(compiled.prompt).toContain("本镜不得出现台词");
    const original = agent.consistencyChecker.autoFix(fused);
    expect(compilePromptShot(original, options).hardErrors).toContainEqual(
      expect.objectContaining({ code: "HARD_DIALOGUE_AUDIO_CONFLICT" }));
  });

  it.each(["无台词", "本镜无对白。", "无台词，仅保留现场风声", "无旁白，无对白"])(
    "keeps the whole declaration for review while other checks still run (%s)", dialogue => {
      const { timing, view } = fixture();
      timing.bindFusion(view, metadata);
      const fields = Object.freeze({ dialogue, audio, scene: "夜晚", bright_constraint: "bright lighting" });
      const fixed = view.consistencyChecker.autoFix({ shotId: "S1", fields });
      expect(fixed.fields).toMatchObject({ dialogue, audio });
      expect(fixed.fields.bright_constraint).not.toBe(fields.bright_constraint);
    });

  it.each(["我回来了。", "无台词，随后喊了一声。", "示例甲说：“无台词。”", [{ speaker: "示例甲", text: "无台词" }]])(
    "retains the native check for real or ambiguous speech (%j)", dialogue => {
      const { timing, view } = fixture();
      timing.bindFusion(view, metadata);
      const result = view.consistencyChecker.autoFix({ shotId: "S1", fields: { dialogue, audio } });
      expect(result.fields).toEqual({ dialogue, audio: "人声对话清晰可辨，" + audio });
    });

  it("adapts only the template suffix and preserves approved spoken text in batch and fill", () => {
    const { timing, agent, view } = fixture();
    const story = '角色直接对镜头说话，原文中的音乐风格+BPM。';
    const shot = { shotId: "S1", duration: 5, scene: story, dialogue: "我回来了。" };
    const receipt = timing.bindFusion(view, metadata);
    expect(receipt.version).toBe(2);
    const system = view._getSystemPrompt();
    const batch = view._buildBatchPrompt([shot], "16:9", [], {});
    const fill = view._buildFillPrompt(shot, ["dialogue", "audio"], {}, "16:9", []);
    for (const prompt of [batch, fill]) {
      expect(prompt).toContain(story);
      expect(prompt).toContain(shot.dialogue);
    }
    for (const prompt of [system, batch.replace(story, ""), fill.replace(story, "")]) {
      expect(prompt).toContain("无台词");
      expect(prompt).toContain("原生环境声");
      expect(prompt).not.toMatch(/角色直接对镜头说话|音乐风格\+BPM|环境音\/配乐|台词必须是角色直接对话|旁白出现即废稿/u);
    }
    expect(batch).toContain("dialogue 不计入字符下限");
    expect(agent._getSystemPrompt()).toContain("音乐风格+BPM");
  });

  it("keeps an explicitly silent production strict across both binding layers", () => {
    const { timing, view } = fixture();
    bindSilentNarrativeFusion(view);
    const checker = view.consistencyChecker;
    timing.bindFusion(view, metadata);
    expect(view.consistencyChecker).toBe(checker);
    expect(view._getSystemPrompt()).toContain('固定输出"无台词"');
    expect(() => view.consistencyChecker.autoFix({ shotId: "S1", fields: { dialogue: "我回来了。", audio } })).toThrow();
  });

  it("rejects a missing checker or a changed vendor audio template", () => {
    const { timing, agent, view } = fixture();
    view.consistencyChecker = {};
    expect(() => timing.bindFusion(view, metadata)).toThrow("台词");
    const changed = Object.create(agent);
    changed._getSystemPrompt = () => agent._getSystemPrompt().replace("音乐风格+BPM", "更新模板");
    expect(() => { timing.bindFusion(changed, metadata); changed._getSystemPrompt(); }).toThrow("字段发生变化");
  });
});
