import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { creativeThemeInputView, normalizeCreativeThemeContract } from "./creative-theme-contract.js";
import { VideoStudio, type StudioConfig } from "./studio.js";

const { CreativeThemeGenerator } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/skills/creative-theme-generator/index.js");
const metadata = {
  pipelineRoute: { kind: "narrative" }, builtinCharacterSelection: { mode: "builtin" },
  characters: [{ id: "actor-A", kind: "authorized-real" }], customerOriginalIntent: "《归途》",
  brief: { videoModelId: "happywan", character: "actor-A", title: "归途", duration: 30, aspectRatio: "16:9",
    productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true,
      openWithCover: false, titleCard: true, durationToleranceFrames: 1 },
    constraints: { portraitReuseSha256: "a".repeat(64) } },
};
const story = "《归途》\n[需求口径] 时长：30秒；平台：通用\n[出镜角色合同 workloom.video-character-selection/v1] "
  + JSON.stringify({ id: "actor-A", biography: "爱好美食文化与烹饪，摄影与旅行。".repeat(40), job: null })
  + "\n[单人授权范围] 只有本人获授权出镜。";
const authored = { type: "自然纪录片", theme: "模型另起的名字", tone: "克制而喜悦", duration_sec: 45,
  description: "示例甲拨开潮湿的芦苇，水面露出熟悉的木桩，他停下脚步。",
  visual_style: "低机位贴近水面，微弱逆光勾出木纹。", dialogue_requirement: "只留水声，无台词。",
  special_notes: "芦苇的方向与水面波纹一致，停顿后留出余韵。" };
const valid = { success: true, content: JSON.stringify(authored) };
const rejection = "模型调用失败：HTTP 409（BUDGET_DUPLICATE_REQUEST: BUDGET_DUPLICATE_REQUEST）";

function generator(generate: ReturnType<typeof vi.fn>) {
  const original = new CreativeThemeGenerator({ llmEngine: { generate } });
  const infer = vi.spyOn(original.fieldCompleter, "_inferTypeWeighted");
  const complete = vi.spyOn(original.fieldCompleter, "complete");
  const resolve = vi.spyOn(original.typeResolver, "resolve").mockRejectedValue(new Error("unexpected resolver"));
  const view = creativeThemeInputView(original, metadata);
  return { original, view, infer, complete, resolve };
}

// Use real native extraction, completion, summary and Studio's run wrapper.
// Only the surrounding vendor stage loop is inert. Mirror its two catches.
const probe = vi.hoisted(() => ({ summary: vi.fn(), truth: vi.fn(), downstream: vi.fn() }));
vi.mock("./vendor-requirement-entry.js", () => {
  class TestSystem {
    requirementDiscoveryEngine = { agents: { scene: {}, risk: {} } };
    creativeThemeGenerator;
    prdGenerator = { generate: vi.fn() };
    constructor({ llmEngine }: { llmEngine: unknown }) {
      this.creativeThemeGenerator = new CreativeThemeGenerator({ llmEngine });
    }
    _runProductTruthCheckGate() { probe.truth(); }
    async create(input: string) {
      try {
        try {
          const result = await this.creativeThemeGenerator.generate(input);
          probe.summary(this.creativeThemeGenerator.generateConfirmationSummary(result));
        } catch (error) {
          if (!(error instanceof Error) || /onPoll|confirmation|确认/.test(error.message)) throw error;
        }
        this._runProductTruthCheckGate();
        probe.downstream();
        return { success: true };
      } catch (error) { return { success: false, error }; }
    }
  }
  return { acquireVendorRequirementEntry: () => ({
    exports: { HyperrealitySystem: TestSystem }, identity: { entryPath: "/offline/index.js" }, release: vi.fn(),
  }) };
});
vi.mock("./requirement-contract-bridge.js", () => ({
  currentRequirementMetadata: vi.fn(), assertRequirementContractBridge: vi.fn(),
  installVendorRequirementContractBridge: () => vi.fn(),
  withRequirementContractScope: (_metadata: unknown, run: () => unknown) => run(),
}));

