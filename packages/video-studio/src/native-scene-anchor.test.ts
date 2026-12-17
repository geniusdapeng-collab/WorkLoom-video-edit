import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const native = createRequire(import.meta.url);
const { PRD, RuleRepairer } = native(
  "../../../vendor/supermickey/hyperreality-system/engines/field-quality/field-repair-agent.js");
const repair = new RuleRepairer();
const opening = { scene_id: "opening", scene_name: "远山", setting: "石台晨雾" };
const kitchen = { scene_id: "scene-2", scene_name: "厨房", setting: "陶锅近景" };
const shot = {
  shotId: "scene-2", character: "本镜无人物出场。", scene: "蒸汽向右飘散。",
  director_instruction: "固定机位，保留釉面高光和稳定的构图。", fields: {},
};

describe("native scene anchors in field repair", () => {
  it("links repair, fallback and model context to this shot without leaking the opening", () => {
    const blueprint = { scenes: [opening, kitchen] };
    const before = structuredClone({ blueprint, shot });
    const prd = PRD.fromBlueprint(blueprint);
    const { repaired, actions } = repair.repair(shot, { issues: [] }, prd);
    expect(actions).toHaveLength(2);
    expect(repaired.scene).toBe("陶锅近景，" + shot.scene);
    expect(repaired.director_instruction).toBe("陶锅近景，" + shot.director_instruction);
    expect(repaired.directorInstruction).toBe(repaired.director_instruction);
    expect(repaired.fields).toEqual({ scene: repaired.scene, director_instruction: repaired.director_instruction });
    expect(repair._generateDefault("scene", prd, shot)).toBe("陶锅近景");
    expect(prd.toConstraintText(shot)).toContain("场景要求：陶锅近景");
    expect(prd.toConstraintText(shot)).not.toMatch(/石台|scene_id|scene_name|远山/u);
    expect(prd.toConstraintText()).toContain("石台晨雾； 陶锅近景");
    expect(repair.repair(repaired, { issues: [] }, prd).actions).toHaveLength(0);
    expect({ blueprint, shot }).toEqual(before);
  });

  it.each([
    { scenes: [opening] },
    { scenes: [opening, kitchen, { sceneId: "scene-2", sceneName: "窗台" }] },
    { scenes: [opening, { sceneId: "opening", ...kitchen }] },
    { scenes: [opening, null, undefined, { scene_id: "scene-2", setting: ["内景"], description: { name: "室内" } }] },
    { scenes: ["石台晨雾", "陶锅近景"] },
    { scenes: ['  {"scene_id":"opening","scene_n'] },
    { scenes: ['[{"scene_id":"opening"}]'] },
    { scenes: [{ scene_id: "scene-2", scene: "[object Object]" }] },
    { scenes: { opening } },
  ])("skips unsafe or ambiguous scene data in case %#", blueprint => {
    const prd = PRD.fromBlueprint(blueprint);
    expect(repair.repair(shot, { issues: [] }, prd)).toEqual({ repaired: shot, actions: [] });
    expect(repair._generateDefault("scene", prd, shot)).toBe("");
    expect(prd.toConstraintText(shot)).not.toContain("场景要求");
  });

  it("uses explicit shot linkage before shot number and accepts only readable fields", () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const prd = PRD.fromBlueprint({ scenes: [opening, {
      sceneId: "scene-2", sceneName: "厨房", setting: cycle, scene: { text: "卧室" }, description: "  ",
    }] });
    const linked = { ...shot, shotId: "opening", source_scene_id: "scene-2" };
    expect(repair._generateDefault("scene", prd, linked)).toBe("厨房");
    expect(repair._generateDefault("scene", prd, { ...linked, sourceSceneId: "opening" })).toBe("");
    expect(repair._generateDefault("scene", prd, { ...linked, source_scene_id: "missing" })).toBe("");
    expect(repair._generateDefault("scene", prd, { ...linked, source_scene_id: cycle })).toBe("");
    expect(prd.toConstraintText(linked)).toContain("场景要求：厨房");
  });

  it("keeps style, existing prose and a legacy single plain setting intact", () => {
    const style = "柔光写实";
    const prd = new PRD({ styleDirection: style, scenes: [opening] });
    const { repaired } = repair.repair(shot, { issues: [] }, prd);
    expect(repaired.scene).toBe(style + "，" + shot.scene);
    expect(repaired.director_instruction).toBe(style + "，" + shot.director_instruction);
    const long = { ...shot, scene: "沿边缘缓慢前移".repeat(25) + "留住最终落点。" };
    expect(repair.repair(long, { issues: [] }, prd).repaired.scene).toBe(long.scene);
    expect(repair._prdAnchorPhrase(new PRD({ scenes: ["江面晨雾"] }))).toBe("江面晨雾");
    expect(repair._prdAnchorPhrase({ scenes: [JSON.stringify(opening)] })).toBe("");
    expect(repair._prdAnchorPhrase({ scenes: ["首场", "次场"] })).toBe("");
  });
});
