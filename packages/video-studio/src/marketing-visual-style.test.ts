import { describe, expect, it } from "vitest";
import { normalizeCreativeThemeContract } from "./creative-theme-contract.js";
import { marketingPrdReferenceView } from "./marketing-prd-contract.js";

const visualStyle = "参考《合成影片甲》的冷白侧光，低机位横移，禁止暖光。";
const draft = { _originalStoryText: "参考《模板作品》", quality: { passed: false },
  tasks: [{ visual_style: "暖色逆光，参考《模板作品》的手持镜头。", description: "纸风车转动。" }] };
const references = {
  filmReferences: [{ title: "《合成影片甲》" }, { title: "合成影片" }, { title: "模板作品" }],
  adReferences: [{ brand: "合成品牌" }],
  styleReferences: ["低机位横移", "参考《合成影片甲》的冷白侧光", "参考《模板作品》的手持镜头"],
};
const meta = { pipelineRoute: { kind: "marketing" }, customerOriginalIntent: "为纸风车拍一条营销片。" };

describe("marketing style across the G2 theme and the G4 reference view", () => {
  it.each([
    { visualStyle },
    { style: visualStyle },
    { style: { primary: visualStyle, pacing: "缓慢" } },
    { visualStyle, style: { primary: "参考《模板作品》", pacing: "缓慢" } },
  ])("binds the explicit visual direction and only its requested film for %j", brief => {
    const metadata = { ...meta, brief };
    const sources = structuredClone({ draft, references, metadata });
    for (const mode of ["builtin", "none"]) {
      const info = { ...metadata, builtinCharacterSelection: { mode } };
      const { result } = normalizeCreativeThemeContract(draft, info);
      expect(result).toMatchObject({ tasks: [{ visual_style: visualStyle, description: "纸风车转动。",
        special_notes: expect.stringContaining("不授予") }], quality: { passed: false } });
      expect(normalizeCreativeThemeContract(result, info).changes).toEqual([]);
      expect(marketingPrdReferenceView(references, info)).toEqual({
        filmReferences: [references.filmReferences[0]], adReferences: [], styleReferences: references.styleReferences.slice(0, 2),
      });
    }
    expect({ draft, references, metadata }).toEqual(sources);
  });

  it.each(["不参考", "不要参考", "禁止参考", "并非参考", "拒绝参考", "勿参考", "严禁：参考", "do not reference ", "标题是"])(
    "does not promote a negative instruction or incidental mention (%s)", prefix => {
      const info = { ...meta, brief: { visualStyle: prefix + "《模板作品》，冷白侧光，低机位横移。" } };
      const { result } = normalizeCreativeThemeContract(draft, info);
      const style = (result.tasks as { visual_style: string }[])[0]!.visual_style;
      expect(style).not.toContain("模板作品");
      expect(style).toContain("冷白侧光，低机位横移");
      expect(marketingPrdReferenceView(references, info)).toEqual({
        filmReferences: [], adReferences: [], styleReferences: ["低机位横移"],
      });
    });

  it("recognizes coordinated references without reading negation or a person into the titles", () => {
    const style = "参考《她》的侧光和《不要抬头》的横移，禁止人物入镜。";
    const info = { ...meta, brief: { style, character: "none" } };
    const filmReferences = ["《她》", "《不要抬头》"];
    expect(normalizeCreativeThemeContract(draft, info).result.tasks).toMatchObject([{ visual_style: style, protagonist: null }]);
    expect(marketingPrdReferenceView({ filmReferences }, info)?.filmReferences).toEqual(filmReferences);
  });

  it("gives explicit exclusion priority over an earlier suggestion", () => {
    const info = { ...meta, customerOriginalIntent: "参考《合成影片甲》", brief: { style: "禁止参考《合成影片甲》，用低机位。" } };
    expect(marketingPrdReferenceView(references, info)?.filmReferences).toEqual([]);
    const { result } = normalizeCreativeThemeContract(draft, info);
    expect((result.tasks as { visual_style: string }[])[0]!.visual_style).not.toContain("合成影片甲");
  });

  it.each([{ style: { pacing: "参考《模板作品》" } }, { visualStyle: " " }, { location: "参考《模板作品》" }, {}])(
    "leaves unrelated legacy data opaque and removes only the draft name for %j", brief => {
      const info = { ...meta, brief };
      const { result } = normalizeCreativeThemeContract(draft, info);
      const style = (result.tasks as { visual_style: string }[])[0]!.visual_style;
      expect(style).not.toMatch(/模板作品|object Object/);
      expect(style).toContain("暖色逆光");
      expect(style).toContain("手持镜头");
      expect(marketingPrdReferenceView(references, info)?.filmReferences).toEqual([]);
    });

  it("keeps each customer instruction separate and matches complete names", () => {
    const info = { ...meta, brief: { requirements: ["参考《合成影片甲》，不参考《模板作品》", "手机支持合成品牌"] } };
    const input = { tasks: [{ visual_style: "参考《合成影片甲》的冷白侧光，参考《模板作品》的低机位横移。" }] };
    const { result } = normalizeCreativeThemeContract(input, info);
    const style = (result.tasks as { visual_style: string }[])[0]!.visual_style;
    expect(style).toContain("《合成影片甲》的冷白侧光");
    expect(style).toContain("低机位横移");
    expect(style).not.toContain("模板作品");
    expect(marketingPrdReferenceView(references, info)).toMatchObject({ filmReferences: [references.filmReferences[0]], adReferences: [] });
    for (const style of ["参考合成品牌的广告构图", "参考合成品牌扩展的广告构图"]) {
      const view = marketingPrdReferenceView(references, { ...meta, brief: { style } });
      expect(view?.adReferences).toEqual(style.includes("扩展") ? [] : references.adReferences);
    }
  });

  it("does not let an unrequested director, generated story or unrelated person decide the treatment", () => {
    const reference = "参考合成·甲式侧光";
    const input = { _originalStoryText: reference, tasks: [{ visual_style: reference }] };
    const cases = { styleReferences: [reference, "合成·甲", "微距"] };
    for (const mode of ["builtin", "none"]) {
      const info = { ...meta, builtinCharacterSelection: { mode }, brief: { description: "不参考合成·甲" } };
      expect(normalizeCreativeThemeContract(input, info).result.tasks).toMatchObject([{ visual_style: "侧光" }]);
      expect(marketingPrdReferenceView(cases, info)?.styleReferences).toEqual(["微距"]);
      const supplied = { ...info, brief: { style: reference } };
      expect(normalizeCreativeThemeContract(input, supplied).result.tasks).toMatchObject([{ visual_style: reference }]);
      expect(marketingPrdReferenceView(cases, supplied)?.styleReferences).toEqual(cases.styleReferences);
    }
  });

  it("preserves the no-cast boundary and leaves unrelated narrative proposals alone", () => {
    const brief = { visualStyle: "真人出镜，复刻商品照片" };
    const { result } = normalizeCreativeThemeContract(draft, { ...meta, brief: { ...brief, character: "none" } });
    expect(result.tasks).toMatchObject([{ protagonist: null, visual_style: expect.stringContaining("辨认主体") }]);
    const input = { tasks: [{ visual_style: "柔光近拍" }] };
    const narrative = normalizeCreativeThemeContract(input, { pipelineRoute: { kind: "narrative" }, brief: { visualStyle } });
    expect(narrative.result.tasks).toMatchObject(input.tasks);
  });
});
