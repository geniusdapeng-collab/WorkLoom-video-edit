import { describe, expect, it } from "vitest";
import { normalizeDiscoveryTiming } from "./requirement-contract.js";

describe("audience timing is a hypothesis, not a second production clock", () => {
  const structure = { opening: { duration: 4 }, scenes: [5, 5, 7, 5].map(duration => ({ duration })), ending: { duration: 4 },
    sceneCount: 6, totalDuration: 30 };
  it.each(["第10-18秒", "第10秒至第18秒", "第 10.5 ～ 18 秒", "第10–18秒", "第10—18秒", "第10到18秒",
    "第10秒 ~ 18秒", "第10至第18秒", "第10秒"])("removes the entire model time tag %s without changing scene seconds", tag => {
    const structureCopy = structuredClone(structure);
    const value = { emotionTriggers: [tag + "：滑轮拉起帘子；第24秒看清航道"] };
    const result = normalizeDiscoveryTiming(30, structureCopy, value);
    expect(value.emotionTriggers).toEqual(["已审场景节点：滑轮拉起帘子；已审场景节点看清航道"]);
    expect(result.changes).toEqual(["audience-timing-projected-to-scenes"]);
    expect(structureCopy).toEqual(structure);
    expect(normalizeDiscoveryTiming(30, structureCopy, value).changes).toEqual([]);
  });
  it("preserves counts, ages, ordered objects, action lengths and unrelated audience material", () => {
    const value = { emotionTriggers: ["第10-18场比赛", "第二个滑轮", "10-18岁", "停留3秒", "第2秒表", "1.5秒内完成"],
      contentExpectations: ["保留第10-18场的船队"], other: "第10秒" };
    const copy = structuredClone(value);
    expect(normalizeDiscoveryTiming(30, structuredClone(structure), copy).changes).toEqual([]);
    expect(copy).toEqual(value);
  });
  it.each([["第10-18秒", "表现雨势"], ["第10秒", "表演结束"], ["第10秒到18秒", "表达清楚"]])(
    "projects %s before the verb in %s without leaving the range endpoint behind", (tag, action) => {
      const value = { emotionTriggers: [tag + action, "第2秒表的读数"] };
      normalizeDiscoveryTiming(30, structuredClone(structure), value);
      expect(value.emotionTriggers).toEqual(["已审场景节点" + action, "第2秒表的读数"]);
    });
  it("leaves frozen scene data and customer text unmodified", () => {
    const source = { ...structuredClone(structure), opening: {duration:4, purpose:"第1-4秒只拍海面"} };
    const stored = structuredClone(source);
    const value = { emotionTriggers: ["第10-18秒记住滑轮"], customerOriginalIntent:"第10-18秒切换场景" };
    normalizeDiscoveryTiming(30, source, value, [], true);
    expect(value.customerOriginalIntent).toBe("第10-18秒切换场景");
    expect(value.emotionTriggers).toEqual(["已审场景节点记住滑轮"]);
    expect(source).toEqual(stored);
  });
  it("projects expectation times independently of market restrictions without rewriting supplied facts", () => {
    const value = { contentExpectations: ["第10-18秒看清回声", "市场摊位亮着灯", 5],
      sourceQuote: "第10-18秒是我想要的节奏" };
    const result = normalizeDiscoveryTiming(30, structuredClone(structure), value);
    expect(value.contentExpectations).toEqual(["已审场景节点看清回声", "市场摊位亮着灯", 5]);
    expect(value.sourceQuote).toBe("第10-18秒是我想要的节奏");
    expect(result.changes).toEqual(["audience-expectation-timing-projected-to-scenes"]);
    expect(normalizeDiscoveryTiming(30, structuredClone(structure), value).changes).toEqual([]);
  });
});
