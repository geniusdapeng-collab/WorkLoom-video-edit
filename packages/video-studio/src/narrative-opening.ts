import { isDeepStrictEqual } from "node:util";
import { bindNoCastFusion, noCastNarrative } from "./no-cast-projection.js";

/** Opening action and a generated title card are independent decisions. This
 * policy is attached only to a new narrative system, never to shared prototypes. */
type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const retired = ["title_content", "subtitle_content", "title_animation", "title_font_design", "opening_audio_design"];
const titleKeys = new Set(["title", "subtitle", "mainTitle", "subTitle", "titleOverlay", "title_overlay", "titleOverlayString",
  "主标题", "副标题", "标题动画", "字体设计", "开场音效", "标题叠加",
  ...retired, ...retired.map(key => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()))]);
const labels = /【(?:主标题内容|副标题内容|标题动画设计|标题字体设计|开场音频设计)】|待片头优化器生成/u;

export function assertNarrativeTitleFree(value: unknown): asserts value is Row[] {
  if (!Array.isArray(value) || !value.length) throw new Error("NARRATIVE_OPENING_INVALID: 缺少正式逐镜结构");
  for (const [i, shot] of value.entries()) {
    if (!record(shot) || (shot.fields !== undefined && !record(shot.fields))) {
      throw new Error("NARRATIVE_OPENING_INVALID: 逐镜字段结构异常");
    }
    for (const row of [shot, shot.fields, shot.opening, shot._openingDesign, record(shot.blueprint) ? shot.blueprint.opening : null]) {
      if (!record(row)) continue;
      if (Object.entries(row).some(([key, item]) => titleKeys.has(key) && item != null
        && !(typeof item === "string" && !item.trim()))
        || [row.prompt, row.enhanced_prompt, row.enhancedPrompt, row.visualPrompt, row.renderPrompt].some(text => typeof text === "string" && labels.test(text))) {
        throw new Error("NARRATIVE_TITLE_CONFLICT: 第 " + (i + 1) + " 镜出现禁用的片头字段");
      }
    }
  }
}

export function narrativePackageCheck(check: { pass: boolean; issues: string[] }) {
  const issues = check.issues.filter(issue => issue !== "作品缺片头镜头（执行纪律：每部作品必须含片头，含主/副标题与片头动效5专属字段）");
  return issues.length === check.issues.length ? check : { ...check, issues, pass: issues.length === 0 };
}

function titleOnly(issue: string): boolean {
  return issue === "Opening shot missing: title" || issue === "Opening shot missing: subtitle"
    || issue === "Opening fields not yet generated (will be filled by OpeningTitleOptimizer): " + retired.join(", ")
    || issue === "Opening exclusive fields missing: " + retired.join(", ") + " (use OpeningTitleOptimizer to generate)";
}

/** The two native passes flatten fields, including on ordinary content shots.
 * Validate with the native guard and retain the original nested model data
 * through both passes. Never reconstruct it from a later prompt or report. */
