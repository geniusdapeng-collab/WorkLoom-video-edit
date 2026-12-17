import { expect, it } from "vitest";
import { deriveProductionIntentContract } from "./intent-continuity.js";
import { captureRequirementTheme, marketingThemeFields, requirementAuthorityPrompt } from "./requirement-authority.js";
import { prdFixture } from "./prd-authority.test-support.js";

it("preserves local-only visual restrictions, naming and conversions in the frozen clauses", () => {
  const requirements = ["配图只作本地研究，不复制进画面", "地域名称与地理标志、具体农场分开", "销售引导使用英文邀请联系询问供应和报价"];
  const contract = deriveProductionIntentContract({brief: {requirements}});
  expect(contract.directives.map(row => row.statement)).toEqual(expect.arrayContaining(requirements));
  expect(contract.directives.every(row => row.sourcePath.startsWith("brief/requirements/"))).toBe(true);
});

it("asks for product action and consistent voice in G3 while preserving the source", () => {
  const f = prdFixture("G3-PRODUCT");
  try {
    const theme = captureRequirementTheme(f.authority, "本片创意", {approved: true})!;
    const prompt = requirementAuthorityPrompt(f.authority, theme);
    expect(prompt).toContain("商品主体");
    expect(prompt).toContain("声源");
    expect(prompt).toContain("询价");
    expect(prompt).toContain("明示客户证据缺口");
    expect(prompt).toContain("逐场标明起止秒");
    expect(prompt).toContain("逐字同步");
    expect(prompt).toContain("服务内容");
    expect(prompt).toContain("没有直接证据的背景只能作为明确标注的假设");
    expect(prompt).toContain(f.authority.marketing.g1Artifact.content);
  } finally { f.cleanup(); }
});

it("preserves nested special notes for the native includes check without mutating the raw model", () => {
  const raw = { special_notes: { restrictions: ["不复制配图", "仅作品种示意"] } };
  const next = marketingThemeFields(raw);
  expect(JSON.parse(String(next.special_notes))).toEqual(raw.special_notes);
  expect(marketingThemeFields(next)).toBe(next);
  expect(() => marketingThemeFields({ special_notes: 17 })).toThrow(/REQUIREMENT_THEME_UNVERIFIED/);
});

it("does not reintroduce the human camera template for a no-cast marketing brief", () => {
  const f = prdFixture("G2-NO-CAST");
  try {
    const before = requirementAuthorityPrompt(f.authority);
    const after = requirementAuthorityPrompt({ ...f.authority, metadata: { ...f.authority.metadata,
      builtinCharacterSelection: { mode: "none" }, characters: [] } });
    expect(after).toContain("手部也不例外");
    expect(after).toContain("原创、可辨的动态主体展示商品或服务流程");
    expect(after).not.toMatch(/几何轮廓|剪影/);
    expect(after).not.toContain("以人物的相对位置");
    expect(before).toContain("以人物的相对位置");
    expect(before).not.toContain("手部也不例外");
  } finally { f.cleanup(); }
});

it("reassesses evidence gaps without treating research or editorial ideas as a grant", () => {
  const f = prdFixture("G3-RESEARCH", [8, 14, 8], 0);
  try {
    const previous = "原审创意按缺图模板用剪影。旧稿缺少活动介绍。";
    const theme = captureRequirementTheme(f.authority, previous, { approved: true })!;
    const supplement = "同轮选文：夜间观测活动包括星座导览。主档案有 5 张照片，关联档案 4 张。";
    const withContext = { ...f.authority, marketingReviewSupplement: supplement };
    const prompt = requirementAuthorityPrompt(withContext, theme);
    expect(prompt).toContain(previous);
    expect(prompt.split(supplement)).toHaveLength(2);
    expect(prompt).toContain("退修意见不是客户指令");
    expect(prompt).toContain("按原件修订，不沿用旧稿缺少材料的判断");
    expect(prompt).toContain("可独立说明原文确实支持的非商品背景");
    expect(prompt).toContain("按主档案、关联档案分别列出本地研究计数");
    expect(prompt).toContain("仅供研究的图片不得入镜、外发、复刻或用作生成参考图");
    expect(prompt).toContain("将可用背景落实为可见动作");
    expect(prompt).toContain("允许旁白时写出与动作同步的原句");
    expect(prompt).toContain("编导提案仅供创作参考");
    expect(prompt).toContain("不得将背景或创作建议升级为商品或服务主张");
    expect(requirementAuthorityPrompt(withContext)).not.toContain(supplement);
    expect(requirementAuthorityPrompt(f.authority, theme)).not.toContain("G3 同轮退修核对");
  } finally { f.cleanup(); }
});
