import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ConfirmationHandler } from "./confirmation.js";
import { assertNoSpokenPromptPackage } from "./frozen-speech-policy.js";
import { assertNarrativeTitleFree } from "./narrative-opening.js";
import { noCastNarrative } from "./no-cast-projection.js";
import { parseStrictSceneJsonObject } from "./scene-json-comma-recovery.js";
import { normalizeDiscoveryTiming } from "./requirement-contract.js";
import { bindCinematicPlan, planCinematicSkills, readCinematicDirectives, revisionCameraDirection } from "./cinematic-skill-policy.js";
import { verifiedCinematicRegistry } from "./vendor-compat.js";
import { writingView } from "./visual-grounding.js";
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

export type CutDirection = Readonly<{ pin: string; continuity: string;
  cuts: readonly Readonly<{ shotId: string; note: string }>[] }>;

// Operator-side blocking notes for an isolated, already source-bound revision.
// These are creative references only. No replacement prompt, clock or asset.
function readDirection(raw: string | undefined, source: NarrativeDraft): CutDirection | undefined {
  if (raw === undefined) return;
  const value = raw.length <= 64_000 ? parseStrictSceneJsonObject(raw) : undefined;
  const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.length <= 600
    && !/[\p{Cc}\p{Zl}\p{Zp}【】]|:\/\/|data:|\d+\s*(?:秒|fps|s\b|p\b)|\d+\s*[:：]\s*\d+|[零一二两三四五六七八九十半]\s*秒/iu.test(v);
  requireDraft(value && Object.keys(value).length === 3 && typeof value.pin === "string"
    && value.pin === process.env.WORKLOOM_HAPPYWAN_REVISION && text(value.continuity)
    && Array.isArray(value.cuts) && value.cuts.length === source.shots.length, "NOTES");
  const parts = value.pin.split("/");
  requireDraft(parts.length === 6 && parts[0] && parts[1] && parts[2] === source.projectId
    && parts[3] === String(source.sourceAttempt) && parts[4] === source.sourceOutputSha256
    && /^[1-9]\d*$/u.test(parts[5]!) && Number.isSafeInteger(Number(parts[5]))
    && Number(parts[5]) > source.sourceAttempt, "NOTES_PIN");
  const cuts = value.cuts.map((item, i) => {
    requireDraft(row(item) && Object.keys(item).length === 2 && typeof item.shotId === "string"
      && item.shotId === source.shots[i]!.shotId && text(item.note), "NOTES_CUT");
    return Object.freeze({ shotId: item.shotId, note: item.note });
  });
  return Object.freeze({ pin: value.pin, continuity: value.continuity, cuts: Object.freeze(cuts) });
}

/** Reuse the current discovery rule on legacy model hypotheses only. Bind
 * both full lists to their structured originals, including labels and order.
 * Never search and replace arbitrary text in a customer brief or a scene. */
export function revisionAudience(stages: Row, originals: NarrativeDraft["reports"], target: number) {
  const reports = { ...originals }, changed: string[] = [];
  const discovery = stages.requirementDiscovery, generation = stages.prdGeneration;
  if (!row(discovery) || !row(discovery.data) || !row(discovery.data.audienceProfile)) return { reports, changed };
  const audience = discovery.data.audienceProfile;
  const projected = structuredClone(audience);
  normalizeDiscoveryTiming(target, structuredClone(discovery.data.sceneStructure), projected, [], true);
  for (const [field, header, label] of [
    ["emotionTriggers", "**情绪触发点**", "- **情绪触发**："],
    ["contentExpectations", "**内容期望**", "- **内容期望**："],
  ] as const) {
    const before = audience[field], after = projected[field];
    if (isDeepStrictEqual(before, after)) continue;
    requireDraft(Array.isArray(before) && Array.isArray(after) && before.length === after.length
      && before.every(s => typeof s === "string" && !!s.trim() && !/[\r\n]/u.test(s))
      && row(generation) && row(generation.data) && row(generation.data.audienceProfile)
      && isDeepStrictEqual(before, generation.data.audienceProfile[field]), "AUDIENCE_PROFILE");
    for (const gate of ["G3_INSIGHT", "G4_PRD"] as const) {
      const format = (items: string[]) => gate === "G3_INSIGHT"
        ? header + "\n" + items.map((s, i) => String(i + 1) + ". " + s).join("\n")
        : label + items.join(", ");
      const source = "\n" + reports[gate] + "\n";
      const needle = "\n" + format(before) + "\n";
      const offset = source.indexOf(needle);
      requireDraft(offset >= 0 && offset === source.lastIndexOf(needle), "AUDIENCE_REPORT");
      const headings = source.split("\n").filter(line => gate === "G3_INSIGHT"
        ? line.trim() === header : line.trimStart().startsWith(label));
      const tail = source.slice(offset + needle.length - 1, -1);
      requireDraft(headings.length === 1 && (gate !== "G3_INSIGHT" || !/^\s*\d+[.)、]/u.test(tail)), "AUDIENCE_REPORT");
      reports[gate] = source.slice(1, offset + 1) + format(after) + tail;
    }
    changed.push(field);
  }
  return { reports, changed };
}

