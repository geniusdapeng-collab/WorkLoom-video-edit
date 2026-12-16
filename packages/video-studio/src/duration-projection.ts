/**
 * duration-projection.ts —— 镜头时长**单点守恒投影器**（唯一允许改时长的宿主位置）
 *
 * 背景（本仓实测问题，均有代码出处）：
 *   · 原生编剧按情节决定时长，未绑定模型能力时单镜可产出 3s 或 54s；
 *   · 总量对齐允许单镜 3–60s（`:1314-1315`），越出模型能力 4–30s；
 *   · 台词修复与运行期权重表重分配互不感知（`duration-constraint-manager.js:112-143`），
 *     实测把已修好的台词适配整体抹平（critical 0 → 2）；
 *   · 残差兜底把差额塞给最后一镜且无上限（`production-engine.js:1288-1295`）。
 *
 * 本模块提供**唯一**的时长决策实现：给定计划时长、台词硬下限、目标总时长与模型能力区间，
 * 解出一个满足全部硬约束的整数秒方案；无解时返回结构化 INFEASIBLE（禁止静默破坏台词下限）。
 *
 * 台词硬下限（三条取 max，全部来自仓库真源）：
 *   ① DialogueTimingCalculator 的朗读时长（含情绪语速、标点 0.3s/个、句末 0.5s/句）
 *   ② 交付闸的台词占比规则：台词秒数 ÷ MAX_DIALOGUE_RATIO(0.8)
 *      （`prompt-delivery-guard.js:117-121`：dialogueSec > duration × 0.8 即报 issue）
 *   ③ 单句极限语速：复算原生等分后取整的分句窗口，逐句校验 LIMIT(4.5)
 *      （`prompt-delivery-guard.js:100-115`：units / segSec > limit 即报 issue）
 */
import { createRequire } from "node:module";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";

export interface SpeechRateConfig {
  RATES: { slow: number; normal: number; fast: number; rapid: number };
  NORMAL: number;
  LIMIT: number;
  PUNCTUATION_PAUSE: number;
  SENTENCE_PAUSE: number;
  MAX_DIALOGUE_RATIO: number;
}

export interface ProjectionShotInput {
  shotId: string;
  /** 计划时长（LLM/镜头卡意图） */
  duration?: number;
  /** 兼容：部分链路的时长只写在 timing 上 */
  timing?: { start?: number; duration?: number; end?: number };
  dialogue?: unknown;
  /** Explicit speech language from this run, never inferred from a speaker or mood label. */
  speechLanguage?: string;
  emotion?: string;
  mood?: string;
  sceneType?: string;
  isOpening?: boolean;
  isClosing?: boolean;
}

export interface ProjectionEntry {
  shotId: string;
  planSeconds: number;
  planSource: "duration" | "timing.duration" | "timing.interval";
  seconds: number;
  voiceFloorSeconds: number;
  /** 下限来自哪一条规则（诊断用） */
  floorDriver: "dialogue-seconds" | "ratio-0.8" | "line-limit";
  raised: boolean;
  lowered: boolean;
}

export type ProjectionResult =
  | {
      ok: true;
      entries: ProjectionEntry[];
      totalSeconds: number;
      /** 实际时长超过原计划的镜头，包括语音抬升和片长变化。 */
      raisedShotIds: string[];
    }
  | {
      ok: false;
      error: "INFEASIBLE";
      reason: "voice-floor-exceeds-target" | "voice-floor-exceeds-model" | "capacity-below-target"
        | "model-floor-exceeds-target" | "dialogue-windows-infeasible";
      overloadSeconds: number;
      entries: ProjectionEntry[];
      suggestions: string[];
    };

