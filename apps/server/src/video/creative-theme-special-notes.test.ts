import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const theme = require("../../../../vendor/supermickey/hyperreality-system/skills/creative-theme-generator/index.js") as {
  QualityChecker: new () => { check(task: Record<string, unknown>): { passed: boolean; checks: Array<{ name: string; pass: boolean }> } };
  normalizeCreativeThemeSpecialNotes: (value: unknown) => string;
};

describe("creative-theme special notes type guard", () => {
  it("normalizes an LLM-returned array instead of crashing on includes", () => {
    expect(theme.normalizeCreativeThemeSpecialNotes(["第一点", "第二点"])).toBe("第一点；第二点");
    const checker = new theme.QualityChecker();
    const task = { description: "这是一个包含镜头、画面、光影、色彩的足够长的测试描述。", type: "商业广告",
      theme: "测试主题", duration_sec: 30, visual_style: "测试视觉", special_notes: ["第一点，这是足够长的备注内容", "第二点，仍需在质量检查中保留"] };
    expect(() => checker.check(task)).not.toThrow();
    expect(checker.check(task).checks.find(item => item.name === "特殊要求")?.pass).toBe(true);
  });
});
