import { NarrativeTiming } from "./narrative-timing.js";
import { createRequire } from "node:module";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  installSharedBridge,
  installVendorDurationProjectionBridge,
  listSharedBridges,
  withVendorDurationProjectionScope,
  logVendorCompatibility,
  type DurationProjectionEvent,
} from "./vendor-compat.js";

/**
 * T-2026-0925-0001：时长投影桥的**真行为**回归。
 * 断言的是"vendor 侧任何路径都不可能再产出越界/失衡/说不完的时长"，
 * 而不是"某一行代码被改过"。
 */
const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "../../..");
const vendorRequire = createRequire(resolvePath(repoRoot, "package.json"));

/**
 * vendor `systems/*.js` 是 CJS 但所在目录无 package.json，在纯 ESM 加载器（vitest）下会失败；
 * 因此逐个容错加载：加载不到的用例跳过，并由 `scripts/tools/duration-projection-e2e.mts`
 *（tsx 运行时，与生产一致）覆盖。
 */
function tryLoadVendor<T>(path: string): T | null {
  try {
    return vendorRequire(resolvePath(repoRoot, path)) as T;
  } catch {
    return null;
  }
}

const ScriptGeneratorMod = tryLoadVendor<{ ScriptGenerator: { prototype: Record<string, unknown> } }>(
  "vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js"
);
const ProductionEngineMod = tryLoadVendor<{ ProductionEngine: { prototype: Record<string, unknown> } }>(
  "vendor/supermickey/hyperreality-system/engines/production-engine/production-engine.js"
);
const DcmMod = tryLoadVendor<{ DurationConstraintManager: new (o?: Record<string, unknown>) => Record<string, unknown> }>(
  "vendor/supermickey/hyperreality-system/engines/duration-constraint/duration-constraint-manager.js"
);
const DtcMod = tryLoadVendor<{ DialogueTimingCalculator: new (o?: Record<string, unknown>) => Record<string, unknown> }>(
  "vendor/supermickey/hyperreality-system/utils/dialogue-timing-calculator.js"
);

const ScriptGenerator = ScriptGeneratorMod?.ScriptGenerator;
const ProductionEngine = ProductionEngineMod?.ProductionEngine;
const DurationConstraintManager = DcmMod?.DurationConstraintManager;
const DialogueTimingCalculator = DtcMod?.DialogueTimingCalculator;

const LINE_48 =
  "第七天清晨他在会议室里突然失手打翻了咖啡，手抖得连杯子都握不住，那一刻他才意识到身体真的在报警。";

function scene(id: string, duration: number, text?: string, extra: Record<string, unknown> = {}) {
  return {
    scene_id: id,
    scene_type: "conflict",
    timing: { start: 0, duration, end: duration },
    duration,
    dialogue: text ? { has_dialogue: true, lines: [{ text }], blocks: [{ line: text }] } : undefined,
    ...extra,
  };
}

let uninstall: (() => void) | null = null;
afterEach(() => {
  uninstall?.();
  uninstall = null;
});