export interface ProjectionOptions {
  targetSeconds: number;
  minSeconds?: number;
  maxSeconds?: number;
  /**
   * 是否把台词硬下限作为**约束**（默认 true）。
   * 规划阶段（台词尚未精简）通常不可满足，此时用 false：
   * 仍保证 Σ=目标 与 [min,max] 区间，把"说得完"交给台词修复后的执行阶段强制。
   * 无论哪种模式，`voiceFloorSeconds` 与 `driver` 都会如实返回，便于报告与阻断判断。
   */
  enforceVoiceFloor?: boolean;
  /** 情绪→语速映射覆盖（默认内置副词/数值/mood 三级映射） */
  emotionRateMap?: Record<string, keyof SpeechRateConfig["RATES"]>;
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolvePath(here, "../../..");

let speechRateCache: SpeechRateConfig | null = null;
/** 语速真源：`vendor/supermickey/hyperreality-system/config/speech-rate.js` */
export function loadSpeechRate(): SpeechRateConfig {
  if (speechRateCache) return speechRateCache;
  const require = createRequire(resolvePath(repoRoot, "package.json"));
  const cfg = require(resolvePath(repoRoot, "vendor/supermickey/hyperreality-system/config/speech-rate.js")) as SpeechRateConfig;
  speechRateCache = cfg;
  return cfg;
}

interface VendorDialogueTimingCalculator {
  calculateDuration(dialogue: unknown, emotion?: string): number;
}

let calculatorCache: VendorDialogueTimingCalculator | null = null;
/** 台词时长真源：vendor DialogueTimingCalculator（本模块只在"情绪归一"后调用它） */
export function loadDialogueCalculator(): VendorDialogueTimingCalculator {
  if (calculatorCache) return calculatorCache;
  const require = createRequire(resolvePath(repoRoot, "package.json"));
  const mod = require(
    resolvePath(repoRoot, "vendor/supermickey/hyperreality-system/utils/dialogue-timing-calculator.js")
  ) as { DialogueTimingCalculator: new (o?: Record<string, unknown>) => VendorDialogueTimingCalculator };
  calculatorCache = new mod.DialogueTimingCalculator({ autoAdjust: false });
  return calculatorCache;
}

/* ============================ 情绪 → 语速契约 ============================ */

/**
 * 真实链路里的"情绪"有三种形态，原计算器只认 11 个整词，导致恒回落 normal
 * （实测：复合 mood 串与英文副词全部不命中）：
 *   ① 台词行级英文副词（prompt 强制要求，`script-generator.js:272`）
 *   ② 场地级 emotional_target.valence/arousal（`:307`）
 *   ③ buildMood() 产出的逗号复合串（`shot-normalizer.js:58-83`）
 * 这里做归一：把任意形态映射到计算器认识的整词（calm/normal/excited/urgent）。
 */
export const DEFAULT_EMOTION_RATE_MAP: Record<string, keyof SpeechRateConfig["RATES"]> = {
  // slow
  calm: "slow", calmly: "slow", gently: "slow", softly: "slow", quietly: "slow",
  sad: "slow", sadly: "slow", peacefully: "slow", peaceful: "slow", hesitates: "slow",
  hesitantly: "slow", nostalgic: "slow", warm: "slow", melancholic: "slow",
  // fast
  excited: "fast", excitedly: "fast", confidently: "fast", firmly: "fast",
  tense: "fast", angrily: "fast", angry: "fast", urgent: "fast", urgently: "fast",
  intense: "fast", dramatic: "fast", determined: "fast", brave: "fast",
  // rapid
  panicked: "rapid", panicking: "rapid", shouting: "rapid", screaming: "rapid",
};

const RATE_KEY_TO_CALCULATOR_WORD: Record<keyof SpeechRateConfig["RATES"], string> = {
  slow: "calm",
  normal: "normal",
  fast: "excited",
  rapid: "urgent",
};

/** 归一情绪串 → 语速档位（slow/normal/fast/rapid） */
export function resolveRateKey(
  raw: string | undefined,
  map: Record<string, keyof SpeechRateConfig["RATES"]> = DEFAULT_EMOTION_RATE_MAP
): keyof SpeechRateConfig["RATES"] {
  const text = String(raw ?? "").toLowerCase();
  if (!text) return "normal";
  const tokens = text.split(/[,，;；/|]+/).map((t) => t.trim()).filter(Boolean);
  for (const token of tokens) {
    const direct = map[token];
    if (direct) return direct;
    // 复合 token（如 "very gently"）取其中第一个命中词
    for (const word of token.split(/\s+/)) {
      const hit = map[word];
      if (hit) return hit;
    }
  }
  // valence/arousal 形态：调用方通过 emotion 传入 "arousal:0.9" 这类标记
  const arousal = /arousal[:=]\s*([0-9.]+)/.exec(text);
  if (arousal) {
    const value = Number(arousal[1]);
    if (Number.isFinite(value)) {
      if (value > 0.7) return "fast";
      if (value < 0.3) return "slow";
    }
  }
  return "normal";
}

/* ============================ 台词文本工具 ============================ */

const PUNCTUATION = /[，。！？；：、…—""''（）,.!?;:'"()\-—…\s]/g;

/** 可控口径：剔除标点与空白后的可见字符数（比交付闸的"只剔中文标点"更严，方向安全） */
export function countVisibleUnits(text: string): number {
  return String(text ?? "").replace(PUNCTUATION, "").length;
}

type Meter = { count: (text: string) => number; normal: number; limit: number };
let englishMeter: Meter | undefined;

function speechMeter(shot: ProjectionShotInput): Meter {
  // Preserve legacy counting for undeclared/Chinese speech and unverified serialized dialogue.
  if (shot.speechLanguage !== "en" || (typeof shot.dialogue === "string" && shot.dialogue.includes("|"))) {
    const speech = loadSpeechRate();
    return { count: countVisibleUnits, normal: speech.NORMAL, limit: speech.LIMIT };
  }
  if (englishMeter) return englishMeter;
  // Use the conservative word speeds from the native English delivery profiles.
  // The brief's spoken language does not select a platform or change its visual rules.
  const require = createRequire(resolvePath(repoRoot, "package.json"));
  const { PROFILES } = require(resolvePath(repoRoot, "vendor/supermickey/hyperreality-system/config/platform-profiles.js")) as {
    PROFILES: Record<string, { subtitleLanguage: string; speechRateWords?: { normal: number; limit: number } }>;
  };
  const rates = Object.values(PROFILES).flatMap(profile =>
    profile.subtitleLanguage === "en" && profile.speechRateWords ? [profile.speechRateWords] : []);
  if (!rates.length || rates.some(rate => !(rate.normal > 0 && rate.limit >= rate.normal && Number.isFinite(rate.limit)))) {
    throw new Error("DURATION_WORD_RATE_INVALID: 英文语速配置不可用");
  }
  englishMeter = {
    // Native DialogueTimingCalculator counts English words and digit groups.
    // Count other letters individually so mixed text cannot disappear.
    count: text => text.match(/[A-Za-z]+|[0-9]+|[\p{L}\p{N}]/gu)?.length ?? 0,
    normal: Math.min(...rates.map(rate => rate.normal)),
    limit: Math.min(...rates.map(rate => rate.limit)),
  };
  return englishMeter;
}

/**
 * 抽取台词文本。**取值优先级必须与 vendor 一致**（`dialogue-timing-calculator.js:281-292`）：
 * text → lines → blocks（三选一，不能相加，否则同一句会被计两遍、台词下限翻倍）。
 */
export function extractDialogueLines(dialogue: unknown): string[] {
  if (!dialogue) return [];
  if (typeof dialogue === "string") return [dialogue].filter(Boolean);
  const d = dialogue as Record<string, unknown>;
  const out: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) out.push(value);
  };
  if (typeof d.text === "string" && d.text.trim()) return [d.text];
  if (Array.isArray(d.lines)) {
    for (const line of d.lines) {
      if (typeof line === "string") push(line);
      else if (line && typeof line === "object") push((line as Record<string, unknown>).text);
    }
    if (out.length > 0) return out;
  }
  if (Array.isArray(d.blocks)) {
    for (const block of d.blocks) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      push(b.line ?? b.text);
    }
  }
  return out;
}

