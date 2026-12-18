/** Temporary files and a connection-local test double only. No service, DB or provider call. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { compilePromptShot, preparePrdPortraitSources, promptFieldPolicy, promptFieldsHash, SHOT_FIELD_SCHEMA_V2,
  sha256Json, type PromptCompileOptions, type StageContext } from "@hyperreality/video-studio";
import { approvedSourceFixture, fixtureHash as sha } from "./approved-source-plan.test-support.js";
import { createPreproductionResumeSnapshot } from "./archive-resume.js";
import { realPortraitReuseFixture } from "./real-portrait-reuse.test-support.js";
import { canonicalRenderJson } from "./gen/compiled-request.js";
import { attachProductBindings, productPin, productSelectionMetadata } from "./product-binding.js";
import { productFixture } from "./product-binding.test-support.js";
import { SEMANTIC_QUALITY_CHECK_IDS, SEMANTIC_QUALITY_POLICY_VERSION } from "./prompt-quality-gate.js";
import type { ProjectLease } from "./archive-host.js";
import { nativeArtifacts, prepareG3Resume, recordMarketingProviderRefusal, recordMarketingFusionFailure, recordMarketingDiscoveryFailure, reconcileG3Result,
  saveMarketingG4Approval, type G3ResumeContext } from "./g3-resume-runner.js";

const { acquire, append } = vi.hoisted(() => ({ acquire: vi.fn(), append: vi.fn() }));
vi.mock("./archive-host.js", async original => ({
  ...await original<typeof import("./archive-host.js")>(), acquireProjectLease: acquire,
}));
vi.mock("@workloom/base/workdata", () => ({ gatewayAppendOnClient: append }));

type Row = Record<string, unknown>;
let root: string;
const release = vi.fn(), query = vi.fn();
const scope = { tenantId: "tenant-test", workspaceId: "workspace-test" };
const input = { projectId: "VID-X", expectedRunId: "RUN-X", expectedAttempt: 11, operatorId: "owner-test" };
const binding = { ...scope, projectId: input.projectId, runId: input.expectedRunId, attempt: input.expectedAttempt };
const createdAt = "2026-01-01T00:00:00.000Z";
const stem = "stages/preproduction/attempt-11", ref = stem + ".output.json";
const open = () => prepareG3Resume(scope, input);

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "g3-private-")));
  vi.stubEnv("HR_WORK_DIR", root);
  vi.stubEnv("ARCHIVE_ENABLED", "1");
  acquire.mockReset();
  release.mockReset();
  query.mockReset();
  append.mockReset().mockResolvedValue({ eventId: "E-123" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const actions: Record<string, string> = { G1_DOSSIER: "dossier.confirm", G2_THEME: "theme.confirm",
  G3_INSIGHT: "insight.confirm", G4_PRD: "prd.confirm", G6_PROMPT: "prompt.confirm", G7_FINAL: "preproduction.finalize" };
const dispatch = (text: string) => ({
  model: "synthetic", via: "llm", dispatchEvidence: { invocations: 1, receiptUnverified: false },
  receipts: [{ modelId: "synthetic", inputTokens: 100, outputTokens: 20, responseId: "test-" + sha(text), requestHash: sha(text),
    responseHash: sha("offline" + text), finishReason: "stop" }],
});
const save = async (path: string, content: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return { path, sha256: sha(content), scope: "complete-text" };
};
const decisionId = "PQ-offline";
const shot = { shotId: "S1", prompt: "synthetic", fields: { dialogue: "none" } };
const contracts = [{ shotId: shot.shotId, promptSha256: sha(shot.prompt), fieldsSha256: sha256Json(shot.fields),
  fieldSchema: "synthetic", fieldCount: 1, requestSha256: sha("offline-request") }];
const creativeTheme = { approved: true, reviewedAt: createdAt, reason: "accepted", suggestions: [],
  theme: { description: "offline campaign" } };
const gatesInOrder = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];

async function snapshot(dir: string, step: string, value: unknown) {
  const file = join(dir, "native", step + ".json");
  const body = JSON.stringify(value);
  await save(file, body);
  await save(file + ".sha256", sha(body) + "\n");
}

async function recordInputs(dir: string, target: string, local = false) {
  const index = gatesInOrder.indexOf(target);
  if (index > 1) await snapshot(dir, "theme-1", creativeTheme);
  if (index >= 3) {
    await snapshot(dir, "G3-1", { approved: true, requirementList: { keyPoints: ["scene"] } });
    await snapshot(dir, "requirements-1", { keyPoints: ["scene"] });
    await snapshot(dir, "discovery-1", { upstreamFields: { campaign: "synthetic" } });
  }
  if (index >= 4) {
    await snapshot(dir, "G4-1", { approved: true, prd: { scenePlan: ["scene"] }, reason: "approved", suggestions: [],
      reviewedAt: createdAt });
    await snapshot(dir, "prd-1", { scenePlan: ["scene"] });
    if (index === 4 && local) return;
    await snapshot(dir, "script-1", { validation: { passed: true } });
    await snapshot(dir, "blueprint-1", { scenes: ["scene"] });
    await snapshot(dir, "production-1", { shots: [shot] });
    await snapshot(dir, "g6-source-1", [shot]);
    await snapshot(dir, "g6-reviewed-1", [shot]);
  }
}

function decisions(target: string, local = false) {
  return target === "G2_THEME" ? local ? {} : { creativeTheme: { approved: false } }
    : { creativeTheme, ...(target === "G3_INSIGHT" && !local ? { requirementList: { approved: false } } : {}) };
}
const portrait = { gate: "G5_PORTRAIT", approved: true, status: "not_applicable", degraded: false,
  via: "deterministic", evidence: [], basis: "no-characters-or-products" };

async function portraitCase(f: Awaited<ReturnType<typeof approvedSourceFixture>>, badCast: boolean, withProduct: boolean) {
  await rm(join(f.runDir, "characters", binding.projectId, "portrait-index.json"));
  const real = await realPortraitReuseFixture(f.runDir, binding.projectId, scope);
  const { brief, rawIntent, metadata, copies, stage } = real;
  const product = withProduct ? productFixture(root, scope, binding.projectId) : undefined;
  if (product) for (const [key, value] of Object.entries(product.settings)) vi.stubEnv(key, value);
  const pin = product && productPin(product.settings);
  const request = { ...f.request, rawIntent, metadata: productSelectionMetadata({ brief }, pin, false) };
  const envelope = JSON.parse(f.sourceInputBytes.toString("utf8"));
  envelope.input.resumeSnapshot = createPreproductionResumeSnapshot({
    scope: { ...scope, projectId: binding.projectId, runId: binding.runId }, projectCreatedAt: createdAt, request });
  await f.store.writeJsonAtomic(stem + ".input.json", envelope);
  f.sourceInputBytes = await readFile(join(f.store.root, stem + ".input.json"));
  const file = f.gateFiles[0]!;
  const prior = JSON.parse(await readFile(file.path, "utf8"));
  file.sha256 = (await save(file.path, JSON.stringify({ ...prior, requestedMetadata: request.metadata }))).sha256;
  const cast = { mode: "builtin", selection: metadata.builtinCharacterSelection, characters: metadata.characters };
  const authority = { approvedRequirementContract: { cast,
    scenes: [{ id: "S1", actions: [{ actorId: badCast ? "someone-else" : brief.character }] }] } };
  const plan = { status: "plan-only-not-executed", verifiedPortraitSourcesAwaitingG5: preparePrdPortraitSources(real.archive, metadata) };
  const g4 = "PRD\n\n## 宿主本次权威生产与交付要求\n\n```json\n" + JSON.stringify(authority)
    + "\n```\n\n## 本次 G4 执行与核验计划原文\n\n原始来源，须在当前项目重新核对。\n\n```json\n" + JSON.stringify(plan) + "\n```\n";
  const angles = copies.character.angles;
  const portraits = angles.map(angle => "portrait-set://" + brief.character + "/v2/" + angle);
  const fields = { ...Object.fromEntries(promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(
    field => [field.key, "完整" + field.label + "，仅供离线验证。"])), portraits, character: copies.character.name,
    dialogue: "无台词。", constraint: "16:9画幅，480p分辨率，24fps，MP4格式" };
  if (product) Object.assign(fields, { props: "展示雪耳兔摆件" });
  const source = { shotId: "S1", duration: 5, fields };
  const compile: PromptCompileOptions = {
    schemaVersion: SHOT_FIELD_SCHEMA_V2, titleCard: false, createdAt,
    assets: copies.outputs.map(output => ({ field: "portraits", role: "reference_image", mediaType: "image/jpeg",
      sourceRef: relative(f.runDir, output.path), bytes: output.bytes, sha256: output.sha256 })),
    delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
    model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "v1", modes: ["t2v", "r2v"],
      durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"], maxReferenceImages: 50, maxPromptChars: 25000 },
  };
  const productBindingId = attachProductBindings(pin, binding, binding.attempt, [{ source, compile }]);
  const compiled = compilePromptShot(source, compile);
  expect(compiled.hardErrors).toEqual([]);
  const { shotId, fieldsSha256, promptSha256, fieldSchema, fieldCount, requestSha256, prompt } = compiled.contract;
  const summaries = [{ shotId, fieldsSha256, promptSha256, fieldSchema, fieldCount, requestSha256 }];
  const review = { shotId, prompt, fields: product ? compiled.fieldValues : fields };
  const common = { ...review, portraits,
    _workloomNarrativePortrait: { characterId: brief.character, portraitVersion: 2, visible: true, sceneId: "S1", angles } };
  const card = { ...common, duration: 5, portraitBindings: [{ mode: "studio", character: copies.character.name,
    source: "portrait-set://" + copies.character.name,
    portraits: angles.map((angle, i) => ({ angle, outputFile: copies.outputs[i]!.path })) }] };
  const handoff = { characters: cast.characters, metadata, character: { id: brief.character, name: copies.character.name,
    source: { kind: "host-selected-character", selection: cast.selection } },
    preproduction: { stages: { portraitStudio: stage } }, shots: [card] };
  const pack = { productBindingId, promptContract: { contracts: summaries }, shots: [{ ...common, durationSec: 5 }],
    promptQuality: { mode: "enforce", status: "passed", g6Eligible: true, decisionId } };
  const gate = { gate: "G5_PORTRAIT", approved: true, status: "passed", via: "archive-reuse-acceptance", degraded: false,
    model: null, evidence: real.evidence, archiveReuse: real.proof };
  return { real, review, gate, pack, handoff, summaries, contract: compiled.contract, g4 };
}
async function fixture(actor?: "valid" | "foreign" | "product") {
  const f = await approvedSourceFixture({ workDir: root, scope: binding, createdAt });
  const person = actor && await portraitCase(f, actor === "foreign", actor === "product");
  const summaries = person?.summaries ?? contracts;
  const initial = f.gateFiles[0]!;
  const g1 = { path: initial.path, scope: "complete-text", sha256: initial.sha256 };
  const gate = async (key: string, dir: string, passed = true, mode = ""): Promise<Row> => {
    const file = key === "G1_DOSSIER" ? g1 : await save(join(dir, key + ".md"),
      person && key === "G4_PRD" ? person.g4 : key + String(passed) + dir);
    const ok = { status: "passed" as const, detail: "offline", evidenceRef: file.path };
    const auto = evaluateVideoSystemAutoApproval(true, { gateKey: key, action: actions[key]!,
      artifactSha256: file.sha256, factHash: file.sha256, expectedFactHash: file.sha256,
      deterministicChecks: [{ ...ok, id: "producer-script", category: "deterministic", status: passed ? "passed" : "failed" }],
      budget: ok, qualification: ok, permission: { ...ok, evidenceRef: scope.tenantId + "/" + scope.workspaceId }, fence: ok,
      evidenceRefs: [{ id: "gate:" + key, kind: "file", sha256: file.sha256, ref: relative(f.runDir, file.path) }] });
    const proof = { gate: key, approved: passed, status: passed ? "passed" : "failed", degraded: false, autoApproval: auto.receipt };
    if (key === "G6_PROMPT") {
      const write = (name: string, data: unknown) => save(join(dir, "prompt-quality", name + ".json"), JSON.stringify(data));
      const body = person?.contract ?? { ...contracts[0], prompt: shot.prompt }, status = passed ? "passed" : "rejected";
      const contract = await write("prompt-contract-S1", body);
      const schemaVersion = SEMANTIC_QUALITY_POLICY_VERSION;
      const decision = await write("prompt-quality-decision", { id: decisionId, status, artifactManifestHash: sha256Json(summaries),
        authority: "llm_review", reviewer: { model: "synthetic" }, checkSetVersion: schemaVersion, rubricVersion: schemaVersion,
        runId: binding.runId, stageRunId: binding.runId + ":g6", gateId: key });
      const report = { shotId: "S1", valid: true, errors: [], commonSense: [{ verdict: "plausible" }],
        checks: SEMANTIC_QUALITY_CHECK_IDS.map(id => ({ id, pass: mode !== "conflicting approval" })),
        ...(mode === "invented reuse" ? { resumed: true, frozenReview: { shotId: "S1" } } : {}) };
      const semantic = await write("semantic-quality-report", { schemaVersion,
        reports: mode === "absent review" ? [] : mode === "duplicate review" ? [report, report] : [report],
        shotOutcomes: [{ shotId: "S1", findingCodes: passed ? [] : ["TIMELINE_MISSING_ACTION"],
        status: passed ? "accepted" : "needs_upstream", nextAction: passed ? "continue" : "fix_upstream" }] });
      return { ...proof, productBindingId: person?.pack.productBindingId, via: "llm", model: "synthetic", decisionId, promptContract: summaries, evidence: [contract, semantic, decision],
        promptQuality: { schemaVersion, mode: "enforce", status, g6Eligible: passed, renderEligible: false, decisionId, evidence: {
          schemaVersion, mode: "enforce", status, contracts: [{ ...contract, shotId: "S1", contract: body }],
          semanticReportPath: semantic.path, decisionPath: decision.path,
          sha256: { decision: decision.sha256, semanticReport: semantic.sha256,
            contracts: sha256Json([{ shotId: "S1", sha256: contract.sha256 }]) } } } };
    }
    if (key === "G7_FINAL") {
      const eligibility = await save(join(dir, "render-eligibility.json"), JSON.stringify({
        schemaVersion: "workloom.video-render-eligibility/v2", ...binding, g6DecisionId: decisionId,
        eligible: passed, current: passed, promptContracts: summaries }));
      return { ...proof, productBindingId: person?.pack.productBindingId, via: "deterministic", evidence: [eligibility], promptContract: summaries,
        renderEligibility: { ...eligibility, eligible: passed } };
    }
    return { ...proof, ...dispatch(file.path), evidence: key === "G1_DOSSIER" ? [file] : [file, g1] };
  };
  const gates = [await gate("G1_DOSSIER", f.gateDir), await gate("G2_THEME", f.gateDir), await gate("G3_INSIGHT", f.gateDir, false)];
  const output = { success: false, degraded: false, vendorConfirmations: decisions("G3_INSIGHT"),
    productionEvidence: { ...f.output.productionEvidence, gates } };
  const receipt = await f.store.writeJsonAtomic(ref, output);
  await f.store.updateLedger("preproduction", { attempt: 11, status: "failed", finishedAt: createdAt });
  const candidate = { ...f.row, error_class: "BUG", error_msg: "native G3 repair", output_sha256: receipt.sha256,
    created_at: createdAt };
  const lease: ProjectLease = { projectId: binding.projectId, release,
    withScopedTransaction: fn => fn({ query } as unknown as import("pg").PoolClient) };
  acquire.mockResolvedValue(lease);
  const one = (r: object) => ({ rowCount: 1, rows: [structuredClone(r)] });
  const resultBindings = (source: unknown) => append.mock.calls.filter(call =>
    call[2].decision.action === "video.preproduction.continuation_result" && call[2].decision.after.sourceOutputSha256 === source)
    .map(call => ({ binding: call[2].decision.after }));
  query.mockImplementation(async (sql: string, args: unknown[]) => {
    if (sql.includes("SELECT r.id AS id")) {
      expect(args.slice(0, 6)).toEqual([scope.tenantId, scope.workspaceId, input.projectId, stem + ".input.json", 11, binding.runId]);
      if (args.length === 6) expect(sql).toContain("r.status='running'");
      else expect(args.slice(6)).toEqual([candidate.id, ref, candidate.output_sha256]);
      return one({ id: candidate.id });
    }
    if (sql.includes("video.preproduction.marketing_g4_approved")) {
      expect(sql).toContain("e.tenant_id=$1 AND e.workspace_id=$2");
      expect(sql).toContain("payload->'who'->>'id'='video-studio'");
      expect(args.slice(0,4)).toEqual([scope.tenantId, scope.workspaceId, input.projectId, candidate.id]);
      const rows = append.mock.calls.filter(call => call[2].decision.action === "video.preproduction.marketing_g4_approved"
        && call[2].decision.after.sourceOutputSha256 === args[4]).map(call => ({ binding: call[2].decision.after }));
      return { rowCount: rows.length, rows };
    }
    if (sql.includes("AS binding FROM biz_events")) {
      expect(sql).toContain("e.tenant_id=$1 AND e.workspace_id=$2");
      expect(sql).toContain("payload->'who'->>'type'='system'");
      expect(sql).toContain("e.event_id ~ '^E-[0-9]+$'");
      expect(sql).toContain("video.preproduction.continuation_result");
      expect(args.slice(0,3)).toEqual([scope.tenantId, scope.workspaceId, input.projectId]);
      const rows = resultBindings(args[3]);
      return { rowCount: rows.length, rows };
    }
    if (sql.includes("FROM members")) return one({ role: "owner", permissions: {}, plan: "community" });
    if (sql.includes("pg_locks") || sql.includes("pg_advisory_xact_lock")) return one({});
    if (sql.includes("SELECT r.id,r.input_ref")) {
      expect(args[6]).toBe("marketing");
      expect(sql).toContain("r.pipeline_run_id IS NULL");
      for (const table of ["approvals", "production_qualifications", "render_jobs", "generation_submissions"]) expect(sql).toContain(table);
      if (sql.includes("video.preproduction.continuation_result") && resultBindings(candidate.output_sha256).length) {
        return { rowCount: 0, rows: [] };
      }
      return candidate.status === "failed" ? one(candidate) : { rowCount: 0, rows: [] };
    }
    if (sql.includes("SELECT p.kind")) return one({ kind: "marketing", created_at: createdAt });
    if (sql.includes("SELECT r.error_class")) return one({ error_class: candidate.error_class, error_msg: candidate.error_msg });
    if (sql.includes("UPDATE production_stage_runs")) {
      expect(args.slice(0,8)).toEqual([scope.tenantId, scope.workspaceId, input.projectId, candidate.id, 11, binding.runId, ref, candidate.output_sha256]);
      candidate.output_sha256 = String(args[8]);
      candidate.status = args.length === 9 ? "done" : "failed";
      candidate.error_class = String(args[9]);
      candidate.error_msg = String(args[10]);
      return one({ finished_at: createdAt });
    }
    throw new Error("unexpected SQL");
  });
  const stageInput = JSON.parse(f.sourceInputBytes.toString("utf8")).input;
  const result = (saved: G3ResumeContext, extra: Row[], local?: string) => ({
    output: { ...output, vendorConfirmations: decisions(local ?? String(extra.at(-1)?.gate), !!local),
      productionEvidence: { ...output.productionEvidence, gates: [...saved.passedGates, ...extra] },
      insightContinuation: { runId: saved.runId, attempt: saved.attempt, stageRunId: saved.stageRunId,
        sourceOutputSha256: saved.failure.outputSha256, sourceDecisionId: saved.failure.decisionId },
      ...(local ? { failureMessage: "local validator stopped", insightInterruption: { gate: local, dispatchOutcome: "not-dispatched" } } : {}) },
    outcome: { status: "failed" as const, errorClass: local ? "LOCAL_PREPARATION_FAILED" : "GATE_REJECTED", errorMsg: "rejected" },
  });
  return { ...f, person, lease, candidate, stageInput, gate, gates, result, original: await f.store.readBytes(ref), originalSha: receipt.sha256 };
}

async function success(f: Pick<Awaited<ReturnType<typeof fixture>>, "person" | "store" | "result">,
  saved: G3ResumeContext, ctx: StageContext, gates: Row[]) {
  const promptsRef = stem + ".prompts.json", cliShotlistRef = stem + ".shotlist.json";
  const a = await ctx.writeArtifact(promptsRef, { attempt: 11, pipelineKind: "marketing", shots: [shot], ...f.person?.pack });
  const b = await ctx.writeArtifact(cliShotlistRef, { schemaVersion: "workloom.preproduction-cli-handoff/v1",
    source: binding, projectId: input.projectId, characters: [], draft: true, shots: [shot], ...f.person?.handoff });
  const source = saved.marketing.bundle, reviewRef = stem + ".marketing-shot-1.review.json";
  const review = f.person?.review ?? shot;
  const evidence = await save(join(f.store.root, reviewRef), canonicalRenderJson({ scope: binding,
    sourceClaims: source.stages.map(s => s.facts), restrictions: source.restrictions, shot: review }));
  const marketingFactsRef = stem + ".marketing-facts.json";
  const bundle = await save(join(f.store.root, marketingFactsRef), canonicalRenderJson({ ...source, outputReviews: [{
    shotId: review.shotId, promptSha256: sha(review.prompt), fieldsSha256: sha(canonicalRenderJson(review.fields)),
    ref: reviewRef, sha256: evidence.sha256, verdict: { approved: true, status: "passed", degraded: false,
      ...dispatch("final"), evidence: [evidence] } }] }));
  const complete = saved.passedGates.some(g => g.gate === "G5_PORTRAIT") ? gates : [...gates, f.person?.gate ?? portrait];
  return { output: { ...f.result(saved, complete).output, success: true, promptsRef, cliShotlistRef,
    ...(f.person ? { g4ApprovalSha256: saved.previousOutput.g4ApprovalSha256 } : {}),
    promptsSha256: a!.sha256, cliShotlistSha256: b!.sha256, marketingFactsRef, marketingFactsSha256: bundle.sha256 } };
}

async function initialFailure(target: string, local = false, actor?: "valid" | "foreign" | "product") {
  const f = await fixture(actor), index = gatesInOrder.indexOf(target);
  // approvedSourceFixture is a G6 rejection. An interrupted production
  // fixture cannot retain that other scenario's completed prompt review.
  if (index < 4 || index === 4 && local) await rm(join(f.gateDir, "prompt-quality"), { recursive: true, force: true });
  const gates: Row[] = [f.gates[0]!];
  for (const [i, key] of gatesInOrder.entries()) {
    if (i === 0) continue;
    if (i > index || (i === index && local)) await rm(join(f.gateDir, key + ".md"), { force: true });
    else gates.push(await f.gate(key, f.gateDir, i !== index));
  }
  await recordInputs(f.gateDir, target, local);
  const output: Row = { success: false, degraded: false, failureMessage: "offline gate",
    vendorConfirmations: decisions(target, local), productionEvidence: { ...f.output.productionEvidence, gates },
    ...(local ? { insightInterruption: { gate: target, dispatchOutcome: "not-dispatched" } } : {}),
    insightArtifacts: await nativeArtifacts(f.gateDir) };
  const update = async () => { f.candidate.output_sha256 = (await f.store.writeJsonAtomic(ref, output)).sha256; };
  f.candidate.error_class = local ? "LOCAL_PREPARATION_FAILED" : "GATE_REJECTED";
  await update();
  return { ...f, output, gates, update };
}

const dispatched = { pending: 0, unverified: 0, verified: 3, receiptsSha256: sha("verified") };
const identity = (lease: ProjectLease) => ({ scope, projectId: binding.projectId, runId: binding.runId,
  attempt: binding.attempt, lease });
const proofMap = (gates: Row[]) => new Map(gates.map(g => [String(g.gate), g]));
const partial = async (dir: string, position: number, script = "script", blueprint = "blueprint") => {
  await snapshot(dir, "script-1", { validation: { passed: true }, script });
  await snapshot(dir, "blueprint-1", { scenes: [blueprint] });
  await snapshot(dir, "fusion-" + position, { position });
  await snapshot(dir, "fusion-input-" + sha("input-" + position), { position });
};
describe("authorized marketing portrait before G4 approval", () => {
  async function early(target: string, local = false, actor: "valid" | "foreign" | "product" = "valid") {
    const f = await initialFailure(target, local, actor);
    if (!local && target !== "G2_THEME") {
      const key = target === "G3_INSIGHT" ? "G3" : "G4";
      const denied = { approved: false, reason: "declined" };
      await snapshot(f.gateDir, key + "-1", denied);
      Object.assign(f.output.vendorConfirmations as Row, { [key === "G3" ? "requirementList" : "prd"]: denied });
      f.output.insightArtifacts = await nativeArtifacts(f.gateDir);
      await f.update();
    }
    return f;
  }
  it.each(["current", "product", "CAS", "previous consent", "changed after", "wrong claim", "extra files", "extra native",
    "replaced theme", "changed task", "wrong attempt", "wrong source", "foreign log", "missing call", "late",
    "wrong hash", "unmatched settlement", "pending", "duplicate", "log outside", "no second error", "unknown provider",
    "no terminal", "changed diagnostic", "wrong agent", "unbound proof", "started review", "extra action", "foreign exception",
    "over cap", "non-text", "wrong budget", "ineligible", "wrong owner", "locked"])(
    "accounts only complete discovery before reopened G3 (%s)", async mode => {
      const person = ["product", "previous consent"].includes(mode);
      const f = await early("G3_INSIGHT", false, person ? "product" : "valid");
      const original = await f.store.readBytes(ref), saved = await open(), dir = saved.continuationDir;
      const message = "REQUIREMENT_DISCOVERY_UNVERIFIED: ReferenceCurator response 包含未声明字段；validation "
        + '{"kind":"schema","path":"ReferenceCurator response","keyword":"additionalProperties"}';
      const start = Date.now() - 10000, end = start + 9000;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(start);
        await expect(saved.runner.run("preproduction", f.stageInput, async () => {
          await snapshot(dir, "theme-1", { ...creativeTheme, waitTimeMs: 0,
            ...(mode === "replaced theme" ? { reason: "another review" } : {}) });
          await mkdir(join(dir, "native-dossier"));
          vi.setSystemTime(end);
          throw new Error(mode === "foreign exception" ? "timeout" : message);
        })).rejects.toThrow();
      } finally { vi.useRealTimers(); await saved.lease.release(); }
      const claim = await readFile(join(dir, "claim.json")), exception = await readFile(join(dir, "exception.json"));
      const journalPath = join(root, "budget"), task = "fixture-campaign";
      const ledger: Row[] = [{ type: "open", schema: "workloom.provider-budget-wal/v2", task, at: start - 500 }];
      const logs: Row[] = [];
      const log = (at: number, msg: string, level = "info") =>
        logs.push({ ts: new Date(at).toISOString(), stage: "preproduction", attempt: binding.attempt, msg, level });
      const agents = ["AudienceProfiler", "SceneArchitect", "RiskAssessor", "RiskAssessor", "ReferenceCurator", "ReferenceCurator"];
      for (const [i, agent] of agents.entries()) {
        const at = start + 1000 * i + 10, hash = sha("request-" + i);
        ledger.push({ type: "reserve", at: at + 10, hash, wireSha256: sha("wire-" + i),
          claim: { kind: "llm", inputTokens: 20, maxOutputTokens: 20, microCny: 60 } },
        { type: "settle", at: at + 400, hash, usage: { kind: "llm", inputTokens: 20, outputTokens: 14, microCny: 10 } });
        log(at, "[DEBUG] Agent=" + agent + ", useSchema=" + (i === 1 ? "null, schemaSize=0" : "provided, schemaSize=12"));
        const reason = i === 2 ? "REQUIREMENT_DISCOVERY_UNVERIFIED: RiskAssessor response 缺少字段；validation "
          + '{"kind":"schema","path":"RiskAssessor response/risks","keyword":"required"}' : message;
        if (i === 2 || i >= 4) log(at + 450, "   [" + agent + "] ⚠️ 第" + (i === 5 ? 2 : 1) + "次失败: " + reason, "warn");
        else log(at + 450, "   [" + agent + "] ✅ 完成 (443ms)");
      }
      log(end - 50, "\n❌ [系统错误] " + message, "error");
      if (mode === "previous consent") vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "unrelated");
      if (mode === "wrong claim") await writeFile(join(dir, "claim.json"), "{}");
      if (mode === "extra files") await save(join(dir, "offer.json"), "{}");
      if (mode === "extra native") await snapshot(dir, "G3-1", { approved: false });
      if (mode === "started review") await save(join(dir, "G3_INSIGHT.md"), "review");
      if (mode === "foreign log") logs[0]!.attempt = 12;
      if (mode === "missing call") ledger.splice(5, 2);
      if (mode === "late") ledger.at(-1)!.at = end + 1;
      if (mode === "wrong hash") ledger.at(-1)!.hash = sha("other");
      if (mode === "unmatched settlement") ledger.shift();
      if (mode === "pending") ledger.pop();
      if (mode === "duplicate") ledger[11]!.hash = ledger[12]!.hash = ledger[9]!.hash;
      if (mode === "log outside") logs[0]!.ts = new Date(start - 100).toISOString();
      if (mode === "no second error") logs.splice(-2, 1);
      if (mode === "unknown provider") logs[5]!.msg = "   [RiskAssessor] ⚠️ 第1次失败: unknown dispatch";
      if (mode === "no terminal") logs.pop();
      if (mode === "wrong agent") logs[0]!.msg = logs[2]!.msg;
      if (mode === "extra action") log(end - 5, "G3_INSIGHT");
      if (mode === "over cap") (ledger[4]!.usage as Row).microCny = 70;
      if (mode === "non-text") (ledger[3]!.claim as Row).kind = "video";
      if (mode === "ineligible") f.candidate.error_class = "RECEIPT_UNVERIFIED";
      if (mode === "locked") acquire.mockResolvedValueOnce(null);
      const jsonl = (entries: Row[]) => entries.map(e => JSON.stringify(e) + "\n").join("");
      const journal = await save(journalPath, jsonl(ledger));
      const diagnostic = await save(join(f.store.root, "logs", "preproduction.jsonl"), jsonl(logs.reverse()));
      const proof = { ...input, expectedOutputSha256: saved.failure.outputSha256, expectedStageRunId: saved.stageRunId,
        task, journalPath, journalSha256: journal.sha256, diagnosticSha256: diagnostic.sha256, claimSha256: sha(claim),
        exceptionSha256: sha(exception), nativeSha256: sha256Json(await nativeArtifacts(dir)), commit: false };
      if (mode === "changed task") proof.task = "foreign";
      if (mode === "wrong attempt") proof.expectedAttempt++;
      if (mode === "wrong source") proof.expectedOutputSha256 = sha("wrong");
      if (mode === "wrong owner") proof.operatorId = "foreign";
      if (mode === "changed diagnostic") proof.diagnosticSha256 = sha("changed");
      if (mode === "unbound proof") proof.nativeSha256 = sha("other");
      if (mode === "wrong budget") proof.journalSha256 = sha("other");
      if (!["current", "product", "CAS", "changed after"].includes(mode)) {
        await expect(recordMarketingDiscoveryFailure(scope, { ...proof, commit: true })).rejects.toThrow();
        expect(append).not.toHaveBeenCalled();
        expect(await f.store.readBytes(ref)).toEqual(original);
        await expect(stat(join(dir, "result.json"))).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }
      const preview = await recordMarketingDiscoveryFailure(scope, proof);
      expect(preview).toMatchObject({ next: "G3_INSIGHT", committed: false, settlements: 6, previousGates: gatesInOrder.slice(0, 2) });
      expect(append).not.toHaveBeenCalled();
      await expect(open()).rejects.toThrow("ALREADY_CLAIMED");
      if (mode === "CAS") {
        const run = query.getMockImplementation()!;
        query.mockImplementation((sql: string, args: unknown[]) => sql.includes("UPDATE production_stage_runs")
          ? { rowCount: 0, rows: [] } : run(sql, args));
        await expect(recordMarketingDiscoveryFailure(scope, { ...proof, commit: true })).rejects.toThrow("CAS_FAILED");
        query.mockImplementation(run);
        expect(await f.store.readBytes(ref)).toEqual(original);
        await expect(reconcileG3Result(scope, proof)).resolves.toMatchObject({ outputSha256: preview.outputSha256, success: false });
      } else await expect(recordMarketingDiscoveryFailure(scope, { ...proof, commit: true })).resolves.toEqual({ ...preview, committed: true });
      expect(f.candidate.error_class).toBe("LOCAL_PREPARATION_FAILED");
      expect(await readFile(join(dir, "claim.json"))).toEqual(claim);
      expect(await readFile(join(dir, "exception.json"))).toEqual(exception);
      expect(await f.store.readBytes(stem + ".failed-" + proof.expectedOutputSha256 + ".output.json")).toEqual(original);
      await expect(recordMarketingDiscoveryFailure(scope, { ...proof, commit: true })).rejects.toThrow();
      if (mode === "changed after") {
        await writeFile(join(dir, "exception.json"), "{}");
        return void await expect(open()).rejects.toThrow("DISCOVERY_PROOF");
      }
      const next = await open();
      expect(next.resumeGate).toBe("G3_INSIGHT");
      expect(next.gates).toEqual(saved.passedGates);
      expect(next.previousOutput).toMatchObject({ success: false, vendorConfirmations: { creativeTheme },
        discoveryRecovery: { settlements: 6, journalSha256: proof.journalSha256 },
        insightInterruption: { gate: "G3_INSIGHT", dispatchOutcome: "not-dispatched" } });
      expect(next.continuationDir).not.toBe(dir);
      await next.lease.release();
      expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
    });

  it.each(gatesInOrder.slice(1, 4).flatMap(target => [false, true].map(local => ({ target, local }))))(
    "keeps only the verified prefix for $target (local $local) through a fresh G4, G6, G7 and G5", async ({ target, local }) => {
      const f = await early(target, local, target === "G2_THEME" && !local ? "product" : "valid");
      const source = await f.store.readBytes(ref), saved = await open();
      const start = gatesInOrder.indexOf(target);
      expect(saved.passedGates).toEqual(f.gates.slice(0, start));
      expect(saved.marketing.g1Content).toBe(await readFile(f.gateFiles[0]!.path, "utf8"));
      expect(saved.resumeGate).toBe(target);
      const dir = saved.continuationDir;
      const run = saved.runner.run("preproduction", f.stageInput, async ctx => {
        const fresh = await Promise.all(gatesInOrder.slice(start, 4).map(key => f.gate(key, dir)));
        await recordInputs(dir, "G6_PROMPT", true);
        const g4ApprovalSha256 = await saveMarketingG4Approval(identity(f.lease), proofMap([...saved.passedGates, ...fresh]), saved);
        const result = await success(f, saved, ctx, [...fresh, await f.gate("G6_PROMPT", dir), await f.gate("G7_FINAL", dir)]);
        result.output.g4ApprovalSha256 = g4ApprovalSha256;
        return result;
      });
      await expect(run).resolves.toMatchObject({ success: true });
      expect(f.candidate.status).toBe("done");
      expect(await f.store.readBytes(stem + ".failed-" + saved.failure.outputSha256 + ".output.json")).toEqual(source);
      await expect(stat(join(dir, "G1_DOSSIER.md"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
      await saved.lease.release();
    });

  it("retains one signed G4 across multiple G2 and G3 rejections and a pre-G6 interruption", async () => {
    const f = await early("G2_THEME", false, "product");
    for (const target of ["G2_THEME", "G3_INSIGHT", "G3_INSIGHT", "G4_PRD"]) {
      const saved = await open(), dir = saved.continuationDir;
      const start = gatesInOrder.indexOf(saved.resumeGate), end = gatesInOrder.indexOf(target);
      const run = saved.runner.run("preproduction", f.stageInput, async () => {
        await recordInputs(dir, target);
        const extra = await Promise.all(gatesInOrder.slice(start, end + 1).map(key => f.gate(key, dir, key !== target)));
        const result = f.result(saved, extra);
        if (target !== "G2_THEME") {
          const denied = { approved: false, reason: "declined" };
          await snapshot(dir, target === "G3_INSIGHT" ? "G3-1" : "G4-1", denied);
          Object.assign(result.output.vendorConfirmations, { [target === "G3_INSIGHT" ? "requirementList" : "prd"]: denied });
        }
        return result;
      });
      await expect(run).resolves.toMatchObject({ success: false });
      await saved.lease.release();
    }
    const saved = await open(), dir = saved.continuationDir;
    expect(saved.resumeGate).toBe("G4_PRD");
    const run = saved.runner.run("preproduction", f.stageInput, async () => {
      await recordInputs(dir, "G6_PROMPT", true);
      const g4 = await f.gate("G4_PRD", dir);
      const signature = await saveMarketingG4Approval(identity(f.lease), proofMap([...saved.passedGates, g4]), saved);
      await partial(dir, 1);
      const result = f.result(saved, [g4], "G6_PROMPT");
      return { ...result, output: { ...result.output, g4ApprovalSha256: signature, marketingDispatches: dispatched } };
    });
    await expect(run).resolves.toMatchObject({ success: false });
    await saved.lease.release();
    const next = await open();
    expect(next.resumeGate).toBe("G6_PROMPT");
    expect(next.previousOutput.g4ApprovalSha256).toBe(sha(await readFile(join(dir, "g4-approval.json"))));
    await expect(next.runner.run("preproduction", f.stageInput, async ctx =>
      success(f, next, ctx, [await f.gate("G6_PROMPT", next.continuationDir), await f.gate("G7_FINAL", next.continuationDir)])))
      .resolves.toMatchObject({ success: true });
    await next.lease.release();
    expect(append.mock.calls.filter(call => call[2].decision.action === "video.preproduction.marketing_g4_approved")).toHaveLength(1);
    expect(f.candidate.status).toBe("done");
    expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
  }, 30000);

  it.each(["late file", "G5", "approved draft", "unverified", "wrong class", "outcome", "unknown dispatch",
    "no claim", "changed product", "wrong task", "ambiguous gate", "changed source", "late approval"])(
    "does not launch on an invalid portrait checkpoint (%s)", async mode => {
      const f = await early("G2_THEME", false, mode === "changed product" ? "product" : "valid");
      if (mode === "late file") await save(join(f.gateDir, "G6_PROMPT.md"), "unexpected");
      if (mode === "G5") f.gates.push(f.person!.gate);
      if (mode === "approved draft") await snapshot(f.gateDir, "G4-1", { approved: true });
      if (mode === "unverified") f.gates[1]!.dispatchEvidence = { invocations: 1, receiptUnverified: true };
      if (mode === "wrong class") f.candidate.error_class = "BUG";
      if (mode === "outcome") f.output.modelCallOutcomes = [{ dispatchOutcome: "verified-complete" }];
      if (mode === "unknown dispatch") f.output.marketingDispatches = { ...dispatched, unverified: 1 };
      if (mode === "no claim") await rm(f.person!.real.proof.projectBinding!.path);
      if (mode === "changed product") vi.stubEnv("EDIT_PRODUCT_VIEW", "rear");
      if (mode === "wrong task") vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "other-task");
      if (mode === "ambiguous gate") f.output.insightInterruption = { gate: "G2_THEME", dispatchOutcome: "not-dispatched" };
      if (mode === "changed source") await save(f.sourceTextPath, "altered");
      if (mode === "late approval") (f.output.vendorConfirmations as Row).prd = { approved: true };
      f.output.insightArtifacts = await nativeArtifacts(f.gateDir);
      await f.update();
      await expect(open()).rejects.toThrow();
      expect(append).not.toHaveBeenCalled();
      expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
    });

  it.each(["no G4 signature", "foreign G4", "G5 waiver", "G7 product drift", "no G4 event"])(
    "refuses to commit when the new reviews do not prove the bound role and product (%s)", async mode => {
      const f = await early("G2_THEME", false, mode === "foreign G4" ? "foreign" : mode === "G7 product drift" ? "product" : "valid");
      const saved = await open(), dir = saved.continuationDir;
      const run = saved.runner.run("preproduction", f.stageInput, async ctx => {
        const fresh = await Promise.all(gatesInOrder.slice(1, 4).map(key => f.gate(key, dir)));
        await recordInputs(dir, "G6_PROMPT", true);
        const signature = mode === "no G4 signature" ? undefined
          : await saveMarketingG4Approval(identity(f.lease), proofMap([...saved.passedGates, ...fresh]), saved);
        if (mode === "no G4 event") append.mockClear();
        if (mode === "G5 waiver") Object.assign(f.person!.gate, portrait);
        const g7 = await f.gate("G7_FINAL", dir);
        if (mode === "G7 product drift") g7.productBindingId = sha("different");
        const result = await success(f, saved, ctx, [...fresh, await f.gate("G6_PROMPT", dir), g7]);
        result.output.g4ApprovalSha256 = signature;
        return result;
      });
      await expect(run).rejects.toThrow(/PORTRAIT|G4_|PRODUCT/u);
      expect(f.candidate.status).toBe("failed");
      expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
      await saved.lease.release();
      await expect(open()).rejects.toThrow();
    });
});

describe("authorized marketing portrait from a signed G4", () => {
  async function prepare(mode: string) {
    const f = await initialFailure("G6_PROMPT", true, mode === "foreign" ? "foreign" : "valid");
    f.output.g4ApprovalSha256 = await saveMarketingG4Approval(identity(f.lease), proofMap(f.gates));
    f.output.marketingDispatches = dispatched;
    if (mode !== "no blueprint") await partial(f.gateDir, 1);
    if (mode === "existing production") await snapshot(f.gateDir, "production-1", { shots: [shot] });
    if (mode === "existing G5") f.gates.push(f.person!.gate);
    if (mode === "missing pin") vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", "");
    if (mode === "wrong task") vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "other-task");
    if (mode === "no project") await rm(f.person!.real.proof.projectBinding!.path);
    f.output.insightArtifacts = await nativeArtifacts(f.gateDir);
    await f.update();
    return f;
  }
  it.each(["foreign", "missing pin", "wrong task", "no project", "existing G5", "existing production", "no blueprint"])(
    "does not reopen a foreign or stale portrait draft (%s)", async mode => {
      const f = await prepare(mode);
      await expect(open()).rejects.toThrow();
      expect(f.candidate.status).toBe("failed");
      expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
    });
  it.each(["current", "waiver", "different consent", "changed image", "missing G5 evidence", "changed angle", "wrong shot",
    "changed source", "wrong contract", "changed stage", "wrong cast", "wrong grant", "changed decision",
    "extra actor", "degraded", "changed contract asset"])(
    "commits the same run only after fresh G5 acceptance and matching G6/G7 shot contracts (%s)", async mode => {
      const f = await prepare(mode), saved = await open(), person = f.person!;
      expect(saved).toMatchObject({ resumeGate: "G6_PROMPT", attempt: 11, runId: binding.runId, stageRunId: f.candidate.id });
      expect(saved.passedGates).toEqual(f.gates);
      expect(saved.passedGates).toHaveLength(4);
      const dir = saved.continuationDir;
      const run = saved.runner.run("preproduction", f.stageInput, async ctx => {
        if (mode === "changed contract asset") {
          // Rewriting every contract hash cannot supersede the original G5 receipt.
          const asset = person.contract.bindings.find(b => b.field === "portraits")!.assets![0]!;
          asset.sourceRef = "outside/original.jpg";
          person.contract.fieldsSha256 = person.summaries[0]!.fieldsSha256 = promptFieldsHash(person.contract.bindings, person.contract.fieldSchema);
        }
        const gates = [await f.gate("G6_PROMPT", dir), await f.gate("G7_FINAL", dir)];
        if (mode === "waiver") Object.assign(person.gate, portrait);
        if (mode === "different consent") person.gate.archiveReuse.realPersonConsent!.taskId = "wrong";
        if (mode === "missing G5 evidence") person.gate.evidence.pop();
        if (mode === "changed image") await writeFile(person.real.proof.outputs[0]!.path, "changed");
        const card = person.handoff.shots[0]!;
        if (mode === "changed angle") card.portraitBindings[0]!.portraits.reverse();
        if (mode === "wrong shot") card._workloomNarrativePortrait.sceneId = "other";
        if (mode === "changed source") card.portraitBindings[0]!.source = "portrait-set://unknown";
        if (mode === "wrong contract") person.pack.promptContract.contracts = [];
        if (mode === "changed stage") person.handoff.preproduction.stages.portraitStudio.generatedPortraits = 1;
        if (mode === "wrong cast") person.handoff.character.id = "other";
        if (mode === "wrong grant") person.handoff.metadata.brief = { ...person.real.brief, constraints: {} };
        if (mode === "changed decision") person.pack.promptQuality.decisionId = "PQ-replaced";
        if (mode === "extra actor") Object.assign(card, { characters: [person.real.brief.character, "someone-else"] });
        if (mode === "degraded") Object.assign(card, { degraded: true });
        return success(f, saved, ctx, gates);
      });
      if (mode === "current") await expect(run).resolves.toMatchObject({ success: true });
      else await expect(run).rejects.toThrow(/PORTRAIT/u);
      expect(f.candidate.status).toBe(mode === "current" ? "done" : "failed");
      expect(person.real.options.fetchImpl).not.toHaveBeenCalled();
      await saved.lease.release();
    });
});
describe("report writer interrupted after the verified G6 and G7", () => {
  it.each(["current", "wrong report", "different frame", "wrong error", "unknown receipt", "changed card",
    "tampered file", "changed eligibility", "changed after commit"])(
    "keeps the failure receipt and repeats only the deterministic G7 (%s)", async mode => {
      const f = await initialFailure("G6_PROMPT"), saved = await open(), dir = saved.continuationDir;
      const message = "Cannot read properties of undefined (reading 'title')";
      const first = saved.runner.run("preproduction", f.stageInput, async () => {
        await recordInputs(dir, "G7_FINAL");
        const g6 = await f.gate("G6_PROMPT", dir), g7 = await f.gate("G7_FINAL", dir);
        const result = f.result(saved, [portrait, g6, g7]);
        const report = await readFile(join(dir, "G7_FINAL.md"), "utf8");
        const method = mode === "different frame" ? "anotherMethod" : "_generateFinalReport";
        if (mode === "changed card") await snapshot(dir, "g6-reviewed-1", [{ ...shot, prompt: "replacement" }]);
        if (mode === "tampered file") await save(join(dir, "G7_FINAL.md"), report + " changed");
        if (mode === "changed eligibility") await save(join(dir, "render-eligibility.json"), "{}");
        return {
          output: { ...result.output, resumed: true, failureMessage: message,
            modelCallOutcomes: [{ dispatchOutcome: mode === "unknown receipt" ? "unverified" : "verified-complete" }],
            failures: [{ stage: "HYPERREALITY_SYSTEM", message,
              stack: "TypeError: " + message + "\n    at HyperrealitySystem." + method
                + " (/test/vendor/supermickey/hyperreality-system/index.js:3730:41)" }],
            vendorConfirmations: { creativeTheme, preproduction: { approved: true,
              report: mode === "wrong report" ? report + " changed" : report } } },
          outcome: { status: "failed" as const, errorClass: mode === "wrong error" ? "GATE_REJECTED" : "BUG", errorMsg: message },
        };
      });
      if (mode !== "current" && mode !== "changed after commit") {
        await expect(first).rejects.toThrow(/G3_RESUME_/u);
        expect(f.candidate.output_sha256).toBe(saved.failure.outputSha256);
        expect(f.candidate.status).toBe("failed");
        await saved.lease.release();
        return;
      }
      await expect(first).resolves.toMatchObject({ success: false, failureMessage: message });
      await saved.lease.release();
      const original = await f.store.readBytes(ref);
      expect(f.candidate).toMatchObject({ status: "failed", error_class: "BUG", error_msg: message });
      expect(await readFile(join(dir, "failure.json"))).toEqual(await readFile(join(dir, "result.json")));
      if (mode === "changed after commit") {
        await save(join(dir, "G7_FINAL.md"), "replaced");
        await expect(open()).rejects.toThrow("GATE_BINDING");
        return;
      }
      const second = await open();
      expect(second).toMatchObject({ resumeGate: "G7_FINAL", attempt: 11, runId: binding.runId, stageRunId: f.candidate.id,
        failure: { decisionId: "report-" + f.candidate.output_sha256 } });
      expect(second.gates.map(g => g.gate)).toEqual([...gatesInOrder.slice(0, 4), portrait.gate, "G6_PROMPT", "G7_FINAL"]);
      expect(second.passedGates).toEqual(second.gates.slice(0, 6));
      const run = second.runner.run("preproduction", f.stageInput, async ctx => {
        const next = await f.gate("G7_FINAL", second.continuationDir);
        return success(f, second, ctx, [next]);
      });
      await expect(run).resolves.toMatchObject({ success: true });
      expect(f.candidate.status).toBe("done");
      expect(await f.store.readBytes(stem + ".failed-" + second.failure.outputSha256 + ".output.json")).toEqual(original);
      await expect(stat(join(second.continuationDir, "G6_PROMPT.md"))).rejects.toMatchObject({ code: "ENOENT" });
      await second.lease.release();
    });
});

describe("independently signed G4 and contiguous fusion history", () => {
  it.each(["current", "edited", "missing event", "duplicate event", "stale input", "wrong report", "wrong hash",
    "changed native", "pending", "unknown", "overwritten gate", "missing file", "review began"] as const)(
    "checks the initial approval after production stops (%s)", async mode => {
      const f = await initialFailure("G6_PROMPT", true);
      const sign = () => saveMarketingG4Approval(identity(f.lease), proofMap(f.gates));
      const signature = await sign();
      const file = join(f.gateDir, "g4-approval.json");
      expect(sha(await readFile(file))).toBe(signature);
      const receipt = JSON.parse(await readFile(file, "utf8"));
      expect(receipt).toMatchObject({ ...binding, sourceOutputSha256: null, claimSha256: null, gates: f.gates,
        artifacts: f.output.insightArtifacts, inputSha256: sha(f.sourceInputBytes) });
      expect(append.mock.calls[0]![2].decision.after).toMatchObject({ approvalSha256: signature,
        reportSha256: sha(await readFile(join(f.gateDir, "G4_PRD.md"))), stageRunId: f.row.id });
      await expect(sign()).rejects.toThrow();
      await partial(f.gateDir, 1);
      if (mode === "edited") await writeFile(file, JSON.stringify({ ...receipt, attempt: 99 }));
      if (mode === "missing file") await rm(file);
      if (mode === "missing event") append.mockClear();
      if (mode === "duplicate event") append.mock.calls.push(append.mock.calls[0]!);
      if (mode === "stale input") await writeFile(join(f.store.root, stem + ".input.json"), Buffer.concat([f.sourceInputBytes, Buffer.from(" ")]));
      if (mode === "wrong report") await writeFile(join(f.gateDir, "G4_PRD.md"), "changed");
      if (mode === "changed native") await snapshot(f.gateDir, "prd-1", { replaced: true });
      if (mode === "review began") await save(join(f.gateDir, "G6_PROMPT.md"), "review");
      if (mode === "overwritten gate") f.gates[3]!.reason = "replacement";
      f.output.g4ApprovalSha256 = mode === "wrong hash" ? sha("other") : signature;
      f.output.marketingDispatches = { ...dispatched, pending: Number(mode === "pending"), unverified: Number(mode === "unknown") };
      f.output.insightArtifacts = await nativeArtifacts(f.gateDir);
      await f.update();
      if (mode !== "current") return void await expect(open()).rejects.toThrow();
      const next = await open();
      expect(next.resumeGate).toBe("G6_PROMPT");
      expect(next.passedGates).toEqual(f.gates);
      expect(next.fusionHistory).toBeUndefined();
      await next.lease.release();
    });

  it.each(["invalid signature", "failed dispatch", "wrong native", "receipt write failed", "digest changed", "invalid lease"])(
    "never accepts partial or untrusted G4 state (%s)", async mode => {
      const f = await initialFailure("G6_PROMPT", true);
      if (mode === "invalid signature") append.mockResolvedValueOnce({ eventId: "wrong" });
      if (mode === "failed dispatch") f.gates[3]!.dispatchEvidence = { invocations: 1, receiptUnverified: true };
      if (mode === "wrong native") await snapshot(f.gateDir, "G4-1", { approved: false });
      if (mode === "receipt write failed") append.mockRejectedValueOnce(new Error("unavailable"));
      if (mode === "digest changed") await writeFile(join(f.gateDir, "G4_PRD.md"), "changed");
      if (mode === "invalid lease") query.mockResolvedValueOnce({ rowCount: 0 });
      await expect(saveMarketingG4Approval(identity(f.lease), proofMap(f.gates))).rejects.toThrow();
      expect(query.mock.calls.some(([sql]) => String(sql).includes("UPDATE production_stage_runs"))).toBe(false);
    });

  it.each(["unchanged", "script", "blueprint", "prd", "rejection"] as const)(
    "uses only the contiguous history of the approved draft in newest-first order (%s)", async change => {
      const f = await initialFailure("G4_PRD");
      const directories: string[] = [];
      let signature: string | undefined;
      for (let i = 1; i <= 3; i++) {
        const saved = await open(), dir = saved.continuationDir;
        directories.push(dir);
        await saved.runner.run("preproduction", f.stageInput, async () => {
          const rejected = change === "rejection" && i === 3;
          await recordInputs(dir, "G6_PROMPT", !rejected);
          const extra = i === 1 ? [await f.gate("G4_PRD", dir)] : [];
          if (i === 1) signature = await saveMarketingG4Approval(identity(f.lease), proofMap([...saved.passedGates, ...extra]), saved);
          if (i === 3 && change === "prd") await snapshot(dir, "prd-1", { scenePlan: ["replacement"] });
          await partial(dir, i, i === 3 && change === "script" ? "changed" : undefined,
            i === 3 && change === "blueprint" ? "changed" : undefined);
          if (rejected) extra.push(await f.gate("G6_PROMPT", dir, false));
          const result = f.result(saved, extra, rejected ? undefined : "G6_PROMPT");
          return { ...result, output: { ...result.output, g4ApprovalSha256: signature, marketingDispatches: dispatched } };
        });
        await saved.lease.release();
      }
      const next = await open();
      expect(next.resumeGate).toBe("G6_PROMPT");
      expect(next.passedGates).toHaveLength(4);
      expect(next.fusionHistory?.map(g => g.priorDirectory)).toEqual(change === "unchanged" ? directories.slice(0,2).reverse() : undefined);
      if (change === "unchanged") {
        expect(next.fusionHistory?.map(group => group.priorFiles.map(file => file.path))).toEqual([2,1].map(position => {
          const native = join(directories[position - 1]!, "native");
          return [join(native, "fusion-" + position + ".json"), join(native, "fusion-input-" + sha("input-" + position) + ".json")];
        }));
      }
      await next.lease.release();
      expect(append.mock.calls.filter(c => c[2].decision.action === "video.preproduction.marketing_g4_approved")).toHaveLength(1);
      await snapshot(directories[0]!, "fusion-1", { modified: true });
      await expect(open()).rejects.toThrow("NATIVE_ARCHIVE");
    });
});

describe("interrupted production after a confirmed balance refusal", () => {
  it.each(["record", "journal", "wrong code", "operator", "changed", "existing review", "missing script", "unverified"] as const)(
    "retains only three gates, refusing any unbound successor (%s)", async mode => {
      const f = await initialFailure("G4_PRD"), saved = await open();
      const dir = saved.continuationDir;
      const task = "fixture-campaign", hash = sha("refused");
      const failurePath = join(root, "upstream"), journalPath = join(root, "budget");
      await expect(saved.runner.run("preproduction", f.stageInput, async () => {
        await recordInputs(dir, "G6_PROMPT", true);
        await save(join(dir, "G4_PRD.md"), "original");
        if (mode !== "missing script") await snapshot(dir, "script-1", { validation: { passed: true } });
        await snapshot(dir, "blueprint-1", { scenes: ["scene"] });
        throw new Error("PRD_PRODUCTION_MODEL_UNVERIFIED: PromptFusionAgent missing upstream receipt");
      })).rejects.toThrow("PRD_PRODUCTION_MODEL_UNVERIFIED");
      await saved.lease.release();
      const claim = await readFile(join(dir, "claim.json"), "utf8");
      const exception = await readFile(join(dir, "exception.json"), "utf8");
      const at = Date.parse(JSON.parse(exception).failedAt);
      const failure = JSON.stringify({ status: mode === "wrong code" ? 503 : 402, providerErrorCode: "insufficient_balance_error",
        code: "BUDGET_UPSTREAM_HTTP_UNVERIFIED" });
      const wireSha256 = sha("wire");
      const prefix = [{ type: "header", task }, { type: "reserve", hash, at, wireSha256, claim: { kind: "llm", microCny: 500 } },
        { type: "freeze", hash, at, reason: "BUDGET_TEXT_INSUFFICIENT_BALANCE" }].map(t => JSON.stringify(t) + "\n").join("");
      const decision = { schema: "workloom.retain-deepseek-402/v1", task, operatorUid: process.getuid?.(), hash, at,
        balanceCny: "12.00", journalSha256: sha(prefix), wireSha256, maxMicroCny: 500, failureSha256: sha(failure) };
      await save(journalPath, prefix + JSON.stringify({ type: "retain-deepseek-402", ...decision }) + "\n");
      await save(failurePath, failure);
      const proof = { ...input, expectedStageRunId: saved.stageRunId, expectedOutputSha256: saved.failure.outputSha256,
        task, journalPath, failurePath, decisionSha256: sha(JSON.stringify(decision)), claimSha256: sha(claim),
        exceptionSha256: sha(exception), nativeSha256: sha256Json(await nativeArtifacts(dir)), reportSha256: sha("original"), commit: false };
      if (mode === "operator") proof.operatorId = "user-B";
      if (mode === "changed") await save(join(dir, "G4_PRD.md"), "tampered");
      if (mode === "unverified") proof.decisionSha256 = sha("fake decision");
      if (mode === "journal") await save(journalPath, "truncated");
      if (mode === "existing review") await save(join(dir, "G6_PROMPT.md"), "a real request");
      if (mode !== "record") {
        await expect(recordMarketingProviderRefusal(scope, { ...proof, commit: true })).rejects.toThrow();
        expect(append).not.toHaveBeenCalled();
        return;
      }
      const preview = await recordMarketingProviderRefusal(scope, proof);
      expect(preview.committed).toBe(false);
      expect(append).not.toHaveBeenCalled();
      const result = await recordMarketingProviderRefusal(scope, { ...proof, commit: true });
      expect(result).toEqual({ ...preview, committed: true });
      const recovered = await open();
      expect(recovered.resumeGate).toBe("G4_PRD");
      expect(recovered.passedGates.map(g => g.gate)).toEqual(gatesInOrder.slice(0, 3));
      expect(recovered.previousOutput.insightInterruption).toMatchObject({ dispatchOutcome: "provider-refused", refusalSha256: hash });
      await recovered.lease.release();
      await expect(recordMarketingProviderRefusal(scope, { ...proof, commit: true })).rejects.toThrow();
    });
});

describe("reconcile a local rejection of degraded fusion", () => {
  it.each(["valid", "skill", "skill detail", "invalid detail", "signed", "signed pending", "signed changed", "signed event missing", "signed replay",
    "different diagnosis", "pending", "different request", "foreign", "snapshot", "started", "no explicit failure", "wrong shot",
    "frozen", "repeated", "late", "log changed", "wrong stage", "accounting"] as const)("does not invent G4 or G6 (%s)", async mode => {
    const replay = mode === "signed replay", signed = mode.startsWith("signed");
    const f = await initialFailure(replay ? "G6_PROMPT" : "G4_PRD", replay);
    if (replay) {
      f.output.g4ApprovalSha256 = await saveMarketingG4Approval(identity(f.lease), proofMap(f.gates));
      f.output.marketingDispatches = dispatched;
      await f.update();
    }
    const saved = await open(), dir = saved.continuationDir;
    const report = join(replay ? f.gateDir : dir, "G4_PRD.md");
    const selected = mode === "skill" || mode === "skill detail" || mode === "invalid detail";
    await expect(saved.runner.run("preproduction", f.stageInput, async () => {
      await recordInputs(dir, "G6_PROMPT", true);
      if (!signed) await save(report, "original");
      else if (!replay) {
        const proof = await f.gate("G4_PRD", dir);
        await saveMarketingG4Approval(identity(f.lease), proofMap([...saved.passedGates, proof]), saved);
      }
      await snapshot(dir, "script-1", { validation: { passed: true } });
      await snapshot(dir, "blueprint-1", { scenes: ["scene"] });
      if (selected || mode === "different diagnosis") throw new Error("SKILL_SELECTION_INVALID: Phase3 未通过，拒绝规则恢复/提示词重建后的出片");
      throw new Error("PHASE3_FUSION_UNVERIFIED: Phase3 未通过，拒绝规则恢复/提示词重建后的出片");
    })).rejects.toThrow("Phase3 未通过");
    await saved.lease.release();
    const claim = await readFile(join(dir, "claim.json"), "utf8"), exception = await readFile(join(dir, "exception.json"), "utf8");
    const ts = JSON.parse(exception).failedAt, at = Date.parse(ts), task = "synthetic", hash = sha("a");
    const header = { type: "open", schema: "workloom.provider-budget-wal/v2", at: at - 3600000, task };
    const reserve = { type: "reserve", hash, at, wireSha256: sha("wire"), claim: { microCny: 40, kind: "llm" } };
    const settle = { type: "settle", hash: mode === "different request" ? sha("b") : hash,
      at: at + Number(mode === "late"), usage: { kind: "llm", microCny: 20 } };
    const ledger = [header, reserve, ...(mode === "pending" || mode === "signed pending" ? [] : [settle]), ...(mode === "repeated" ? [reserve, settle] : []),
      ...(mode === "frozen" ? [{ type: "freeze", at }] : [])].map(item => JSON.stringify(item) + "\n").join("");
    const journalPath = join(root, "budget"), logPath = join(f.store.root, "logs/preproduction.jsonl");
    const msg = "[PROMPT-FUSION-FAIL] [Phase3-PromptFusion] PHASE3_FUSION_UNVERIFIED: 融合镜头合同无效：index=0 expected=a actual="
      + (mode === "wrong shot" ? "b" : "a") + " prompt=present degraded=true explicitDegradation=true";
    const log = JSON.stringify({ ts, stage: "preproduction", attempt: 11,
      msg: selected ? "[PROMPT-FUSION-FAIL] [Phase3-PromptFusion] SKILL_SELECTION_INVALID: 技能选择包含未知/重复技能或缺依据"
        + (mode === "skill" ? "" : " [shot=1 pick=1 candidate=" + (mode === "invalid detail" ? "9" : "0")
          + " ref=abc123def456 issue=unknown-file]")
        : mode === "no explicit failure" ? "timeout" : msg }) + "\n";
    await save(logPath, log);
    await save(journalPath, ledger);
    const proof = { ...input, expectedStageRunId: saved.stageRunId, expectedOutputSha256: saved.failure.outputSha256,
      journalPath, task, journalSha256: sha(ledger), diagnosticSha256: sha(log), nativeSha256: sha256Json(await nativeArtifacts(dir)),
      claimSha256: sha(claim), exceptionSha256: sha(exception), reportSha256: sha(await readFile(report)), commit: false };
    if (mode === "signed event missing") append.mockClear();
    if (mode === "signed changed") await writeFile(join(dir, "g4-approval.json"), "{}");
    if (mode === "snapshot") proof.nativeSha256 = sha("other");
    if (mode === "started") await save(join(dir, "G6_PROMPT.md"), "existing");
    if (mode === "foreign") proof.task = "foreign";
    if (mode === "wrong stage") proof.expectedStageRunId = "foreign";
    if (mode === "log changed") proof.diagnosticSha256 = sha("different");
    if (mode === "accounting") proof.journalSha256 = sha("different");
    const initialEvents = append.mock.calls.length;
    if (mode !== "valid" && mode !== "skill" && mode !== "skill detail" && mode !== "signed" && !replay) {
      await expect(recordMarketingFusionFailure(scope, { ...proof, commit: true })).rejects.toThrow();
      expect(append).toHaveBeenCalledTimes(initialEvents);
      return;
    }
    const preview = await recordMarketingFusionFailure(scope, proof);
    expect(preview).toMatchObject({ committed: false, next: signed ? "G6_PROMPT" : "G4_PRD", settlements: 1 });
    expect(append).toHaveBeenCalledTimes(initialEvents);
    expect(await recordMarketingFusionFailure(scope, { ...proof, commit: true })).toEqual({ ...preview, committed: true });
    const next = await open();
    expect(next.resumeGate).toBe(signed ? "G6_PROMPT" : "G4_PRD");
    expect(next.passedGates.map(g => g.gate)).toEqual(gatesInOrder.slice(0, signed ? 4 : 3));
    if (signed) expect(next.previousOutput).toMatchObject({ g4ApprovalSha256: sha(await readFile(join(dirname(report), "g4-approval.json"))),
      insightInterruption: { dispatchOutcome: "not-dispatched", gate: "G6_PROMPT" }, fusionRecovery: { reportSha256: proof.reportSha256 } });
    await next.lease.release();
    await expect(recordMarketingFusionFailure(scope, { ...proof, commit: true })).rejects.toThrow();
  });
});

describe("marketing continuation without a previous continuation", () => {
  it.each(gatesInOrder.slice(1).flatMap(key => [false, true].map(local => ({ key, local }))))(
    "keeps the verified prefix and resumes $key (local $local)", async ({ key, local }) => {
      const f = await initialFailure(key, local), saved = await open();
      expect(saved.resumeGate).toBe(key);
      expect(saved.passedGates.map(g => g.gate)).toEqual(gatesInOrder.slice(0, gatesInOrder.indexOf(key)));
      expect(saved.failure.outputSha256).toBe(f.candidate.output_sha256);
      expect(saved.failure.decisionId.startsWith("local-")).toBe(local);
      expect(saved.previousOutput).toEqual(f.output);
      expect(append).not.toHaveBeenCalled();
      await saved.lease.release();
    });

  it("can continue a legacy G3 refusal with no native directory or manifest", async () => {
    const f = await fixture(), saved = await open();
    expect(saved.previousOutput.insightArtifacts).toBeUndefined();
    expect(saved.resumeGate).toBe("G3_INSIGHT");
    await expect(stat(join(f.gateDir, "native"))).rejects.toMatchObject({ code: "ENOENT" });
    await saved.lease.release();
  });

  it("retains a new G2 approval from its own directory when the first G3 review fails", async () => {
    const f = await initialFailure("G2_THEME"), old = await readFile(join(f.gateDir, "G2_THEME.md"));
    const saved = await open();
    let nextTheme: Row | undefined;
    await saved.runner.run("preproduction", f.stageInput, async () => {
      nextTheme = await f.gate("G2_THEME", saved.continuationDir);
      return f.result(saved, [nextTheme, await f.gate("G3_INSIGHT", saved.continuationDir, false)]);
    });
    await saved.lease.release();
    const next = await open();
    expect(next.resumeGate).toBe("G3_INSIGHT");
    expect(next.passedGates).toEqual([f.gates[0], nextTheme]);
    expect(await readFile(join(f.gateDir, "G2_THEME.md"))).toEqual(old);
    await next.lease.release();
  });

  it.each(["G3", "requirements", "discovery", "G4", "prd", "script", "blueprint", "production", "g6-reviewed"])(
    "refuses missing %s even if both the sidecar and digest list were removed", async step => {
      const f = await initialFailure(step === "g6-reviewed" ? "G7_FINAL" : "G6_PROMPT");
      const file = join(f.gateDir, "native", step + "-1.json");
      await rm(file);
      await rm(file + ".sha256");
      f.output.insightArtifacts = await nativeArtifacts(f.gateDir);
      await f.update();
      await expect(open()).rejects.toThrow("NATIVE_ARCHIVE");
      expect(append).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });

  it.each(["wrong class", "wrong gate", "missing diagnostic", "invoked", "unverified", "review opened",
    "duplicate snapshot", "changed checksum", "missing manifest", "missing G1", "changed G6 prompt", "changed G6 source"])(
    "rejects inconsistent initial evidence before dispatch: %s", async mode => {
      const g7 = mode === "changed G6 prompt", g6 = mode === "changed G6 source";
      const f = await initialFailure(g7 ? "G7_FINAL" : g6 ? "G6_PROMPT" : "G4_PRD", !g7 && !g6);
      if (mode === "wrong class") f.candidate.error_class = "BUG";
      if (mode === "wrong gate") f.output.insightInterruption = { gate: "G6_PROMPT", dispatchOutcome: "not-dispatched" };
      if (mode === "missing diagnostic") f.output.failureMessage = "   ";
      if (mode === "invoked") f.output.insightInterruption = { gate: "G4_PRD", dispatchOutcome: "sent" };
      if (mode === "unverified") f.output.modelCallOutcomes = [{ dispatchOutcome: "unverified" }];
      if (mode === "review opened") await save(join(f.gateDir, "G4_PRD.md"), "unknown outcome");
      if (mode === "missing G1") f.gates.shift();
      if (mode === "changed checksum") await snapshot(f.gateDir, "G3-1", { approved: true, replaced: true });
      if (mode === "missing manifest") delete f.output.insightArtifacts;
      if (mode === "duplicate snapshot") await snapshot(f.gateDir, "G3-2", { approved: true });
      if (g7) await snapshot(f.gateDir, "g6-reviewed-1", [{ ...shot, prompt: "changed" }]);
      if (g6) await snapshot(f.gateDir, "g6-source-1", [{ ...shot, shotId: "wrong" }]);
      if (g7 || g6 || mode === "duplicate snapshot") f.output.insightArtifacts = await nativeArtifacts(f.gateDir);
      await f.update();
      await expect(open()).rejects.toThrow();
      expect(append).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    });
});

describe("marketing G3 continuation", () => {
  it.each(["success", "rejection", "changed claim", "changed result", "changed approval", "changed input", "changed copy",
    "missing event", "duplicate event", "wrong operator", "stale", "unverified", "removed directory"])(
    "commit-only reconciliation after a local failure: %s", async mode => {
      const f = await fixture(), saved = await open();
      const run = query.getMockImplementation()!;
      query.mockImplementation((sql: string, args: unknown[]) => sql.includes("UPDATE production_stage_runs")
        ? { rowCount: 0, rows: [] } : run(sql, args));
      const successPath = mode === "success" || mode === "changed copy";
      const callback = vi.fn(async (ctx: StageContext) => {
        const gates = await Promise.all(["G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]
          .slice(0, successPath ? 4 : 1).map(gate => f.gate(gate, saved.continuationDir, successPath)));
        if (mode === "unverified") gates[0]!.dispatchEvidence = { invocations: 1, receiptUnverified: true };
        return successPath ? success(f, saved, ctx, gates) : f.result(saved, gates);
      });
      await expect(saved.runner.run("preproduction", f.stageInput, callback)).rejects.toThrow(mode === "unverified"
        ? "RECONCILE_REQUIRED" : "CAS_FAILED");
      await saved.lease.release();
      query.mockImplementation(run);
      expect(await f.store.readBytes(ref)).toEqual(f.original);
      const request = { ...input, expectedOutputSha256: f.originalSha };
      if (mode === "changed claim") await writeFile(join(saved.continuationDir, "claim.json"), "{}");
      if (mode === "changed result") await writeFile(join(saved.continuationDir, "result.json"), "{}");
      if (mode === "changed approval") await writeFile(join(saved.continuationDir, "G3_INSIGHT.md"), "changed");
      if (mode === "changed input") await writeFile(join(f.store.root, f.row.input_ref), "{}");
      if (mode === "changed copy") await writeFile(join(f.store.root, stem + ".prompts.json"), "{}");
      if (mode === "missing event") append.mockClear();
      if (mode === "duplicate event") append.mock.calls.push(append.mock.calls[0]!);
      if (mode === "wrong operator") request.operatorId = "different-owner";
      if (mode === "stale") request.expectedOutputSha256 = "f".repeat(64);
      if (mode === "removed directory") {
        await rm(dirname(saved.continuationDir), { recursive: true });
        await expect(open()).rejects.toThrow("STALE_OR_BUSY");
      }
      if (mode === "success" || mode === "rejection") {
        const receipt = await reconcileG3Result(scope, request);
        expect(receipt).toMatchObject({ kind: "reconciled", sourceOutputSha256: f.originalSha,
          outputSha256: f.candidate.output_sha256, success: successPath, attempt: 11, runId: binding.runId });
        expect(f.candidate.status).toBe(successPath ? "done" : "failed");
        await expect(reconcileG3Result(scope, request)).rejects.toThrow();
        if (!successPath) {
          const next = await open();
          expect(next.failure.outputSha256).toEqual(receipt.outputSha256);
          await next.lease.release();
        }
      } else {
        await expect(reconcileG3Result(scope, request)).rejects.toThrow();
        expect(await f.store.readBytes(ref)).toEqual(f.original);
      }
      expect(callback).toHaveBeenCalledTimes(1);
      expect(release.mock.calls.length).toBe(acquire.mock.calls.length);
    });

  it("keeps every failure and advances G3 → G4 → G6 → G7 with one original run, row and attempt", async () => {
    const f = await fixture();
    const order = ["G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
    const dirs = new Set<string>();
    for (const [i, key] of order.entries()) {
      const saved = await open();
      expect(saved).toMatchObject({ kind: "marketing-g3", resumeGate: key, runId: binding.runId, stageRunId: f.candidate.id, attempt: 11 });
      expect(saved.passedGates).toHaveLength(i + 2);
      if (i === 0) expect(saved.failure.decisionId).toEqual((f.gates[2]!.autoApproval as Row).evidenceDigest);
      const dir = saved.continuationDir;
      dirs.add(dir);
      const before = await f.store.readBytes(ref);
      const run = saved.runner.run("preproduction", f.stageInput, async ctx => {
        expect(ctx).toBe(saved.runner.currentContext());
        await ctx.heartbeat({ attempt: 999 });
        const gate = await f.gate(key, dir);
        const next = order[i + 1];
        if (next) await recordInputs(dir, next);
        return next ? f.result(saved, [gate, await f.gate(next, dir, false)]) : success(f, saved, ctx, [gate]);
      });
      await expect(saved.runner.run("preproduction", f.stageInput, vi.fn())).rejects.toThrow("ALREADY_CLAIMED");
      await expect(run).resolves.toMatchObject({ success: i === 3 });
      const bindingEvent = append.mock.calls[i * 3]![2];
      expect(bindingEvent.decision).toMatchObject({ action: "video.preproduction.continuation_result",
        after: { stageRunId: saved.stageRunId, operatorId: input.operatorId, runId: saved.runId, attempt: saved.attempt,
          sourceOutputSha256: saved.failure.outputSha256, inputSha256: sha(f.sourceInputBytes),
          claimSha256: sha(await readFile(join(dir, "claim.json"))), resultSha256: sha(await readFile(join(dir, "result.json"))) } });
      expect(saved.runner.currentContext()).toBeNull();
      const backup = stem + ".failed-" + saved.failure.outputSha256 + ".output.json";
      expect(await f.store.readBytes(backup)).toEqual(before);
      expect((await stat(join(f.store.root, backup))).mode & 0o777).toBe(0o400);
      await saved.lease.release();
    }
    expect(dirs.size).toBe(4);
    expect((await f.store.readManifest())?.ledger.preproduction).toMatchObject({ attempt: 11, status: "done" });
    expect(append).toHaveBeenCalledTimes(12);
    expect((await f.store.readEvents()).every(r => r.attempt === 11)).toBe(true);
    await expect(open()).rejects.toThrow("STALE_OR_BUSY");
  });

  it("recovers a verified pre-dispatch interruption without repeating an accepted gate", async () => {
    const f = await fixture(), saved = await open();
    await saved.runner.run("preproduction", f.stageInput, async () => {
      await recordInputs(saved.continuationDir, "G4_PRD", true);
      return f.result(saved, [await f.gate("G3_INSIGHT", saved.continuationDir)], "G4_PRD");
    });
    await saved.lease.release();
    const next = await open();
    expect(next.resumeGate).toBe("G4_PRD");
    expect(next.passedGates).toHaveLength(3);
    await next.lease.release();
    const file = join(saved.continuationDir, "native", "G3-1.json");
    await writeFile(file, '{"approved":true}');
    await writeFile(file + ".sha256", sha('{"approved":true}'));
    await expect(open()).rejects.toThrow("NATIVE_ARCHIVE");
  });

  it.each(["guest", "empty", "unsafe", "busy", "oversize"])("denies %s with no transaction", async mode => {
    const changed = { ...input };
    if (mode === "guest") changed.operatorId = "GUEST";
    if (mode === "empty") changed.expectedRunId = "";
    if (mode === "unsafe") changed.projectId = "../other";
    if (mode === "oversize") changed.expectedAttempt = Number.MAX_SAFE_INTEGER + 1;
    if (mode === "busy") acquire.mockResolvedValue(null);
    await expect(prepareG3Resume(scope, changed)).rejects.toThrow(mode === "busy" ? "BUSY" : "INPUT");
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["tenant", "lease", "denied", "source", "file", "unverified", "symlink", "wrong gate", "stale"])(
    "rejects changed %s before handoff, releasing the lease", async mode => {
      const f = await fixture();
      if (mode === "tenant") f.output.productionEvidence.tenantId = "other";
      if (mode === "lease") query.mockResolvedValueOnce({ rowCount: 0, rows: [] });
      if (mode === "denied") {
        const run = query.getMockImplementation()!;
        query.mockImplementation((sql: string, args: unknown[]) => sql.includes("FROM members")
          ? { rowCount: 1, rows: [{ role: "owner", permissions: { deny: ["workspace.write"] } }] } : run(sql, args));
      }
      if (mode === "source") await writeFile(f.sourceTextPath, "changed");
      if (mode === "file") await writeFile(join(f.gateDir, "G2_THEME.md"), "changed");
      if (mode === "symlink") await symlink(root, join(f.gateDir, "g3-continuation"));
      if (mode === "unverified") f.gates[2]!.dispatchEvidence = { invocations: 1, receiptUnverified: true };
      if (mode === "wrong gate") f.gates.reverse();
      if (mode === "stale") f.candidate.output_sha256 = "0".repeat(64);
      if (["tenant", "unverified", "wrong gate"].includes(mode)) {
        f.candidate.output_sha256 = (await f.store.writeJsonAtomic(ref, { ...f.output, productionEvidence: {
          ...f.output.productionEvidence, gates: f.gates } })).sha256;
      }
      await expect(open()).rejects.toThrow();
      expect(release).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
    });

  it.each(["throw", "unknown", "changed prior", "reordered", "missing G3", "stale input", "partial", "event", "CAS"])(
    "does not replay after %s or silently replace the canonical failure", async mode => {
      const f = await fixture(), saved = await open();
      await expect(saved.runner.run("preproduction", f.stageInput, async ctx => {
        const g3 = await f.gate("G3_INSIGHT", saved.continuationDir, false);
        if (mode === "throw") throw new Error("dispatch state unknown");
        if (mode === "unknown") g3.dispatchEvidence = { invocations: 1, receiptUnverified: true };
        if (mode === "changed prior") await writeFile(join(f.gateDir, "G1_DOSSIER.md"), "{}");
        if (mode === "stale input") await writeFile(join(f.store.root, f.row.input_ref), "{}");
        if (mode === "partial") await ctx.writeArtifact(ref, {});
        if (mode === "event") append.mockRejectedValueOnce(new Error("event failed"));
        if (mode === "CAS") {
          const run = query.getMockImplementation()!;
          query.mockImplementation((sql: string, args: unknown[]) => sql.includes("UPDATE production_stage_runs")
            ? { rowCount: 0, rows: [] } : run(sql, args));
        }
        const result = f.result(saved, mode === "missing G3" ? [] : [g3]);
        if (mode === "reordered") result.output.productionEvidence.gates.reverse();
        return result;
      })).rejects.toThrow();
      expect(JSON.parse(await readFile(join(saved.continuationDir, "exception.json"), "utf8"))).toMatchObject({ attempt: 11 });
      expect(await f.store.readBytes(ref)).toEqual(f.original);
      await saved.lease.release();
      await expect(open()).rejects.toThrow();
    });
});

describe("signed marketing portrait after a recorded G6 or G7 denial", () => {
  const calls = [{ shotId: "S1", operation: "review", dispatchOutcome: "verified-complete",
    nativeCompleted: true, usage: { promptTokens: 100, completionTokens: 42 } }];

  async function denied(target: "G6_PROMPT" | "G7_FINAL", mode = "") {
    const f = await initialFailure("G2_THEME", false, "product");
    const saved = await open(), dir = saved.continuationDir;
    const final = target === "G7_FINAL";
    const run = saved.runner.run("preproduction", f.stageInput, async () => {
      const fresh = await Promise.all(gatesInOrder.slice(1, 4).map(key => f.gate(key, dir)));
      await recordInputs(dir, "G6_PROMPT", true);
      const g4ApprovalSha256 = await saveMarketingG4Approval(identity(f.lease), proofMap([...saved.passedGates, ...fresh]), saved);
      const card = structuredClone(f.person!.handoff.shots[0]!);
      if (mode === "foreign scene") card._workloomNarrativePortrait.sceneId = "other";
      if (mode === "reversed images") card.portraitBindings[0]!.portraits.reverse();
      if (mode === "extra actor") Object.assign(card, { characters: [f.person!.real.brief.character, "another"] });
      await snapshot(dir, "script-1", { validation: { passed: true } });
      await snapshot(dir, "blueprint-1", { scenes: ["scene"] });
      if (mode !== "missing production") await snapshot(dir, "production-1", { success: true, degraded: false,
        stages: {}, shots: [card], prompts: [card] });
      if (mode !== "missing source") await snapshot(dir, "g6-source-1", [mode === "bound repair"
        ? { ...card, prompt: "draft", fields: { ...card.fields, action: "before revision" } } : card]);
      if (mode === "bound repair") Object.assign(card, { promptCharCount: card.prompt.length });
      if (mode === "changed draft") Object.assign(card.fields, { action: "changed after review" });
      if (mode === "changed marker") Object.assign(card._workloomNarrativePortrait, { angles: [...card._workloomNarrativePortrait.angles].reverse() });
      if (mode !== "missing reviewed") await snapshot(dir, "g6-reviewed-1", [card]);
      const g6 = await f.gate("G6_PROMPT", dir, final, mode);
      if (mode === "product replaced") g6.productBindingId = sha("other");
      const extra = final ? [g6, await f.gate("G7_FINAL", dir, false)] : [g6];
      const result = f.result(saved, [...fresh, ...extra]);
      Object.assign(result.output.vendorConfirmations, { prompts: { approved: final || mode === "contradictory approval" },
        ...(final ? { preproduction: { approved: false } } : {}) });
      const observed = ["missing receipt", "invented reuse"].includes(mode) ? [] : mode === "wrong shot" ? [{ ...calls[0], shotId: "foreign" }]
        : mode === "incomplete" ? [{ ...calls[0], nativeCompleted: false }]
          : mode === "no usage" ? [{ ...calls[0], usage: null }] : calls;
      return { ...result, output: { ...result.output, g4ApprovalSha256, modelCallOutcomes: observed,
        ...(mode === "pending" ? { marketingDispatches: { ...dispatched, pending: 1 } } : {}) } };
    });
    await expect(run).resolves.toMatchObject({ success: false });
    await saved.lease.release();
    expect(f.candidate.error_class).toBe("GATE_REJECTED");
    return { f, dir };
  }

  it.each(["G6_PROMPT", "G7_FINAL"] as const)("keeps the original signed G4 and resumes at %s only", async target => {
    const { f, dir } = await denied(target);
    const saved = await open();
    expect(saved).toMatchObject({ resumeGate: target, runId: binding.runId, stageRunId: f.candidate.id, attempt: binding.attempt });
    expect(saved.previousOutput.g4ApprovalSha256).toBe(sha(await readFile(join(dir, "g4-approval.json"))));
    expect(saved.passedGates.map(g => g.gate)).toEqual(gatesInOrder.slice(0, gatesInOrder.indexOf(target)));
    const original = await f.store.readBytes(ref);
    const run = saved.runner.run("preproduction", f.stageInput, async ctx => {
      const gates: Row[] = [];
      if (target === "G6_PROMPT") gates.push({ ...await f.gate(target, saved.continuationDir),
        supersedesDecisionId: saved.failure.decisionId });
      gates.push(await f.gate("G7_FINAL", saved.continuationDir));
      return success(f, saved, ctx, gates);
    });
    await expect(run).resolves.toMatchObject({ success: true });
    await saved.lease.release();
    expect(f.candidate.status).toBe("done");
    expect(await f.store.readBytes(stem + ".failed-" + saved.failure.outputSha256 + ".output.json")).toEqual(original);
    expect(append.mock.calls.filter(c => c[2].decision.action === "video.preproduction.marketing_g4_approved")).toHaveLength(1);
    if (target === "G7_FINAL") await expect(stat(join(saved.continuationDir, "G6_PROMPT.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
    await expect(open()).rejects.toThrow();
  });

  it.each(["G6_PROMPT", "G7_FINAL"] as const)("accepts a contract-bound repair at %s", async target => {
    const { f } = await denied(target, "bound repair");
    const saved = await open();
    expect(saved.resumeGate).toBe(target);
    await saved.lease.release();
    expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["same", "unreviewed", "repeated review"])("requires the original G6 on a second G7 denial (%s)", async mode => {
    const { f, dir } = await denied("G7_FINAL");
    const saved = await open(), current = saved.continuationDir;
    const run = saved.runner.run("preproduction", f.stageInput, async () => {
      for (const step of ["production-1", "g6-reviewed-1"]) {
        const prior = JSON.parse(await readFile(join(dir, "native", step + ".json"), "utf8"));
        if (mode === "unreviewed" && step === "production-1") prior.shots[0].prompt = "edited";
        await snapshot(current, step, prior);
      }
      const result = f.result(saved, [await f.gate("G7_FINAL", current, false)]);
      return { ...result, output: { ...result.output, vendorConfirmations: saved.previousOutput.vendorConfirmations,
        g4ApprovalSha256: saved.previousOutput.g4ApprovalSha256, ...(mode === "repeated review" ? { modelCallOutcomes: calls } : {}) } };
    });
    await expect(run).resolves.toMatchObject({ success: false });
    await saved.lease.release();
    if (mode === "same") {
      const next = await open();
      expect(next.resumeGate).toBe("G7_FINAL");
      expect(next.passedGates).toEqual(saved.passedGates);
      await next.lease.release();
    } else await expect(open()).rejects.toThrow("G7_REPLAY");
    expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["missing source", "missing reviewed", "missing receipt", "changed draft", "foreign scene", "changed marker", "reversed images",
    "extra actor", "product replaced", "contradictory approval", "wrong shot", "pending", "incomplete", "no usage",
    "withdrawn image", "changed G4", "existing G7", "existing G5", "missing production", "changed approved fields",
    "wrong task", "lost event", "changed contract", "invented reuse", "absent review",
    "duplicate review", "conflicting approval"])("stops before the next durable claim on %s", async mode => {
    const { f, dir } = await denied(["missing production", "changed approved fields", "absent review",
      "duplicate review", "conflicting approval"].includes(mode) ? "G7_FINAL" : "G6_PROMPT",
      mode === "changed approved fields" ? "changed draft" : mode);
    if (mode === "withdrawn image") await writeFile(f.person!.real.proof.outputs[0]!.path, "changed");
    if (mode === "wrong task") vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "foreign");
    if (mode === "changed G4") await save(join(dir, "G4_PRD.md"), "changed");
    if (mode === "existing G7") await save(join(dir, "G7_FINAL.md"), "unaccounted");
    if (mode === "existing G5") await save(join(dir, "G5_PORTRAIT.md"), "unaccounted");
    if (mode === "changed contract") await save(join(dir, "prompt-quality", "prompt-contract-S1.json"), "{}");
    if (mode === "lost event") append.mockClear();
    const prior = append.mock.calls.length;
    await expect(open()).rejects.toThrow();
    expect(append).toHaveBeenCalledTimes(prior);
    await expect(stat(join(dirname(dir), f.candidate.output_sha256))).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.person!.real.options.fetchImpl).not.toHaveBeenCalled();
  });
});
