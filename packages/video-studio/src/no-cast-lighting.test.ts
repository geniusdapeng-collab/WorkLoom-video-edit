import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { bindNoCastFusion } from "./no-cast-projection.js";
import { installSharedBridge, installVendorFieldQualityBridge } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const { PromptFusionAgent } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const { RuleChecker, flattenShot } = native("../../../vendor/supermickey/hyperreality-system/engines/field-quality/field-check-agent.js");
const { RuleRepairer } = native("../../../vendor/supermickey/hyperreality-system/engines/field-quality/field-repair-agent.js");

const meta = {
  pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", character: "none",
    aspectRatio: "16:9", productionRequirements: { resolution: "480p", frameRate: 24 } },
  builtinCharacterSelection: { mode: "none" }, characters: [],
};
const marker = "无角色出场，不适用";
const light = "浮标边缘明亮清晰，水面反光保留细微层次。";
const source = { character: "无人物出场，画面主体是红色浮标。", costume: marker, portraits: marker, makeup: marker,
  scene: "浪花拍过浮标。", lighting: "主光为漫射天光，色温5600K。", bright_constraint: light };
type Row = Record<string, unknown>;
type Issue = { fieldEn: string; issueType: string; description: string; suggestion: string };
const card = (changes: Row = {}) => flattenShot({ characterRef: "NONE", fields: { ...source, ...changes } });
const lighting = (shot: Row): Issue[] => new RuleChecker().check(shot).filter((i: Issue) => i.fieldEn === "bright_constraint");
const install = (currentMetadata: () => unknown = () => meta) => installVendorFieldQualityBridge({ currentMetadata });
const agent = new PromptFusionAgent();
function bound(metadata: unknown = meta) {
  const scoped = Object.create(agent);
  bindNoCastFusion(scoped, metadata);
  return scoped;
}

