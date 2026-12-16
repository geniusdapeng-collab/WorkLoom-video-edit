import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { appendBuiltinCharacterGuidance, applyBuiltinCharacters, resolveBuiltinCharacters } from "./builtin-character-selection.js";

const bundleRoot = fileURLToPath(new URL("../../../../bundles", import.meta.url));
const profileBytes = readFileSync(new URL("../../../../bundles/ai-video/library/characters/model-04-li-dapeng/profile.json", import.meta.url));
const profile = JSON.parse(profileBytes.toString("utf8"));
const intent = "《我的家乡沂蒙山》";

describe("李大鹏人设随真实内置档案传入 Studio", () => {
  it.each(["li-dapeng", "李大鹏", "1号模特", "一号模特", "Genius", "genius"])("按 %s 显式选择时保持原题、人物、造型和表达边界", character => {
    const selection = resolveBuiltinCharacters(intent, { brief: { character } }, { bundleRoot });
    expect(selection.builtinIds).toEqual(["li-dapeng"]);
    expect(selection.decision.characters[0]?.profileSha256).toBe(createHash("sha256").update(profileBytes).digest("hex"));
    const actor = selection.characters[0]!;
    expect(actor).toMatchObject({
      id: "li-dapeng", role: "protagonist", wardrobeId: "w2", kind: "authorized-real",
      identity: { origin: "沂蒙山", englishName: "Genius", nameOrigin: expect.stringContaining("天生我材必有用"),
        vocation: expect.stringMatching(/乔布斯.*毕业.*产品经理.*让世界变得美好一点点/), occupation: "千问 AI 产品经理", publicPositioning: "用 AI 搞经营的产品经理" },
      biography: expect.arrayContaining([expect.stringContaining("2017")]),
      persona: { name: "李大鹏人设", sceneBehavior: { personal: expect.stringContaining("生活场景") } },
      speakingStyle: profile.persona.speakingStyle, behavioralRules: profile.persona.behavioralRules,
    });
    expect(actor.behavioralRules).toEqual(expect.arrayContaining([...profile.persona.continuityRules, expect.stringContaining("不虚构")]));
    expect(JSON.parse(String(actor.description)).persona).toEqual(profile.persona);
    expect(applyBuiltinCharacters({ customerOriginalIntent: intent }, selection))
      .toMatchObject({ customerOriginalIntent: intent, characters: [actor] });
    const text = appendBuiltinCharacterGuidance(intent, selection);
    expect(text.split("\n", 1)).toEqual([intent]);
    expect(text).toContain(JSON.stringify(profile.persona));
    expect(text).toContain("不得自行增加其他人物、画外应答、背景人声");
    expect(text).toContain("不得按职业、头衔或背景另配服装");
    expect(text).toContain("不得克隆或模仿本人声音");
    expect(text).not.toContain("不凭空添加旁白或对白");
    expect(text.split("我的体重跟模型的能力成正相关")).toHaveLength(2);
    expect(text).not.toContain(bundleRoot);
    expect(text).toContain(createHash("sha256").update(profileBytes).digest("hex"));
    expect(selection.decision.characters[0]?.profilePath).toContain(bundleRoot);
  });

  it("只给片名时为默认主角设计自然台词和空镜旁白，保留有剧情理由的留白", () => {
    const brief = { audio: true, productionRequirements: { nativeAudio: true, subtitleMode: "none" } };
    const selection = resolveBuiltinCharacters(intent, { brief }, { bundleRoot });
    const text = appendBuiltinCharacterGuidance(intent, selection);
    expect(selection.builtinIds).toEqual(["li-dapeng"]);
    expect(text).toContain("自然对白或独白");
    expect(text).toMatch(/空镜[^。]*旁白/);
    expect(text).toContain("剧情留白");
    expect(text).toContain("普通合成音色");
    expect(text).not.toContain("环境音只采用非人声声源");
  });

  it("保留本人回顾、生活经验、自嘲及表演边界，原题与人物材料分开", () => {
    const selection = resolveBuiltinCharacters(intent, { brief: { character: "李大鹏" } }, { bundleRoot });
    const character = JSON.parse(String(selection.characters[0]!.description));
    const { biography, persona } = character;
    const history = biography.join(" ");
    for (const detail of ["2026 年 12 月", "15 年", "B 端", "2017 年", "独立设计", "Agent IM", "WorkLoom", "自主经营",
      "GPT-4", "GPT-6", "多智能体", "Harness", "几百万行", "CLI", "MCP"]) expect(history).toContain(detail);
    expect(persona.archetype).toContain("文人的浪漫");
    for (const trait of ["健谈", "爱钻研", "限时心算"]) expect(persona.coreTraits.join(" ")).toContain(trait);
    expect(persona.interests).toMatchObject({
      cooking: expect.stringMatching(/中餐.*法餐/), coffee: expect.stringMatching(/咖啡馆.*手冲.*对比实验/),
      tea: expect.stringMatching(/茶器.*泡法.*产区/), drinks: expect.stringMatching(/红酒.*白酒.*鸡尾酒.*泡酒/),
      travel: expect.stringMatching(/自驾.*野营.*烧烤/), technology: expect.stringContaining("AI"),
    });
    expect(persona.personalAnecdote.context).toContain("十年没见");
    expect(persona.personalAnecdote.quote).toContain("我的体重跟模型的能力成正相关");
    expect(persona.personalAnecdote.followUp).toContain("废寝忘食");
    expect(persona.behavioralRules.join(" ")).toContain("只作人物背景");
    expect(applyBuiltinCharacters({ customerOriginalIntent: intent }, selection).customerOriginalIntent).toBe(intent);
    expect(appendBuiltinCharacterGuidance(intent, selection)).toContain(persona.personalAnecdote.quote);
  });

  it.each(["讲一讲手冲咖啡", "做一部科幻短片", "自驾去露营", "产品介绍"])("任意主题 %s 未指定人选时使用完整的李大鹏人设", theme => {
    const result = resolveBuiltinCharacters(theme, {}, { bundleRoot });
    expect(result.builtinIds).toEqual(["li-dapeng"]);
    expect(result.decision.reason).toContain("registry.defaultModel");
    expect(result.characters).toMatchObject([{
      id: "li-dapeng", ordinal: 1, wardrobeId: "w2", identity: { gender: "male" },
      persona: profile.persona, authorization: { status: "real-authorized", scope: expect.stringContaining("任何主题") },
    }]);
    expect(JSON.stringify(result.characters[0]?.authorization)).not.toContain("沂蒙山");
    expect(appendBuiltinCharacterGuidance(theme, result)).toContain("李大鹏人设");
    expect(applyBuiltinCharacters({ customerOriginalIntent: theme }, result).customerOriginalIntent).toBe(theme);
  });

  it.each(["英子", "4号模特", "四号模特", "young-rider-01"])("点名 %s 时仍选李英子", character => {
    const result = resolveBuiltinCharacters(intent, { brief: { character } }, { bundleRoot });
    expect(result.builtinIds).toEqual(["young-rider-01"]);
    expect(appendBuiltinCharacterGuidance(intent, result)).not.toContain("李大鹏人设");
  });

  it("无人、指定其他演员或选角冲突时不以真人默认档案补位", () => {
    for (const result of [
      resolveBuiltinCharacters(intent, { brief: { character: "none" } }, { bundleRoot }),
      resolveBuiltinCharacters("全片无人", {}, { bundleRoot }),
      resolveBuiltinCharacters("只拍风景", {}, { bundleRoot }),
    ]) {
      expect(result.builtinIds).toEqual([]);
      expect(appendBuiltinCharacterGuidance(intent, result)).not.toContain("李大鹏人设");
      expect(appendBuiltinCharacterGuidance(intent, result)).not.toContain("[单人授权范围]");
    }
    expect(resolveBuiltinCharacters("陈卓出镜", {}, { bundleRoot }).builtinIds).toEqual(["chen-zhuo"]);
    expect(resolveBuiltinCharacters("使用3号模特", {}, { bundleRoot }).builtinIds).toEqual(["lin-yu-an"]);
    expect(() => resolveBuiltinCharacters("全片无人", { brief: { character: "li-dapeng" } }, { bundleRoot })).toThrow(/冲突/);
  });
});
