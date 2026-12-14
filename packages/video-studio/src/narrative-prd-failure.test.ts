import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { VideoStudio, type StudioConfig } from "./studio.js";

const test = vi.hoisted(() => ({
  failure: new Error("agent3 parse error"),
  downstream: vi.fn(),
  fallback: vi.fn(),
}));

// Reproduce the two vendor catches, without loading providers or making requests.
vi.mock("./vendor-requirement-entry.js", () => {
  class System {
    requirementDiscoveryEngine = { agents: { scene: {}, risk: {} } };
    creativeThemeGenerator = { generate: vi.fn() };
    prdGenerator = {
      generate: async (stage: string) => {
        if (stage === "generate") throw test.failure;
        return { stage };
      },
      generateMarkdown: ({ stage }: { stage: string }) => {
        if (stage === "markdown") throw test.failure;
        return stage;
      },
    };
    async _confirmPRD(stage: string) {
      if (stage === "approval") throw test.failure;
      return stage !== "reject";
    }
    _generateMinimalPRD() { test.fallback(); }
    async create(stage: string) {
      try {
        try {
          if (stage === "unknown") throw new Error("outside generator");
          const result = await this.prdGenerator.generate(stage);
          if (!await this._confirmPRD(this.prdGenerator.generateMarkdown(result))) return { success: false };
          if (stage === "regenerate") await this.prdGenerator.generate("generate");
        } catch {
          this._generateMinimalPRD();
        }
        test.downstream(stage);
        return { success: true };
      } catch (error) {
        return { success: false, error };
      }
    }
  }
  return { acquireVendorRequirementEntry: () => ({
    exports: { HyperrealitySystem: System }, identity: { entryPath: "/offline/index.js" }, release: vi.fn(),
  }) };
});
vi.mock("./requirement-contract-bridge.js", () => ({
  currentRequirementMetadata: vi.fn(),
  assertRequirementContractBridge: vi.fn(),
  installVendorRequirementContractBridge: () => vi.fn(),
  withRequirementContractScope: (_metadata: unknown, run: () => unknown) => run(),
}));
vi.mock("./vendor-compat.js", async importOriginal => ({
  ...await importOriginal<typeof import("./vendor-compat.js")>(),
  applyDurationPolicyToManager: vi.fn(),
  installSharedBridge: () => vi.fn(),
  installVendorPromptRebuildBridge: () => vi.fn(),
}));

function run(intent: string, happy = true) {
  const studio = new VideoStudio({
    llm: { model: "offline", fastModel: "offline" } as StudioConfig["llm"],
    workDir: tmpdir(), onApproval: vi.fn(), log: vi.fn(),
  });
  const brief = { videoModelId: "happywan", aspectRatio: "16:9", duration: 30,
    productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none",
      nativeAudio: true, openWithCover: false, titleCard: true, durationToleranceFrames: 1 } };
  return studio.runPreproduction({ projectId: intent, intent, metadata: happy ? { brief } : {} });
}

describe("HappyWan narrative G4", () => {
  it.each(["generate", "regenerate", "markdown", "approval"])("retains %s failure and stops before script", async stage => {
    vi.clearAllMocks();
    await expect(run(stage)).rejects.toBe(test.failure);
    expect(test.fallback).not.toHaveBeenCalled();
    expect(test.downstream).not.toHaveBeenCalled();
  });
  it("blocks unknown errors and leaves other instances and normal verdicts alone", async () => {
    vi.clearAllMocks();
    await Promise.all([
      expect(run("unknown")).rejects.toThrow("NARRATIVE_PRD_FALLBACK"),
      expect(run("generate", false)).resolves.toMatchObject({ success: true }),
      expect(run("approve")).resolves.toMatchObject({ success: true }),
      expect(run("reject")).resolves.toMatchObject({ success: false }),
    ]);
    expect(test.fallback).toHaveBeenCalledOnce();
    expect(test.downstream.mock.calls.flat().sort()).toEqual(["approve", "generate"]);
  });
});