describe("HappyWan 明确无人叙事的明亮约束", () => {
  it("原生组装从临时字段取值，正文和回写保留本镜物件的明暗细节", () => {
    const view = bound();
    const shot = { shotId: "S1", character: "", characterRef: "NONE", duration: 6 };
    const fields = structuredClone(source);
    const prompt = view._assembleStandardPrompt(shot, fields, "16:9");
    expect(prompt).toContain("【明亮约束】" + light);
    expect(prompt).not.toContain("主体面部明亮");
    expect(fields).toEqual(source);
    const copy = { ...shot, fields: structuredClone(fields) };
    view._assembleStandardPrompt(copy, copy.fields, "16:9");
    expect(copy.fields.bright_constraint).toBe(light);
    expect(agent._contentRefiner.refineFields(fields, shot).bright_constraint).toContain("主体面部明亮");
  });

  it("区分原生单对象待生成锚点、明确出镜身份和已绑定的素材", () => {
    const view = bound();
    const undo = install();
    try {
      const label = "铜环: human, 锈斑, 凹痕, 磨损";
      const before = { shotId: "S1", characters: ["CH-1"], character: label, characterDescs: label,
        characterRef: "铜环: PENDING_GENERATION", _blueprint: { characters: [{ character_id: "CH-1", name: "铜环",
          role: "protagonist", portraits: {}, portraitPaths: [], visual_anchor: { reference_images: [] } }] } };
      const fields = { ...source, character: "无人物出镜，画面主体为铜环。", bright_constraint: "铜环轮廓明亮可见，水滴折射窗外天光。" };
      const after = flattenShot({ ...before, ...fields, fields });
      expect(view._assembleStandardPrompt(before, fields, "16:9")).toContain("【明亮约束】" + fields.bright_constraint);
      expect(lighting(after)).toHaveLength(0);
      for (const change of [{ characterRef: "铜环: image://characters/1.png" },
        { characters: [{ id: "CH-1", name: "演员" }] }, { characters: ["CH-1", "CH-2"] },
        { characterRef: "周明: PENDING_GENERATION" }, { character: "真人演员" },
        { _blueprint: { characters: [{ character_id: "CH-1", name: "铜环", gender: "男" }] } },
        { _blueprint: { characters: [{ character_id: "CH-1", name: "铜环", portraits: { front: "front.png" } }] } }]) {
        expect(view._assembleStandardPrompt({ ...before, ...change }, fields, "16:9")).toContain("主体面部明亮");
      }
    } finally { undo(); }
  });

  it("临时字段中的引用和相互矛盾的亮度值不因组装时省略而丢失", () => {
    const view = bound();
    for (const change of [{ character_ref: "image://characters/a" }, { portraitBindings: [{}] },
      { referenceImageUrls: ["ref.png"] }, { brightConstraint: "另一条原文" }, { costume: "制服" },
      { character: "真人演员" }, { character: "无人物出场，但演员走进镜头。" }]) {
      expect(view._assembleStandardPrompt({ shotId: "S1" }, { ...source, ...change }, "16:9")).toContain("主体面部明亮");
    }
    for (const character of [source.character, source.character.repeat(2), source.character + "画面无人物入镜。"]) {
      expect(view._assembleStandardPrompt({ shotId: "S1" }, { ...source, character }, "16:9")).toContain("【明亮约束】" + light);
    }
  });

  it("原生展平、格式检查、规则修复、复检保留亮度原文和其他字段的问题", () => {
    const undo = install();
    try {
      const shot = card({ camera_movement: "静止" });
      const before = structuredClone(shot);
      const issues = new RuleChecker()._checkFormat(shot);
      expect(issues).toContainEqual(expect.objectContaining({ fieldEn: "camera_movement" }));
      expect(lighting(shot)).toEqual([]);
      const { repaired, actions } = new RuleRepairer().repair(shot, { issues });
      expect(lighting(repaired)).toEqual([]);
      expect(actions.some((item: Issue) => item.fieldEn === "bright_constraint")).toBe(false);
      expect([repaired.bright_constraint, repaired.brightConstraint, repaired.fields.bright_constraint]).toEqual([light, light, light]);
      expect(shot).toEqual(before);
    } finally { undo(); }
  });

  it.each([
    ["轮廓分明，阴影里有层层细密的水波。", "亮度要求、可见性"],
    ["海水托起浮标，波峰与漂浮物清晰可见。", "亮度要求"],
    ["海面光线充足，阴影里有层层细密的水波。", "可见性"],
  ])("保留并修复亮度及可见性实缺项 %s", (value, missing) => {
    const undo = install();
    try {
      const shot = card({ bright_constraint: value });
      const issues = lighting(shot);
      expect(issues).toEqual([expect.objectContaining({ issueType: "incomplete", severity: "major",
        description: "明亮约束缺少要素：" + missing, currentValue: value })]);
      expect(issues[0]!.suggestion).not.toMatch(/面部|face/iu);
      const { repaired, actions } = new RuleRepairer().repair(shot, { issues });
      expect(actions).toHaveLength(1);
      expect(repaired.bright_constraint).toContain(value);
      expect(repaired.bright_constraint).not.toMatch(/面部|face/iu);
      expect(lighting(repaired)).toEqual([]);
    } finally { undo(); }
  });

  it("空值仍报缺，规则补齐不造人脸，过短过长仍报错", () => {
    const undo = install();
    try {
      for (const blank of ["", "   ", undefined]) {
        const shot = card({ bright_constraint: blank });
        expect(lighting(shot)).toContainEqual(expect.objectContaining({ issueType: "missing", severity: "major" }));
        const { repaired } = new RuleRepairer().repair(shot, { issues: lighting(shot) });
        expect(repaired.bright_constraint).not.toMatch(/面部|face/iu);
        expect(lighting(repaired)).toEqual([]);
      }
      for (const value of ["明亮可见", light.repeat(3)]) {
        expect(lighting(card({ bright_constraint: value }))).toContainEqual(expect.objectContaining({ issueType: value.length < 15 ? "under_length" : "over_length" }));
      }
    } finally { undo(); }
  });

  it("角色、服装、化妆、真实素材及相互冲突的别名保留原判断", () => {
    const view = bound();
    const undo = install();
    try {
      for (const change of [{ character: "真人演员" }, { costume: "红色制服" }, { makeup: "浓妆" },
        { portraits: "/characters/a/portrait_v1.png" }, { characterRef: "NONE.png" },
        { referenceImageUrls: ["a.png"] }, { portraitBindings: [{}] }, { portraitPath: "a.png" },
        { brightConstraint: "人物灯光" }]) {
        const shot = { ...card(), ...change };
        expect(lighting(shot)).toContainEqual(expect.objectContaining({ description: "明亮约束缺少要素：面部明亮" }));
        expect(view._assembleStandardPrompt(shot, source, "16:9")).toContain("主体面部明亮");
      }
      for (const change of [{ costume: "外套" }, { portraits: "asset.png" }, { character: "真人" },
        { characterRef: "image://characters/a" }, { portraitPath: "image.png" }, { brightConstraint: "不同原件" }]) {
        const shot = { ...card(), fields: { ...source, ...change } };
        expect(lighting(shot)).toContainEqual(expect.objectContaining({ description: "明亮约束缺少要素：面部明亮" }));
        expect(view._assembleStandardPrompt(shot, shot.fields, "16:9")).toContain("主体面部明亮");
      }
    } finally { undo(); }
  });

  it("同一原生代理并行服务不同制作任务，最后一份引用释放时恢复原型", async () => {
    const scope = new AsyncLocalStorage<unknown>();
    const original = RuleChecker.prototype._checkFormat;
    const fallback = RuleRepairer.prototype._generateDefault;
    const attach = () => installSharedBridge("no-cast-light-test", () => install(() => scope.getStore()));
    const releaseFirst = attach(), releaseLast = attach();
    try {
      releaseFirst();
      for (const other of [{ ...meta, characters: [{ name: "演员" }] }, { ...meta, pipelineRoute: { kind: "marketing" } },
        { ...meta, brief: { ...meta.brief, videoModelId: "other" } }, { ...meta, builtinCharacterSelection: { mode: "builtin" } },
        { ...meta, hasPerson: true }, { ...meta, noCharacters: false },
        { ...meta, builtinCharacterSelection: { mode: "none", characters: [{}] } }]) {
        await Promise.all([meta, other].map(m => scope.run(m, async () => {
          const view = bound(m);
          await Promise.resolve();
          expect(lighting(card())).toHaveLength(m === meta ? 0 : 1);
          const written = view._assembleStandardPrompt({ shotId: "S1" }, source, "16:9");
          if (m === meta) expect(written).toContain("【明亮约束】" + light);
          else expect(written).toContain("主体面部明亮");
        })));
      }
    } finally { releaseFirst(); releaseLast(); }
    expect(RuleChecker.prototype._checkFormat).toBe(original);
    expect(RuleRepairer.prototype._generateDefault).toBe(fallback);
    expect(lighting(card())).toContainEqual(expect.objectContaining({ description: "明亮约束缺少要素：面部明亮" }));
  });
});
