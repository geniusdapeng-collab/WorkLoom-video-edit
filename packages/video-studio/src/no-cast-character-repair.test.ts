import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { installVendorFieldQualityBridge } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const { LLMRepairer } = native("../../../vendor/supermickey/hyperreality-system/engines/field-quality/field-repair-agent.js");
const meta = {
  pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", character: "none" },
  builtinCharacterSelection: { mode: "none", characters: [] }, characters: [],
};
const original = "无人物出场，芦苇随风微微摆动。";
const label = "芦苇（自然主角）";
const rewrite = label + "：芦苇随风弯曲，穗尖低垂。";
const field = { character: original, portraits: "无角色出场，不适用", mood: "沉静" };
const source = { ...field, characterRef: label + ": PENDING_GENERATION", fields: field };
type Row = Record<string, unknown>;
function batch(proposal: Row, shot: Row = source, keys = ["character"]) {
  const agent = new LLMRepairer({ reason: async () => ({ success: true, content: JSON.stringify({ repaired_fields: proposal }) }) });
  return agent._repairBatch(shot, keys.map(fieldEn => ({ fieldEn, fieldCn: fieldEn })), keys, null, 2000, 1, 1);
}

describe("无人叙事的原生 character 修复", () => {
  it("同一物件的改写丢失无人声明时保留原文，同批其他字段独立修复", async () => {
    const events: string[] = [];
    const before = structuredClone(source);
    const release = installVendorFieldQualityBridge({ currentMetadata: () => meta, log: line => events.push(line) });
    try {
      for (const key of ["character", "fields.character", "shot.character"]) {
        const out = await batch({ [key]: rewrite, "fields.mood": "轻快" }, source, ["character", "mood"]);
        expect(out.actions).toMatchObject([{ fieldEn: "mood", after: "轻快" }]);
        expect(out.repaired).toEqual({ ...source, mood: "轻快", fields: { ...field, mood: "轻快" } });
      }
      expect(events.filter(e => e.includes("丢失无人声明"))).toHaveLength(3);
      expect(events.join("")).not.toContain(label);
      expect(source).toEqual(before);
    } finally { release(); }
  });

  it("适用于其他物件、无顶层副本和仅删声明的修复，不新增任何前缀", async () => {
    const release = installVendorFieldQualityBridge({ currentMetadata: () => meta });
    try {
      const shot = { fields: { character: "无人物出场。铜环表面带有磨痕。" }, characterRef: "铜环: PENDING_GENERATION" };
      for (const character of ["铜环：边缘映出微光。", "铜环表面带有磨痕。"]) {
        expect(await batch({ character }, shot)).toEqual({ repaired: shot, actions: [] });
      }
      const character = "无人物出场，铜环边缘映出微光。";
      expect((await batch({ character }, shot)).repaired.fields.character).toBe(character);
    } finally { release(); }
  });

  it("真人、资产、陌生角色、结构化值与冲突来源均送原校验，独立的素材修复完整可见", async () => {
    const release = installVendorFieldQualityBridge({ currentMetadata: () => meta });
    try {
      for (const character of ["陌生角色", "演员走入镜头", { referenceImages: ["ref.png"] },
        ...["真人入镜", "女子撑伞", "游客划船", "身穿白衣", "演员转身", "asset://subject", "image://a",
          "https://example.invalid/a", "file:///a.png", "参考图一", "PENDING_GENERATION"].map(v => label + "：" + v)]) {
        const out = await batch({ character });
        expect(out.repaired.character).toEqual(character);
        expect(out.actions).toMatchObject([{ fieldEn: "character", after: character }]);
      }
      for (const change of [{ character: "演员" }, { characterRef: "另一物件: PENDING_GENERATION" },
        { characterRef: "image://characters/ref" }, { fields: { character: "该镜未声明" } }]) {
        expect((await batch({ character: rewrite }, { ...source, ...change })).repaired.character).toBe(rewrite);
      }
      const portraits = "image://characters/ref";
      const out = await batch({ character: rewrite, "fields.portraits": portraits }, source, ["character", "portraits"]);
      expect(out.repaired).toMatchObject({ portraits, fields: { portraits } });
    } finally { release(); }
  });

  it("先处理冲突别名，避免丢失声明的候选使另一项意外生效", async () => {
    const events: string[] = [];
    const release = installVendorFieldQualityBridge({ currentMetadata: () => meta, log: line => events.push(line) });
    try {
      expect(await batch({ character: rewrite, "fields.character": "无人物出场，另一版本。" }))
        .toEqual({ repaired: source, actions: [] });
      expect(events).toEqual([expect.stringContaining("冲突 1 项")]);
    } finally { release(); }
  });

  it("并发时仅当前明确无人叙事生效，释放后恢复原生行为", async () => {
    const scope = new AsyncLocalStorage<unknown>();
    const nativeBatch = LLMRepairer.prototype._repairBatch;
    const release = installVendorFieldQualityBridge({ currentMetadata: () => scope.getStore() });
    try {
      const contexts = [meta, undefined, { ...meta, hasPerson: true }, { ...meta, characters: [{}] },
        { ...meta, builtinCharacterSelection: { mode: "none", characters: [{}] } },
        { ...meta, pipelineRoute: { kind: "marketing" } }, { ...meta, brief: { ...meta.brief, videoModelId: "other" } }];
      await Promise.all(contexts.map(m => scope.run(m, async () => {
        const out = await batch({ character: rewrite });
        expect(out.repaired.character).toBe(m === meta ? original : rewrite);
      })));
    } finally { release(); }
    expect(LLMRepairer.prototype._repairBatch).toBe(nativeBatch);
    expect((await batch({ character: rewrite })).repaired.character).toBe(rewrite);
  });
});
