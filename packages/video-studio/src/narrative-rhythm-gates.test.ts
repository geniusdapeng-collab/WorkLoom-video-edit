import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { VideoStudio, type StudioConfig } from "./studio.js";

// Keep Studio's real G6/G7 wrappers and delivery guard. No model, media or
// archive work is needed to exercise the approval boundary.
vi.mock("./vendor-requirement-entry.js", () => {
  class OfflineSystem {
    requirementDiscoveryEngine = { agents: { scene: {}, risk: {} } };
    creativeThemeGenerator = { generate: vi.fn() };
    prdGenerator = { generate: vi.fn() };
    _generatePromptsReport = () => "提示词清单";
    _generatePreproductionReport = () => "预生产报告";
    _confirmPrompts = vi.fn();
    _confirmPreproductionResult = vi.fn();

    async create(stage: string) {
      const durations = stage === "G6" ? [6, 6, 6, 6, 6] : [5, 7, 8, 6, 4];
      const prompts = durations.map((duration, i) => ({ shotId: "S" + i, duration, fields: { dialogue: i === 1 && stage !== "mute6" ? "我回来了。" : "无台词。" } }));
      await this._confirmPrompts(prompts);
      if (stage === "mute7") prompts[1]!.fields.dialogue = "无台词。";
      if (stage === "G7") prompts.forEach(shot => { shot.duration = 6; });
      await this._confirmPreproductionResult({ prompts, shots: structuredClone(prompts) }, null, null, null);
      return { success: true, stages: { productionEngine: { shots: prompts } } };
    }
  }
  return { acquireVendorRequirementEntry: () => ({
    exports: { HyperrealitySystem: OfflineSystem }, identity: { entryPath: "/offline/index.js" }, release: vi.fn(),
  }) };
});
vi.mock("./requirement-contract-bridge.js", () => ({
  currentRequirementMetadata: vi.fn(),
  assertRequirementContractBridge: vi.fn(),
  installVendorRequirementContractBridge: () => vi.fn(),
  withRequirementContractScope: (_metadata: unknown, run: () => unknown) => run(),
}));

function run(stage: string, observed: string[]) {
  const studio = new VideoStudio({
    llm: { model: "offline", fastModel: "offline" } as StudioConfig["llm"],
    workDir: tmpdir(), onApproval: async ({ gate, structuredArtifact }) => {
      expect(Array.isArray(structuredArtifact)).toBe(true);
      observed.push(gate);
      return { approved: true };
    }, log: vi.fn(),
  });
  const brief = { videoModelId: "happywan", aspectRatio: "16:9", duration: 30,
    productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none",
      nativeAudio: true, openWithCover: false, titleCard: true, durationToleranceFrames: 1 } };
  return studio.runPreproduction({ projectId: stage, intent: stage, metadata: { brief } });
}

describe("HappyWan 叙事进入正式审批之前的时长检查", () => {
  it("正常的逐镜数组依次进入 G6、G7", async () => {
    const observed: string[] = [];
    await expect(run("normal", observed)).resolves.toMatchObject({ success: true });
    expect(observed).toEqual(["G6_PROMPT", "G7_FINAL"]);
  });
  it.each(["mute6", "mute7"])("台词在 %s 消失时在送审前阻断", async stage => {
    const observed: string[] = [];
    await expect(run(stage, observed)).rejects.toThrow(/SPEECH_REQUIRED/);
    expect(observed).toEqual(stage === "mute6" ? [] : ["G6_PROMPT"]);
  });
  it.each(["G6", "G7"])("拒绝 %s 时出现的等长镜头，审批方不会收到无效包", async stage => {
    const observed: string[] = [];
    await expect(run(stage, observed)).rejects.toThrow(/DURATION_PACKAGE_UNIFORM/);
    expect(observed).toEqual(stage === "G6" ? [] : ["G6_PROMPT"]);
  });
});
