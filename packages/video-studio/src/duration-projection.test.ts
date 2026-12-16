import { describe, expect, it } from "vitest";
import {
  applyProjectedDurations,
  computeVoiceFloor,
  countVisibleUnits,
  projectShotDurations,
  resolveRateKey,
  type ProjectionShotInput,
} from "./duration-projection.js";

/**
 * T-2026-0925-0001：镜头时长单点守恒投影器。
 *
 * 断言口径（对应本仓实测问题）：
 *   ① 每镜 ≥ 台词硬下限（含"占比 ≤80%"推导出的 1.25× 与单句极限语速）
 *   ② Σ镜长 = 目标总时长（整数秒，无漂移）
 *   ③ 每镜 ∈ [模型下限, 模型上限]
 *   ④ 无解时返回结构化 INFEASIBLE，而不是静默压低台词下限
 *   ⑤ 情绪归一后同一句台词得到同一下限（原实现恒回落 3.5 字/s）
 */

const LINE_48 = "第七天清晨他在会议室里突然失手打翻了咖啡，手抖得连杯子都握不住，那一刻他才意识到身体真的在报警。";

function shot(id: string, duration: number, text?: string, extra: Partial<ProjectionShotInput> = {}): ProjectionShotInput {
  return {
    shotId: id,
    duration,
    dialogue: text === undefined ? undefined : { has_dialogue: true, lines: [{ text }], blocks: [{ line: text }] },
    ...extra,
  };
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

describe("情绪 → 语速归一（修复恒回落 3.5 字/s）", () => {
  it("英文副词 / 复合 mood 串 / arousal 数值都能命中同一档位", () => {
    expect(resolveRateKey("confidently")).toBe("fast");
    expect(resolveRateKey("hesitates")).toBe("slow");
    expect(resolveRateKey("gently")).toBe("slow");
    expect(resolveRateKey("tense, serious, intense, dramatic")).toBe("fast");
    expect(resolveRateKey("紧张, 沉重, 爆发")).toBe("normal");
    expect(resolveRateKey("arousal:0.9")).toBe("fast");
    expect(resolveRateKey("arousal:0.1")).toBe("slow");
    expect(resolveRateKey(undefined)).toBe("normal");
    expect(resolveRateKey("very gently")).toBe("slow");
  });

  it("同一句台词：慢情绪的下限必须高于快情绪（原实现两者相同）", () => {
    const slow = computeVoiceFloor(shot("S1", 12, LINE_48, { emotion: "gently" }));
    const fast = computeVoiceFloor(shot("S1", 12, LINE_48, { emotion: "confidently" }));
    expect(slow.seconds).toBeGreaterThan(fast.seconds);
    // 原实现把复合 mood 串当未命中 → 与"显式 slow"不同；归一后必须命中
    const compoundSlow = computeVoiceFloor(shot("S1", 12, LINE_48, { mood: "peaceful, gently, nostalgic" }));
    expect(compoundSlow.seconds).toBe(slow.seconds);
  });
});

describe("台词硬下限（三条规则取 max）", () => {
  it("占比规则（÷0.8）在长台词场景下成为主导下限", () => {
    const floor = computeVoiceFloor(shot("S1", 30, LINE_48));
    expect(floor.driver).toBe("ratio-0.8");
    expect(floor.seconds).toBe(Math.ceil(floor.ratioSeconds));
    expect(floor.ratioSeconds).toBeGreaterThan(floor.lineLimitSeconds);
  });

  it("无台词镜头下限为 0（由模型下限兜底）", () => {
    const floor = computeVoiceFloor(shot("S1", 6));
    expect(floor.seconds).toBe(0);
  });

  it("可见字数口径与交付闸一致（剔除标点）", () => {
    expect(countVisibleUnits("你好，世界！")).toBe(4);
    expect(countVisibleUnits("Done already.")).toBe(11);
  });

  it("times declared English speech by words without changing Chinese or undeclared speech", () => {
    const line = "Meet the Yimeng Black Goat.";
    const english = shot("A", 5, line, { speechLanguage: "en" });
    expect(computeVoiceFloor(english)).toMatchObject({ seconds: 3, driver: "ratio-0.8" });
    expect(computeVoiceFloor(shot("A", 5, line)).seconds).toBe(8);
    expect(computeVoiceFloor(shot("A", 5, line, { speechLanguage: "zh" })).seconds).toBe(8);
    expect(computeVoiceFloor(shot("A", 5, undefined, { speechLanguage: "en" })).seconds).toBe(0);
    expect(computeVoiceFloor(shot("A", 5, "山".repeat(24), { speechLanguage: "en" })).seconds).toBeGreaterThan(5);
  });

  it("enforces each English block window and rejects an impossible line without shortening it", () => {
    const words = "one two three four five six seven";
    const short = { shotId: "A", duration: 5, speechLanguage: "en",
      dialogue: { blocks: [{ line: "Now." }, { line: words }] } };
    expect(projectShotDurations([short], { targetSeconds: 5 })).toMatchObject({ ok: false, reason: "voice-floor-exceeds-target" });
    expect(projectShotDurations([short], { targetSeconds: 6 })).toMatchObject({ ok: true, entries: [{ seconds: 6 }] });
    const long = shot("B", 6, "black goat ".repeat(20), { speechLanguage: "en" });
    const before = structuredClone(long);
    expect(projectShotDurations([long], { targetSeconds: 6, maxSeconds: 6 })).toMatchObject({ ok: false, reason: "voice-floor-exceeds-model" });
    expect(long).toEqual(before);
  });
});

describe("守恒投影（性质测试）", () => {
  it("200 组随机用例：守恒 + 上下限 + 不低于台词下限", () => {
    const rnd = lcg(20260925);
    for (let round = 0; round < 200; round += 1) {
      const count = 3 + Math.floor(rnd() * 6);
      const shots: ProjectionShotInput[] = Array.from({ length: count }, (_, index) => {
        const text = rnd() < 0.6 ? "字".repeat(4 + Math.floor(rnd() * 60)) : undefined;
        const emotion = ["gently", "confidently", "normal", "tense, serious", "calm"][Math.floor(rnd() * 5)];
        return shot(`S${index + 1}`, 3 + Math.floor(rnd() * 40), text, { emotion });
      });
      const target = 20 + Math.floor(rnd() * 120);
      const result = projectShotDurations(shots, { targetSeconds: target, minSeconds: 4, maxSeconds: 30 });
      if (!result.ok) continue; // INFEASIBLE 由下一组用例专门覆盖
      expect(result.totalSeconds, `round=${round} 目标 ${target} 未守恒`).toBe(target);
      for (const entry of result.entries) {
        expect(entry.seconds).toBeGreaterThanOrEqual(4);
        expect(entry.seconds).toBeLessThanOrEqual(30);
        expect(entry.seconds).toBeGreaterThanOrEqual(entry.voiceFloorSeconds);
      }
    }
  });

  it("确定性：同输入两次投影结果完全一致", () => {
    const shots = [shot("S1", 5, "字".repeat(20)), shot("S2", 20, "字".repeat(40), { emotion: "gently" }), shot("S3", 8)];
    const first = projectShotDurations(shots, { targetSeconds: 45 });
    const second = projectShotDurations(shots, { targetSeconds: 45 });
    expect(first).toEqual(second);
  });

  it("台词下限超过目标 → INFEASIBLE（不静默压低台词）", () => {
    const shots = [shot("S1", 5, LINE_48), shot("S2", 5, LINE_48), shot("S3", 5, LINE_48)];
    const result = projectShotDurations(shots, { targetSeconds: 20, minSeconds: 4, maxSeconds: 30 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("应当 INFEASIBLE");
    expect(result.reason).toBe("voice-floor-exceeds-target");
    expect(result.overloadSeconds).toBeGreaterThan(0);
    expect(result.suggestions.join(" ")).toContain("精简台词");
  });

  it("镜头数 × 上限 < 目标 → INFEASIBLE（并给出加镜建议）", () => {
    const shots = [shot("S1", 10), shot("S2", 10)];
    const result = projectShotDurations(shots, { targetSeconds: 90, minSeconds: 4, maxSeconds: 30 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("应当 INFEASIBLE");
    expect(result.reason).toBe("capacity-below-target");
    expect(result.suggestions.join(" ")).toContain("增加镜头数");
  });

  it("rejects a per-shot voice floor above model capacity even when the package has spare time", () => {
    const shots = [shot("long", 30, "字".repeat(120)), shot("silent", 30)];
    const before = structuredClone(shots);
    const result = projectShotDurations(shots, { targetSeconds: 60, minSeconds: 4, maxSeconds: 30 });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("A 43-second voice floor cannot fit a 30-second shot");
    expect(result.reason).toBe("voice-floor-exceeds-model");
    expect(result.overloadSeconds).toBeGreaterThan(0);
    expect(result.entries[0]!.voiceFloorSeconds).toBeGreaterThan(30);
    expect(result.suggestions.join(" ")).toContain("long");
    expect(shots).toEqual(before);
    const plan = projectShotDurations(shots, { targetSeconds: 60, minSeconds: 4, maxSeconds: 30, enforceVoiceFloor: false });
    expect(plan.ok).toBe(true);
  });

  it("计划时长低于台词下限时被抬高，并在 raisedShotIds 里如实登记", () => {
    const shots = [shot("S1", 5, LINE_48), shot("S2", 35)];
    const result = projectShotDurations(shots, { targetSeconds: 60, minSeconds: 4, maxSeconds: 30 });
    if (!result.ok) throw new Error(`不应 INFEASIBLE：${JSON.stringify(result)}`);
    expect(result.raisedShotIds).toContain("S1");
    const s1 = result.entries.find((entry) => entry.shotId === "S1")!;
    expect(s1.seconds).toBeGreaterThanOrEqual(s1.voiceFloorSeconds);
    expect(result.totalSeconds).toBe(60);
  });
});

describe("写回：消除 duration / timing 双字段分叉", () => {
  it("同步顶层 duration 与 timing{start,duration,end}，时间轴连续", () => {
    const shots = [
      { shotId: "S1", duration: 5, timing: { start: 0, duration: 5, end: 5 } },
      { shotId: "S2", duration: 20, timing: { start: 5, duration: 20, end: 25 } },
    ];
    const result = projectShotDurations(shots, { targetSeconds: 30, minSeconds: 4, maxSeconds: 30 });
    if (!result.ok) throw new Error("不应 INFEASIBLE");
    const applied = applyProjectedDurations(shots, result.entries);
    expect(applied[0]!.duration).toBe(applied[0]!.timing.duration);
    expect(applied[0]!.timing.start).toBe(0);
    expect(applied[0]!.timing.end).toBe(applied[1]!.timing.start);
    expect(applied[1]!.timing.end).toBe(30);
  });
});

describe("按剧本相对节奏投影", () => {
  const project = (durations: number[], targetSeconds: number, ids?: string[]) => {
    const result = projectShotDurations(durations.map((duration, i) => shot(ids?.[i] ?? String(i), duration)),
      { minSeconds: 2, maxSeconds: 45, targetSeconds });
    if (!result.ok) throw new Error(result.reason);
    return result.entries.map(entry => entry.seconds);
  };

  it("scales the entire plan when shortening or extending instead of spending the reserve on one shot", () => {
    expect(project([6, 8, 10, 12, 14, 10], 30)).toEqual([3, 4, 5, 6, 7, 5]);
    expect(project([2, 3, 5, 2, 3], 30)).toEqual([4, 6, 10, 4, 6]);
    expect(project([1, 9, 15, 100], 63)).toEqual([2, 6, 10, 45]);
  });

  it("preserves subsecond preferences and spreads tied rounding across the timeline independent of shot names", () => {
    expect(project([2.1, 2.4, 2.2, 2.3], 9)).toEqual([2, 3, 2, 2]);
    expect(project([6, 6, 6, 6, 6, 6], 27)).toEqual([5, 4, 5, 4, 5, 4]);
    expect(project([6, 6, 6, 6, 6, 6], 27, ["z", "A", "02", "b", "💡", "3"])).toEqual([5, 4, 5, 4, 5, 4]);
  });

  it("treats only the model minimum as a hard floor after a planning-stage speech violation", () => {
    const shots = [shot("A", 6, "字".repeat(120)), shot("B", 12), shot("C", 18)];
    const result = projectShotDurations(shots, { targetSeconds: 18, minSeconds: 2, maxSeconds: 45, enforceVoiceFloor: false });
    if (!result.ok) throw new Error(result.reason);
    expect(result.entries.map(entry => entry.seconds)).toEqual([3, 6, 9]);
    expect(result.entries[0]?.voiceFloorSeconds).toBeGreaterThan(18);
    expect(projectShotDurations(shots, { targetSeconds: 18, minSeconds: 2, maxSeconds: 45 }).ok).toBe(false);
  });

  it("retains the voice bound and proportional pacing of the unbound shots", () => {
    const shots = [shot("A", 2, "字".repeat(21)), shot("B", 6), shot("C", 12)];
    const result = projectShotDurations(shots, { targetSeconds: 20, minSeconds: 2, maxSeconds: 45 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.entries.map(entry => entry.seconds)).toEqual([8, 4, 8]);
  });

  it("recovers a duration from timing or its original interval and retains timeline metadata", () => {
    const shots = [
      { shotId: "opening", duration: 0, timing: { start: 0, end: 2, duration: 2, cut: "hard" } },
      { shotId: "peak", timing: { start: 2, end: 11, cut: "hard" } },
    ];
    const result = projectShotDurations(shots, { targetSeconds: 11, minSeconds: 2, maxSeconds: 45 });
    if (!result.ok) throw new Error(result.reason);
    expect(result.entries.map(entry => entry.planSeconds)).toEqual([2, 9]);
    expect(result.entries.map(entry => entry.planSource)).toEqual(["timing.duration", "timing.interval"]);
    expect(applyProjectedDurations(shots, result.entries).map(shot => shot.timing.cut)).toEqual(["hard", "hard"]);
  });

  it("fails before writeback when timing is missing or identities are ambiguous", () => {
    expect(() => projectShotDurations([{ shotId: "X" }], { targetSeconds: 10 })).toThrow("DURATION_PLAN_MISSING");
    expect(() => projectShotDurations([shot("X", 6), shot("X", 4)], { targetSeconds: 10 })).toThrow("DURATION_SHOT_ID_INVALID");
    const shots = [shot("X", 6), shot("Y", 4)];
    const result = projectShotDurations(shots, { targetSeconds: 10 });
    if (!result.ok) throw new Error(result.reason);
    expect(() => applyProjectedDurations(shots, result.entries.slice(1))).toThrow("DURATION_SHOT_ID_INVALID");
    expect(() => applyProjectedDurations(shots, [result.entries[0]!, result.entries[0]!])).toThrow("DURATION_SHOT_ID_INVALID");
    expect(shots.map(shot => shot.duration)).toEqual([6, 4]);
    expect(projectShotDurations([], { targetSeconds: 10 })).toMatchObject({ ok: false, reason: "capacity-below-target" });
  });

  it.each([{ minSeconds: 0 }, { minSeconds: 2.5 }, { maxSeconds: Infinity }, { maxSeconds: NaN }])(
    "rejects invalid model bounds %j", opts => {
      expect(() => projectShotDurations([shot("A", 10)], { targetSeconds: 10, ...opts })).toThrow(TypeError);
    });
});

describe("镜内台词和无解诊断", () => {
  it("matches native equal-time cuts for unequal dialogue blocks and keeps a legal 7-second two-line shot", () => {
    const two = (blocks: string[]) => ({ shotId: "S", duration: 7, dialogue: { blocks: blocks.map(line => ({ line })) } });
    const long = "字".repeat(16);
    const left = two([long, "好"]), right = two(["好", long]);
    // Native dialogue slots for 7 seconds are [0,4), [4,7). 16/3 exceeds 4.5 characters per second.
    expect(computeVoiceFloor(left)).toMatchObject({ driver: "line-limit", seconds: 7 });
    expect(computeVoiceFloor(right)).toMatchObject({ driver: "line-limit", seconds: 8 });
    expect(projectShotDurations([left], { targetSeconds: 7 })).toMatchObject({ ok: true, entries: [{ seconds: 7 }] });
    expect(projectShotDurations([right], { targetSeconds: 7 })).toMatchObject({ ok: false, reason: "voice-floor-exceeds-target" });
  });

  it("uses the real block count and time windows even when the transcript repeats the same lines", () => {
    const blocks = ["好", "字".repeat(20), "好"];
    const active = { shotId: "S", duration: 9, dialogue: { text: blocks.join(""), blocks: blocks.map(line => ({ line })) } };
    const result = projectShotDurations([active, shot("B", 10)], { minSeconds: 2, targetSeconds: 19 });
    if (!result.ok) throw new Error(result.reason);
    const seconds = result.entries[0]!.seconds;
    const middle = Math.round(2 * seconds / 3) - Math.round(seconds / 3);
    expect(20 / middle).toBeLessThanOrEqual(4.5);
    expect(seconds).toBeLessThanOrEqual(15);
  });

  it("distinguishes infeasible model minima from a speech overflow with no spoken lines", () => {
    expect(projectShotDurations([shot("A", 2), shot("B", 2)], { targetSeconds: 3, minSeconds: 2 }))
      .toMatchObject({ ok: false, reason: "model-floor-exceeds-target", overloadSeconds: 1 });
  });
});

describe("原生分句取整边界", () => {
  const first = (duration: number) => ({ shotId: "one", duration,
    dialogue: { blocks: [{ line: "好" }, { line: "字".repeat(20) }, { line: "好" }] } });
  it("preserves a legal 13s cut but repairs a 14s cut where the middle block becomes shorter", () => {
    expect(projectShotDurations([first(13)], { targetSeconds: 13 })).toMatchObject({ ok: true, entries: [{ seconds: 13 }] });
    expect(projectShotDurations([first(14)], { targetSeconds: 14 })).toMatchObject({ ok: false, reason: "dialogue-windows-infeasible" });
    const result = projectShotDurations([first(14), shot("B", 6)], { targetSeconds: 20 });
    if (!result.ok) throw new Error(result.reason);
    expect([13, 15]).toContain(result.entries[0]!.seconds);
    expect(result.totalSeconds).toBe(20);
  });
});