/* ============================ 台词硬下限 ============================ */

/** Native PromptFusion splits the rendered blocks at rounded equal-time cuts. */
function dialogueWindows(shot: ProjectionShotInput, meter: Meter): number[] {
  const blocks = (shot.dialogue as { blocks?: unknown[] } | undefined)?.blocks;
  if (!Array.isArray(blocks) || blocks.length < 2) return [];
  return blocks.map(block => {
    const row = block as { line?: unknown; text?: unknown } | null;
    return meter.count(String(row?.line ?? row?.text ?? ""));
  });
}

function fitsDialogueWindows(units: number[], seconds: number, limit: number): boolean {
  if (!units.length) return true;
  const span = seconds / units.length;
  return units.every((size, index) => {
    const window = Math.round((index + 1) * span) - Math.round(index * span);
    return window >= 1 && size <= limit * window;
  });
}

export function fitsFixedDialogueWindows(shot: ProjectionShotInput, seconds: number): boolean {
  const meter = speechMeter(shot);
  return fitsDialogueWindows(dialogueWindows(shot, meter), seconds, meter.limit);
}

function firstDialogueWindow(units: number[], limit: number): number {
  if (!units.length) return 0;
  const longest = units.reduce((a, b) => Math.max(a, b), 0);
  const need = Math.max(1, Math.ceil(longest / limit));
  // Each allocated block has either floor(d/n) or ceil(d/n) seconds.
  for (let d = Math.max(units.length, (need - 1) * units.length + 1); d < need * units.length; d++) {
    if (fitsDialogueWindows(units, d, limit)) return d;
  }
  return need * units.length;
}

