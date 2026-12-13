import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { installVendorFieldQualityBridge } from "./vendor-compat.js";

import { bindNoCastFusion, castEnhancementOptions } from "./no-cast-projection.js";
import { bindSilentNarrativeFusion } from "./silent-fusion.js";
const requireNative = createRequire(import.meta.url);
const { RuleChecker, RuleRepairer, PRD } = requireNative("../../../vendor/supermickey/hyperreality-system/engines/field-quality/index.js");
const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", character: "none" },
  builtinCharacterSelection: { mode: "none" }, characters: [] };
const marker = "无角色出场，不适用";
const character = "本镜无人物出场，画面主体是红色浮标。";
const row = { character, portraits: marker, fields: { character, portraits: marker }, characterRef: "红色浮标: PENDING_GENERATION" };
const prd = new PRD({ characters: [{ name: "红色浮标" }], scenes: [JSON.stringify({ scene_id: "S1", scene_name: "灯塔" })] });
function check(shot: Record<string, unknown>) {
  return new RuleChecker()._checkFormat(shot).filter((x: {fieldEn: string}) => x.fieldEn === "portraits");
}

describe("narrative HappyWan no-cast native field checks", () => {
  it("keeps negative declarations through the real native format check and repair", () => {
    const restore = installVendorFieldQualityBridge({ currentMetadata: () => metadata });
    try {
      const result = new RuleRepairer().repair(row, { issues: check(row) }, prd);
      expect(result.repaired.fields.portraits).toBe(marker);
      expect(result.repaired.portraits).toBe(marker);
      expect(result.actions).toHaveLength(0);
      expect(new RuleChecker()._checkFormat({ ...row, camera_movement: "向前" })).toContainEqual(expect.objectContaining({fieldEn:"camera_movement"}));
    } finally { restore(); }
    expect(check(row)).toHaveLength(1);
  });
  it("preserves the native NONE sentinel without treating similarly named assets as empty", () => {
    const restore = installVendorFieldQualityBridge({ currentMetadata: () => metadata });
    try {
      const shot = { ...row, characterRef: "NONE", fields: { ...row.fields, characterRef: "NONE" } };
      const result = new RuleRepairer().repair(shot, { issues: check(shot) }, prd);
      expect(result.repaired.fields.portraits).toBe(marker);
      expect(result.actions).toHaveLength(0);
      for (const ref of ["NONE.png", "NONE:asset", "NONE/path", "none", "image://characters/NONE"]) {
        expect(check({ ...shot, characterRef: ref })).toHaveLength(1);
        expect(check({ ...shot, fields: { ...shot.fields, characterRef: ref } })).toHaveLength(1);
      }
      expect(check({ ...shot, portraitBindings: [{ id: "actual" }] })).toHaveLength(1);
      expect(check({ ...shot, fields: { ...shot.fields, portraitPath: "actual.png" } })).toHaveLength(1);
    } finally { restore(); }
  });
  it("does not prefix a truncated scene JSON fragment or remove a real style", () => {
    const restore = installVendorFieldQualityBridge({ currentMetadata: () => metadata });
    try {
      expect(new RuleRepairer()._prdAnchorPhrase(prd)).toBe("");
      expect(new RuleRepairer()._prdAnchorPhrase(new PRD({styleDirection:"微缩实拍",scenes:prd.scenes}))).toBe("微缩实拍");
      expect(new RuleRepairer()._prdAnchorPhrase(new PRD({scenes:["暴雨港湾"]}))).toBe("暴雨港湾");
    } finally { restore(); }
  });
  it("never discards a path, actual cast, or a conflicting selection", () => {
    let current: unknown = metadata;
    const restore = installVendorFieldQualityBridge({ currentMetadata: () => current });
    try {
      for (const input of [
        { ...row, portraits: marker + "，image://characters/a" }, { ...row, fields: { ...row.fields, portraits:"ref.png" } },
        { ...row, character:"真人走入" }, { ...row, characterRef:"image://characters/a" },
      ]) expect(check(input)).toHaveLength(1);
      for (current of [undefined, { ...metadata, characters:[{}] }, { ...metadata, builtinCharacterSelection:{ mode:"builtin" } },
        { ...metadata, pipelineRoute:{kind:"marketing"} },{...metadata,brief:{ videoModelId:"other", character:"none" }}]) {
        expect(check(row)).toHaveLength(1);
      }
    } finally { restore(); }
  });
});

