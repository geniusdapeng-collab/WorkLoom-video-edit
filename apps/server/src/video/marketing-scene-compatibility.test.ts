import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveSpeechDirection, type PrdMarketingAuthority } from "@hyperreality/video-studio";
import type { BuiltinCharacterResolution } from "./builtin-character-selection.js";
import { validateStageFacts } from "./marketing-facts.js";
import { resolveScenePolicyForIntent } from "./scene-policy-routing.js";
import { MarketingScenePolicyError, checkMarketingSceneCompatibility } from "./marketing-scene-compatibility.js";

const actualPolicy = (id: string) => resolveScenePolicyForIntent("", { scenePolicy: { id } }).policy!;
const t1 = actualPolicy("commercial-person"), t5 = actualPolicy("commerce-seeding");
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function sourceFacts(category: string, detail = "色泽均匀", method?: string) {
  const url = "https://example.com/product";
  const identity = { name: "样品", ...(category ? { category } : {}), specs: { 特征: detail },
    official_selling_points: method ? [{ point: method, source_url: url }] : [] };
  const text = ["样品", category, detail, method, "未列入主张的清蒸做法和私密说明"].filter(Boolean).join("。");
  const pointers = ["/identity/name", ...(category ? ["/identity/category"] : []), "/identity/specs/特征",
    ...(method ? ["/identity/official_selling_points/0/point"] : [])];
  return validateStageFacts("A1", { payload: { identity },
    citations: pointers.map(pointer => ({ pointer, sourceId: "fixture", quote: text })) },
  [{ sourceId: "fixture", requestedUrl: url, finalUrl: url, redirectChain: [], fetchedAt: new Date(0).toISOString(),
    contentType: "text/plain", rawSha256: sha(text), textSha256: sha(text), bytes: Buffer.byteLength(text), text, assetUrls: [] }]);
}

function authority(options: {
  facts?: ReturnType<typeof sourceFacts>; intent?: string; restrictions?: string[]; brief?: Record<string, unknown>;
} = {}): PrdMarketingAuthority {
  const scope = { tenantId: "t", workspaceId: "w", projectId: "p", runId: "r", attempt: 1 };
  const content = JSON.stringify({
    requestedIntent: options.intent, requestedMetadata: { brief: options.brief },
    facts: { schemaVersion: "workloom.marketing-facts/v1", issuer: "workloom.marketing-authority", scope,
      stages: [{ stage: "A1", facts: options.facts ?? sourceFacts("食品") },
        ...["A2", "A3"].map(stage => ({ stage, facts: sourceFacts("食品", "开袋即食") }))],
      productQuery: { category: "食品", model: "开袋即食" }, restrictions: options.restrictions ?? [] },
  });
  const path = "private/gates/G1_DOSSIER.md", sha256 = sha(content);
  return { schemaVersion: "workloom.prd-marketing-authority/v1", scope, g1Artifact: { content, path, sha256 },
    g1Proof: { gate: "G1_DOSSIER", approved: true, status: "passed", via: "llm", degraded: false, model: "fixture",
      evidence: [{ path, sha256, scope: "complete-text" }] } };
}

function cast(intent = "", outfit = "针织毛衣、牛仔裤"): BuiltinCharacterResolution {
  return { mode: "builtin", builtinIds: ["host"], speechDirection: resolveSpeechDirection({}, intent),
    characters: [{ kind: "authorized-real", id: "host", name: "未公开姓名", activeWardrobeId: "active",
      wardrobe: [{ id: "other", name: "西装" }, { id: "active", name: outfit, scene: "正式商务场合" }] }],
    decision: { schemaVersion: "workloom.video-character-selection/v1", mode: "builtin", reason: "test",
      registryPath: null, registrySha256: null, characters: [] } };
}

