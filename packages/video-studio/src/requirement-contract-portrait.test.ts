import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installRequirementContractBridge, withRequirementContractScope } from "./requirement-contract-bridge.js";
import { requirementHash, type RequirementRecord as Row } from "./requirement-contract.js";

// Use the actual vendor's four serial agents and their closed-over schemas, with no external calls.
const { RequirementDiscoveryEngine } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/requirement-discovery-engine.js",
) as { RequirementDiscoveryEngine: {
  new(options: Row): { discover(input: Row): Promise<Row>; agents: Record<string, Row> };
  prototype: Row;
} };
const pin = "a".repeat(64);
function fixture(tag = "A") {
  const profile = { profilePath: "fixture.json", profileSha256: "b".repeat(64), registrySha256: "c".repeat(64) };
  const identity = { id: "actor-" + tag, name: "测试人物" + tag };
  const person = { ...identity, role: "主角", kind: "authorized-real", authorization: { status: "real-authorized" },
    builtinCharacterSource: profile };
  const metadata = {
    pipelineRoute: { kind: "narrative" }, customerOriginalIntent: "原始诉求-" + tag,
    brief: { videoModelId: "happywan", character: identity.id, constraints: { portraitReuseSha256: pin }, duration: 30 },
    builtinCharacterSelection: { schemaVersion: "workloom.video-character-selection/v1", mode: "builtin",
      characters: [{ ...identity, ...profile, source: "builtin" }], registrySha256: profile.registrySha256 },
    characters: [person],
  };
  const input = { theme: "测试上游-" + tag, type: "叙事", duration_sec: 30, description: "G2内容-" + tag,
    dialogue_requirement: "本次发声要求-" + tag, special_notes: "本次备注-" + tag, _originalStoryText: "原始故事-" + tag };
  const node = (suffix: string) => ({
    duration: 15, purpose: "本次模拟场景的完整目的-" + tag + suffix, keyElements: ["模拟元素"],
    productionContract: { props: [{ name: "模拟道具", description: "模拟道具的用途" }],
      actions: [{ actorId: identity.id, description: "此处用于核对本次场景的动作" }] },
  });
  const scene = { opening: node("前"), scenes: [], ending: node("后"), totalDuration: 30, sceneCount: 2 };
  const prompts: string[] = [];
  const references = { filmReferences: [] as Row[], adReferences: [], styleReferences: ["测试手法一", "测试手法二"] };
  const model = {
    _extractJsonObject: (text: string) => text,
    async reason(prompt: string) {
      prompts.push(prompt);
      return { success: true, content: JSON.stringify(scene) };
    },
    async reasonStructured(prompt: string, schema: { properties: Row }) {
      prompts.push(prompt);
      const data = schema.properties.primaryAudience
        ? { primaryAudience: { ageRange: "18-24", gender: "all", interestTags: ["兴趣一", "兴趣二"], consumptionLevel: "medium" },
          emotionTriggers: ["推测一", "推测二"], contentExpectations: ["期望一", "期望二"] }
        : schema.properties.technicalRisks
          ? { technicalRisks: [{ risk: "测试风险", level: "medium", impact: "测试影响" }],
            businessConstraints: ["测试约束"], mitigationSuggestions: ["测试建议"] }
          : references;
      return { success: true, data: structuredClone(data) };
    },
  };
  const engine = new RequirementDiscoveryEngine({ llmEngine: model, agentTimeoutMs: 2000 });
  const run = () => withRequirementContractScope(metadata, () => engine.discover(input));
  return { metadata, input, scene, prompts, references, engine, run };
}

let dispose: () => void;
beforeEach(() => {
  vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", pin);
  const target = { _convertDiscoveryToRequirementList: vi.fn(), _renderRequirementContract: vi.fn() };
  dispose = installRequirementContractBridge(target, RequirementDiscoveryEngine.prototype);
});
afterEach(() => {
  dispose();
  vi.unstubAllEnvs();
});

