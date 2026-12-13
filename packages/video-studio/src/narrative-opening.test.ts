import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { assertNarrativeTitleFree, bindNarrativeOpening, narrativePackageCheck } from "./narrative-opening.js";

const native = createRequire(import.meta.url);
const { Phase1SceneDesign } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/phases/phase-1-scene-design.js");
const { QualityGate } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/utils/quality-gate.js");
const { FieldGuard } = native("../../../vendor/supermickey/hyperreality-system/engines/field-guard.js");
const { CRITICAL_FIELDS } = native("../../../vendor/supermickey/hyperreality-system/engines/field-standardizer.js");
const { PromptDeliveryGuard } = native("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-delivery-guard.js");

function setup() {
  const design = vi.fn(async () => ({ opening: { title: "片头", subtitle: "一", promptTimeline: "片头占用时间轴" } }));
  const phase1 = new Phase1SceneDesign({
    cloneShots: structuredClone,
    agents: { sceneDesign: { process: async (shots: unknown) => ({ shots }) }, openingDesign: { process: design } },
  });
  return { design, productionEngine: { phase1, qualityGate: new QualityGate() }, fieldGuard: new FieldGuard({ strict: true }),
    _shouldUseTitleCard: () => true, _optimizeOpeningTitle: vi.fn(async (_input: unknown) => "原生标题"),
    _generatePromptsReport: (_input: unknown) => "原生报告" };
}

function shot(shotId = "SC01", sceneType = "opening") {
  const fields = Object.fromEntries(["p0", "p1", "p2", "p3"].flatMap(group =>
    CRITICAL_FIELDS[group].map((key: string) => [key, "本镜真实内容"])));
  return { ...fields, shotId, sceneType, duration: 5, action: "铜环旋转", negative: "no text", dialogue: "无台词",
    timeline: "0-5秒铜环转过半周", prompt: "【动作】铜环旋转\n【情绪】克制\n【时间轴】0-5秒铜环转过半周" };
}

