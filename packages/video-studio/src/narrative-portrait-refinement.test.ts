import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { NarrativeTiming } from "./narrative-timing.js";
import { REQUIRED_ANGLES } from "./portrait-runtime.js";
import { installVendorFieldQualityBridge, withVendorDurationProjectionScope } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const { FieldRepairAgent, PRD, RuleChecker, RuleRepairer } = native(
  "../../../vendor/supermickey/hyperreality-system/engines/field-quality/index.js");
const { PromptFusionAgent } = native(
  "../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
const actor = { id: "actor", name: "示例甲" };
const metadata = { brief: { videoModelId: "happywan", aspectRatio: "16:9",
  productionRequirements: { resolution: "480p", frameRate: 24 } } };
function portrait() {
  const file = (path: string) => ({ path, realPath: path, bytes: 2048, sha256: "a".repeat(64) });
  const profile = file("/fixture/profile");
  const contract = {
    cast: { characters: [{ ...actor, builtinCharacterSource: { profilePath: profile.path, profileSha256: profile.sha256 } }] },
    scenes: [
      { id: "opening", duration: 3, purpose: "空镜", actions: [{ actorId: "$scene", description: "云影掠过湖面" }] },
      { id: "ending", duration: 7, purpose: "人物", actions: [{ actorId: actor.id, description: "示例甲走过桥面" }] },
    ],
  };
  const timing = new NarrativePortraitTiming(() => contract, {
    manifestPath: "/fixture/manifest", manifestSha256: "b".repeat(64),
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", taskId: "offline", tenantId: "test",
      workspaceId: "test", modelId: "happywan", purpose: "video-reference-only", ownerStatement: "仅离线测试" },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent: "单人叙事",
      selectedVersion: 1, expectedPortraits: 4, selectedAt: "2026-12-16T00:00:00Z" },
    characters: [{ ...actor, version: 1, authorization: { status: "real-authorized" }, profile,
      files: Object.fromEntries(REQUIRED_ANGLES.map(angle => [angle, file("/fixture/" + angle + ".jpg")])) }],
  });
  timing.link(contract.scenes.map(({ id }, i) => ({ scene_id: "S" + i, source_scene_id: id })), ["S0", "S1"]);
  return timing;
}

const shot = {
  shotId: "S1", duration: 7, character: actor.name, costume: "墨绿长裙，袖口有织纹。",
  scene: "风吹过桥面。", director_instruction: "写实电影风格，基调温馨，借逆光看见衣料的纹路。",
  camera_movement: "沿桥面向右平移跟拍，镜头始终平视。", negative: "no logo",
};
const makePrd = () => PRD.fromBlueprint({ characters: [actor], scenes: [
  { scene_id: "s1", scene_name: "湖面", visual: "云影" }, { scene_id: "s2", scene_name: "桥面", visual: "过桥" },
] });

describe("portrait field repair in the native quality pipeline", () => {
  it("keeps both diagnostics for recheck without inventing a camera path, costume or JSON prefix", async () => {
    const prd = makePrd(), input = { ...shot, fields: { ...shot } };
    const original = structuredClone(input), originalScenes = [...prd.scenes];
    const checker = new RuleChecker(), repairer = new RuleRepairer();
    const issues = [...checker._checkFormat(input), ...checker._checkStructure(input)];
    const bad = repairer.repair(input, { issues }, prd);
    expect(bad.repaired.costume).toContain("外套：合身外套，内搭：简约内衬");
    expect(bad.repaired.camera_movement).toContain("速度0.5m/s，时间分布：开场0-2秒建立，中段推进，收尾定格");
    // The native repairer must not infer "s1" from "S1" even without the bridge.
    expect(bad.repaired.scene).toBe(original.scene);
    expect(bad.repaired.director_instruction).toBe(original.director_instruction);
    const restore = installVendorFieldQualityBridge();
    try {
      await withVendorDurationProjectionScope({ narrativeTiming: portrait() }, async () => {
        const { repaired, actions } = repairer.repair(input, { issues }, prd);
        for (const key of ["camera_movement", "costume", "scene", "director_instruction"] as const) {
          expect(repaired[key]).toBe(original[key]);
          expect(repaired.fields[key]).toBe(original.fields[key]);
        }
        expect(repaired.negative).toContain("no text, no watermark");
        const remaining = FieldRepairAgent.prototype._recheckRemaining(repaired, { issues, shotId: input.shotId }, actions);
        expect(remaining.issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ fieldEn: "camera_movement", issueType: "incomplete", severity: "major" }),
          expect.objectContaining({ fieldEn: "costume", issueType: "incomplete", severity: "minor" }),
        ]));
      });
      expect(input).toEqual(original);
      expect(prd.scenes).toEqual(originalScenes);
    } finally { restore(); }
    expect(repairer.repair(input, { issues }, prd)).toEqual(bad);
  });

  it.each(["scene", "camera_movement", "costume"])("isolates last-round %s fallback by run", async field => {
    const restore = installVendorFieldQualityBridge();
    const repair = new RuleRepairer(), prd = makePrd();
    const fallback = () => repair._generateDefault(field, prd, shot);
    try {
      const baseline = fallback();
      if (field === "scene") expect(baseline).toBe("");
      else expect(baseline).toBeTruthy();
      const test = (narrativeTiming: NarrativeTiming) => withVendorDurationProjectionScope({ narrativeTiming }, async () => {
        await Promise.resolve();
        return fallback();
      });
      const result = await Promise.all([test(portrait()), test(new NarrativeTiming(() => undefined))]);
      expect(result).toEqual([null, baseline]);
      expect(fallback()).toBe(baseline);
    } finally { restore(); }
  });

  it("preserves style and ordinary prose while isolating a structured first scene", async () => {
    const restore = installVendorFieldQualityBridge();
    try {
      await withVendorDurationProjectionScope({ narrativeTiming: portrait() }, () => {
        const repair = new RuleRepairer();
        expect(repair._prdAnchorPhrase({ styleDirection: "写实", scenes: [' { "sceneId": "1" }'] })).toBe("写实");
        expect(repair._prdAnchorPhrase({ styleDirection: "写实", scenes: ["湖面泛光"] })).toBe("写实，湖面泛光");
      });
    } finally { restore(); }
  });

  it("uses actual timing in the batch and fill, preserving even literal examples in the source", () => {
    const source = '用户原文 $& {"scene_id":"s1","scene_name": 合身外套，速度0.5m/s。';
    const view = Object.create(new PromptFusionAgent({ semanticRefinement: false }));
    portrait().bindFusion(view, metadata);
    const blueprint = { _originalStoryText: source };
    const batch = view._buildBatchPrompt([shot], "16:9", [], blueprint);
    const fill = view._buildFillPrompt({ ...shot, scene: source }, ["camera_movement", "costume"], {}, "16:9", []);
    for (const prompt of [batch, fill]) {
      expect(prompt).toContain(source);
      expect(prompt).toContain("从0秒到7秒");
      expect(prompt).toContain("不为分层新增衣物");
      expect(prompt.replace(source, "")).not.toMatch(/合身外套|简约内衬|速度0\.5m\/s|scene_id/u);
    }
    const empty = view._buildBatchPrompt([{ shotId: "S0", duration: 3, scene: "湖面" }], "16:9", [], {});
    expect(empty).toContain("从0秒到3秒");
    expect(empty).not.toContain("不为分层新增衣物");
  });
});