/** Reuse a valid plan as a unit, including deliberate opt-outs. Reopen
 * selection only when the whole source predates per-shot instruction binding.
 * Do not feed archived camera settings, aliases or discarded designs back
 * into a new photography pass. No extra model calls are made on this route. */
async function revisionPhotography(shots: Row[], metadata: Row, direction?: CutDirection) {
  const bound = shots.map(shot => Object.hasOwn(shot, "_cinematicDirectives")
    || (row(shot._workloomSkillPlan) && Object.hasOwn(shot._workloomSkillPlan, "directiveHash"))
    || (row(shot._workloomFusion) && (Object.hasOwn(shot._workloomFusion, "directiveHash")
      || shot._workloomFusion.schemaVersion !== "workloom.phase3-fusion/v1")));
  if (bound.some(Boolean)) {
    requireDraft(bound.every(Boolean), "PARTIAL_SKILL_PLAN");
    for (const shot of shots) {
      requireDraft(row(shot._workloomSkillPlan) && Array.isArray(shot._cinematicDirectives), "INVALID_SKILL_PLAN");
      requireDraft(readCinematicDirectives(shot).every(d => d.domain === "cinematography"), "INVALID_SKILL_PLAN");
    }
    return { prompts: structuredClone(shots), origin: "preserved" };
  }
  const brief = row(metadata.brief) ? metadata.brief : {};
  const sources = shots.map(({ shotId, duration, fields }, index) => {
    const draft = writingView(fields as Row, brief);
    const { mood, action, scene, character, props } = draft;
    const note = direction?.cuts[index]?.note;
    const camera_movement = revisionCameraDirection(note ?? draft.camera_movement);
    return { shotId, duration, fields: note
      ? { mood, action: note, camera_movement }
      : { mood, action, scene, character, props, camera_movement } };
  });
  const { router, registryHash } = verifiedCinematicRegistry();
  const plan = await planCinematicSkills(sources, brief, router, { noCast: true, registryHash });
  const prompts = shots.map(shot => bindCinematicPlan(structuredClone(shot), plan.get(String(shot.shotId))!));
  return { prompts, origin: "legacy-reselection", registryHash };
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
  const { shots, reports, stages: oldStages } = structuredClone({ shots: source.shots, reports: source.reports, stages: source.stages });
  const raw = process.env.WORKLOOM_HAPPYWAN_CUT_NOTES;
  const direction = readDirection(raw, source);
  const identity = { sourceAttempt: source.sourceAttempt, sourceOutputSha256: source.sourceOutputSha256,
    sourceStageRunId: source.sourceStageRunId, sourceRunId: source.runId, projectId };
  const system = input.system as Row;
  const guard = system.pipelineGuard;
  const confirmPrompts = system._confirmPrompts, confirmFinal = system._confirmPreproductionResult;
  requireDraft(row(guard) && guard.enabled === true && guard.strictMode === true && typeof guard.check === "function"
    && typeof confirmPrompts === "function" && typeof confirmFinal === "function", "NATIVE_UNAVAILABLE");
  const reportDirection = system._reportDirection;
  requireDraft(typeof reportDirection === "function", "DIRECTION_UNAVAILABLE");
  const check = guard.check;
  requireDraft(shots.length && new Set(shots.map(s => s.shotId)).size === shots.length
    && shots.every(s => typeof s.shotId === "string" && s.shotId.trim() && row(s.fields)
      && typeof s.prompt === "string" && s.prompt.trim() && typeof s.duration === "number"
      && Number.isSafeInteger(s.duration) && s.duration >= input.min && s.duration <= input.max)
    && shots.reduce((n, s) => n + Number(s.duration), 0) === target, "TIMING");
  requireDraft(reviews.every(([key]) => typeof reports[key] === "string" && reports[key].trim()), "REPORTS");
  const revision = revisionAudience(oldStages, reports, target);
  assertNarrativeTitleFree(shots);
  assertNoSpokenPromptPackage(shots, "REVISION_SOURCE");
  const current = async () => {
    await source.assertCurrent();
    requireDraft(enabled() && raw === process.env.WORKLOOM_HAPPYWAN_CUT_NOTES
      && (!direction || direction.pin === process.env.WORKLOOM_HAPPYWAN_REVISION)
      && isDeepStrictEqual(shots, source.shots) && isDeepStrictEqual(reports, source.reports) && isDeepStrictEqual(oldStages, source.stages)
      && guard.enabled === true && guard.strictMode === true && guard.check === check, "CHANGED");
  };
  const stages: Row = { narrativeRevision: { ...identity, ...(direction ? { direction } : {}),
    audienceProjection: revision.changed,
    reused: ["story", "shotOrder", "duration", "draftFields"] } };
  const confirmations: Row = {};
  const rejected = (): PreproductionResult => ({ success: false, stages, confirmations });
  const started = Date.now();
  const header = "本轮为镜头提示词修订。沿用原剧本与原剪辑时长，重审以下完整新稿和修订边界。"
    + (revision.changed.length ? "已按本片实际长度将模型受众假设中的不适用时段改为场景节点，客户原文及场景时长不变。" : "")
    + "修订聚焦同一主体外观、空间焦点、动作和运镜时段、原声的连续性，不新增镜头或人物。\n"
    + "本次从剧本动作与物件重做曝光、构图与镜内切分。先锁定首个清晰外观，再从上一镜终态向前推进；原稿的控制参数和通用人像模板均不作新镜头指令。请核验前后镜是否有相互冲突的物理要求。\n"
    + "原分镜时长（秒）：" + JSON.stringify(shots.map(s => [s.shotId, s.duration]))
    + (direction ? "\n本次送审的连戏说明仅用于摄影和动作衔接，仍须服从原始需求。\n"
      + JSON.stringify({ continuity: direction.continuity, cuts: direction.cuts }) : "");
  for (const [gate, type, key] of reviews) {
    await current();
    const verdict = await handler({ type, content: header + "\n\n" + revision.reports[gate], runId: null });
    confirmations[key] = verdict;
    if (verdict.approved !== true || verdict.fatal) return rejected();
  }
  await current();
  const { prompts, ...photography } = await revisionPhotography(shots, metadata, direction);
  stages.revisionPhotography = photography;
  const expected = structuredClone(prompts.map(s => s._workloomSkillPlan));
  const g6: unknown = await Reflect.apply(confirmPrompts, system, [prompts, direction, current]);
  // This route bypasses vendor.create(). Verify exactly what reached G6
  // against the earlier, independent binding. Never patch approved text.
  const observed: Row = { productionEngine: {} };
  await Reflect.apply(reportDirection, system, [
    { prompts, stages: { skillPrematch: expected } },
    { stages: observed }, row(g6) && g6.approved === true && !g6.fatal,
  ]);
  for (const key of ["directorSkills", "directorOptimization", "skillPrematch"]) {
    if (observed[key] !== undefined) stages[key] = observed[key];
  }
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
