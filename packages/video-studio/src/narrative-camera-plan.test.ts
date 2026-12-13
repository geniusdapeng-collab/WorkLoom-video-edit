import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { bindNarrativeFusionCamera, bindNarrativeVisualPrompt, planNarrativeCamera } from "./narrative-camera-plan.js";
import { installVendorPromptRebuildBridge, withVendorDurationProjectionScope } from "./vendor-compat.js";

const native = createRequire(import.meta.url);
const { CoherenceValidator, scaleLevel } = native("../../../vendor/supermickey/systems/camera-coherence/index.js");
const engine = "../../../vendor/supermickey/hyperreality-system/engines/production-engine/";
const { VisualLanguageAgent } = native(engine + "agents/visual-language-agent.js");
const { PromptFusionAgent } = native(engine + "agents/prompt-fusion-agent.js");
const { Phase3PromptFusion } = native(engine + "phases/phase-3-prompt-fusion.js");
const validator = new CoherenceValidator();
const silent = { narrative: true, speechPolicy: "none" } as const;
const metadata = { pipelineRoute: { kind: "narrative" }, brief: { videoModelId: "happywan", character: "none" },
  builtinCharacterSelection: { mode: "none" }, characters: [] };
const contexts = new AsyncLocalStorage<unknown>();
const install = () => installVendorPromptRebuildBridge({ currentMetadata: () => contexts.getStore() });
const original = ["LS", "FS", "ECU", "LS", "MS", "CU", "FS"];

function shots(prefix = "S") {
  const beats = [
    ["opening", "引出悬念", "水面出现涟漪"],
    ["establishing", "建立空间轴线", "蓝艇向右滑行"],
    ["conflict", "局部特写", "链节落入齿槽"],
    ["conflict", "揭示通路", "光束扫过水面，蓝艇贴着礁石滑行"],
    ["emotional_climax", "高潮动作", "跟拍蓝艇转弯"],
    ["resolution", "高潮后的喘息", "涟漪逐渐变缓"],
    ["resolution", "结尾", "水面平静"],
  ];
  return beats.map(([sceneType, sceneFunction, action], i) => ({
    shotId: prefix + (i + 1), sceneType, sceneFunction, action, duration: i === 4 ? 6 : 4, scene: "港湾",
  }));
}

// The native validator reads the incoming shot's transition. Chinese explanations
// and a cut in the preceding shot cannot stand in for a real declared motivation.
function designed() {
  return shots().map((shot, i) => ({ ...shot, camera: { shot_size: original[i], movement: "static" },
    transition: i === 3 ? "硬切，由局部揭示环境" : "顺动作衔接" }));
}

