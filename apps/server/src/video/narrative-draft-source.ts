/** Same-project, explicit history for a new creative pass. Never returns an
 * approval, transport request, render qualification or a reusable gate. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { assertSystemAutoApprovalReceipt } from "@workloom/pipeline-control";
import { VIDEO_SYSTEM_AUTO_APPROVAL_POLICY as policy } from "@hyperreality/video-pipeline";
import {
  compilePromptShot, isNoSpeechDeclaration, promptContractManifestHash, readCinematicDirectives, sha256Json,
  SHOT_FIELD_SCHEMA_V2, type PromptContract,
} from "@hyperreality/video-studio";
import { verifiedResumeRequest } from "./archive-resume.js";
import { scopedQuery, type AppPool, type Scope } from "./gen/db.js";
import { parseSemanticQualityReview, SEMANTIC_QUALITY_CHECK_IDS } from "./prompt-quality-gate.js";

type Row = Record<string, unknown>;
type Input = {
  app: AppPool; scope: Scope; projectId: string; workDir: string; projectCreatedAt: string;
  currentAttempt: number; resumeRequest: unknown; resolvedMetadata: Row;
  sourceAttempt: number; sourceOutputSha256: string;
};
type Result = {
  reports: Record<"G2_THEME" | "G3_INSIGHT" | "G4_PRD", string>;
  shots: Row[]; stages: Row; runId: string; sourceStageRunId: string;
};
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const text = (v: unknown): v is string => typeof v === "string" && Boolean(v.trim());
const id = (v: unknown): v is string => text(v) && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}$/.test(v);
const empty = (v: unknown) => Array.isArray(v) && !v.length;

class DraftError extends Error {}
function check(value: unknown, label: string): asserts value {
  if (!value) throw new DraftError("NARRATIVE_DRAFT_SOURCE_" + label);
}
function row(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v), "OBJECT");
  return v as Row;
}
function rows(v: unknown, n?: number) {
  check(Array.isArray(v) && (n === undefined || v.length === n), "ARRAY");
  return v.map(row);
}
function shape(v: Row, keys: string) {
  const names = keys.split(" ");
  check(Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k)), "SCHEMA");
}
function parse(body: string) {
  return row(JSON.parse(body, (key, value) => {
    check(!["__proto__", "constructor", "prototype"].includes(key), "KEY");
    return value;
  }));
}

// Only internally constructed names reach the filesystem. Archived links are
// compared as data. Limit the actual read, including concurrent file growth.
async function read(file: string, sha: unknown) {
  check((sha === undefined || hash(sha)) && await realpath(file) === file, "PATH");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size > 0 && stat.size <= 8_000_000, "SIZE");
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const body = bytes.subarray(0, offset);
    check(offset === stat.size && (sha === undefined || digest(body) === sha)
      && await realpath(file) === file, "DIGEST");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
    check(text(content), "EMPTY");
    return content;
  } finally { await handle.close(); }
}

async function origin(input: Input, stem: string) {
  const { app, scope, projectId, sourceAttempt, currentAttempt, projectCreatedAt, sourceOutputSha256 } = input;
  check(id(scope.tenantId) && id(scope.workspaceId) && id(projectId) && hash(sourceOutputSha256)
    && Number.isSafeInteger(sourceAttempt) && sourceAttempt > 0 && Number.isSafeInteger(currentAttempt)
    && currentAttempt > sourceAttempt && text(projectCreatedAt) && path.isAbsolute(input.workDir), "SCOPE");
  // The caller holds the project lease. A newer failed attempt does not erase a
  // good creative source. Only the latest *running* claim can read it.
  const result = await scopedQuery<Row>(app, scope,
    "SELECT r.id,r.run_id,r.input_ref,r.output_ref,r.output_sha256,p.created_at AS project_created_at " +
    "FROM production_stage_runs r JOIN video_projects p ON p.workspace_id=r.workspace_id AND p.id=r.project_id " +
    "JOIN workspaces w ON w.id=p.workspace_id AND w.tenant_id=$1 " +
    "JOIN production_stage_runs c ON c.workspace_id=r.workspace_id AND c.project_id=r.project_id " +
    "AND c.stage_id=r.stage_id AND c.attempt=$5 AND c.pipeline_run_id IS NULL AND c.status='running' " +
    "WHERE r.workspace_id=$2 AND r.project_id=$3 AND r.attempt=$4 AND p.kind='narrative' " +
    "AND r.stage_id='preproduction' AND r.pipeline_run_id IS NULL AND r.status='done' " +
    "AND r.error_class IS NULL AND r.error_msg IS NULL AND r.finished_at IS NOT NULL AND r.output_sha256=$6 " +
    "AND NOT EXISTS (SELECT 1 FROM render_jobs j WHERE j.workspace_id=r.workspace_id AND j.project_id=r.project_id) " +
    "AND NOT EXISTS (SELECT 1 FROM production_qualifications q WHERE q.tenant_id=$1 " +
    "AND q.workspace_id=r.workspace_id AND q.project_id=r.project_id AND q.status <> 'failed') " +
    "AND NOT EXISTS (SELECT 1 FROM production_stage_runs n WHERE n.workspace_id=c.workspace_id " +
    "AND n.project_id=c.project_id AND n.stage_id=c.stage_id AND n.pipeline_run_id IS NULL AND n.attempt>c.attempt)",
    [scope.tenantId, scope.workspaceId, projectId, sourceAttempt, currentAttempt, sourceOutputSha256]);
  const source = result[0];
  check(result.length === 1 && source && id(source.id) && id(source.run_id)
    && source.input_ref === stem + ".input.json" && source.output_ref === stem + ".output.json"
    && source.output_sha256 === sourceOutputSha256 && source.project_created_at
    && new Date(source.project_created_at as Date | string).toISOString() === projectCreatedAt, "LEDGER");
  return { sourceStageRunId: source.id, runId: source.run_id };
}

function profile(input: Input, envelope: Row, scope: Scope & { projectId: string; runId: string }, list: Row, pack: Row) {
  const request = verifiedResumeRequest(envelope, {
    scope, attempt: input.sourceAttempt, createdAt: input.projectCreatedAt, isMarketing: false,
  });
  const body = row(envelope.input), metadata = input.resolvedMetadata;
  check(request && equal(request, input.resumeRequest) && equal(row(body.resumeSnapshot).request, request)
    && body.isMarketing === false && body.pipelineKind === "narrative"
    && text(body.intent) && (body.intent === request.intent || body.intent.startsWith(request.intent + "\n")), "REQUEST");
  shape(request.metadata, "brief customerOriginalIntent pipelineRoute");
  shape(metadata, "brief customerOriginalIntent pipelineRoute platform scenePolicySelection platformSelection characters builtinCharacterSelection hasPerson noCharacters");
  shape(list, "schemaVersion projectId title durationSeconds aspect resolution source metadata characters preproduction scenePolicySelection draft shots");
  shape(pack, "stageId attempt pipelineKind scenePolicy generatedAt shotCount totalPromptChars promptContract promptQuality dossier shots");
  const source = { ...scope, attempt: input.sourceAttempt, kind: "system-preproduction",
    issuer: "workloom.studio-worker", resultPath: "result.shots" };
  check(list.schemaVersion === "workloom.preproduction-cli-handoff/v1" && list.draft === true
    && list.projectId === input.projectId && equal(list.source, source) && equal(list.metadata, { ...metadata, source })
    && empty(list.characters) && !Object.hasOwn(list, "character")
    && metadata.customerOriginalIntent === request.rawIntent && equal(metadata.brief, request.metadata.brief)
    && equal(metadata.pipelineRoute, request.metadata.pipelineRoute) && row(metadata.pipelineRoute).kind === "narrative", "METADATA");
  const selection = row(metadata.builtinCharacterSelection), scene = row(body.scenePolicy);
  shape(selection, "schemaVersion mode reason registryPath registrySha256 characters");
  shape(scene, "id version sourceSha256 reason evidence");
  check(scene.id === null && scene.version === null && scene.sourceSha256 === null && empty(scene.evidence)
    && [metadata.scenePolicySelection, list.scenePolicySelection, pack.scenePolicy].every(s => equal(s, scene))
    && ![list, metadata, request.metadata].some(v => Object.hasOwn(v, "scenePolicy")), "POLICY");
  check(selection.schemaVersion === "workloom.video-character-selection/v1" && selection.mode === "none"
    && selection.registryPath === null && selection.registrySha256 === null && empty(selection.characters)
    && metadata.hasPerson === false && metadata.noCharacters === true && empty(metadata.characters), "CAST");
  const brief = row(metadata.brief), req = row(brief.productionRequirements);
  shape(brief, "videoModelId title duration aspectRatio character audio platform audience description requirements productionRequirements");
  shape(req, "resolution frameRate subtitleMode speechPolicy nativeAudio openWithCover titleCard durationToleranceFrames coverIntroSeconds");
  check(brief.videoModelId === "happywan" && brief.character === "none" && brief.audio === true
    && Number.isSafeInteger(brief.duration) && brief.duration === list.durationSeconds
    && (list.aspect === "16:9" || list.aspect === "9:16") && brief.aspectRatio === list.aspect
    && list.resolution === "480p" && req.resolution === "480p" && req.frameRate === 24
    && req.speechPolicy === "none" && req.nativeAudio === true && req.subtitleMode === "none"
    && req.openWithCover === false && req.titleCard === false && req.coverIntroSeconds === 0, "DELIVERY");
  return list.aspect;
}

const noClothing = /^无角色出场[，,](?:本字段)?不适用[。.]?$/u;
const noActor = (value: unknown) => text(value) && /^无人物出场[，,]/u.test(value)
  && !/人|演员|男子|女子|男孩|女孩|身穿|身着|角色出场|\b(?:actor|actress|person|human)\b/iu.test(value.slice(6));
const media = /(?:https?|image|file|portrait-set|asset):\/\/|data:(?:video|image|audio)\/|\.(?:jpg|jpeg|webp|png|heic|gif|mp[34]|mov|wav)(?:\b|$)/iu;
const titleField = /^(?:(?:main|sub)?title(?:overlay(?:string)?|content|animation|fontdesign|card)?|openingaudiodesign|主标题|副标题|标题动画|字体设计|开场音效|标题叠加)$/u;
const voiceField = /^(?:dialogue(?:text|blocks|s)|narration|voiceover|monologue|spokendialogue|beastvoice|mouthaction|hasdialogue|speaker)$/u;
const absent = (v: unknown) => v == null || v === false || v === "" || empty(v);

function checkShotAliases(value: unknown, native: Row, card: Row, subject?: unknown) {
  if (Array.isArray(value)) return value.forEach(item => checkShotAliases(item, native, card, subject));
  if (!value || typeof value !== "object") return;
  for (const [key, data] of Object.entries(value)) {
    const name = key.replace(/[_-]/g, "").toLowerCase();
    if (titleField.test(name) || voiceField.test(name)) check(absent(data), "TITLE_OR_VOICE");
    if (name === "characterref" && (value !== native || key !== "characterRef")) check(absent(data), "CAST_ALIAS");
    if (name === "characterdescs" && (value !== native || key !== "characterDescs")) check(absent(data), "CAST_ALIAS");
    // A skill selector may infer a human from the native prop slot. It has no
    // cast authority. Keep checking the actual card, PRD and resolver.
    if (name === "hasperson" && value !== subject) check(data === false, "CAST_ALIAS");
    if (name === "nocharacters") check(data === true, "CAST_ALIAS");
    if (name === "character") check(noActor(data), "CAST_ALIAS");
    if (name === "dialogue" && value !== card) check(isNoSpeechDeclaration(data), "DIALOGUE_ALIAS");
    if (typeof data === "string") check(!/【(?:主标题内容|副标题内容|标题动画设计|标题字体设计|开场音频设计)】|待片头优化器生成|人声对话清晰可辨|【音频纪律】本镜头音频仅允许：台词人声/u.test(data), "TITLE_OR_VOICE");
    checkShotAliases(data, native, card, subject);
  }
}

function checkReferences(value: unknown) {
  if (Array.isArray(value)) return value.forEach(checkReferences);
  if (typeof value === "string") check(!media.test(value), "MEDIA");
  if (!value || typeof value !== "object") return;
  for (const [key, data] of Object.entries(value)) {
    const name = key.replace(/[_-]/g, "").toLowerCase();
    if (name === "portrait" || /^(?:reference|portrait(?:path|url|binding|image|file|asset|ref)|image|asset|uploaded|firstframe|lastframe|boundcharacter|workloomboundcharacter|realperson|visualreference|sourceref|characterimage|charactercard|characterportrait)/.test(name)
      && name !== "referencecases" && name !== "uploadedcount") {
      check(data == null || empty(data) || data === "", "REFERENCE");
    }
    checkReferences(data);
  }
}
function verifyCast(stages: Row, confirmations: Row, selection: unknown) {
  const prd = row(row(stages.prdGeneration).data);
  const requirement = row(row(confirmations.requirementList).requirementList);
  const cast = row(row(requirement._workloomRequirementContract).cast);
  check(equal(row(confirmations.prd).prd, prd) && empty(row(prd.characterSystem).characters)
    && row(prd._workloomNarrativeContractNormalization).castMode === "none" && empty(requirement.characters)
    && cast.mode === "none" && empty(cast.characters) && equal(cast.selection, selection), "AUTHOR_CAST");
  const studio = row(stages.portraitStudio), resolver = row(stages.portraitResolver);
  const bindings = rows(resolver.bindings);
  check(studio.status === "completed" && studio.products === 0 && studio.completedPortraits === 0
    && studio.totalPortraits === studio.pendingPortraits && empty(studio.errors)
    && resolver.studioCount === 0 && resolver.uploadedCount === 0 && resolver.textCount === bindings.length
    && studio.characters === bindings.length && bindings.length <= 1, "PORTRAITS");
  const binding = bindings[0];
  if (!binding) return null;
  shape(binding, "character mode source description");
  check(binding.mode === "text" && text(binding.source) && binding.source.startsWith("文字定妆：")
    && text(binding.character) && !/[:/\\\n人男女演员]/u.test(binding.character), "PROP");
  shape(row(binding.description), "core_features");
  check(Array.isArray(row(binding.description).core_features)
    && (row(binding.description).core_features as unknown[]).every(text), "PROP");
  return binding.character;
}

// Legacy archives retain the five creative keys. Current direction is part
// of the creative source, including explicit zero-selection. Bind it to the
// reviewed text and the separate pre-selection digest. Never forward vendor
// approval receipts or accept a missing binding as an invitation to re-route.
function archivedDirection(native: Row, fields: Row, prompt: string, expected?: Row): Row {
  const binding = native._workloomSkillPlan ? row(native._workloomSkillPlan) : undefined;
  const receipt = native._workloomFusion ? row(native._workloomFusion) : undefined;
  if (!expected && native._cinematicDirectives === undefined && binding?.directiveHash === undefined
      && receipt?.directiveHash === undefined && (!receipt || receipt.schemaVersion === "workloom.phase3-fusion/v1")) return {};
  check(expected && binding && hash(binding.directiveHash) && Array.isArray(native._cinematicDirectives)
    && expected.shotId === native.shotId && expected.directiveHash === binding.directiveHash
    && expected.contextHash === binding.contextHash && expected.sourceHash === binding.sourceHash
    && equal(expected.matched, binding.matched) && native.prompt === prompt
    && row(native.fields).director_instruction === fields.director_instruction, "DIRECTION_BINDING");
  const directives = readCinematicDirectives(native);
  check(directives.every(d => d.domain === "cinematography" && text(fields.director_instruction)
    && fields.director_instruction.includes(d.instruction)), "DIRECTION_CONTENT");
  return { _workloomSkillPlan: binding, _cinematicDirectives: directives };
}

function creativeShots(list: Row, pack: Row, output: Row, metadata: Row) {
  const original = row(list.preproduction), stages = row(original.stages);
  const prop = verifyCast(stages, row(original.confirmations), metadata.builtinCharacterSelection);
  const native = row(stages.productionEngine);
  const sourceShots = rows(pack.shots), n = sourceShots.length;
  check(n > 0 && n <= 150 && n === pack.shotCount && n === output.promptShotCount
    && equal(Object.keys(stages), output.stages), "COUNT");
  const cards = rows(list.shots, n), scenes = rows(stages.sceneNumberMap, n);
  const prompts = rows(native.prompts, n), summaries = rows(native.shots, n);
  const prematch = Array.isArray(stages.skillPrematch) && stages.skillPrematch.some(p => row(p).directiveHash !== undefined)
    ? rows(stages.skillPrematch, n) : undefined;
  const seen = new Set<string>();
  let durationTotal = 0, chars = 0;
  const shots = sourceShots.map((q, index) => {
    shape(q, "shotId sceneId sceneType durationSec degraded promptCharCount promptFieldNames fieldKeys prompt fields");
    const { shotId, durationSec: duration, sceneType, prompt } = q;
    const fields = row(q.fields), card = cards[index]!, scene = scenes[index]!, p = prompts[index]!;
    check(id(shotId) && !seen.has(shotId) && text(sceneType) && text(prompt) && prompt.length === q.promptCharCount
      && q.degraded === false && q.sceneId === null && typeof duration === "number" && Number.isSafeInteger(duration)
      && duration >= 2 && duration <= 45 && equal(q.fieldKeys, Object.keys(fields)) && q.fieldKeys instanceof Array
      && q.fieldKeys.length === 20 && Object.values(fields).every(text) && equal(q.promptFieldNames,
        Array.from(prompt.matchAll(/\d{1,2}\.【([^】]{1,10})】/gu), m => m[1])), "SHOT");
    const subject = p._workloomSkillPlan ? row(p._workloomSkillPlan).subject : undefined;
    checkShotAliases([card, p, summaries[index], q, scene], p, card, subject);
    const timing = { start: durationTotal, duration, end: durationTotal + duration };
    check([card, scene, p, summaries[index]!].every(x => x.shotId === shotId && x.duration === duration
      && x.sceneType === sceneType) && [card, scene, p].every(x => equal(x.timing, timing))
      && card.degraded === false && p.degraded === false && card.prompt === prompt && equal(card.fields, fields), "SHOT_IDENTITY");
    check(fields.portraits === "NONE" && isNoSpeechDeclaration(fields.dialogue)
      && noClothing.test(String(fields.makeup)) && noClothing.test(String(fields.costume))
      && [card, p, fields, summaries[index]!, row(p.fields)].every(x => noActor(x.character))
      && empty(p.dialogueBlocks) && !p.dialogueText && scene.keyDialogue === null
      && equal(card.dialogue, [{ speaker: "", text: fields.dialogue }])
      && equal(card.characters, scene.characters) && equal(p.characters, card.characters)
      && empty(card.character_cards) && empty(card.characterCards) && card.character_ref === "", "SHOT_CAST");
    // Some legacy engines put one unresolved prop in the cast slot. Only the
    // matching text-only resolver entry is permitted. It never leaves the card.
    check(empty(card.characters) ? p.characterRef === "NONE" && p.characterDescs === ""
      : prop && equal(card.characters, ["CH-1"]) && p.characterRef === prop + ": PENDING_GENERATION"
        && text(p.characterDescs) && p.characterDescs.startsWith(prop + ": human, "), "PROP_LINK");
    for (const item of [card, p, row(p.fields), summaries[index]!]) {
      const portraits = Array.isArray(item.portraits) ? item.portraits : [item.portraits];
      check(portraits.every(v => text(v) && /^(?:无角色出场，(?:本字段)?不适用[。.]?|NONE)$/u.test(v))
        && (item === card || isNoSpeechDeclaration(item.dialogue)), "SHOT_PORTRAIT");
    }
    seen.add(shotId);
    durationTotal += duration;
    chars += prompt.length;
    return { shotId, duration, sceneType, prompt, fields,
      ...archivedDirection(p, fields, prompt, prematch?.[index]) };
  });
  check(durationTotal === list.durationSeconds && chars === pack.totalPromptChars, "TOTAL");
  return { stages, shots };
}

const actions = {
  G2_THEME: "theme.confirm", G3_INSIGHT: "insight.confirm", G4_PRD: "prd.confirm",
  G6_PROMPT: "prompt.confirm", G7_FINAL: "preproduction.finalize",
};
type GateKey = keyof typeof actions;
async function review(root: string, relative: string, key: GateKey, gate: Row) {
  check(gate.gate === key && gate.approved === true && gate.status === "passed" && gate.degraded === false
    && gate.rerun === false && empty(gate.hardFailures)
    && (key === "G7_FINAL" ? gate.via === "deterministic" && gate.model === null : gate.via === "llm" && text(gate.model)), "GATE");
  const r = assertSystemAutoApprovalReceipt(gate.autoApproval, {
    policyId: policy.id, policyVersion: policy.version, gateKey: key, outcome: "passed",
  });
  const file = key + ".md";
  check(r.action === actions[key] && r.artifactSha256 === r.factHash && r.factHash === r.expectedFactHash
    && equal(r.evidenceRefs, [{ id: "gate:" + key, kind: "file", sha256: r.artifactSha256, ref: relative + "/" + file }])
    && r.checks.every(c => c.status === "passed" || c.status === "not_applicable"), "APPROVAL");
  if (key !== "G6_PROMPT" && key !== "G7_FINAL") {
    check(equal(gate.evidence, [{ path: path.join(root, file), sha256: r.artifactSha256, scope: "complete-text" }])
      && row(gate.dispatchEvidence).receiptUnverified === false && rows(gate.receipts).length > 0
      && rows(gate.receipts).every(c => c.finishReason === "stop" && hash(c.requestHash) && hash(c.responseHash)), "REPORT");
  }
  return read(path.join(root, file), r.artifactSha256);
}

async function quality(root: string, runId: string, projectId: string, pack: Row, g6: Row, g7: Row,
  shots: ReturnType<typeof creativeShots>["shots"], aspectRatio: string) {
  const q = row(g6.promptQuality), e = row(q.evidence), hashes = row(e.sha256), summary = row(pack.promptContract);
  check(q.mode === "enforce" && q.status === "passed" && q.g6Eligible === true && q.renderEligible === false
    && text(g6.decisionId) && q.decisionId === g6.decisionId && q.schemaVersion === "workloom.video-prompt-quality/v2"
    && [row(pack.promptQuality), e].every(a => a.mode === q.mode && a.status === q.status && a.schemaVersion === q.schemaVersion)
    && row(pack.promptQuality).decisionId === q.decisionId && row(pack.promptQuality).g6Eligible === true
    && row(pack.promptQuality).renderEligible === false && summary.fieldSchema === SHOT_FIELD_SCHEMA_V2
    && summary.fieldCount === 20 && summary.schemaVersion === q.schemaVersion, "QUALITY");
  const dir = path.join(root, "prompt-quality"), refs = rows(g6.evidence), expected: Row[] = [];
  async function artifact(file: string, ref: unknown, sha256: unknown) {
    const target = path.join(dir, file);
    check(ref === target && hash(sha256), "ARTIFACT");
    expected.push({ path: target, sha256, scope: "complete-text" });
    return parse(await read(target, sha256));
  }
  const originals = rows(e.contracts, shots.length), contracts: PromptContract[] = [];
  for (const [i, shot] of shots.entries()) {
    const item = originals[i]!;
    const ct = await artifact("prompt-contract-" + shot.shotId + ".json", item.path, item.sha256);
    const model = row(ct.modelCapabilities);
    check(item.shotId === shot.shotId && equal(item.contract, ct) && text(ct.createdAt)
      && model.modelId === "happywan" && model.provider === "happywan" && model.providerModel === "happywan"
      && model.cameraFixedSupported === false && model.maxReferenceImages === 0 && equal(model.modes, ["t2v"]), "MODEL");
    const compiled = compilePromptShot(shot, {
      model: model as unknown as PromptContract["modelCapabilities"], titleCard: false, createdAt: ct.createdAt,
      delivery: { aspectRatio, resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
      requiredClauses: [
        "声音须遵守本镜台词和音频字段；禁止镜头外 BGM 与配乐。",
        "人物与场景必须服从镜头卡；不得用参考图背景、光线或色调替换本镜场景。",
      ],
    });
    check(!compiled.hardErrors.length && compiled.prompt === shot.prompt && equal(compiled.fieldValues, shot.fields)
      && equal(compiled.contract, ct), "CONTRACT");
    contracts.push(compiled.contract);
  }
  const summaries = contracts.map(({ shotId, fieldSchema, fieldCount, fieldsSha256, promptSha256, requestSha256 }) =>
    ({ shotId, fieldSchema, fieldCount, fieldsSha256, promptSha256, requestSha256 }));
  check([summary.contracts, g6.promptContract, g7.promptContract].every(v => equal(v, summaries))
    && hashes.contracts === sha256Json(originals.map(({ shotId, sha256 }) => ({ shotId, sha256 }))), "MANIFEST");
  const semantic = await artifact("semantic-quality-report.json", e.semanticReportPath, hashes.semanticReport);
  const decision = await artifact("prompt-quality-decision.json", e.decisionPath, hashes.decision);
  const reports = rows(semantic.reports, shots.length);
  check(decision.id === q.decisionId && decision.runId === runId && decision.gateId === "G6_PROMPT"
    && decision.status === "passed" && decision.authority === "llm_review" && empty(decision.findings)
    && decision.artifactManifestHash === promptContractManifestHash(contracts)
    && semantic.schemaVersion === q.schemaVersion && empty(semantic.findings)
    && reports.every((r, i) => r.shotId === shots[i]!.shotId && r.valid === true
      && empty(r.errors) && SEMANTIC_QUALITY_CHECK_IDS.every(k =>
        rows(r.checks, SEMANTIC_QUALITY_CHECK_IDS.length).some(c => c.id === k && c.pass === true))), "SEMANTIC");
  // Both formats use v2. Once the verified G6 receipt or any shot records a
  // common-sense review, no shot may fall back to the legacy five checks.
  // Only the final observations refer to the final fields after a repair.
  const markers = rows(row(g6.autoApproval).checks).filter(c => c.id === "prompt-common-sense");
  if (markers.length || reports.some(r => Object.hasOwn(r, "commonSense") || Object.hasOwn(r, "initialCommonSense"))) {
    check(markers.length <= 1 && markers.every(c => c.category === "semantic" && c.status === "passed")
      && reports.every((r, i) => {
        const parsed = parseSemanticQualityReview(r, contracts[i]!, shots[i]!);
        return parsed.valid && parsed.review?.commonSense.every(c => c.verdict === "plausible");
      }), "COMMON_SENSE");
  }
  if (semantic.repairAttempt !== null || e.repairPlanPath || e.repairAttemptPath) {
    const plan = await artifact("prompt-semantic-repair-plan.json", e.repairPlanPath, hashes.repairPlan);
    const attempt = await artifact("prompt-semantic-repair-attempt.json", e.repairAttemptPath, hashes.repairAttempt);
    check(plan.runId === runId && plan.targetRevision === pack.attempt && plan.status === "applied"
      && attempt.status === "applied" && equal(attempt, semantic.repairAttempt), "REPAIR");
  }
  check(equal(refs, expected), "G6_EVIDENCE");
  const link = row(g7.renderEligibility), proof = path.join(root, "render-eligibility.json");
  check(link.path === proof && hash(link.sha256) && link.eligible === true && empty(link.reasons)
    && equal(g7.evidence, [{ path: proof, scope: "complete-text", sha256: link.sha256 }]), "G7_EVIDENCE");
  const final = parse(await read(proof, link.sha256));
  check(final.schemaVersion === "workloom.video-render-eligibility/v2" && link.schemaVersion === final.schemaVersion
    && final.runId === runId && final.projectId === projectId && final.attempt === pack.attempt
    && final.g6DecisionId === decision.id && final.current === true && final.eligible === true
    && empty(final.reasons) && equal(final.promptContracts, summaries), "G7");
}

async function load(input: Input): Promise<Result> {
  const { sourceAttempt: attempt, projectId, scope: { tenantId, workspaceId } } = input;
  const label = "attempt-" + attempt, stem = "stages/preproduction/" + label;
  const identity = await origin(input, stem), { runId } = identity;
  const scope = { tenantId, workspaceId, projectId, runId };
  const base = await realpath(input.workDir);
  const archive = path.join(base, "archive", workspaceId, projectId);
  const output = parse(await read(path.join(archive, stem + ".output.json"), input.sourceOutputSha256));
  check(output.success === true && output.degraded === false && output.cliShotlistRef === stem + ".shotlist.json"
    && hash(output.cliShotlistSha256) && output.promptsRef === stem + ".prompts.json" && hash(output.promptsSha256)
    && !output.approvedSourceAdoption && !output.marketingFactsRef && !output.scenePolicyReportRef, "OUTPUT");
  const authority = row(output.productionEvidence);
  const gates = rows(authority.gates, 6);
  check(equal(authority, { ...scope, attempt, schemaVersion: "workloom.preproduction-authority/v1",
    issuer: "workloom.studio-worker", pipelineKind: "narrative", gates }), "AUTHORITY");
  const envelope = parse(await read(path.join(archive, stem + ".input.json"), undefined));
  const list = parse(await read(path.join(archive, stem + ".shotlist.json"), output.cliShotlistSha256));
  const pack = parse(await read(path.join(archive, stem + ".prompts.json"), output.promptsSha256));
  check(pack.stageId === "preproduction" && pack.attempt === attempt && pack.pipelineKind === "narrative"
    && pack.dossier === null && !pack.fieldsTrimmed, "PACK");
  const aspect = profile(input, envelope, scope, list, pack);
  checkReferences([list, pack, envelope]);
  const { shots, stages } = creativeShots(list, pack, output, input.resolvedMetadata);
  const relative = "gates/" + projectId + "/" + label, root = path.join(base, "workspaces", workspaceId, relative);
  const reports = {
    G2_THEME: await review(root, relative, "G2_THEME", gates[0]!),
    G3_INSIGHT: await review(root, relative, "G3_INSIGHT", gates[1]!),
    G4_PRD: await review(root, relative, "G4_PRD", gates[2]!),
  };
  check(equal(gates[3], { gate: "G5_PORTRAIT", approved: true, status: "not_applicable", via: "deterministic",
    degraded: false, model: null, evidence: [], basis: "no-characters-or-products" }), "G5");
  await review(root, relative, "G6_PROMPT", gates[4]!);
  await review(root, relative, "G7_FINAL", gates[5]!);
  await quality(root, runId, projectId, pack, gates[4]!, gates[5]!, shots, aspect);
  return { ...identity, reports, shots, stages };
}

export async function readNarrativeDraftSource(input: Input): Promise<Result> {
  try {
    const { app, ...snapshot } = input;
    return await load({ ...structuredClone(snapshot), app });
  } catch (error) {
    if (error instanceof DraftError) throw error;
    // Do not include paths, SQL, archived source text or nested provider errors.
    throw new DraftError("NARRATIVE_DRAFT_SOURCE_UNVERIFIED");
  }
}