export interface VoiceFloor {
  seconds: number;
  driver: ProjectionEntry["floorDriver"];
  dialogueSeconds: number;
  ratioSeconds: number;
  lineLimitSeconds: number;
}

/**
 * 计算单镜台词硬下限（三条取 max）——这是"说得完"的唯一定义。
 * @param emotionRaw 行级副词 / mood 复合串 / arousal 标记，均可
 */
export function computeVoiceFloor(shot: ProjectionShotInput, emotionRaw?: string): VoiceFloor {
  const speech = loadSpeechRate();
  const lines = extractDialogueLines(shot.dialogue);
  const emotion = emotionRaw ?? shot.emotion ?? shot.mood;
  const rateKey = resolveRateKey(emotion);
  const calculator = loadDialogueCalculator();
  const dialogueSeconds = lines.length
    ? Math.max(0, Number(calculator.calculateDuration(shot.dialogue, RATE_KEY_TO_CALCULATOR_WORD[rateKey])) || 0)
    : 0;
  const meter = speechMeter(shot);
  const windows = dialogueWindows(shot, meter);
  const visibleUnits = Math.max(lines.reduce((sum, line) => sum + meter.count(line), 0),
    windows.reduce((sum, count) => sum + count, 0));
  const ratioSeconds = visibleUnits > 0 ? visibleUnits / meter.normal / speech.MAX_DIALOGUE_RATIO : 0;
  const lineLimitSeconds = Math.max(visibleUnits / meter.limit, firstDialogueWindow(windows, meter.limit));
  const candidates: Array<{ seconds: number; driver: ProjectionEntry["floorDriver"] }> = [
    { seconds: dialogueSeconds, driver: "dialogue-seconds" },
    { seconds: ratioSeconds, driver: "ratio-0.8" },
    { seconds: lineLimitSeconds, driver: "line-limit" },
  ];
  const best = candidates.reduce((a, b) => (b.seconds > a.seconds ? b : a), candidates[0]!);
  return {
    seconds: Math.ceil(best.seconds),
    driver: best.driver,
    dialogueSeconds,
    ratioSeconds,
    lineLimitSeconds,
  };
}

/* ============================ 守恒投影 ============================ */

type Plan = Pick<ProjectionEntry, "planSeconds" | "planSource">;

function positiveSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim()))) return;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= Number.EPSILON && seconds <= Number.MAX_SAFE_INTEGER ? seconds : undefined;
}

/** Read the authored duration before rounding. The interval also works for a zero start. */
export function readShotPlan(shot: Pick<ProjectionShotInput, "duration" | "timing">): Plan | undefined {
  const direct = positiveSeconds(shot.duration);
  if (direct) return { planSeconds: direct, planSource: "duration" };
  const nested = positiveSeconds(shot.timing?.duration);
  if (nested) return { planSeconds: nested, planSource: "timing.duration" };
  const start = shot.timing?.start, end = shot.timing?.end;
  if (typeof start === "number" && start >= 0 && typeof end === "number" && end > start && positiveSeconds(end - start)) {
    return { planSeconds: end - start, planSource: "timing.interval" };
  }
}