describe("silent narrative camera planning", () => {
  it("reproduces four native critical findings, and the proposed curve has no jumps or triples", () => {
    const fail = validator.validate(designed());
    expect(fail.issueCount.critical).toBe(4);
    expect(fail.issues.filter((issue: { severity: string }) => issue.severity === "critical")
      .map((issue: { shots: string[] }) => issue.shots)).toEqual([["S2", "S3"], ["S3", "S4"], ["S3", "S4"], ["S6", "S7"]]);
    const input = shots();
    const source = structuredClone(input);
    const plan = planNarrativeCamera(input);
    expect(input).toEqual(source);
    const simulated = plan.map(item => ({ shotId: item.shotId, camera: { shot_size: item.suggested } }));
    const check = validator.validate(simulated);
    expect(check.issueCount.critical).toBe(0);
    expect(check.issues.some((issue: { rule: string }) => issue.rule === "R2_scale_monotony")).toBe(false);
    expect(plan.map(item => item.shotId)).toEqual(input.map(item => item.shotId));
    expect(plan.map(item => item.duration)).toEqual([4, 4, 4, 4, 6, 4, 4]);
    expect(plan[0]?.suggested).toBe("LS");
    expect(plan[5]?.preferred).toBe("MCU");
    expect(plan.at(-1)?.suggested).toBe("FS");
    expect(scaleLevel(plan[2]?.suggested)).toBeGreaterThan(scaleLevel(plan[1]?.suggested));
    expect(scaleLevel(plan.at(-1)?.suggested)).toBeLessThan(scaleLevel(plan[4]?.suggested));
  });

  it("follows the source action, duration and function without fixing a number of shots", () => {
    const same = Array.from({ length: 36 }, (_, i) => ({ shotId: "镜" + i, duration: 4, sceneType: "conflict", action: "跟拍" }));
    const plan = planNarrativeCamera(same);
    expect(plan).toHaveLength(36);
    for (let i = 2; i < plan.length; i++) expect(new Set(plan.slice(i - 2, i + 1).map(item => item.suggested)).size).toBeGreaterThan(1);
    const alternate = same.map((s, i) => i === 4 ? { ...s, duration: 10 } : i === 7 ? { ...s, sceneFunction: "局部纹理" } : s);
    const changed = planNarrativeCamera(alternate);
    expect(changed[4]?.preferred).toBe("FS");
    expect(changed[7]?.preferred).toBe("CU");
    expect(changed.map(item => item.suggested)).not.toEqual(plan.map(item => item.suggested));
    expect(planNarrativeCamera([same[0]!])).toHaveLength(1);
    expect(() => planNarrativeCamera([])).toThrow("NARRATIVE_CAMERA_ID_INVALID");
    expect(() => planNarrativeCamera([same[1]!, same[1]!])).toThrow("NARRATIVE_CAMERA_ID_INVALID");
    expect(() => planNarrativeCamera([{ shotId: "S1", duration: NaN }])).toThrow("NARRATIVE_CAMERA_DURATION_INVALID");
  });

  it("keeps the full plan across actual 3+3+1 batches, preserves model disagreements and isolates concurrent calls on one receiver", async () => {
    const process = VisualLanguageAgent.prototype.process;
    const releaseA = install(), releaseB = install();
    const calls: string[] = [];
    const agent = new VisualLanguageAgent();
    agent._sleep = () => Promise.resolve();
    agent._callLLM = async (prompt: string) => {
      calls.push(prompt);
      const batch = Array.from(prompt.matchAll(/^镜头 (\w+):/gmu), m => ({ shotId: m[1], camera: { shot_size: "ECU" } }));
      return { result: { shots: batch }, degraded: false };
    };
    const a = shots("AAA"), b = shots("BBB");
    const source = structuredClone(a);
    try {
      releaseA();
      expect(VisualLanguageAgent.prototype.process).not.toBe(process);
      const run = (input: ReturnType<typeof shots>) => contexts.run(metadata,
        () => withVendorDurationProjectionScope(silent, () => agent.process(input, {})));
      const [first, second] = await Promise.all([run(a), run(b)]);
      expect(calls).toHaveLength(6);
      for (const prefix of ["AAA", "BBB"]) {
        const prompts = calls.filter(prompt => prompt.includes(prefix));
        expect(prompts).toHaveLength(3);
        for (const prompt of prompts) {
          expect(prompt).toContain("【本片景别规划】");
          expect(prompt).toContain("链节落入齿槽");
          expect(prompt).toContain(prefix + "1");
          expect(prompt).toContain(prefix + "7");
          expect(prompt).not.toContain(prefix === "AAA" ? "BBB" : "AAA");
        }
        expect(prompts[2]).toContain('只为本批镜号输出 JSON ["' + prefix + '7"]');
      }
      expect(first.shots[0].camera.shot_size).toBe("ECU");
      expect(second.shots[6].camera.shot_size).toBe("ECU");
      expect(agent._allShots).toBeUndefined();
      expect(a).toEqual(source);
    } finally { releaseA(); releaseB(); }
    expect(VisualLanguageAgent.prototype.process).toBe(process);
  });

  it("does not activate from a spoofed blueprint, missing scope, cast, other model, other route or a spoken production", async () => {
    const release = install();
    const prompts: string[] = [];
    const agent = new VisualLanguageAgent();
    agent._callLLM = async (prompt: string) => { prompts.push(prompt); return { result: { shots: [] }, degraded: false }; };
    const run = () => agent.process(shots().slice(0, 2), { metadata });
    try {
      await contexts.run(metadata, run);
      for (const value of [undefined, { ...metadata, characters: [{}] }, { ...metadata, pipelineRoute: { kind: "marketing" } },
        { ...metadata, brief: { ...metadata.brief, videoModelId: "other" } }]) {
        await contexts.run(value, () => withVendorDurationProjectionScope(silent, run));
      }
      await contexts.run(metadata, () => withVendorDurationProjectionScope({ narrative: true }, run));
      expect(prompts).toHaveLength(6);
      expect(prompts.every(prompt => !prompt.includes("【本片景别规划】"))).toBe(true);
    } finally { release(); }
  });

  it("gives serial fusion the actual neighbors only, retains unresolved jumps and never writes a justification", () => {
    const input = designed();
    const before = structuredClone(input);
    const receiver = { _buildBatchPrompt: (_shots: unknown[]) => "原始提示" };
    bindNarrativeFusionCamera(receiver, input);
    const prompt = receiver._buildBatchPrompt([input[3]]);
    expect(prompt).toContain("上一镜");
    expect(prompt).toContain("ECU 大特写");
    expect(prompt).toContain("LS 远景");
    expect(prompt).toContain("MS 中景");
    expect(prompt).not.toContain("S2");
    expect(prompt).not.toContain("S6");
    expect(prompt).toContain("入镜差5级");
    expect(prompt).toContain("依据不足时不得添加标记");
    expect(prompt).not.toMatch(/motivation: \w+/u);
    expect(receiver._buildBatchPrompt([input[0]])).toContain("首镜没有前镜");
    expect(receiver._buildBatchPrompt([input[4]])).toContain("入镜差两级");
    expect(receiver._buildBatchPrompt([input[6]])).toContain("入镜差3级");
    expect(() => receiver._buildBatchPrompt([{ shotId: "other" }])).toThrow("NARRATIVE_CAMERA_ID_INVALID");
    expect(input).toEqual(before);
    expect(validator.validate(input).issueCount.critical).toBe(4);
  });

  it("never substitutes planned scales when the actual model did not supply one", () => {
    const receiver = { _buildBatchPrompt: (_shots: unknown[]) => "原始提示" };
    bindNarrativeFusionCamera(receiver, shots());
    expect(receiver._buildBatchPrompt([shots()[3]])).toContain("不猜测级差或补写跳切动机");
    expect(() => bindNarrativeVisualPrompt({}, shots())).toThrow("NARRATIVE_CAMERA_PROMPT_INVALID");
    expect(() => bindNarrativeFusionCamera({}, shots())).toThrow("NARRATIVE_CAMERA_PROMPT_INVALID");
  });

  it("connects the real scoped Phase 3 and native batch builder without changing the agent or its returned camera", async () => {
    const agent = new PromptFusionAgent({ semanticRefinement: false });
    const builder = agent._buildBatchPrompt;
    const prompts: string[] = [];
    const release = install();
    agent._callLLM = async () => ({ result: { picks: [] }, degraded: false });
    agent.process = async function (rows: Record<string, unknown>[]) {
      for (const shot of rows) prompts.push(this._buildBatchPrompt([shot], "16:9", [], {}));
      return { shots: rows.map(shot => ({ ...shot, prompt: "港湾水面，光束扫过。" })), degraded: false, stats: { failed: 0 } };
    };
    const phase = new Phase3PromptFusion({
      agents: { promptFusion: agent }, logFn: vi.fn(), budgetRemaining: () => 120000, canAfford: () => true,
      cloneShots: structuredClone, mergeShots: (_base: unknown[], updated: unknown[]) => updated, saveCheckpoint: vi.fn(),
    });
    phase._checkDialogueTiming = async (rows: unknown[]) => rows;
    const input = designed();
    try {
      const out = await contexts.run(metadata, () => withVendorDurationProjectionScope(silent, () => phase.execute({
        shots: input, result: { stages: {}, llmStats: {} }, adaptedBlueprint: { title: "港湾" },
      })));
      expect(prompts).toHaveLength(7);
      expect(prompts[3]).toContain("【本镜实际摄影衔接】");
      expect(prompts[3]).toContain("入镜差5级");
      expect(prompts[3]).toContain('dialogue 固定为"无台词"');
      expect(out.shots[3].camera).toEqual(input[3]!.camera);
      expect(agent._buildBatchPrompt).toBe(builder);
    } finally { release(); }
  });
});