describe("时长投影桥：vendor 侧不再产出越界/失衡时长", () => {
  it.skipIf(!ScriptGenerator)("剧本总量对齐：60s 巨镜被压回模型上限，且总时长守恒", () => {
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({ log: () => undefined, onEvent: (e) => events.push(e), maxShotSeconds: 30, minShotSeconds: 4 });
    const parsed = {
      structure: { scenes: [scene("SC01", 3), scene("SC02", 60, LINE_48), scene("SC03", 3)] },
      meta: {},
    };
    (ScriptGenerator!.prototype._enforceTargetDuration as (p: unknown, t: unknown) => void).call({}, parsed, 60);
    const durations = parsed.structure.scenes.map((s) => Number(s.timing.duration));
    expect(durations.reduce((a, b) => a + b, 0)).toBe(60);
    expect(Math.max(...durations)).toBeLessThanOrEqual(30);
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(4);
    // 台词硬下限必须被尊重（48 字长台词镜头不可能只给 3s）
    const longShot = parsed.structure.scenes.find((s) => s.scene_id === "SC02")!;
    expect(Number(longShot.timing.duration)).toBeGreaterThanOrEqual(18);
    expect(events.some((e) => e.kind === "projected" && e.source === "script-generator")).toBe(true);
  });

  it.skipIf(!ProductionEngine)("制作引擎归一：不再把差额全塞给最后一镜（100s → 60s 无 31s 越界镜）", () => {
    uninstall = installVendorDurationProjectionBridge({ log: () => undefined });
    const shots = [
      { shotId: "S1", duration: 6, timing: { start: 0, duration: 6, end: 6 } },
      { shotId: "S2", duration: 12, timing: { start: 6, duration: 12, end: 18 } },
      { shotId: "S3", duration: 12, timing: { start: 18, duration: 12, end: 30 } },
      { shotId: "S4", duration: 52, timing: { start: 30, duration: 52, end: 82 }, dialogue: { lines: [{ text: LINE_48 }] } },
      { shotId: "S5", duration: 12, timing: { start: 82, duration: 12, end: 94 } },
      { shotId: "S6", duration: 6, timing: { start: 94, duration: 6, end: 100 } },
    ];
    const out = (ProductionEngine!.prototype._normalizeDurations as (s: unknown, t: unknown) => Array<{ shotId: string; duration: number; timing: { duration: number } }>).call(
      {},
      shots,
      60
    );
    const total = out.reduce((sum, shot) => sum + Number(shot.duration), 0);
    expect(total).toBe(60);
    for (const shot of out) {
      expect(shot.duration).toBeLessThanOrEqual(30);
      expect(shot.duration).toBeGreaterThanOrEqual(4);
      // duration 与 timing.duration 不再分叉
      expect(shot.duration).toBe(shot.timing.duration);
    }
  });

  it.skipIf(!DurationConstraintManager)("运行期约束：权重表重分配停用（不再抹平台词适配），总时长守恒", () => {
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({ log: () => undefined, onEvent: (e) => events.push(e) });
    const manager = new DurationConstraintManager!({ maxSingleShot: 30, minSingleShot: 4 });
    const scenes = [
      scene("SC01", 6),
      scene("SC02", 12),
      scene("SC03", 12),
      scene("SC04", 26, LINE_48, { scene_type: "emotional_climax" }),
      scene("SC05", 12),
      scene("SC06", 6),
    ];
    (manager.constrain as (s: unknown, o?: unknown) => unknown).call(manager, scenes, { targetDuration: 60, rhythmType: "standard" });
    const total = scenes.reduce((sum, s) => sum + Number(s.timing.duration), 0);
    expect(total).toBe(60);
    const long = scenes.find((s) => s.scene_id === "SC04")!;
    expect(Number(long.timing.duration)).toBeGreaterThanOrEqual(18);
    expect(events.some((e) => e.source === "dcm.constrain")).toBe(true);
  });

  it("does not report a valid execution when one shot's voice cannot fit its model limit", () => {
    if (!DurationConstraintManager) throw new Error("Actual vendor DurationConstraintManager is required");
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({ onEvent: (event) => events.push(event), minShotSeconds: 4, maxShotSeconds: 30 });
    const manager = new DurationConstraintManager({ maxSingleShot: 30, minSingleShot: 4 });
    const shots = [scene("long", 30, "字".repeat(120)), scene("silent", 30)];
    const before = structuredClone(shots);
    expect(() => (manager.constrain as (shots: unknown, options: unknown) => unknown).call(manager, shots, { targetDuration: 60 }))
      .toThrow("DURATION_PROJECTION_INFEASIBLE");
    expect(events.at(-1)).toMatchObject({ kind: "infeasible", source: "dcm.constrain" });
    expect(shots).toEqual(before);
  });

  it.skipIf(!DialogueTimingCalculator)("台词引擎情绪归一：复合 mood 串与副词都能改变语速", () => {
    uninstall = installVendorDurationProjectionBridge({ log: () => undefined });
    const calc = new DialogueTimingCalculator!({ autoAdjust: false }) as Record<string, unknown>;
    const getRate = (emotion?: string): number =>
      (calc._getSpeechRate as (this: unknown, e?: string) => number).call(calc, emotion);
    expect(getRate("tense, serious, intense, dramatic")).toBe(4.5);
    expect(getRate("gently")).toBe(2.5);
    expect(getRate("confidently")).toBe(4.5);
    expect(getRate("正常/未收录词")).toBe(3.5);
  });

  it.skipIf(!DialogueTimingCalculator)("缩短台词目标自洽：缩短后的可见字数满足占比 ≤80% 规则", () => {
    uninstall = installVendorDurationProjectionBridge({ log: () => undefined });
    const calc = new DialogueTimingCalculator!({ autoAdjust: true, adjustStrategy: "smart" }) as Record<string, unknown>;
    const shot = {
      shot_id: "S1",
      duration: 12,
      dialogue: { lines: [{ text: LINE_48 }], blocks: [{ line: LINE_48 }] },
    };
    const fix = (calc._generateFix as (s: unknown, t: string) => { type: string; suggestedText: string; targetChars: number } | null).call(
      calc,
      shot,
      "overflow"
    );
    expect(fix?.type).toBe("shorten_dialogue");
    const visible = String(fix!.suggestedText).replace(/[，。！？；：、…—""''（）,.!?;:'"()\-—…\s]/g, "").length;
    // 12s × 0.8 × 3.5 = 33.6 → 缩短后可见字数必须 ≤ 33
    expect(visible).toBeLessThanOrEqual(33);
    // 且不得留下残句（不能以逗号/顿号收尾）
    expect(/[，、；：,;:]$/.test(fix!.suggestedText)).toBe(false);
  });
});

describe("共享桥引用计数（并发 run 不互相拆桥）", () => {
  it("两个持有者：先释放一个，补丁仍在；全部释放后才还原", () => {
    let installed = 0;
    let restored = 0;
    const a = installSharedBridge("test-bridge", () => {
      installed += 1;
      return () => {
        restored += 1;
      };
    });
    const b = installSharedBridge("test-bridge", () => {
      installed += 1;
      return () => {
        restored += 1;
      };
    });
    expect(installed).toBe(1);
    expect(listSharedBridges().find((entry) => entry.key === "test-bridge")?.refs).toBe(2);
    a();
    expect(restored).toBe(0);
    b();
    expect(restored).toBe(1);
    expect(listSharedBridges().some((entry) => entry.key === "test-bridge")).toBe(false);
  });

  it.each(["A", "B"])("isolates overlapping run policies/events when %s completes first", async (first) => {
    if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
    const original = ProductionEngine.prototype._normalizeDurations;
    const events = { A: [] as DurationProjectionEvent[], B: [] as DurationProjectionEvent[] };
    const logs = { A: [] as string[], B: [] as string[] };
    const releases: Record<string, () => void> = {};
    const ready: Record<string, Promise<void>> = {};
    const fallback: DurationProjectionEvent[] = [];
    const start = (id: "A" | "B", min: number, max: number) => {
      let enter!: () => void, proceed!: () => void;
      ready[id] = new Promise<void>((resolve) => { enter = resolve; });
      const gate = new Promise<void>((resolve) => { proceed = resolve; });
      releases[id] = proceed;
      return withVendorDurationProjectionScope({ minShotSeconds: min, maxShotSeconds: max,
        onEvent: (event) => events[id].push(event), log: (line) => logs[id].push(line) }, async () => {
        const release = installSharedBridge("test-scoped-duration", () => installVendorDurationProjectionBridge({ onEvent: (event) => fallback.push(event) }));
        try {
          enter(); await gate;
          const shots = [{ shotId: `${id}-1`, duration: 22 }, { shotId: `${id}-2`, duration: 2 }];
          (ProductionEngine.prototype._normalizeDurations as (shots: unknown, target: number) => unknown).call({}, shots, 24);
          logVendorCompatibility(`project-${id}-only`);
          return shots;
        } finally { release(); }
      });
    };
    const a = start("A", 4, 20), b = start("B", 10, 14);
    try {
      await Promise.all([ready.A, ready.B]);
      expect(listSharedBridges().find((entry) => entry.key === "test-scoped-duration")?.refs).toBe(2);
      releases[first]!();
      const firstResult = await (first === "A" ? a : b);
      expect(firstResult.map((shot) => shot.duration)).toEqual(first === "A" ? [20, 4] : [14, 10]);
      expect(ProductionEngine.prototype._normalizeDurations).not.toBe(original);
      const second = first === "A" ? "B" : "A";
      releases[second]!();
      const secondResult = await (second === "A" ? a : b);
      expect(secondResult.map((shot) => shot.duration)).toEqual(second === "A" ? [20, 4] : [14, 10]);
      expect(ProductionEngine.prototype._normalizeDurations).toBe(original);
      for (const id of ["A", "B"] as const) {
        expect(events[id]).toHaveLength(1);
        expect(events[id][0]!.shots.every((shot) => shot.shotId.startsWith(`${id}-`))).toBe(true);
        expect(logs[id]).toContain(`project-${id}-only`);
        expect(logs[id]).not.toContain(`project-${id === "A" ? "B" : "A"}-only`);
      }
      expect(fallback).toEqual([]);
    } finally {
      releases.A?.(); releases.B?.();
      await Promise.allSettled([a, b]);
    }
  });

  it("cleans a failed scope without reusing its callback for subsequent or detached work", async () => {
    if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
    const original = ProductionEngine.prototype._normalizeDurations;
    const failedEvents: DurationProjectionEvent[] = [], nextEvents: DurationProjectionEvent[] = [];
    let late!: () => Promise<unknown>;
    const normalize = () => (ProductionEngine.prototype._normalizeDurations as (shots: unknown, target: number) => unknown)
      .call({}, [{ shotId: "late-1", duration: 6 }, { shotId: "late-2", duration: 6 }], 12);
    await expect(withVendorDurationProjectionScope({ onEvent: (event) => failedEvents.push(event) }, async () => {
      const release = installSharedBridge("test-scoped-error", () => installVendorDurationProjectionBridge());
      try {
        let resume!: () => void;
        const gate = new Promise<void>((resolve) => { resume = resolve; });
        const detached = gate.then(normalize);
        late = () => { resume(); return detached; };
        throw new Error("synthetic run failure");
      } finally { release(); }
    })).rejects.toThrow("synthetic run failure");
    expect(ProductionEngine.prototype._normalizeDurations).toBe(original);
    const release = installSharedBridge("test-scoped-error", () => installVendorDurationProjectionBridge());
    try {
      await expect(late()).rejects.toThrow("DURATION_PROJECTION_SCOPE_CLOSED");
      await withVendorDurationProjectionScope({ onEvent: (event) => nextEvents.push(event) }, normalize);
      expect(failedEvents).toEqual([]); expect(nextEvents).toHaveLength(1);
    } finally { release(); }
    expect(ProductionEngine.prototype._normalizeDurations).toBe(original);
  });
});

describe("原生编剧与时长来源", () => {
  it("keeps nested script timing and intervals and never calls the legacy allocation for an impossible model target", () => {
    if (!ScriptGenerator) throw new Error("Actual vendor ScriptGenerator is required");
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({ onEvent: event => events.push(event), minShotSeconds: 2, maxShotSeconds: 45 });
    const align = ScriptGenerator.prototype._enforceTargetDuration as (script: unknown, target: number) => void;
    const scenes = [{ scene_id: "A", duration: 10, timing: { start: 0, duration: 2, end: 2 } },
      { scene_id: "B", timing: { start: 2, end: 11 } }];
    align({ structure: { scenes } }, 11);
    expect(events.at(-1)?.shots).toMatchObject([
      { planSeconds: 2, planSource: "timing.duration", seconds: 2 },
      { planSeconds: 9, planSource: "timing.interval", seconds: 9 },
    ]);
    const before = structuredClone(scenes);
    expect(() => align({ structure: { scenes } }, 3)).toThrow("DURATION_PROJECTION_INFEASIBLE");
    expect(() => align({ structure: { scenes } }, 91)).toThrow("DURATION_PROJECTION_INFEASIBLE");
    expect(scenes).toEqual(before);
  });

  it("does not count serialization labels as speech when verified by full production blocks", () => {
    if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({ onEvent: event => events.push(event),
      narrativeTiming: new NarrativeTiming(() => undefined), minShotSeconds: 2, maxShotSeconds: 45 });
    const normalize = ProductionEngine.prototype._normalizeDurations as (shots: unknown, target: number) => unknown;
    const shots = [{ shotId: "A", duration: 3, dialogue: "船长|独白|平静|返航。|LIP_SYNC:YES", dialogueBlocks: [{ speaker: "船长", line: "返航。" }] },
      { shotId: "B", duration: 9 }];
    normalize(shots, 12);
    expect(events.at(-1)?.shots[0]).toMatchObject({ seconds: 3, voiceFloorSeconds: 2 });
    shots[0]!.dialogue += "另一句实际台词";
    normalize(shots, 12);
    expect(events.at(-1)?.shots[0]!.voiceFloorSeconds).toBeGreaterThan(3);
  });

  it("uses the verified dialogue section when fusion prose repeats a neighbouring line", async () => {
    if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
    const engine = "vendor/supermickey/hyperreality-system/engines/production-engine/";
    const { Phase3PromptFusion } = vendorRequire(resolvePath(repoRoot, engine, "phases/phase-3-prompt-fusion.js"));
    const { PromptFusionAgent } = vendorRequire(resolvePath(repoRoot, engine, "agents/prompt-fusion-agent.js"));
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({
      speechDirection: { mode: "required", language: "zh", narration: false, dialogue: true, instruction: "中文对白" },
      onEvent: event => events.push(event), minShotSeconds: 2, maxShotSeconds: 30,
    });
    const line = "C区在这边，顺着水景连廊走。";
    const block = { speaker: "li-dapeng", line, emotion: "firmly", trigger: "抬手指向前方连廊",
      manner: "笃定，句尾留一拍", type: "monologue" };
    const display = "李大鹏画内同期，普通合成音色，非仿声：「我先停一下，怕带错路。」"
      + "停顿后，约T00:03说：「" + line + "」";
    const rendered = PromptFusionAgent.prototype._renderDialogueBlocks([block], 10);
    const prompt = "01.【场景】入口\n02." + rendered + "\n03.【时间轴】沿连廊向前。";
    const shot = { shotId: "shot-2", duration: 10, dialogueText: line, dialogueBlocks: [block],
      dialogue: display, fields: { dialogue: display }, prompt };
    const blueprint = { config: { target_duration: 10 } };
    const phase = (input: unknown) => Phase3PromptFusion.prototype._checkDialogueTiming.call(
      { log: () => undefined }, [input], blueprint);
    await expect(phase(shot)).resolves.toHaveLength(1);
    expect(events.at(-1)?.shots[0]).toMatchObject({ seconds: 10 });
    expect(events.at(-1)?.shots[0]!.voiceFloorSeconds).toBeGreaterThan(0);
    expect(events.at(-1)?.shots[0]!.voiceFloorSeconds).toBeLessThan(10);
    await expect(phase({ ...shot, prompt: prompt.replace(rendered, rendered + " Extra.") }))
      .rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
  });

  it("times the native English lines when fusion expands direction notes into the display field", async () => {
    const engine = "vendor/supermickey/hyperreality-system/engines/production-engine/";
    const { Phase3PromptFusion } = vendorRequire(resolvePath(repoRoot, engine, "phases/phase-3-prompt-fusion.js"));
    const { PromptFusionAgent } = vendorRequire(resolvePath(repoRoot, engine, "agents/prompt-fusion-agent.js"));
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({
      speechDirection: { mode: "required", language: "en", narration: true, dialogue: false, instruction: "英文旁白" },
      onEvent: event => events.push(event),
    });
    const line = "Somewhere in the Yimeng Mountains.";
    const block = { speaker: "旁白", trigger: "晨雾升起", emotion: "calmly", line };
    const display = "画外旁白，普通合成音色，不出现人物，声音从山谷风中缓慢响起，保持句前句尾的短暂停顿，不额外加入对白。" +
      "旁白在开场后进入，完整读出英文原句，自然清晰，结束时仅保留风声。「" + line + "」";
    const project = (blocks: typeof block[], text: string, suffix = "") => {
      const prompt = "01.【场景】山脊\n02." + PromptFusionAgent.prototype._renderDialogueBlocks(blocks, 4)
        + suffix + "\n03.【时间轴】晨雾升起";
      const shot = { shotId: "opening", duration: 4, dialogueBlocks: blocks, dialogue: text,
        fields: { dialogue: text }, prompt };
      return Phase3PromptFusion.prototype._checkDialogueTiming.call({ log: () => undefined }, [shot], {
        config: { target_duration: 4 },
      });
    };
    const result = await project([block], display);
    expect(events.at(-1)?.shots[0]).toMatchObject({ voiceFloorSeconds: 3, seconds: 4 });
    expect(result[0]).toMatchObject({ dialogue: display, fields: { dialogue: display }, dialogueBlocks: [block] });
    await expect(project([block], "[00s-04s] English voice-over: " + display)).resolves.toHaveLength(1);
    await expect(project([block], display + " Extra words.".repeat(30))).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    await expect(project([block], display, " More words.")).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    await expect(project([block], display, "\n【台词】Extra.")).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    const long = { ...block, line: "One more word. ".repeat(20) };
    await expect(project([long], long.line)).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
  });

  it.each(["en", "zh"])("recovers an empty compressed dialogue section only from its exact scene (%s)", async language => {
    const engine = "vendor/supermickey/hyperreality-system/engines/production-engine/";
    const { Phase3PromptFusion } = vendorRequire(resolvePath(repoRoot, engine, "phases/phase-3-prompt-fusion.js"));
    const { PromptFusionAgent } = vendorRequire(resolvePath(repoRoot, engine, "agents/prompt-fusion-agent.js"));
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({
      speechDirection: { mode: "required", language, narration: true, dialogue: false, instruction: "旁白" },
      onEvent: event => events.push(event),
    });
    const line = language === "en" ? "Morning light fills the valley." : "山谷亮了。";
    const block = { speaker: "旁白", type: "narration", trigger: "晨雾升起", emotion: "calmly", line };
    const display = "画外旁白（普通合成音色，非仿声，无人出镜）：0.4–2.6秒逐字念出 “" + line
      + "”；保持停顿，不添词、不补句、不跨镜重复。";
    const prompt = "01.【语言约束】保留原句\n02.【台词】\n03.【时间轴】晨雾升起";
    const shot = { shotId: "opening", duration: 4, dialogueText: line, dialogueBlocks: [block],
      dialogue: display, fields: { dialogue: display }, prompt, promptCharCount: prompt.length };
    const source = { scene_id: shot.shotId, dialogue: { has_dialogue: true, lines: [{ speaker: block.speaker, text: line }],
      blocks: [structuredClone(block)] } };
    const original = structuredClone(shot);
    const phase = (input = shot, scene = source) => Phase3PromptFusion.prototype._checkDialogueTiming.call(
      { log: () => undefined }, [input], { config: { target_duration: 4 }, scenes: [scene] });
    const [result] = await phase();
    const rendered = prompt.replace("【台词】", PromptFusionAgent.prototype._renderDialogueBlocks([block], 4));
    expect(result).toMatchObject({ ...shot, prompt: rendered, promptCharCount: rendered.length });
    expect(events.at(-1)?.shots[0]).toMatchObject({ voiceFloorSeconds: language === "en" ? 3 : 2, seconds: 4 });
    expect(shot).toEqual(original);
    await expect(phase(result)).resolves.toMatchObject([{ prompt: rendered, duration: 4 }]);
    const cue = "，画外旁白读出 “" + line + "”";
    const withTimecode = display + " 时机 T00:00.4–T00:02.6";
    await expect(phase({ ...shot, prompt: prompt + cue, dialogue: withTimecode,
      fields: { dialogue: withTimecode } })).resolves.toMatchObject([{ prompt: rendered + cue, duration: 4 }]);
    await expect(phase({ ...shot, prompt: prompt + cue + cue })).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    const changed = display + (language === "en" ? " More words." : "还要多说一句。");
    for (const other of [
      { ...shot, prompt: prompt.replace("【台词】", "【台词】部分内容") },
      { ...shot, prompt: prompt + "\n04.【台词】" },
      { ...shot, dialogue: changed, fields: { dialogue: changed } },
      { ...shot, dialogueText: "另一镜" },
      { ...shot, dialogueBlocks: [{ ...block, speaker: "其他人" }] },
    ]) await expect(phase(other)).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    await expect(phase(shot, { ...source, scene_id: "ending" })).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    await expect(phase(shot, { ...source, dialogue: { ...source.dialogue, has_dialogue: false } }))
      .rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
    expect(shot).toEqual(original);
  });

  it("keeps English marketing narration intact from serialized production scenes through phase 3", async () => {
    if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
    const { Phase3PromptFusion } = vendorRequire(resolvePath(repoRoot,
      "vendor/supermickey/hyperreality-system/engines/production-engine/phases/phase-3-prompt-fusion.js"));
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge();
    const durations = [5, 6, 7, 5, 7];
    const shots = ["Meet the Yimeng Black Goat.", "From the Yimeng Mountains.", "Watch it graze.",
      "Ask us for pricing.", "Message us today."].map((line, i) => ({
        shotId: "S0" + i, duration: durations[i]!, dialogue: "旁白|narration|calmly|" + line + "|LIP_SYNC:YES",
        dialogueBlocks: [{ speaker: "旁白", type: "narration", emotion: "calmly", line }],
      }));
    const before = structuredClone(shots);
    await withVendorDurationProjectionScope({
      speechDirection: { mode: "required", language: "en", narration: true, dialogue: false, instruction: "英文旁白" },
      minShotSeconds: 2, maxShotSeconds: 15, onEvent: event => events.push(event),
    }, async () => {
      const normalize = ProductionEngine.prototype._normalizeDurations as (shots: unknown, target: number) => unknown;
      normalize(shots, 30);
      const phase = (rows: unknown) => Phase3PromptFusion.prototype._checkDialogueTiming.call(
        { log: () => undefined }, rows, { config: { target_duration: 30 } });
      const output = await phase(shots);
      expect(output).toMatchObject(before);
      expect(events.map(event => event.source)).toEqual(["production-engine.normalize", "phase-3"]);
      for (const event of events) {
        expect(event.shots.map(row => row.seconds)).toEqual(durations);
        expect(event.shots.map(row => row.voiceFloorSeconds)).toEqual([3, 2, 2, 2, 2]);
      }
      shots[0]!.dialogue += " Additional words".repeat(40);
      await expect(phase(shots)).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
      const overlong = [scene("A", 5, "black goat ".repeat(40)), scene("B", 15), scene("C", 10)];
      const original = structuredClone(overlong);
      await expect(phase(overlong)).rejects.toThrow("DURATION_PROJECTION_INFEASIBLE");
      expect(overlong).toEqual(original);
    });
  });

  it("counts only the approved Chinese lines when fusion writes speaker directions and silence notes", async () => {
    if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
    const engine = "vendor/supermickey/hyperreality-system/engines/production-engine/";
    const { Phase3PromptFusion } = vendorRequire(resolvePath(repoRoot, engine, "phases/phase-3-prompt-fusion.js"));
    const { PromptFusionAgent } = vendorRequire(resolvePath(repoRoot, engine, "agents/prompt-fusion-agent.js"));
    const events: DurationProjectionEvent[] = [];
    uninstall = installVendorDurationProjectionBridge({
      speechDirection: { mode: "preferred", language: "zh", narration: true, dialogue: true, instruction: "中文对白" },
      onEvent: event => events.push(event), minShotSeconds: 4, maxShotSeconds: 30,
    });
    const line = "钥匙收好了。刚才那副眼镜，哪儿能拆？";
    const block = { speaker: "li-dapeng", line, emotion: "认真地", trigger: "手掌停在袋口后抬眼停稳，正脸对准镜头",
      manner: "画内同期，简短自然的普通话，句末留一拍", type: "monologue" };
    const display = "无画外旁白；李大鹏（画内同期，声源位于画面内正脸，通用合成普通话男声、非仿声、不克隆本人；2.0–6.3秒）：“" + line + "”";
    const prompt = "01.【语言约束】镜头说明用中文。\n02." + PromptFusionAgent.prototype._renderDialogueBlocks([block], 8)
      + "\n03.【时间轴】T00:02.0–T00:06.3：正脸说已审第一句。";
    const said = { shotId: "scene-1", duration: 8, dialogueText: line, dialogueBlocks: [block], dialogue: display,
      fields: { dialogue: display }, prompt, characterRef: "李大鹏: PENDING_GENERATION" };
    const silent = { shotId: "opening", duration: 7, dialogueBlocks: [], dialogueText: "",
      dialogue: "无台词。剧情留白：只有窗外清晨环境声，无对白、无旁白；保留停顿，不添词、不补句、不跨镜重复。", prompt: "01.【场景】窗边桌面。" };
    const blueprint = { config: { target_duration: 15 }, scenes: [
      { scene_id: "opening", dialogue: { has_dialogue: false, lines: [], blocks: [] } },
      { scene_id: "scene-1", dialogue: { has_dialogue: true, lines: [{ speaker: "li-dapeng", text: line }],
        blocks: [structuredClone(block)] } },
    ] };
    const result = await Phase3PromptFusion.prototype._checkDialogueTiming.call(
      { log: () => undefined }, [silent, said], blueprint);
    expect(result).toHaveLength(2);
    expect(events.at(-1)?.shots).toMatchObject([
      { shotId: "opening", seconds: 7, voiceFloorSeconds: 0 },
      { shotId: "scene-1", seconds: 8, voiceFloorSeconds: 7 },
    ]);
  });
});

describe("逐镜来源不可臆测", () => {
  it("reports overlaps separately when the writer omits or invents a scene id, and rejects ambiguous recovery", async () => {
    if (!ScriptGenerator) throw new Error("Actual vendor ScriptGenerator is required");
    const events: DurationProjectionEvent[] = [];
    const narrativeTiming = new NarrativeTiming(() => ({ scenes: [
      { id: "opening", duration: 3, purpose: "入口", actions: [{ description: "水滴落在水面" }] },
      { id: "ending", duration: 7, purpose: "定格", actions: [{ description: "水面恢复平静" }] },
    ] }));
    uninstall = installVendorDurationProjectionBridge({ onEvent: event => events.push(event), narrativeTiming, minShotSeconds: 2, maxShotSeconds: 45 });
    const align = ScriptGenerator.prototype._enforceTargetDuration as (script: unknown, target: number) => void;
    const scenes = [{ scene_id: "A", source_scene_id: "unknown", timing: { duration: 5 } },
      { scene_id: "B", timing: { duration: 5 } }];
    align({ structure: { scenes } }, 10);
    expect(events[0]?.shots[0]?.sourceSceneId).toBeUndefined();
    expect(events[0]?.shots[1]?.sourceSceneId).toBeUndefined();
    expect(events[0]?.shots[0]?.sceneOverlaps).toEqual([{ sceneId: "opening", seconds: 3 }, { sceneId: "ending", seconds: 2 }]);
    expect(() => align({ structure: { scenes: [{ scene_id: "A", source_scene_id: "opening" },
      { scene_id: "B", source_scene_id: "opening", duration: 5 }] } }, 10)).toThrow("DURATION_PLAN_MISSING");
    expect(() => align({ structure: { scenes: [{ scene_id: "A", source_scene_id: "opening" },
      { scene_id: "B", duration: 5 }] } }, 10)).toThrow("DURATION_PLAN_MISSING");
  });
});

it("rejects a fixed duration whose rounded internal block cannot hold a line despite a lower overall voice floor", () => {
  if (!ProductionEngine) throw new Error("Actual vendor ProductionEngine is required");
  const intervals = ["first", "next"].map((brief, i) => ({ startSec: i * 14, endSec: (i + 1) * 14, brief }));
  uninstall = installVendorDurationProjectionBridge({ frozenSegments: {
    count: 2, totalSeconds: 28, secondsPerSegment: 14, hardCuts: true, intervals,
  } });
  const shots = [scene("one", 14), scene("two", 14, undefined, { timing: { start: 14, duration: 14, end: 28 } })];
  const timed = shots.map((row, index) => index === 0
    ? { ...row, dialogue: { blocks: [{ line: "好" }, { line: "字".repeat(20) }, { line: "好" }] } } : row);
  const before = structuredClone(timed);
  const normalize = ProductionEngine.prototype._normalizeDurations as (shots: unknown, target: number) => unknown;
  expect(() => normalize(timed, 28)).toThrow("台词无法在冻结区间内完整呈现");
  expect(timed).toEqual(before);
});
