import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { installVendorFieldQualityBridge } from "./vendor-compat.js";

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