function bindFields(guard: Row, protect: Protect) {
  const check = guard.check, normalize = guard.normalizeAndValidate;
  if (typeof check !== "function" || typeof normalize !== "function") throw new Error("NARRATIVE_OPENING_GUARD_INVALID");
  let first: { id: string; duration: number; fields: Row }[] | undefined;
  const verify = (shots: Row[], compareFields: boolean) => {
    const seen = new Set<string>();
    if (first && first.length !== shots.length) throw new Error("NARRATIVE_OPENING_COUNT_CHANGED");
    return shots.map((shot, index) => {
      const id = shot.shotId ?? shot.shot_id;
      const { duration, fields } = shot;
      if (typeof id !== "string" || !id.trim() || seen.has(id)
        || (shot.shot_id !== undefined && shot.shot_id !== id)
        || (first && first[index]?.id !== id)) throw new Error("NARRATIVE_OPENING_ID_CHANGED");
      seen.add(id);
      if (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0
        || (first && first[index]?.duration !== duration)) throw new Error("NARRATIVE_OPENING_DURATION_CHANGED");
      if (!record(fields) || !Object.keys(fields).length
        || (compareFields && first && !isDeepStrictEqual(first[index]?.fields, fields))) {
        throw new Error("NARRATIVE_OPENING_FIELDS_INVALID: " + id);
      }
      return { id, duration, fields };
    });
  };
  guard.normalizeAndValidate = (shots: unknown, context: unknown) => protect(() => {
    assertNarrativeTitleFree(shots);
    const current = verify(shots, true);
    const args = [shots, context];
    const result = Reflect.apply(check, guard, args);
    if (!Array.isArray(result?.report?.details) || result.report.details.length !== shots.length
      || !Array.isArray(result.shots) || result.shots.length !== shots.length) throw new Error("NARRATIVE_OPENING_GUARD_INVALID");
    const details = result.report.details.map((detail: { errors: string[]; warnings: string[] }) => {
      const errors = detail.errors.filter(issue => !titleOnly(issue));
      return { ...detail, errors, warnings: detail.warnings.filter(issue => !titleOnly(issue)), passed: errors.length === 0 };
    });
    const errors = details.flatMap((d: { errors: string[] }) => d.errors);
    if (errors.length) throw new Error("NARRATIVE_OPENING_CONTENT_INVALID: " + errors.join(", "));
    const preserved = result.shots.map((normalized: Row, i: number) => {
      const original = shots[i]!;
      const entry = current[i]!;
      if (normalized.shotId !== entry.id) throw new Error("NARRATIVE_OPENING_ID_CHANGED");
      if (normalized.duration !== entry.duration) throw new Error("NARRATIVE_OPENING_DURATION_CHANGED");
      return { ...normalized, fields: structuredClone(entry.fields), sceneType: original.sceneType ?? normalized.sceneType,
        timeline: original.timeline ?? normalized.timeline };
    });
    first ??= structuredClone(current);
    return { shots: preserved, report: { ...result.report, passed: true, details, errors, warnings: details.flatMap((d: { warnings: string[] }) => d.warnings),
      summary: { ...result.report.summary, fixedShots: 0 } } };
  });
  return (shots: Row[], prompts: Row[]) => {
    const entries = verify(shots, true);
    first ??= structuredClone(entries);
    verify(prompts, false); // Prompt fields have their own G6 and G7 byte checks.
  };
}

/** The native assembler mutates its inputs during refinement. Keep its output
 * prompt and all native checks, while isolating the model fields for handoff.
 * At Layer2 the engine references the original agent again, outside Phase3. */
function bindAssembly(engine: Row, metadata: unknown, protect: Protect) {
  const assemble = engine.assemblePromptFromFields;
  if (typeof assemble !== "function") throw new Error("NARRATIVE_OPENING_ASSEMBLER_UNAVAILABLE");
  engine.assemblePromptFromFields = (shot: Row, fields: Row, ratio: string) => protect(() => {
    const receiver = Object.create(engine) as Row;
    if (noCastNarrative(metadata)) {
      if (!record(engine.agents) || !record(engine.agents.promptFusion)) throw new Error("NARRATIVE_OPENING_ASSEMBLER_UNAVAILABLE");
      const scoped = Object.create(engine.agents.promptFusion) as Row;
      bindNoCastFusion(scoped, metadata);
      receiver.agents = { ...engine.agents, promptFusion: scoped };
    }
    const copy = structuredClone({ ...shot, fields });
    const prompt = Reflect.apply(assemble, receiver, [copy, copy.fields, ratio]);
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("NARRATIVE_OPENING_EMPTY_PROMPT");
    assertNarrativeTitleFree([{ prompt }]);
    return prompt;
  });
}

type Protect = <T>(operation: () => T) => T;

/** The pinned native QualityGate assigns S00 two extra title-only checks.
 * Leave actual content flags, native scores and the PRD threshold intact. */