describe("授权真人创意提取与 G2 失败处理", () => {
  it("完整保留原题、授权与档案，创意来自原生提取，时长来自本次简报", async () => {
    const generate = vi.fn().mockResolvedValue(valid);
    const { original, view, infer } = generator(generate);
    const result = normalizeCreativeThemeContract(await view.generate(story), metadata).result;
    expect(generate).toHaveBeenCalledOnce();
    const prompt = generate.mock.calls[0]![0] as string;
    expect(prompt.endsWith("用户输入：\n" + story)).toBe(true);
    expect(prompt).toContain("单人授权");
    expect(prompt).toContain("不得均分");
    expect(prompt).toContain("30 秒");
    expect(prompt).toContain("自然对白或独白");
    expect(prompt).toContain("禁止模仿本人");
    expect(prompt).not.toContain("无授权台词时写明无人声");
    expect(prompt).not.toContain("手背老年斑");
    expect(infer).not.toHaveBeenCalled();
    expect(result).toMatchObject({ _originalStoryText: story, tasks: [{ ...authored, theme: "归途", duration_sec: 30,
      special_notes: expect.stringContaining(authored.special_notes) }] });
    const summary = original.generateConfirmationSummary(result);
    expect(summary.split("原始故事文本")[0]).not.toContain("出镜角色合同 workloom.");
    expect(summary.match(/出镜角色合同 workloom\./g)).toHaveLength(1);
    expect(summary).toContain("时长: 30秒");
  });

  it.each([rejection, "HTTP 403 拒绝访问", "BUDGET_LIMIT_EXCEEDED"])("拒绝后没有第二次发送、类型推断或模板回填 %s", async error => {
    const generate = vi.fn().mockResolvedValue({ success: false, error, retryable: false });
    const { view, infer, resolve, complete } = generator(generate);
    await expect(view.generate(story)).rejects.toThrow(error);
    expect(generate).toHaveBeenCalledOnce();
    for (const spy of [infer, resolve, complete]) expect(spy).not.toHaveBeenCalled();
  });

  it("抛出的拒绝保留原异常，不能成为另一项任务的阻断原因", async () => {
    const failure = new Error(rejection);
    const generate = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(valid);
    const { view, original } = generator(generate);
    await expect(view.generate(story)).rejects.toBe(failure);
    expect(generate).toHaveBeenCalledOnce();
    const other = creativeThemeInputView(original, metadata);
    await expect(other.generate(story)).resolves.toMatchObject({ tasks: [{ description: authored.description }] });
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("原生格式纠正保留一次机会，纠正成功 %s", async success => {
    const invalid = { success: false, retryable: false, error: "JSON 解析失败: invalid", content: "{" };
    const generate = vi.fn().mockResolvedValueOnce(invalid).mockResolvedValue(success ? valid : invalid);
    const { view, infer, complete } = generator(generate);
    if (success) await expect(view.generate(story)).resolves.toMatchObject({ tasks: [{ description: authored.description }] });
    else {
      await expect(view.generate(story)).rejects.toThrow(/JSON/);
      expect(complete).not.toHaveBeenCalled();
    }
    expect(infer).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]![1].systemPrompt).toContain("只输出一个合法 JSON 对象");
  });

  it.each(["", story, "时长：秒，平台：通用", '{"identity":{"name":"人员"}}'])("拒绝将合同或空白作为模型创意 %s", async description => {
    const generate = vi.fn().mockResolvedValue({ success: true, content: JSON.stringify({ ...authored, description }) });
    const { view, complete, resolve } = generator(generate);
    await expect(view.generate(story)).rejects.toThrow(/THEME/);
    expect(generate).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("拒绝已经标记为原生降级的结果", () => {
    expect(() => normalizeCreativeThemeContract({ tasks: [{ ...authored, _degraded: "llm_extract_failed" }] }, metadata))
      .toThrow(/THEME/);
  });

  it.each([true, false])("原生生成失败时阻止下一阶段并保留原因，正常时保持原流程 %s", async fails => {
    vi.clearAllMocks();
    const generate = vi.fn().mockResolvedValue(fails ? { success: false, error: rejection, retryable: false } : valid);
    const studio = new VideoStudio({ workDir: tmpdir(), llm: { model: "offline", fastModel: "offline", generate } as unknown as StudioConfig["llm"],
      log: vi.fn(), onApproval: vi.fn() });
    const run = studio.runPreproduction({ projectId: "test", intent: story, metadata });
    if (fails) await expect(run).rejects.toThrow(rejection);
    else await expect(run).resolves.toMatchObject({ success: true });
    expect(generate).toHaveBeenCalledOnce();
    for (const spy of [probe.summary, probe.truth, probe.downstream]) expect(spy).toHaveBeenCalledTimes(fails ? 0 : 1);
  });
});
