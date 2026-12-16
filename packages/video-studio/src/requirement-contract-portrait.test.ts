import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatibleProvider, resetCircuit } from "@workloom/base/model-router";
import { WorkloomLLMEngine } from "./llm-adapter.js";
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

const target = {
  _convertDiscoveryToRequirementList: vi.fn(async (..._args: unknown[]) => ({ keyPoints: [] })),
  _renderRequirementContract: vi.fn((..._args: unknown[]) => "native report"),
};
let dispose: () => void;
beforeEach(() => {
  vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", pin);
  dispose = installRequirementContractBridge(target, RequirementDiscoveryEngine.prototype);
});
afterEach(() => {
  dispose();
  resetCircuit("preproduction");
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
    for (const i of [0, 2, 3]) {
      expect(f.prompts[i]!.indexOf("输入资料结束。按末尾 JSON Schema 输出数据实例")).toBeGreaterThan(f.prompts[i]!.indexOf(f.input._originalStoryText));
    }
    expect(f.prompts[2]).toContain("顶层字段只可使用 technicalRisks、businessConstraints、mitigationSuggestions");
    expect(f.prompts[2]).toContain(JSON.stringify(f.scene));
    expect(f.prompts[2]).toContain(requirementHash(f.scene));
    expect(f.prompts[2]).toContain("顶层恰有 technicalRisks、businessConstraints、mitigationSuggestions 三个数组");
    expect(f.prompts[2]!.lastIndexOf("【本次响应边界】")).toBeGreaterThan(f.prompts[2]!.lastIndexOf(f.input.description));
    for (const i of [0, 1, 3]) expect(f.prompts[i]).not.toContain("【本次响应边界】");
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

  it("propagates only the activated outfit through the four discovery agents", async () => {
    const f = fixture();
    Object.assign(f.metadata.characters[0]!, { activeWardrobeId: "w2",
      wardrobe: [{ id: "w1", detail: "旧造型样例" }, { id: "w2", detail: "本次唯一造型样例" }] });
    await f.run();
    expect(f.prompts).toHaveLength(4);
    for (const prompt of f.prompts) {
      expect(prompt).toContain("本次唯一造型样例");
      expect(prompt).not.toContain("旧造型样例");
    }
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

type Reply = { text: string; id?: string; status?: number; finish?: string; refusal?: string; total?: number };
function nativeScene(f: ReturnType<typeof fixture>, ...replies: Reply[]) {
  // Exercise the real adapter, parser, accounting and JSON Chat request with
  // an in-memory fetch implementation. No server, service account or sockets.
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected scene call");
    return new Response(JSON.stringify({
      id: reply.id ?? "scene-" + replies.length, object: "chat.completion", model: "deepseek-flash",
      choices: [{ index: 0, finish_reason: reply.finish ?? "stop",
        message: { role: "assistant", content: reply.text, refusal: reply.refusal } }],
      usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: reply.total ?? 200 },
    }), { status: reply.status ?? 200 });
  });
  const cfg = { baseUrl: "https://fixture.invalid", apiKey: "", fetchImpl };
  const provider = new OpenAiCompatibleProvider("deepseek-flash", cfg);
  const sink = { recordModelTrace: vi.fn(async () => undefined), recordDegradation: vi.fn(async () => undefined),
    recordCircuitBreak: vi.fn(async () => undefined) };
  const model = new WorkloomLLMEngine({ ...cfg, model: provider.modelId, router: {
    scene: "preproduction", forceModel: provider.modelId, providers: new Map([[provider.modelId, provider]]), sink,
  } });
  const agent = f.engine.agents.scene!;
  agent.llmEngine = model;
  agent.maxRetries = 2;
  const body = (i: number) => JSON.parse(String(fetchImpl.mock.calls[i]?.[1]?.body));
  return { fetchImpl, body, sink, model };
}

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
describe("G3 portrait native Chat JSON", () => {
  it("binds a single measured missing separator to the original UTF-8 content, risk and G3", async () => {
    const f = fixture();
    f.scene.opening.purpose += ' 保持作者的 "原句" 及转义符 \\ 和换行\n。';
    const valid = JSON.stringify(f.scene, null, 2);
    const broken = valid.replace(',\n  "scenes"', '\n  "scenes"');
    expect(() => JSON.parse(broken)).toThrow(SyntaxError);
    const raw = nativeScene(f, { text: broken });
    await withRequirementContractScope(f.metadata, async () => {
      const discovery = await f.engine.discover(f.input);
      expect(discovery.sceneStructure).toEqual(f.scene);
      const list = await target._convertDiscoveryToRequirementList(discovery, f.input, f.metadata);
      const report = target._renderRequirementContract(f.metadata.customerOriginalIntent, f.metadata, list, discovery);
      const receipt = JSON.parse(report.trim().split("\n").at(-1)!);
      expect(receipt).toMatchObject({
        schemaVersion: "workloom.scene-chat-single-comma/v1", originalSha256: sha256(broken),
        insertionByteOffset: Buffer.byteLength(broken.slice(0, broken.indexOf('"scenes"'))),
        sceneHash: requirementHash(f.scene),
      });
      const restored = Buffer.from(broken);
      const pos = receipt.insertionByteOffset;
      const fixed = Buffer.concat([restored.subarray(0, pos), Buffer.from(","), restored.subarray(pos)]).toString();
      expect(receipt.repairedSha256).toBe(sha256(fixed));
      expect(f.prompts[1]).toContain(fixed);
      expect(f.prompts[1]).toContain(receipt.originalSha256);
      expect(() => target._renderRequirementContract("", f.metadata, list, structuredClone(discovery)))
        .toThrow("REQUIREMENT_DISCOVERY_CHANGED");
    });
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
    expect(raw.sink.recordModelTrace).toHaveBeenCalledTimes(1);
    expect(raw.model.getStats()).toMatchObject({ totalCalls: 1, totalFailures: 1 });
    expect(raw.fetchImpl.mock.calls[0]?.[0]).toBe("https://fixture.invalid/chat/completions");
    expect(raw.body(0)).toMatchObject({ response_format: { type: "json_object" }, model: "deepseek-flash" });
    const prompt = raw.body(0).messages[1].content;
    expect(prompt).toContain("原生场景 JSON 排版自检");
    expect(prompt).toContain(f.input._originalStoryText);
    expect(prompt).toContain(f.input.dialogue_requirement);
  });

  it("keeps the entire valid scene beyond the legacy extractor limit", async () => {
    const f = fixture();
    f.scene.opening.purpose += "长".repeat(201_000);
    const raw = nativeScene(f, { text: JSON.stringify(f.scene) });
    const result = await f.run();
    expect(result.sceneStructure).toEqual(f.scene);
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses only one new complete measured request for invalid quotes and never echoes malformed text", async () => {
    const f = fixture();
    const invalid = '{"purpose":"不可回显的"原句""}';
    const raw = nativeScene(f, { text: invalid }, { text: JSON.stringify(f.scene) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await f.run();
      expect(result.sceneStructure).toEqual(f.scene);
      expect(raw.fetchImpl).toHaveBeenCalledTimes(2);
      expect(raw.body(1).messages[1].content).toContain("上一次原生场景 JSON 语法纠正");
      expect(raw.body(1).messages[1].content).not.toContain("不可回显");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("不可回显");
    } finally { warn.mockRestore(); }
  });

  it.each(["duplicate", "tampered-cast", "malformed-twice", "two-missing", "trailing"])(
    "does not salvage partial or unverified output for %s", async kind => {
      const f = fixture();
      if (kind === "tampered-cast") f.scene.opening.productionContract.actions[0]!.actorId = "wrong";
      const exact = JSON.stringify(f.scene);
      const invalid = kind === "duplicate" ? exact.replace('"sceneCount":2', '"sceneCount":1,"sceneCount":2')
        : kind === "tampered-cast" ? exact.replace(',"scenes"', '"scenes"')
        : kind === "two-missing" ? exact.replace(',"scenes"', '"scenes"').replace(',"ending"', '"ending"')
        : kind === "trailing" ? exact + "{}" : '{"opening":';
      const raw = nativeScene(f, { text: invalid }, { text: invalid });
      await expect(f.run()).rejects.toThrow("REQUIREMENT_SCENE_UNVERIFIED");
      expect(raw.fetchImpl.mock.calls.length).toBeLessThanOrEqual(2);
      expect(f.prompts).toHaveLength(1);
    });
  it.each([
    { status: 500 }, { status: 201 }, { id: "" }, { total: 199 }, { refusal: "拒绝" }, { finish: "length" },
  ])("never repairs or retries an incomplete, unknown or unmeasured response %j", async patch => {
    const f = fixture();
    const valid = JSON.stringify(f.scene);
    const raw = nativeScene(f, { text: valid.replace(',"scenes"', '"scenes"'), ...patch }, { text: valid });
    await expect(f.run()).rejects.toThrow("REQUIREMENT_SCENE_UNVERIFIED");
    expect(raw.fetchImpl).toHaveBeenCalledTimes(1);
    expect(f.prompts).toHaveLength(1);
  });
});