describe("narrative opening policy", () => {
  it("isolates concurrent real Phase1 instances and keeps the opening action", async () => {
    const a = setup(), b = setup();
    bindNarrativeOpening(a);
    const run = (system: typeof a) => system.productionEngine.phase1.execute({
      shots: [shot("SC01", "hook")], adaptedBlueprint: {}, result: { stages: {}, llmStats: {} },
    });
    const [first, second] = await Promise.all([run(a), run(b)]);
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(a.design).not.toHaveBeenCalled();
    expect(b.design).toHaveBeenCalledOnce();
    expect(first.shots[0]).toEqual(shot("SC01", "hook"));
    expect(second.shots[0]).toMatchObject({ title: "片头", sceneType: "opening" });
    expect(a._shouldUseTitleCard()).toBe(false);
    expect(b._shouldUseTitleCard()).toBe(true);
    const input = { shots: [shot()], prompts: [shot()] };
    await expect(a._optimizeOpeningTitle(input)).resolves.toBeUndefined();
    await expect(b._optimizeOpeningTitle(input)).resolves.toBe("原生标题");
    expect(a._generatePromptsReport(input.prompts)).toContain(shot().prompt);
    expect(a._generatePromptsReport(input.prompts)).not.toMatch(/待片头优化器生成|面部微表情|30字段/);
  });
  it.each(["S00", "SC00", "SC00-1", "SC01"])("preserves real %s identity at both field guards", id => {
    const system = setup();
    bindNarrativeOpening(system);
    const original = shot(id);
    for (const stage of ["Layer2-Production", "Final-Export"]) {
      const result = system.fieldGuard.normalizeAndValidate([structuredClone(original)], stage);
      expect(result.report).toMatchObject({ passed: true, errors: [], summary: { fixedShots: 0 } });
      expect(result.shots[0]).toMatchObject({ action: original.action, sceneType: "opening", shotId: id,
        timeline: original.timeline, duration: 5, degraded: false });
    }
    expect(() => system.fieldGuard.normalizeAndValidate([{ ...original, scene: "" }])).toThrow("CONTENT_INVALID");
  });
  it.each([{ title_content: "画面标题" }, { fields: { titleAnimation: "滚动" } }, { prompt: "【副标题内容】标题" },
    { enhanced_prompt: "【标题字体设计】黑体" }, { subtitle: "字幕" }, { fields: { 主标题: "标题" } },
    { opening: { title: "标题" } }, { blueprint: { opening: { titleAnimation: "标题动效" } } }, { titleOverlay: { mainTitle: "123" } }])(
    "rejects a title leak without silently deleting it %j", override => {
      const input = [shot(), { ...shot("SC02"), ...override }];
      const snapshot = structuredClone(input);
      expect(() => assertNarrativeTitleFree(input)).toThrow("NARRATIVE_TITLE_CONFLICT");
      expect(input).toEqual(snapshot);
    });
  it("rejects malformed metadata, missing guards and missing prompts", () => {
    expect(() => bindNarrativeOpening({})).toThrow("UNAVAILABLE");
    expect(() => assertNarrativeTitleFree([])).toThrow("INVALID");
    expect(() => assertNarrativeTitleFree([{ fields: [] }])).toThrow("INVALID");
    const a = setup();
    bindNarrativeOpening(a);
    expect(() => a._generatePromptsReport([{}])).toThrow("EMPTY_PROMPT");
  });
  it("keeps caught title conflicts visible to the host", async () => {
    const a = setup(), check = bindNarrativeOpening(a);
    await expect(a._optimizeOpeningTitle({ shots: [{ ...shot(), title: "标题" }], prompts: [shot()] })).rejects.toThrow("TITLE_CONFLICT");
    expect(check).toThrow("TITLE_CONFLICT");
  });

  it("retains S00 content, score, background audio and placeholder requirements in the real quality gate", () => {
    const system = setup(), ordinary = setup();
    bindNarrativeOpening(system);
    const row = { ...shot("S00"), scene: "铜环在平静的水面上方转动", mood: "安静克制",
      camera_movement: "固定镜头缓慢推进", lighting: "日光照耀铜环表面", backgroundSound: "低沉的海浪声",
      prompt: "固定镜头缓慢推进，铜环旋转半周，落入水面。".repeat(4) };
    const gate = system.productionEngine.qualityGate;
    expect(ordinary.productionEngine.qualityGate.run([row]).passed).toBe(false);
    expect(gate.run([row])).toMatchObject({ passed: true, passedCount: 1, failedFields: [],
      checks: [{ shotId: "S00", hasTitleOverlay: null, hasAudioLayer: null }] });
    for (const override of [{ backgroundSound: "" }, { action: "" }, { prompt: row.prompt + "示例角色" }, { prompt: "字".repeat(5000) }]) {
      expect(gate.run([{ ...row, ...override }]).passed).toBe(false);
    }
    expect(gate.run([row], { deliveryStandard: { acceptanceCriteria: { visual: 1, narrative: 1 } } }).passed).toBe(false);
    expect(gate.run([row, { ...row, shotId: "S01", action: "" }])).toMatchObject({ passed: false, passedCount: 1 });
  });
  it("retires only the exact title-card warning while retaining native timing findings", () => {
    const list = Array.from({ length: 3 }, (_, i) => shot("S" + (i + 1), "action"));
    const nativeReport = new PromptDeliveryGuard().verifyPackage(list, { targetDuration: 30 });
    const report = narrativePackageCheck(nativeReport);
    expect(nativeReport.issues.join(",")).toContain("缺片头镜头");
    expect(report.pass).toBe(false);
    expect(report.issues.join(",")).not.toContain("缺片头镜头");
    expect(report.issues.join(",")).toContain("时长相同");
    expect(report.issues.join(",")).toContain("偏差超过");
    expect(narrativePackageCheck({ pass: false, issues: [] }).pass).toBe(false);
  });
});
