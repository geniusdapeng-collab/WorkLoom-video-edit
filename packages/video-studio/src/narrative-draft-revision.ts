import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ConfirmationHandler } from "./confirmation.js";
import { assertNoSpokenPromptPackage } from "./frozen-speech-policy.js";
import { assertNarrativeTitleFree } from "./narrative-opening.js";
import { noCastNarrative } from "./no-cast-projection.js";
import type { PreproductionResult } from "./studio.js";

type Row = Record<string, unknown>;
const row = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
function requireDraft(value: unknown, why: string): asserts value {
  if (!value) throw new Error("NARRATIVE_REVISION_" + why);
}

const reviews = [
  ["G2_THEME", "creative-theme", "creativeTheme"],
  ["G3_INSIGHT", "requirement-list", "requirementList"],
  ["G4_PRD", "prd", "prd"],
] as const;
export interface NarrativeDraft {
  projectId: string;
  sourceAttempt: number;
  sourceOutputSha256: string;
  sourceStageRunId: string;
  runId: string;
  reports: Record<typeof reviews[number][0], string>;
  shots: Row[];
  stages: Row;
  assertCurrent: () => Promise<void>;
}

/** An archive is creative input only. Run today's reviews over the actual
 * reports. Use the normal Studio writer, compiler and final guard. */
export async function reviseNarrativeDraft(input: {
  source: NarrativeDraft; projectId: string; metadata: Row; workDir: string; target: number;
  min: number; max: number; handler: ConfirmationHandler; system: object;
}): Promise<PreproductionResult> {
  const { source, projectId, metadata, target, handler, workDir } = input;
  const enabled = () => process.env.WORKLOOM_HAPPYWAN_TIMED_PROJECT === projectId
    && process.env.PROMPT_CONTRACT_V2 === "enforce" && noCastNarrative(metadata);
  requireDraft(enabled() && projectId && source.projectId === projectId && source.runId && source.sourceStageRunId
    && Number.isSafeInteger(source.sourceAttempt) && source.sourceAttempt > 0
    && /^[a-f0-9]{64}$/u.test(source.sourceOutputSha256), "SCOPE");
  const { shots, reports } = structuredClone({ shots: source.shots, reports: source.reports });
  const identity = { sourceAttempt: source.sourceAttempt, sourceOutputSha256: source.sourceOutputSha256,
    sourceStageRunId: source.sourceStageRunId, sourceRunId: source.runId, projectId };
  const system = input.system as Row;
  const guard = system.pipelineGuard;
  const confirmPrompts = system._confirmPrompts, confirmFinal = system._confirmPreproductionResult;
  requireDraft(row(guard) && guard.enabled === true && guard.strictMode === true && typeof guard.check === "function"
    && typeof confirmPrompts === "function" && typeof confirmFinal === "function", "NATIVE_UNAVAILABLE");
  const check = guard.check;
  requireDraft(shots.length && new Set(shots.map(s => s.shotId)).size === shots.length
    && shots.every(s => typeof s.shotId === "string" && s.shotId.trim() && row(s.fields)
      && typeof s.prompt === "string" && s.prompt.trim() && typeof s.duration === "number"
      && Number.isSafeInteger(s.duration) && s.duration >= input.min && s.duration <= input.max)
    && shots.reduce((n, s) => n + Number(s.duration), 0) === target, "TIMING");
  requireDraft(reviews.every(([key]) => typeof reports[key] === "string" && reports[key].trim()), "REPORTS");
  assertNarrativeTitleFree(shots);
  assertNoSpokenPromptPackage(shots, "REVISION_SOURCE");
  const current = async () => {
    await source.assertCurrent();
    requireDraft(enabled() && isDeepStrictEqual(shots, source.shots) && isDeepStrictEqual(reports, source.reports)
      && guard.enabled === true && guard.strictMode === true && guard.check === check, "CHANGED");
  };
  const stages: Row = { narrativeRevision: { ...identity, reused: ["story", "shotOrder", "duration", "draftFields"] } };
  const confirmations: Row = {};
  const rejected = (): PreproductionResult => ({ success: false, stages, confirmations });
  const started = Date.now();
  const header = "本轮为镜头提示词修订。沿用原剧本与原剪辑时长，重审以下完整原件和修订边界。"
    + "修订聚焦同一主体外观、空间焦点、动作和运镜时段、原声的连续性，不新增镜头或人物。\n"
    + "本次从剧本动作与物件重做曝光、构图与镜内切分。先锁定首个清晰外观，再从上一镜终态向前推进；原稿的控制参数和通用人像模板均不作新镜头指令。请核验前后镜是否有相互冲突的物理要求。\n"
    + "原分镜时长（秒）：" + JSON.stringify(shots.map(s => [s.shotId, s.duration]));
  for (const [gate, type, key] of reviews) {
    await current();
    const verdict = await handler({ type, content: header + "\n\n" + reports[gate], runId: null });
    confirmations[key] = verdict;
    if (verdict.approved !== true || verdict.fatal) return rejected();
  }
  await current();
  const prompts = structuredClone(shots);
  const g6 = await Reflect.apply(confirmPrompts, system, [prompts]);
  requireDraft(row(g6), "PROMPT_VERDICT");
  confirmations.prompts = g6;
  if (g6.approved !== true || g6.fatal) return rejected();
  const sameCuts = () => prompts.length === shots.length && prompts.every((s, i) =>
    s.shotId === shots[i]!.shotId && s.duration === shots[i]!.duration && s.sceneType === shots[i]!.sceneType
    && row(s.fields) && !isDeepStrictEqual(s.fields, shots[i]!.fields)
    && typeof s.prompt === "string" && s.prompt.trim() && s.prompt !== shots[i]!.prompt);
  requireDraft(sameCuts(), "STALE_OR_DRIFTED");
  await current();
  const reviewed = structuredClone(prompts);
  const production = { shots: reviewed, prompts };
  const g7 = await Reflect.apply(confirmFinal, system, [production, null, { effective: Date.now() - started }, confirmations]);
  requireDraft(row(g7), "FINAL_VERDICT");
  confirmations.preproduction = g7;
  if (g7.approved !== true || g7.fatal) return rejected();
  await current();
  requireDraft(sameCuts() && isDeepStrictEqual(reviewed, prompts), "G7_DRIFT");
  assertNarrativeTitleFree(prompts);
  assertNoSpokenPromptPackage(prompts, "REVISION_FINAL");
  // The guard may annotate generate_audio. Never give it the accepted bytes to modify.
  guard.logPath = join(workDir, "pipeline-guard", randomUUID() + ".json");
  const result = Reflect.apply(check, guard, [structuredClone(prompts), { strictMode: true }]);
  requireDraft(row(result) && result.pass === true && Array.isArray(result.errors) && !result.errors.length, "GUARD");
  stages.pipelineGuard = result;
  stages.productionEngine = { shots: reviewed, prompts, mode: "timed-narrative-revision" };
  return { success: true, ...production, stages, confirmations };
}