function verifyShotIds(ids: string[]): void {
  if (ids.some(id => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) {
    throw new Error("DURATION_SHOT_ID_INVALID: 镜头标识缺失或重复，无法逐镜关联");
  }
}

/**
 * Preserve relative pacing by solving sum(clamp(scale * plan, floor, max)) = target.
 * The sum is continuous and monotone. Only the unbound shots change proportionally.
 * Integer rounding uses largest remainders, splitting ties across the original sequence.
 */
function fitPacing(entries: ProjectionEntry[], target: number, max: number): void {
  if (entries.every(entry => Number.isInteger(entry.planSeconds) && entry.seconds <= entry.planSeconds && entry.planSeconds <= max)
      && entries.reduce((sum, entry) => sum + entry.planSeconds, 0) === target) {
    for (const entry of entries) entry.seconds = entry.planSeconds;
    return;
  }

  const scaled = (entry: ProjectionEntry, factor: number) =>
    Math.max(entry.seconds, Math.min(max, entry.planSeconds * factor));
  let low = 0, high = 1;
  const totalAt = (factor: number) => entries.reduce((sum, entry) => sum + scaled(entry, factor), 0);
  while (totalAt(high) < target) {
    low = high;
    high *= 2;
  }
  for (let i = 0; i < 64; i += 1) {
    const mid = low + (high - low) / 2;
    if (mid === low || mid === high) break;
    if (totalAt(mid) < target) low = mid;
    else high = mid;
  }

  const groups = new Map<number, ProjectionEntry[]>();
  let remaining = target;
  for (const entry of entries) {
    const ideal = scaled(entry, high);
    entry.seconds = Math.floor(ideal);
    remaining -= entry.seconds;
    if (entry.seconds >= max) continue;
    // Equal mathematical fractions can differ by a few ulps after scaling.
    const fraction = Math.round((ideal - entry.seconds) * 1e10);
    const bucket = groups.get(fraction) ?? [];
    bucket.push(entry);
    groups.set(fraction, bucket);
  }
  for (const [, bucket] of [...groups].sort(([a], [b]) => b - a)) {
    if (remaining === 0) break;
    const take = Math.min(remaining, bucket.length);
    for (const [index, entry] of bucket.entries()) {
      const before = Math.round(index * take / bucket.length);
      const after = Math.round((index + 1) * take / bucket.length);
      entry.seconds += after - before;
    }
    remaining -= take;
  }
  if (remaining !== 0) throw new Error("DURATION_ROUNDING_INVALID: 整数秒投影未守恒");
}

/**
 * Rounding can shrink a middle block as the shot grows (three blocks at 13s
 * give 4/5/4, at 14s give 5/4/5). Only for such a conflict, search the finite
 * set of legal integer cuts, minimizing squared changes to the pacing result.
 */
function fitDialogueWindows(entries: ProjectionEntry[], shots: ProjectionShotInput[], target: number, min: number, max: number): boolean {
  const fits = shots.map(shot => {
    const meter = speechMeter(shot), windows = dialogueWindows(shot, meter);
    return (seconds: number) => fitsDialogueWindows(windows, seconds, meter.limit);
  });
  if (entries.every((entry, i) => fits[i]!(entry.seconds))) return true;
  const suffix = [0];
  for (let i = entries.length - 1; i >= 0; i--) {
    suffix.push(suffix.at(-1)! + Math.max(min, entries[i]!.voiceFloorSeconds));
  }
  let states = new Map([[0, { cost: 0, values: [] as number[] }]]);
  for (const [i, entry] of entries.entries()) {
    const next = new Map<number, { cost: number; values: number[] }>();
    for (const [spent, state] of states) {
      const rest = entries.length - i - 1;
      const lo = Math.max(min, entry.voiceFloorSeconds, target - spent - rest * max);
      const hi = Math.min(max, target - spent - suffix[rest]!);
      for (let d = lo; d <= hi; d++) {
        if (!fits[i]!(d)) continue;
        const cost = state.cost + (d - entry.seconds) ** 2;
        if ((next.get(spent + d)?.cost ?? Infinity) <= cost) continue;
        next.set(spent + d, { cost, values: [...state.values, d] });
      }
    }
    states = next;
  }
  const solution = states.get(target);
  if (!solution) return false;
  entries.forEach((entry, i) => { entry.seconds = solution.values[i]!; });
  return true;
}

/** Integer seconds with d[i] ≥ max(modelMin, voiceFloor[i]), d[i] ≤ modelMax and Σd = target. */
export function projectShotDurations(shots: ProjectionShotInput[], options: ProjectionOptions): ProjectionResult {
  const min = Number(options.minSeconds ?? 4);
  const max = Number(options.maxSeconds ?? 30);
  const target = Math.round(Number(options.targetSeconds));
  if (!Number.isSafeInteger(target) || target <= 0) {
    throw new TypeError(`[duration-projection] targetSeconds 必须为正数，收到 ${options.targetSeconds}`);
  }
  if (!Number.isSafeInteger(min) || min <= 0 || !Number.isSafeInteger(max) || min > max) {
    throw new TypeError(`[duration-projection] 非法整数秒范围 [${min}, ${max}]`);
  }
  verifyShotIds(shots.map(shot => shot.shotId));
  const entries: ProjectionEntry[] = shots.map(shot => {
    const plan = readShotPlan(shot);
    if (!plan) throw new Error(`DURATION_PLAN_MISSING: ${shot.shotId} 缺少可验证的计划时长或起止区间`);
    const floor = computeVoiceFloor(shot, shot.emotion ?? shot.mood);
    return {
      shotId: shot.shotId,
      ...plan,
      seconds: options.enforceVoiceFloor === false ? min : Math.max(min, floor.seconds),
      voiceFloorSeconds: floor.seconds,
      floorDriver: floor.driver,
      raised: false,
      lowered: false,
    };
  });
  const lowerSum = entries.reduce((sum, entry) => sum + entry.seconds, 0);
  const capacity = shots.length * max;

  if (entries.length * min > target) {
    return {
      ok: false, error: "INFEASIBLE", reason: "model-floor-exceeds-target",
      overloadSeconds: entries.length * min - target, entries,
      suggestions: [`${entries.length} 镜 × 模型下限 ${min}s > 目标 ${target}s，请重新规划镜数或片长`],
    };
  }
  const oversizedVoices = entries.filter((entry) => options.enforceVoiceFloor !== false && entry.voiceFloorSeconds > max);
  if (oversizedVoices.length > 0) {
    return {
      ok: false,
      error: "INFEASIBLE",
      reason: "voice-floor-exceeds-model",
      overloadSeconds: Math.max(...oversizedVoices.map((entry) => entry.voiceFloorSeconds - max)),
      entries,
      suggestions: [
        ...oversizedVoices.map((entry) => `${entry.shotId} 台词硬下限 ${entry.voiceFloorSeconds}s > 单镜模型上限 ${max}s`),
        "按原意重新创作较短台词或重新规划分镜；不得截断台词、压低硬下限或静默加快语速",
      ],
    };
  }

  if (lowerSum > target) {
    const overload = lowerSum - target;
    return {
      ok: false,
      error: "INFEASIBLE",
      reason: "voice-floor-exceeds-target",
      overloadSeconds: overload,
      entries,
      suggestions: [
        `台词硬下限合计 ${lowerSum}s > 目标 ${target}s（超载 ${overload}s）`,
        `可执行修复：① 精简台词（约删 ${Math.ceil(overload * loadSpeechRate().NORMAL)} 字）；② 目标总时长加至 ${lowerSum}s；③ 减少镜头数`,
      ],
    };
  }
  if (capacity < target) {
    return {
      ok: false,
      error: "INFEASIBLE",
      reason: "capacity-below-target",
      overloadSeconds: target - capacity,
      entries,
      suggestions: [
        `${shots.length} 镜 × 上限 ${max}s = ${capacity}s < 目标 ${target}s`,
        `可执行修复：① 目标总时长降至 ${capacity}s 以内；② 增加镜头数至 ${Math.ceil(target / max)} 镜`,
      ],
    };
  }

  fitPacing(entries, target, max);
  if (options.enforceVoiceFloor !== false && !fitDialogueWindows(entries, shots, target, min, max)) {
    return {
      ok: false, error: "INFEASIBLE", reason: "dialogue-windows-infeasible",
      overloadSeconds: 0, entries,
      suggestions: ["台词分句窗口与目标时长冲突，请重新安排镜头和台词节奏"],
    };
  }

  for (const entry of entries) {
    entry.raised = entry.seconds > entry.planSeconds;
    entry.lowered = entry.seconds < entry.planSeconds;
  }
  return {
    ok: true,
    entries,
    totalSeconds: entries.reduce((sum, entry) => sum + entry.seconds, 0),
    raisedShotIds: entries.filter((entry) => entry.raised).map((entry) => entry.shotId),
  };
}

/**
 * 把投影结果写回镜头：**同时**更新顶层 duration 与 timing{start,duration,end}
 * （消除 `phase-3-prompt-fusion.js:280-289` 引入的双字段分叉）。
 */
export function applyProjectedDurations<T extends { shotId?: string; duration?: number; timing?: { start?: number; duration?: number; end?: number } }>(
  shots: T[],
  entries: ProjectionEntry[]
): T[] {
  verifyShotIds(entries.map(entry => entry.shotId));
  verifyShotIds(shots.map((shot, index) => String(shot.shotId ?? index)));
  if (entries.length !== shots.length) throw new Error("DURATION_SHOT_ID_INVALID: 镜头与投影条数不一致");
  const byId = new Map(entries.map((entry) => [entry.shotId, entry]));
  let cursor = 0;
  return shots.map((shot, index) => {
    const entry = byId.get(String(shot.shotId ?? index));
    if (!entry) throw new Error("DURATION_SHOT_ID_INVALID: 逐镜时长与来源标识不匹配");
    const seconds = entry.seconds;
    const next = {
      ...shot,
      duration: seconds,
      timing: { ...shot.timing, start: cursor, duration: seconds, end: cursor + seconds },
    } as T;
    cursor += seconds;
    return next;
  });
}