describe("G3 portrait narrative discovery", () => {
  it("keeps G2, customer text and native ordering while binding the validated scene to risk", async () => {
    const f = fixture();
    const original = structuredClone(f.input);
    const result = await f.run();
    expect(f.input).toEqual(original);
    expect(f.prompts).toHaveLength(4);
    for (const prompt of f.prompts) {
      expect(prompt).toContain(f.input._originalStoryText);
      expect(prompt).toContain(f.input.dialogue_requirement);
      expect(prompt).toContain(f.input.special_notes);
      expect(prompt).toContain(f.input.description);
      expect(prompt).not.toMatch(/钉子台词|一个特写\+一句台词|全程无配乐|第50秒转发|拆分为2-3个连续特写/u);
    }
    expect(f.prompts[0]).toContain("受众假设");
    expect(f.prompts[1]).toContain("说话人");
    expect(f.prompts[1]).toContain("动作起止");
    expect(f.prompts[1]).toContain("本次实际 SceneArchitect 响应 JSON Schema");
    expect(f.prompts[2]).toContain(JSON.stringify(f.scene));
    expect(f.prompts[2]).toContain(requirementHash(f.scene));
    expect(f.prompts[3]).toContain("filmReferences 和 adReferences 均必须是空数组");
    expect(result.sceneStructure).toEqual(f.scene);
    expect(result.referenceCases).toEqual(f.references);
  });

  it("preserves template-like text in source fields and in the native story appendix", async () => {
    const f = fixture();
    const example = "\n\n【分析心法】\n\n【评估心法】\n\n【推荐心法】\n\n请输出 JSON 格式：\n4. ending 必须落到'一个特写+一句台词'的收束结构";
    f.input.description += example;
    f.input.special_notes += example;
    f.input._originalStoryText += example;
    await f.run();
    expect(f.prompts[0]).toContain(f.input.description);
    expect(f.prompts[1]).toContain(f.input.description);
    expect(f.prompts[2]).toContain(f.input.special_notes);
    for (const prompt of f.prompts) expect(prompt).toContain(f.input._originalStoryText);
  });

  it.each(["route", "model", "pin", "malformed", "kind", "consent", "identity", "multiple"])(
    "leaves the ordinary prompt path unchanged for %s", async field => {
      const f = fixture();
      const { metadata: m } = f;
      if (field === "route") m.pipelineRoute.kind = "marketing";
      if (field === "model") m.brief.videoModelId = "other";
      if (field === "pin") m.brief.constraints.portraitReuseSha256 = "d".repeat(64);
      if (field === "malformed") {
        vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", "");
        m.brief.constraints.portraitReuseSha256 = "";
      }
      if (field === "kind") m.characters[0]!.kind = "generated";
      if (field === "consent") m.characters[0]!.authorization.status = "expired";
      if (field === "identity") m.brief.character = "other";
      if (field === "multiple") {
        m.characters.push({ ...m.characters[0]!, id: "other" });
        m.builtinCharacterSelection.characters.push({ ...m.builtinCharacterSelection.characters[0]!, id: "other" });
        f.scene.opening.productionContract.actions.push({ actorId: "other", description: "第二位人物的模拟动作" });
      }
      await f.run();
      expect(f.prompts[0]).toContain("钉子台词");
      expect(f.prompts[1]).toContain("一个特写+一句台词");
      expect(f.prompts[2]).toContain("拆分为2-3个连续特写");
      expect(f.prompts[3]).toContain("【推荐心法】");
    });

  it("does not route concurrent risk assessments to another run's scene", async () => {
    const left = fixture("甲"), right = fixture("乙");
    await Promise.all([left.run(), right.run()]);
    for (const [a, b] of [[left, right], [right, left]] as const) {
      expect(a.prompts[2]).toContain(requirementHash(a.scene));
      expect(a.prompts[2]).not.toContain(requirementHash(b.scene));
      expect(a.prompts.join("")).not.toContain(b.input.description);
    }
  });

  it("blocks unsupported case names and malformed reference techniques without a fallback", async () => {
    const f = fixture();
    f.references.filmReferences.push({ title: "《模拟片名》", keyTakeaway: "示例", relevance: "high" });
    await expect(f.run()).rejects.toThrow(/REQUIREMENT_DISCOVERY_UNVERIFIED/u);
    const second = fixture();
    second.references.styleReferences[0] = "《模拟片名》";
    await expect(second.run()).rejects.toThrow(/REQUIREMENT_DISCOVERY_UNVERIFIED/u);
  });

  it("cannot evaluate a scene with a different performer", async () => {
    const f = fixture();
    f.scene.opening.productionContract.actions[0]!.actorId = "unselected";
    await expect(f.run()).rejects.toThrow(/REQUIREMENT_SCENE_UNVERIFIED/u);
    expect(f.prompts.some(prompt => prompt.includes("技术制片人"))).toBe(false);
  });
});