describe("G1 后的 T5 食品预检", () => {
  it("仅引用当前 A1 主张位置，不能把愿望、评价、竞品、未认领引文或历史说明当动作", () => {
    const facts = sourceFacts("地方家禽品种", "肉质细嫩");
    const accepted = authority({ facts, intent: "保密项目，清蒸烹饪演示", brief: { requirements: "切开品尝" } });
    const before = structuredClone({ accepted, t5 });
    const run = () => checkMarketingSceneCompatibility(accepted, t5, cast());
    expect(run).toThrow(MarketingScenePolicyError);
    try { run(); } catch (caught) {
      const error = caught as MarketingScenePolicyError;
      expect(error).toMatchObject({ code: "MARKETING_SCENE_POLICY_REJECTED", retryable: false });
      expect(error.message).toContain("T5_FOOD_USAGE");
      expect(error.message).toContain("usage≥30%");
      expect(error.message).toContain(facts.claims[2]!.claimId);
      expect(error.message).toContain("facts.stages[0].facts.claims[2]");
      expect(error.message).not.toMatch(/保密项目|私密说明|未公开姓名|private|fixture|肉质细嫩/u);
      expect(run).toThrow(error.message);
    }
    expect({ accepted, t5 }).toEqual(before);
  });
  it.each(["不可生食", "不宜清蒸", "没有证据可直接食用", "切片方式未核实", "口感香醇", "肉质鲜嫩"])
  ("否定、不确定或纯感官描述不足以支持演示 %s", detail => {
    expect(() => checkMarketingSceneCompatibility(authority({ facts: sourceFacts("肉制品", detail) }), t5, cast())).toThrow("T5_FOOD_USAGE");
  });
  it.each(["可清蒸", "切开后品尝", "煮熟后食用", "开封即食", "直接饮用", "用热水冲泡", "不可生食，需蒸熟"])
  ("可用的来源动作交给后续独立逐镜审核 %s", method => {
    expect(checkMarketingSceneCompatibility(authority({ facts: sourceFacts("食品", "色泽均匀", method) }), t5, cast())).toEqual([]);
  });
  it.each([{ status: "unverified" }, { stage: "A2" }, { quoteEnd: 0 }, { sourceId: "" }, { pointer: "/images/0/angle" },
    { claimId: "unverified" }])("损坏或错域的动作依据不能补齐缺口 %j", delta => {
    const facts = sourceFacts("饮料", "开盖即饮");
    Object.assign(facts.claims[2]!, delta);
    expect(() => checkMarketingSceneCompatibility(authority({ facts }), t5, cast())).toThrow("T5_FOOD_USAGE");
  });
  it("遵守明确禁令，保留可行替代动作，读取已选政策的实际比例", () => {
    const restrictions = ["客户原文限制：禁止展示烹饪过程"];
    const policy = structuredClone(t5);
    policy.ratios.usage!.min = 0.375;
    const check = (method: string) => checkMarketingSceneCompatibility(
      authority({ facts: sourceFacts("食品", method), restrictions }), policy, cast());
    expect(() => check("清蒸")).toThrow(/usage≥37.5%.*facts.restrictions\[0\]/u);
    expect(check("清蒸或切开")).toEqual([]);
    expect(() => checkMarketingSceneCompatibility(authority({ facts: sourceFacts("饮品", "开盖即饮"),
      intent: "全片禁止食欲瞬间" }), policy, cast())).toThrow("requestedIntent");
    policy.prompt.visualReview = "只核对色彩";
    expect(check("清蒸")).toEqual([]);
  });
  it.each(["食品加工设备", "食品级餐具", "宠物食品", "活禽品种", "茶叶包装", "护肤品", "非食品", "手机"])
  ("无确切食用属性不扩大片型阻断 %s", category => {
    expect(checkMarketingSceneCompatibility(authority({ facts: sourceFacts(category) }), t5, cast())).toEqual([]);
  });
  it("品类不明仅提示，其他片型不借用 T5 规则", () => {
    expect(checkMarketingSceneCompatibility(authority({ facts: sourceFacts("") }), t5, cast())[0]).toContain("T5_FOOD_CATEGORY");
    expect(checkMarketingSceneCompatibility(authority(), { ...t5, id: "other" }, cast())).toEqual([]);
  });
});

describe("G1 后的 T1 正式空间与口播服装预检", () => {
  it("明确排除正式空间且唯一实名出镜口播受限时，一次返回两个规则且不泄露姓名", () => {
    const intent = "全片仅限山野外景。必须出镜口播。商务高定质感。";
    const input = authority({ intent, brief: { scenePolicy: { exceptions: [{ rule: "restricted-location", term: "山野" }] } } });
    const run = () => checkMarketingSceneCompatibility(input, t1, cast(intent));
    expect(run).toThrow(/T1_FORMAL_SPACE.*requestedIntent.*T1_FORMAL_COSTUME/u);
    expect(run).not.toThrow(/未公开姓名|牛仔裤|山野/u);
  });
  it("服装以当前激活原件为据，其他造型、场合、客户风格词不能替代", () => {
    const intent = "品牌展馆。全程口播。";
    const input = authority({ intent, brief: { visualStyle: "高定西装" } });
    expect(() => checkMarketingSceneCompatibility(input, t1, cast(intent))).toThrow("T1_FORMAL_COSTUME");
    expect(checkMarketingSceneCompatibility(input, t1, cast(intent, "合体深色西装"))).toEqual([]);
    expect(() => checkMarketingSceneCompatibility(input, t1, cast(intent, "日常毛衣，禁止西装"))).toThrow("T1_FORMAL_COSTUME");
  });
  it.each(["必须有旁白", "全片无需口播", "全程静音", "不要口播", "不要出镜口播"])
  ("兼容非口播并保留授权 %s", voice => {
    const intent = "企业展厅。" + voice;
    const warnings = checkMarketingSceneCompatibility(authority({ intent }), t1, cast(intent));
    expect(warnings.every(item => item.startsWith("T1_FORMAL_COSTUME"))).toBe(true);
  });
  it("风险提示与硬冲突分开，单镜外景不限定全片，不能将否定句当作可用空间", () => {
    const warnings = checkMarketingSceneCompatibility(authority({ intent: "片头只拍山林。禁止企业展厅。" }), t1, cast());
    expect(warnings).toEqual([expect.stringContaining("T1_FORMAL_SPACE"), expect.stringContaining("T1_FORMAL_COSTUME")]);
    expect(checkMarketingSceneCompatibility(authority({ intent: "全片只拍户外。正式访谈。" }), t1, cast())).toHaveLength(1);
    expect(() => checkMarketingSceneCompatibility(authority({ brief: { requirements: ["禁止使用正式高级空间"] } }), t1, cast()))
      .toThrow(/T1_FORMAL_SPACE.*requestedMetadata.brief.requirements/u);
  });
  it("多人、非实名、未锁定造型和没有对应政策条目时不强加唯一口播服装", () => {
    const intent = "全程口播。品牌展馆。", people = cast(intent);
    const input = authority({ intent });
    people.characters.push({ kind: "generated" });
    expect(checkMarketingSceneCompatibility(input, t1, people)).toEqual([]);
    people.characters.shift();
    expect(checkMarketingSceneCompatibility(input, t1, people)).toEqual([]);
    const unresolved = cast(intent);
    delete unresolved.characters[0]!.activeWardrobeId;
    expect(checkMarketingSceneCompatibility(input, t1, unresolved)).toEqual([]);
    expect(checkMarketingSceneCompatibility(input, { ...t1, requiredShotCues: {}, formalCostumeEvidence: [] }, cast(intent))).toEqual([]);
  });
});