function bindQuality(quality: Row, protect: Protect) {
  const run = quality.run;
  if (typeof run !== "function") throw new Error("NARRATIVE_OPENING_QUALITY_INVALID");
  quality.run = (shots: unknown, prd: Row | null = null) => protect(() => {
    assertNarrativeTitleFree(shots);
    const result = Reflect.apply(run, quality, [shots, prd]);
    if (!Array.isArray(result?.checks) || result.checks.length !== shots.length) throw new Error("NARRATIVE_OPENING_QUALITY_INVALID");
    if (!shots.some(shot => shot.shotId === "S00")) return result;
    const delivery = prd?.deliveryStandard;
    const criteria = (record(delivery) && delivery.acceptanceCriteria) || prd?.acceptanceCriteria;
    if (criteria && !record(criteria)) throw new Error("NARRATIVE_OPENING_QUALITY_INVALID");
    const threshold = record(criteria) ? Math.round((Number(criteria.visual || 0.75) + Number(criteria.narrative || 0.75)) / 2 * 100) : 30;
    const checks: Row[] = result.checks.map((item: Row, i: number) => {
      if (item.shotId !== shots[i]?.shotId) throw new Error("NARRATIVE_OPENING_ID_CHANGED");
      if (item.shotId !== "S00") return item;
      const passed = ["hasScene", "hasMood", "hasCamera", "hasLighting", "hasAction", "hasTimeline", "hasBackgroundSound",
        "hasPrompt", "withinLimit"].every(key => item[key] === true)
        && item.hasPlaceholder === false && Number(item.overallScore) >= threshold;
      return { ...item, hasAudioLayer: null, hasTitleOverlay: null, passed,
        applicability: { audioLayer: "not_applicable", titleOverlay: "not_applicable" } };
    });
    const failed = checks.filter(c => c.passed !== true);
    return { ...result, checks, passed: !failed.length, passedCount: checks.length - failed.length,
      failedFields: failed.map(c => ({ shotId: c.shotId, overallScore: c.overallScore,
        failed: Object.entries(c).filter(([key, value]) => key.startsWith("has") && value === false).map(([key]) => key) })) };
  });
}

export function bindNarrativeOpening(system: object, metadata?: unknown) {
  const owner = system as Row, engine = owner.productionEngine;
  if (!record(engine) || !record(engine.phase1) || typeof engine.phase1._shouldGenerateOpening !== "function"
    || !record(engine.qualityGate) || !record(owner.fieldGuard) || typeof owner._optimizeOpeningTitle !== "function" || typeof owner._generatePromptsReport !== "function") {
    throw new Error("NARRATIVE_OPENING_BRIDGE_UNAVAILABLE");
  }
  // The native entry catches field and optimizer exceptions as warnings. Keep
  // the original failure visible to Studio before review and at final return.
  let failure: { error: unknown } | undefined;
  const protect: Protect = operation => {
    try { return operation(); }
    catch (error) { failure ??= { error }; throw error; }
  };
  const verifyPair = bindFields(owner.fieldGuard, protect);
  bindAssembly(engine, metadata, protect);
  bindQuality(engine.qualityGate, protect);
  engine.phase1._shouldGenerateOpening = () => false;
  owner._shouldUseTitleCard = () => false;
  owner._optimizeOpeningTitle = async (production: Row) => protect(() => {
    assertNarrativeTitleFree(production.shots);
    assertNarrativeTitleFree(production.prompts);
    verifyPair(production.shots, production.prompts);
  });
  // The native formatter invents five placeholders for S00/opening and expands
  // moods into facial expressions. Show the exact model text to G6 instead.
  owner._generatePromptsReport = (prompts: unknown) => {
    assertNarrativeTitleFree(prompts);
    const lines = ["# 提示词审核报告", "本次不制作片头卡。保留开场动作及每镜 25 个内容字段，以下是逐镜提示词原文。"];
    for (const row of prompts) {
      if (typeof row.prompt !== "string" || !row.prompt.trim()) throw new Error("NARRATIVE_OPENING_EMPTY_PROMPT");
      const fence = "~".repeat(Math.max(3, ...(row.prompt.match(/~+/g) ?? []).map(x => x.length + 1)));
      lines.push("### " + String(row.shotId) + "（" + String(row.sceneType) + "，" + String(row.duration) + " 秒）",
        fence + "text", row.prompt, fence);
    }
    return lines.join("\n\n");
  };
  return () => { if (failure) throw failure.error; };
}