const { PromptFusionAgent } = requireNative("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const { BehaviorAnchorSystem } = requireNative("../../../vendor/supermickey/hyperreality-system/engines/behavior-system/behavior-anchor-system.js");
const { MicroMotionAdapter } = requireNative("../../../vendor/supermickey/hyperreality-system/engines/enhancers/micro-motion-adapter.js");

describe("explicit no-cast production", () => {
  it("never suppresses a path or mixed data when recognizing 出镜", () => {
    const restore = installVendorFieldQualityBridge({ currentMetadata: () => metadata });
    try {
      const char = "无人物出镜，画面主体由黄铜链末端、下坠水珠与石基旁的水面构成。";
      const shot = { characterRef: "NONE", character: char, portraits: marker, fields: { character: char, portraits: marker } };
      expect(check(shot)).toHaveLength(0);
      expect(check({ ...shot, portraits: "image://characters/none" })).toHaveLength(1);
      expect(check({ ...shot, fields: { ...shot.fields, portraits: "image://characters/none" } })).toHaveLength(1);
      expect(check({ ...shot, character: "人物出镜" })).toHaveLength(1);
      expect(check({ ...shot, fields: { ...shot.fields, portraitBindings: [{}] } })).toHaveLength(1);
    } finally { restore(); }
  });

  it("only disables actor additions for this production", () => {
    const options = castEnhancementOptions(metadata);
    const source = [{ shotId: "X", sceneType: "opening", prompt: "【角色】无人物出场，潮水退去" }];
    const copy = structuredClone(source);
    expect(new BehaviorAnchorSystem(options.behaviorAnchor).anchor(copy)).toEqual(source);
    expect(new MicroMotionAdapter(options.microMotion).enhance(copy)).toEqual({ prompts: source, enhancedCount: 0, details: [] });
    const cast = castEnhancementOptions({ ...metadata, characters: [{ id: "A" }] });
    expect(new BehaviorAnchorSystem(cast.behaviorAnchor).anchor(copy)[0].prompt).toContain("站立姿态");
    expect(new MicroMotionAdapter(cast.microMotion).enabled).toBe(true);
    expect(castEnhancementOptions({ ...metadata, pipelineRoute: { kind: "marketing" } })).toEqual({});
  });

  it.each(["16:9", "9:16"])("scopes system, batch and fill templates, preserving all source and timing for %s", ratio => {
    const agent = new PromptFusionAgent();
    const view = Object.create(agent);
    const scene = "保留原话 image://characters/real 及 4K分辨率";
    const shot = { shotId: "A", duration: 5, scene, cameraString: "俯拍" };
    const before = structuredClone(shot);
    bindSilentNarrativeFusion(view);
    bindNoCastFusion(view, { ...metadata, brief: { ...metadata.brief, aspectRatio: ratio,
      productionRequirements: { resolution: "480p", frameRate: 24 } } });
    expect(view._getSystemPrompt()).toContain('14. portraits: 固定为"无角色出场，不适用"');
    expect(view._getSystemPrompt()).not.toContain("8K");
    expect(view._contentRefiner.constraintTemplate).toBe(ratio + "画幅，480p分辨率，24fps，MP4格式");
    expect(agent._contentRefiner.constraintTemplate).toContain("8K");
    const compare = { character: "无人物出场，船桅在雨中倾斜。", costume: marker, portraits: marker };
    expect(view.consistencyChecker._checkCharacterCostume(compare)).toEqual([]);
    expect(agent.consistencyChecker._checkCharacterCostume(compare).length).toBeGreaterThan(0);
    for (const change of [{ costume: "白色长袖制服" }, { portraits: "image://characters/anchor" }, { character: "水手挥手。" }]) {
      expect(view.consistencyChecker._checkCharacterCostume({ ...compare, ...change }).length).toBeGreaterThan(0);
    }
    expect(view._getSystemPrompt()).not.toContain("image://");
    const batch = view._buildBatchPrompt([shot], ratio, [], {});
    expect(batch).toContain(scene);
    expect(batch).toContain(ratio + "画幅，480p分辨率，24fps");
    expect(batch).not.toContain("示例角色站立");
    expect(batch).toContain("主体轮廓明亮，阴影细节清晰可见");
    expect(batch).not.toContain("无人物面部入画");
    expect(batch).toContain("无台词");
    expect(batch).toContain("A(5s)");
    const fill = view._buildFillPrompt(shot, ["character", "costume", "makeup", "portraits", "action", "audio", "dialogue"], {}, ratio, []);
    expect(fill).toContain(scene);
    expect(fill).toContain('portraits:string,固定为"无角色出场，不适用"');
    expect(fill).not.toContain("定妆照引用 image://");
    expect(fill).toContain("无台词");
    expect(view._semanticPass.enabled).toBe(false);
    expect(agent._semanticPass.enabled).toBe(true);
    expect(agent._getSystemPrompt()).toContain("image://characters/");
    expect(shot).toEqual(before);
    const other = Object.create(agent);
    bindNoCastFusion(other, { ...metadata, characters: [{ id: "A" }] });
    expect(other._getSystemPrompt()).toBe(agent._getSystemPrompt());
    expect(() => bindNoCastFusion({}, metadata)).toThrow("NARRATIVE_NO_CAST_TEMPLATE_CHANGED");
  });
});
