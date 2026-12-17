import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
interface NativeFusion {
  process(shots: Row[], blueprint: Row, options?: Row): Promise<{ shots: Row[]; degraded: boolean; stats: Row }>;
  _callLLM: (...args: unknown[]) => Promise<Row>;
  _fuseSingleShotWithDeadline: (shot: Row) => Promise<Row>;
  _loadSubCheckpoint: () => { results: Row[] };
  _clearSubCheckpoint: () => void;
  _renderDialogueBlocks(blocks: Row[], duration: number): string;
  _truncateStandardPrompt(text: string): string;
  _contentRefiner: { refinePrompt(text: string): string };
}

const native = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../../../vendor/supermickey/hyperreality-system/engines/", import.meta.url));
const { PromptFusionAgent } = native(root + "production-engine/agents/prompt-fusion-agent.js") as {
  PromptFusionAgent: new(options: Row) => NativeFusion;
};

function agent(options: Row = {}): NativeFusion {
  const instance = new PromptFusionAgent({ semanticRefinement: false, ...options });
  instance._callLLM = vi.fn().mockRejectedValue(new Error("unexpected model call"));
  return instance;
}

afterEach(() => { vi.restoreAllMocks(); });

describe("native fusion delivery diagnostics", () => {
  it("counts a real empty response without an exception and reports only the required field names", async () => {
    const instance = agent();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    instance._callLLM = vi.fn().mockResolvedValue({
      result: { shots: [{ shotId: "opening", fields: { scene: "", lighting: "   " } }] },
    });
    const result = await instance.process([{ shotId: "opening", sceneType: "opening" }], {});
    expect(instance._callLLM).toHaveBeenCalledTimes(1);
    expect(result.degraded).toBe(true);
    expect(result.stats).toEqual({ total: 1, failed: 1, degraded: 1, exceptions: 0, success: 0 });
    expect(result.shots[0]?.missingFields).toContain("lighting");
    expect(result.shots[0]?.degradedFields).toEqual(result.shots[0]?.missingFields);
    expect(result.shots[0]?.degradedFields).not.toContain("portraits");
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/shot=1 degradedFields=.*lighting.* missingFields=.*lighting/u));
  });

  it("distinguishes targeted repair from rule-filled fields on a real primary response", async () => {
    const instance = agent();
    instance._callLLM = vi.fn()
      .mockResolvedValueOnce({ result: { shots: [{ shotId: "S1", fields: { scene: "短" } }] } })
      .mockResolvedValueOnce({ result: { fields: { scene: "风吹树梢。".repeat(30) } } })
      .mockResolvedValue({ result: { fields: {} } });
    const result = await instance.process([{ shotId: "S1", sceneType: "opening" }], {});
    expect(result.stats).toMatchObject({ degraded: 1, exceptions: 0 });
    expect(result.shots[0]?.missingFields).toContain("scene");
    expect(result.shots[0]?.degradedFields).not.toContain("scene");
    expect(result.shots[0]?.degradedFields).toContain("lighting");
  });

  it("deduplicates caught exceptions and degradation, and keeps a semantic pass fallback distinct", async () => {
    const instance = agent({ maxDegradeBudgetPerShot: 10000 });
    instance._fuseSingleShotWithDeadline = vi.fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ degraded: false, degraded_fields: { action: true } })
      .mockResolvedValueOnce({ degraded: true })
      .mockResolvedValueOnce({ degraded: false, degradedFields: [], semanticRefinement: { fallbackReason: "guard" } });
    const result = await instance.process(["S1", "S2", "S3", "S4"].map(shotId => ({ shotId })), {});
    expect(result.stats).toEqual({ total: 4, failed: 3, success: 1, degraded: 3, exceptions: 1 });
    expect(result.degraded).toBe(true);
  });

  it("also checks restored shots and never echoes unknown field names", async () => {
    const instance = agent();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    instance._loadSubCheckpoint = () => ({ results: [{ degraded: false, _degradedFields: ["scene", "private-text"] }] });
    instance._clearSubCheckpoint = vi.fn();
    const result = await instance.process([{ shotId: "opening" }], {}, { checkpointManager: {}, blueprintHash: "offline" });
    expect(result.stats).toEqual({ total: 1, failed: 1, degraded: 1, exceptions: 0, success: 0 });
    expect(instance._callLLM).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("degradedFields=scene"));
    expect(warning.mock.calls.flat().join(" ")).not.toContain("private-text");
  });

  it.each([["一句完整台词。"], ["第一句。", "最后一句。"], ["Look here.", "We are home."]])(
    "keeps protected quoted dialogue through truncation and repeated refinement (%s)", (...lines) => {
      const instance = agent({ maxPromptLength: 380 });
      const dialogue = instance._renderDialogueBlocks(lines.map(line => ({ line })), 4);
      const prompt = ["【语言约束】中文", "【场景】" + "晨光微暖".repeat(120), dialogue, "【动作】" + "走到窗边".repeat(100)].join(" | ");
      const shortened = instance._truncateStandardPrompt(prompt);
      expect(shortened.length).toBeLessThan(prompt.length);
      expect(shortened).not.toMatch(/\|\s*\|/u);
      const refined = instance._contentRefiner.refinePrompt(shortened);
      for (const line of lines) expect(refined).toContain('"' + line + '"');
    });
});
