import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPortraitArtifact } from "./character-archive.js";
import { prepareMarketingG3Resume, type MarketingResume } from "./marketing-g3-resume.js";
import { bindCurrentPortraits } from "./marketing-portrait-replay.js";
import { compilePromptShot, type PromptCompileAsset } from "./prompt-compiler.js";
import { productAssetBinding, promptContractManifestHash, promptFieldPolicy, sha256Json, SHOT_FIELD_SCHEMA_V2 } from "./prompt-contract.js";
import { VideoStudio, type ApprovalCallback } from "./studio.js";
import { NarrativePortraitTiming } from "./narrative-portrait.js";
import { installPortraitArchivePlanBridge, withPortraitArchivePlan } from "./portrait-archive-plan.js";
import { createPortraitRuntime, type ArchivedPortraitCharacters, type PortraitRuntimePlan } from "./portrait-runtime.js";
import { currentApprovedMarketingContract, currentPortraitProductReference, installPrdAuthorityBridge, withPrdAuthorityScope } from "./prd-authority-bridge.js";
import { preparePrdAuthority } from "./prd-authority.js";
import { digest, prdFixture, PRDGenerator, PRDSchema } from "./prd-authority.test-support.js";
import { preparePrdPortraitSources } from "./prd-portrait-source.js";
import { realPortraitProjectClaim } from "./real-portrait-reuse.js";
import { bindRequirementContract, requirementCast, requirementHash, requirementRecord, type RequirementRecord } from "./requirement-contract.js";
import { currentRequirementMetadata, withRequirementContractScope } from "./requirement-contract-bridge.js";
import { shotIntentHash } from "./shot-intent.js";

const { PortraitStudio } = createRequire(import.meta.url)("../../../vendor/supermickey/hyperreality-system/engines/portrait-studio/index.js") as {
  PortraitStudio: new (options: RequirementRecord) => {
    plan(context: RequirementRecord): PortraitRuntimePlan;
    finalize(plan: PortraitRuntimePlan, input: RequirementRecord): { manifest: RequirementRecord };
    execute(plan: PortraitRuntimePlan, runtime: ReturnType<typeof createPortraitRuntime>): Promise<{ errors: unknown[]; executed: number }>;
  };
};
const { PortraitResolver } = createRequire(import.meta.url)("../../../vendor/supermickey/hyperreality-system/engines/portrait-resolver.js") as {
  PortraitResolver: new (options: RequirementRecord) => {
    resolve(prompts: RequirementRecord[], characters: RequirementRecord[], manifest: RequirementRecord): unknown;
  };
};
const angles = ["front", "threeQuarter", "closeup", "side", "threeQuarterLeft", "sideLeft", "sideRight", "smile", "speaking", "laughing"];
const disposers: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("No network in synthetic portrait tests"); }));
});
afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  const fetch = globalThis.fetch;
  vi.unstubAllGlobals();
  expect(fetch).not.toHaveBeenCalled();
});

function fixture(count: number, options: { pin?: string; product?: string; explicit?: boolean; current?: string }) {
  const f = prdFixture("SYNTHETIC");
  disposers.push(f.cleanup);
  const { tenantId, workspaceId, projectId } = f.scope;
  const workDir = join(f.workDir, "workspaces", workspaceId);
  const catalog = join(f.workDir, "synthetic-catalog");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(join(catalog, "v2"), { recursive: true });
  const selected = angles.slice(0, count);
  const paths = Object.fromEntries(selected.map((angle, i) => {
    const path = "v2/" + angle + ".jpg";
    // Distinct byte fixtures for the local manifest reader. No person's images or real consent.
    writeFileSync(join(catalog, path), Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(1300, i), Buffer.from([255, 217])]));
    return [angle, path];
  }));
  const id = "builtin-person", name = "合成人物", rawIntent = "仅限合成数据的本地接口测试，禁止外发";
  const authorization = { status: "real-authorized" as const, evidence: rawIntent };
  const wardrobe = { name: "测试", detail: "纯色" };
  const profilePath = join(catalog, "profile.json");
  writeFileSync(profilePath, JSON.stringify({ schemaVersion: "workloom.character-profile/v1", id, name, kind: "authorized-real",
    authorization, notes: rawIntent.repeat(25), portraitSets: [{ version: 2, status: "ready", active: true,
      source: authorization.status, wardrobe, wardrobeHash: shotIntentHash(wardrobe), dir: "v2", angles: selected,
      happyWanAngles: selected, files: paths }] }));
  const profile = readPortraitArtifact(profilePath);
  const files = Object.fromEntries(selected.map(angle => [angle, readPortraitArtifact(join(catalog, paths[angle]!))]));
  const taskId = "synthetic-only";
  const body = {
    schemaVersion: "workloom.portrait-reuse-manifest/v1",
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", tenantId, workspaceId, taskId, modelId: "happywan",
      purpose: "video-reference-only", ownerStatement: rawIntent },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent, selectedVersion: 2,
      expectedPortraits: selected.length, selectedAt: new Date().toISOString() },
    characters: [{ id, name, version: 2, authorization: { status: authorization.status }, profile, files, wardrobe }],
  } as const;
  const manifestPath = join(f.workDir, "manifest.json"), manifestSha256 = digest(JSON.stringify(body));
  writeFileSync(manifestPath, JSON.stringify(body));
  const archive: ArchivedPortraitCharacters = { ...body, manifestPath, manifestSha256, characters: [...body.characters] };
  vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", taskId);
  vi.stubEnv("HR_PORTRAIT_REUSE_MANIFEST", manifestPath);
  vi.stubEnv("HR_REAL_PORTRAIT_MANIFEST_SHA256", manifestSha256);
  const claim = realPortraitProjectClaim(archive, { projectId, workDir });
  writeFileSync(claim.file, JSON.stringify(claim.value));
  const brief = requirementRecord(f.metadata.brief, "brief");
  Object.assign(brief, { videoModelId: "happywan", constraints: { portraitReuseSha256: manifestSha256 } });
  Object.assign(requirementRecord(brief.productionRequirements, "specs"), { resolution: "480p", frameRate: 24 });
  if (options.explicit) brief.products = [brief.product];
  f.metadata.customerOriginalIntent = rawIntent;
  f.file = join(workDir, "gates", projectId, "attempt-" + f.scope.attempt, "G1_DOSSIER.md");
  mkdirSync(dirname(f.file), { recursive: true });
  const actor = (f.metadata.characters as RequirementRecord[])[0]!;
  Object.assign(actor, { kind: "authorized-real", authorization });
  const source = { profilePath, profileSha256: profile.sha256 };
  Object.assign(requirementRecord(actor.builtinCharacterSource, "actor"), source);
  Object.assign((requirementRecord(f.metadata.builtinCharacterSelection, "cast").characters as RequirementRecord[])[0]!, source);
  const g1 = JSON.parse(f.content);
  g1.requestedMetadata = { brief, _requiredProductSelection: options.pin };
  g1.facts.productQuery = { name: options.product ?? brief.product };
  f.metadata.dataMining = g1.facts.productQuery;
  const rawByAgent = { A1: {}, A2: {}, A3: {} };
  Object.assign(g1.facts, { rawByAgent, rawSha256: requirementHash(rawByAgent) });
  const quote = String(brief.product), finalUrl = "https://example.invalid/synthetic", textSha256 = digest(quote);
  const sourceId = "SRC-" + digest(finalUrl + "\n" + textSha256).slice(0, 24);
  const data = { stage: "A1", pointer: "/identity/name", value: quote, sourceId, quote };
  g1.facts.sources = [{ finalUrl, sourceId, textSha256 }];
  g1.facts.stages[0].sourceIds = [sourceId];
  g1.facts.stages[0].facts = { stage: "A1", status: "source_bound", payload: { identity: { name: quote, specs: {} } },
    claims: [{ ...data, status: "source-bound", claimId: "CL-" + requirementHash(data).slice(0, 24), textSha256,
      quoteStart: 0, quoteEnd: quote.length }] };
  if (options.current) f.metadata._requiredProductSelection = options.current;
  const content = JSON.stringify(g1), sha256 = digest(content);
  writeFileSync(f.file, content);
  f.marketing.g1Artifact = { path: f.file, sha256, content };
  f.marketing.g1Proof.evidence = [{ path: f.file, sha256, scope: "complete-text" }];
  const authority = preparePrdAuthority({ metadata: f.metadata, marketing: f.marketing, workDir, projectId });
  authority.portraitSources = preparePrdPortraitSources(archive, f.metadata);
  const middle = (requirementRecord(f.discovery.sceneStructure, "scenes").scenes as RequirementRecord[])[0]!;
  const purpose = "商品单独放在工作台上，现场光线渐暗";
  middle.purpose = purpose;
  middle.keyElements = [brief.product];
  requirementRecord(middle.productionContract, "actions").actions = [{ actorId: "$product", description: purpose }];
  f.production.scenePlan.scenes[1]!.purpose = purpose;
  const list = bindRequirementContract({ keyPoints: [] }, f.discovery, requirementRecord(f.discovery.upstreamFields, "upstream"),
    structuredClone(f.metadata), requirementCast(f.metadata).hash, "原始年轻消费者");
  const runtime = createPortraitRuntime({ projectId, workDir, apiKey: "", model: "", archivedCharacters: archive,
    archivedCharactersOnly: true, fetchImpl: globalThis.fetch });
  const portrait = new PortraitStudio({ mode: "auto", executor: "api", outputDir: join(f.workDir, "portrait-output") });
  const plan = (products: unknown[] = [brief.product]) =>
    portrait.plan({ characters: [{ character_id: id, name }], products, prompts: [{ shotId: "opening", prompt: name }] });
  const resolver = new PortraitResolver({ charactersDir: join(workDir, "characters") });
  return { f, list, authority, runtime, portrait, plan, selected, archive, resolver, workDir, rawByAgent };
}

async function review(input: ReturnType<typeof fixture>, approved: boolean, test: (prd: RequirementRecord, report: string) => Promise<void>) {
  const { f, list, authority, runtime, selected } = input;
  class System {
    constructor(readonly prdGenerator: RequirementRecord) {}
    async _confirmRequirementList(_text: string, requirementList: unknown) { return { approved: true, requirementList }; }
    _generateMinimalPRD(): never { throw new Error("No fallback"); }
    async _confirmPRD(_text: string, prd: unknown) { return { approved, prd, suggestions: [] }; }
  }
  disposers.push(installPrdAuthorityBridge(System.prototype as unknown as RequirementRecord, PRDGenerator.prototype, PRDSchema));
  disposers.push(installPortraitArchivePlanBridge());
  const generator = new PRDGenerator(), system = new System(generator);
  let planning = "";
  for (const [key, data] of [["agent2", f.creative], ["agent3", f.production]] as const) {
    Object.assign(requirementRecord(generator[key], key), { _llmEngineLoaded: true, _llmEngine: {
      async reasonStructured(prompt: string) {
        if (key === "agent3") planning = prompt;
        return { success: true, data: structuredClone(data) };
      },
    } });
  }
  await withPrdAuthorityScope(authority, () => withRequirementContractScope(f.metadata, () => withPortraitArchivePlan(runtime, async () => {
    await system._confirmRequirementList("G3", list);
    const prd = await Reflect.apply(generator.generate as (arg: unknown) => Promise<RequirementRecord>, generator, [f.discovery]);
    const report = Reflect.apply(generator.generateMarkdown as (arg: unknown) => string, generator, [prd]);
    expect(planning).toContain(selected.join("/") + " JPEG");
    expect(planning).toContain("全部 " + selected.length + " 张本次授权照片");
    expect(report).toContain("角色原始 JPEG 来源/复用");
    expect(currentApprovedMarketingContract()).toBeUndefined();
    expect(input.plan).toThrow(/PORTRAIT_ARCHIVE_ONLY/);
    await system._confirmPRD(report, prd);
    expect(currentRequirementMetadata()?._workloomRequirementContract).toBeUndefined();
    await test(prd, report);
  }), { authority, validateAuthority: () => expect(authority).toBeDefined(), approvedTheme: () => undefined }));
}

describe("marketing archive-only planning with a separate product reference", () => {
  const pin = digest("synthetic product selection");
  it.each([4, 10])("uses the actual %i ordered JPEG sources and the current approved contract", async count => {
    const input = fixture(count, { pin, current: count === 4 ? pin : undefined });
    await review(input, true, async () => {
      const contract = currentApprovedMarketingContract()!;
      expect(contract).toEqual(input.list._workloomRequirementContract);
      contract.scenes.length = 0;
      expect(currentApprovedMarketingContract()?.scenes).toHaveLength(3);
      const context = ["合成商品"], plan = input.plan(context);
      expect(context).toEqual(["合成商品"]);
      expect(plan.productTasks).toEqual([]);
      expect(plan.characterTasks[0]?.portraits).toHaveLength(count);
      for (const other of [["其他商品"], ["合成商品", "额外商品"], [{ name: "合成商品" }]]) {
        expect(() => input.plan(other)).toThrow(/PORTRAIT_ARCHIVE_ONLY/);
      }
      const result = await input.portrait.execute(plan, input.runtime);
      expect(result.errors).toEqual([]);
      expect(result.executed).toBe(count);
      const copy = input.runtime.snapshot().characters["builtin-person"]!;
      expect(Object.keys(copy.reuseReceipts!)).toEqual(input.selected);
      const timing = new NarrativePortraitTiming(currentApprovedMarketingContract, input.archive);
      const { manifest } = input.portrait.finalize(plan, { runId: input.f.scope.runId, title: "离线样例", generatedAt: new Date().toISOString() });
      const prompts = input.f.contract.scenes.map((scene, i) => {
        const character = i === 1 ? "无人物出场，商品单独入镜" : "合成人物观察商品";
        return { shotId: scene.id, duration: scene.duration, prompt: character, fields: { character } };
      });
      input.resolver.resolve(prompts, [{ character_id: "builtin-person", name: "合成人物" }], manifest);
      timing.linkMarketingShots(prompts);
      expect(prompts.map(shot => (shot as RequirementRecord).characters)).toEqual([["builtin-person"], [], ["builtin-person"]]);
      const shots = structuredClone(prompts);
      const placements = timing.bind(prompts, input.runtime.snapshot());
      expect(placements.map(p => p.references.length)).toEqual([count, 0, count]);
      timing.handoff(shots, prompts);
      expect(shots).toEqual(prompts);
    });
    expect(currentApprovedMarketingContract()).toBeUndefined();
    expect(currentPortraitProductReference()).toBeUndefined();
  });
  it.each([
    { name: "G4 refusal", pin, approved: false }, { name: "no product pin" },
    { name: "changed query", pin, product: "别的产品" }, { name: "explicit list", pin, explicit: true },
    { name: "changed selection", pin, current: digest("changed") },
  ])("refuses $name under the unchanged archive-only gate", async options => {
    const input = fixture(4, options);
    await review(input, options.approved ?? true, async () => {
      if (options.approved === false) expect(currentApprovedMarketingContract()).toBeUndefined();
      expect(currentPortraitProductReference()).toBeUndefined();
      expect(input.plan).toThrow(/PORTRAIT_ARCHIVE_ONLY/);
    });
  });
  it("rejects a malformed G1 pin before G4", async () => {
    const input = fixture(4, { pin: "forged" });
    await expect(review(input, true, async () => { throw new Error("unexpected review"); })).rejects.toThrow(/REQUIREMENT_PRODUCT_UNVERIFIED/);
  });
  it("rejects an edited source after approval", async () => {
    const input = fixture(4, { pin });
    await expect(review(input, true, async () => {
      writeFileSync(input.archive.manifestPath, "{}");
      input.plan();
    })).rejects.toThrow(/PRD_PORTRAIT_SOURCE_UNVERIFIED/);
  });
});

/** Actual native planner, resolver and contract compiler. All gate receipts
 * and images below are synthetic and live only in the disposable workspace. */
async function refusal(final: boolean, retained = false, partial = false) {
  const selected = fixture(10, { pin: digest("synthetic product selection") });
  const { f, archive, workDir, list, authority, rawByAgent, runtime } = selected;
  const { projectId, runId } = f.scope;
  const root = dirname(f.file), link = digest("earlier continuation");
  const prior = retained ? join(root, "g3-continuation", link) : root;
  const directory = join(root, "g3-continuation", digest("latest continuation"));
  mkdirSync(directory, { recursive: true });
  const store = (path: string, value: unknown) => {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, raw);
    return { path, bytes: Buffer.byteLength(raw), sha256: digest(raw), scope: "complete-text" };
  };
  const native = (key: string, value: unknown) => store(join(prior, "native", key + "-1.json"), value);
  const g1 = { ...authority.marketing.g1Artifact, scope: "complete-text" };
  const gate = (key: string, value: string, approved: boolean) => {
    const receipt = store(join(key === "G7_FINAL" ? prior : root, key + ".md"), value);
    return { gate: key, approved, status: approved ? "passed" : "failed", degraded: false, rerun: !approved,
      via: key === "G7_FINAL" ? "deterministic" : "llm", model: "offline",
      autoApproval: { authority: "system_auto_approval", gateKey: key, outcome: approved ? "passed" : "repair",
        artifactSha256: receipt.sha256, expectedFactHash: receipt.sha256, factHash: receipt.sha256 },
      evidence: key === "G1_DOSSIER" ? [receipt] : [receipt, g1],
      dispatchEvidence: { receiptUnverified: false, invocations: 1 },
      receipts: [{ modelId: "offline", responseId: "test-" + key, finishReason: "stop",
        requestHash: digest(key), responseHash: digest("response-" + key) }] };
  };
  const cards = f.contract.scenes.map((scene, i) => {
    const character = i === 1 ? "无人物出场，商品单独入镜" : "合成人物观察商品";
    const fields: RequirementRecord = Object.fromEntries(promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(({ key }) =>
      [key, "可见物体沿边缘轻轻滑动"]));
    Object.assign(fields, { character, dialogue: "Watch the light change.", props: "合成商品", constraint: "9:16画幅，480p分辨率，24fps，MP4格式" });
    return { shotId: scene.id, duration: scene.duration, prompt: character, fields };
  });
  const source = structuredClone(cards);
  let g4 = "", approved: RequirementRecord | undefined;
  await review(selected, true, async (prd, markdown) => {
    approved = prd;
    g4 = markdown;
    const plan = selected.plan();
    expect((await selected.portrait.execute(plan, runtime)).executed).toBe(10);
    const { manifest } = selected.portrait.finalize(plan, { runId, title: "离线样例", generatedAt: new Date().toISOString() });
    selected.resolver.resolve(source, [{ character_id: "builtin-person", name: "合成人物" }], manifest);
    const timing = new NarrativePortraitTiming(currentApprovedMarketingContract, archive);
    timing.linkMarketingShots(source);
    timing.bind(source, runtime.snapshot());
  });
  const reviewed = structuredClone(source);
  const actor = runtime.snapshot().characters["builtin-person"]!;
  const bindingId = digest("synthetic binding");
  const quality = join(root, "prompt-quality");
  const contracts = source.map((shot, i) => {
    const assets: PromptCompileAsset[] = (i === 1 ? [] : selected.selected).map(angle => {
      const ref = actor.artifacts![angle]!;
      return { field: "portraits", sourceRef: relative(workDir, ref.path), role: "reference_image", sha256: ref.sha256,
        bytes: ref.bytes, mediaType: "image/jpeg" };
    });
    const productReference = { bindingId, shotId: shot.shotId, assetId: "synthetic", revisionId: digest("revision"),
      name: "合成商品", view: "front", skuId: "test-sku", packId: "test-pack", origin: "catalog" as const,
      sha256: digest("synthetic product"), bytes: 1024 };
    assets.push({ field: "productReferences", ...productAssetBinding(productReference) });
    const item = compilePromptShot(shot, { assets, titleCard: false, productReference,
      delivery: { fps: 24, aspectRatio: "9:16", resolution: "480p", format: "mp4", generateAudio: true },
      model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "fixture",
        modes: ["t2v", "r2v"], durationSec: { min: 1, max: 30 }, aspectRatios: ["9:16"], resolutions: ["480p"],
        maxReferenceImages: 50, maxPromptChars: 5000 } });
    expect(item.hardErrors).toEqual([]);
    if (final || partial && i === 0) Object.assign(reviewed[i]!, { fields: item.fieldValues, prompt: item.prompt, promptCharCount: item.prompt.length });
    return { shotId: shot.shotId, contract: item.contract,
      ...store(join(quality, "prompt-contract-" + shot.shotId + ".json"), item.contract) };
  });
  const promptContract = contracts.map(({ contract }) => {
    const { shotId, fieldCount, fieldSchema, fieldsSha256, requestSha256, promptSha256 } = contract;
    return { shotId, fieldCount, fieldSchema, fieldsSha256, requestSha256, promptSha256 };
  }).sort((a,b) => a.shotId.localeCompare(b.shotId));
  const decisionId = "G6-test", status = final ? "passed" : "rejected";
  const decision = store(join(quality, "prompt-quality-decision.json"), { id: decisionId, status, runId,
    stageRunId: runId + ":g6", gateId: "G6_PROMPT", artifactManifestHash: promptContractManifestHash(contracts.map(ref => ref.contract)) });
  const sha256 = { decision: decision.sha256, contracts: sha256Json(contracts.map(({ shotId, sha256 }) => ({ shotId, sha256 }))) };
  const g6 = { ...gate("G6_PROMPT", "提交稿", final), decisionId, promptContract, productBindingId: bindingId,
    promptQuality: { mode: "enforce", status, decisionId, g6Eligible: final, renderEligible: false,
      evidence: { mode: "enforce", status, contracts, decisionPath: decision.path, sha256 } } };
  g6.evidence.push(decision, ...contracts);
  const gates: RequirementRecord[] = [gate("G1_DOSSIER", g1.content, true), gate("G2_THEME", "主题", true),
    gate("G3_INSIGHT", "需求", true), gate("G4_PRD", g4, true), g6];
  const production = { success: true, degraded: false, stages: {}, shots: cards, prompts: cards, cast: f.metadata.characters };
  const original = native("production", production), reviewedFile = native("g6-reviewed", reviewed);
  const insightArtifacts = [original, reviewedFile];
  if (final) {
    const eligibility = store(join(prior, "render-eligibility.json"), { schemaVersion: "workloom.video-render-eligibility/v2",
      ...f.scope, g6DecisionId: decisionId, promptContracts: promptContract, eligible: false, current: false });
    gates.push({ ...gate("G7_FINAL", "终审退修", false), renderEligibility: { ...eligibility, eligible: false },
      productBindingId: bindingId, promptContract });
  } else {
    const verdict = { approved: true, suggestions: [], reason: "独立夹具", reviewedAt: new Date().toISOString() };
    const adapted = { scenes: [{ name: "fixture" }] };
    insightArtifacts.push(native("g6-source", source), native("prd", approved), native("G4", { ...verdict, prd: approved }),
      native("script", { adapted, validation: { passed: true }, report: {} }), native("blueprint", adapted),
      native("requirements", list), native("discovery", f.discovery), native("G3", { ...verdict, requirementList: list }),
      native("theme", { ...verdict, theme: { description: "合成商品" } }));
  }
  const previousOutput = { success: false, degraded: false, insightArtifacts, g4ApprovalSha256: digest("G4"),
    productionEvidence: { ...f.scope, gates, schemaVersion: "workloom.preproduction-authority/v1",
      pipelineKind: "marketing", issuer: "workloom.studio-worker" },
    ...(retained ? { insightContinuation: { runId, attempt: f.scope.attempt, sourceOutputSha256: link } } : {}),
    vendorConfirmations: { prompts: { approved: final }, ...(final ? { preproduction: { approved: false } } : {}) } };
  const resume: MarketingResume = { directory, previousOutput, resumeGate: final ? "G7_FINAL" : "G6_PROMPT", note: "仅本轮复核" };
  const rawJson = JSON.stringify(rawByAgent), calls: string[] = [];
  const run = (approve: ApprovalCallback) => new VideoStudio({
    workDir, deferRender: true, marketingResume: resume,
    portraits: { apiKey: "", model: "", archivedCharactersOnly: true, archivedCharacters: archive },
    dataMining: { verifiedRaw: { projectId, rawJson, sha256: digest(rawJson),
      productQuery: requirementRecord(f.metadata.dataMining, "query"), prdAuthority: authority.marketing } },
    get llm(): never { throw new Error("Final review attempted a model call"); },
    async onApproval(req) { calls.push(req.gate); return approve(req); },
  }).runPreproduction({ projectId, metadata: f.metadata, isMarketing: true, intent: archive.approvedSelection.rawIntent });
  const prepare = () => prepareMarketingG3Resume(resume, authority, { archive, workDir });
  return { selected, prepare, run, calls, resume, previousOutput, reviewed, source, original, reviewedFile,
    actor, directory, decision, contracts, production, native, gates };
}

describe("same-attempt portrait marketing refusals", () => {
  it.each([false, true])("uses the G6 originals and existing copies at G7, repeated=%s", async retained => {
    const input = await refusal(true, retained);
    const result = await input.run(async req => {
      expect(req.structuredArtifact).toEqual(input.reviewed);
      return { approved: true };
    });
    expect(input.calls).toEqual(["G7_FINAL"]);
    expect(result).toMatchObject({ success: true, resumed: true, stages: { portraitStudio: { completedPortraits: 10,
      characters: 1, products: 0, reusedPortraits: 10, pendingPortraits: 0, generatedPortraits: 0 } } });
    expect(result.shots).toMatchObject(input.reviewed.map(shot => ({ shotId: shot.shotId, fields: shot.fields,
      _workloomNarrativePortrait: (shot as RequirementRecord)._workloomNarrativePortrait })));
    expect(readFileSync(join(input.directory, "native/production-1.json"))).toEqual(readFileSync(input.original.path));
    expect(readFileSync(join(input.directory, "native/g6-reviewed-1.json"))).toEqual(readFileSync(input.reviewedFile.path));
  });

  it.each([false, true])("rebinds a rejected G6 draft and preserves verified repairs (partial=%s)", async partial => {
    const input = await refusal(false, false, partial);
    expect(input.reviewed[0]!.prompt !== input.source[0]!.prompt).toBe(partial);
    const prepared = input.prepare();
    expect(prepared.portraitReplay).toBe(true);
    expect(prepared.restorePrompts).toBeTypeOf("function");
    const { list, archive, runtime } = input.selected;
    const timing = new NarrativePortraitTiming(() => list._workloomRequirementContract, archive);
    const live: RequirementRecord[] = structuredClone(input.source);
    for (const shot of live) delete shot._workloomNarrativePortrait;
    timing.linkMarketingShots(live);
    const placed = bindCurrentPortraits(timing, live, runtime.snapshot(), rows => {
      rows.splice(0, rows.length, ...structuredClone(input.reviewed));
    });
    expect(placed.map(p => p.references.length)).toEqual([10, 0, 10]);
    expect(live).toEqual(input.reviewed);
    writeFileSync(input.decision.path, "{}");
    expect(prepared.verify).toThrow();
  });
});

describe("portrait replay evidence boundaries", () => {
  it.each([false, true])("rejects an incomplete or altered original before dispatch (final=%s)", async final => {
    const input = await refusal(final);
    const { previousOutput: old, selected, resume, gates, actor } = input;
    const valid = structuredClone(old);
    for (const fault of ["signature", "unknown dispatch", "preapproved G5", "production", "g6-reviewed",
      "wrong decision", "other review", "prior handoff", "wrong gate", "changed quality", "no G1", "product"]) {
      const changed = structuredClone(valid);
      const evidence = changed.productionEvidence.gates;
      if (fault === "signature") changed.g4ApprovalSha256 = "";
      if (fault === "unknown dispatch") Object.assign(changed, { modelCallOutcomes: [{ dispatchOutcome: "unknown" }] });
      if (fault === "preapproved G5") evidence.splice(4, 0, { gate: "G5_PORTRAIT", status: "passed", approved: true });
      if (fault === "production" || fault === "g6-reviewed") changed.insightArtifacts = changed.insightArtifacts.filter(
        ref => !ref.path.endsWith("/" + fault + "-1.json"));
      if (fault === "wrong decision") evidence[4]!.decisionId = "other";
      if (fault === "other review") changed.vendorConfirmations.prompts.approved = !final;
      if (fault === "prior handoff") Object.assign(changed.vendorConfirmations, { hostPortraits: { approved: true } });
      if (fault === "wrong gate") evidence.at(-1)!.approved = true;
      if (fault === "changed quality") requirementRecord(evidence[4]!.promptQuality, "quality").renderEligible = true;
      if (fault === "no G1") evidence.shift();
      if (fault === "product") {
        if (final) evidence.at(-1)!.productBindingId = digest("other");
        else changed.insightArtifacts = changed.insightArtifacts.filter(ref => !ref.path.endsWith("/g6-source-1.json"));
      }
      resume.previousOutput = changed;
      expect(() => input.prepare(), fault).toThrow();
    }
    resume.previousOutput = old;
    expect(() => prepareMarketingG3Resume(resume, selected.authority)).toThrow();
    const g4 = requirementRecord((gates[3]!.evidence as RequirementRecord[])[0], "G4");
    const report = readFileSync(String(g4.path), "utf8");
    writeFileSync(String(g4.path), report + "changed");
    expect(input.prepare).toThrow();
    writeFileSync(String(g4.path), report);
    writeFileSync(actor.files.laughing!, "changed copy");
    if (final) await expect(input.run(async () => ({ approved: true }))).rejects.toThrow();
    else expect(input.prepare).toThrow();
    expect(input.calls).toEqual([]);
  });

  it.each([false, true])("recomputes each archived marker before accepting a signed card (final=%s)", async final => {
    const input = await refusal(final);
    const refs = input.previousOutput.insightArtifacts;
    for (const fault of ["hidden", "scene", "version", "order", "angles", "duration", "actor", "fields", "binding", "missing"]) {
      const cards: RequirementRecord[] = structuredClone(input.reviewed);
      const first = cards[0]!, empty = cards[1]!;
      const marker = requirementRecord(first._workloomNarrativePortrait, "marker");
      if (fault === "hidden") requirementRecord(empty._workloomNarrativePortrait, "empty").visible = true;
      if (fault === "scene") first.source_scene_id = "ending";
      if (fault === "version") marker.portraitVersion = 3;
      if (fault === "order") cards.reverse();
      if (fault === "angles") (marker.angles as string[]).reverse();
      if (fault === "duration") first.duration = 30;
      if (fault === "actor") empty.characters = ["builtin-person"];
      if (fault === "fields") requirementRecord(first.fields, "fields").portraits = "NONE";
      if (fault === "binding") first.portraitBindings = [];
      if (fault === "missing") delete first._workloomNarrativePortrait;
      for (const step of final ? ["g6-reviewed"] : ["g6-source", "g6-reviewed"]) {
        const ref = refs.find(r => r.path.endsWith("/" + step + "-1.json"))!;
        Object.assign(ref, input.native(step, cards));
      }
      if (final) {
        // G7 verifies the archived markers at the last possible point, before invoking the handler.
        await expect(input.run(async () => ({ approved: true })), fault).rejects.toThrow();
      } else expect(input.prepare, fault).toThrow();
    }
    expect(input.calls).toEqual([]);
  });

  it.each(["source", "copy", "G6 contract", "consent", "callback"])("does not hand off after %s drifts during G7", async fault => {
    const input = await refusal(true, true);
    await expect(input.run(async req => {
      if (fault === "source") writeFileSync(input.selected.archive.characters[0]!.files.front!.path, "changed");
      if (fault === "copy") writeFileSync(input.actor.files.laughing!, "changed copy");
      if (fault === "G6 contract") writeFileSync(input.contracts[0]!.path, "{}");
      if (fault === "consent") vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "other");
      if (fault === "callback") (req.structuredArtifact as RequirementRecord[])[1]!.portraits = ["added"];
      return { approved: true };
    })).rejects.toThrow();
    expect(input.calls).toEqual(["G7_FINAL"]);
  });

  it("keeps a new deterministic refusal without returning a completed portrait stage", async () => {
    const input = await refusal(true);
    const result = await input.run(async () => ({ approved: false, reason: "再次退修" }));
    expect(result.success).toBe(false);
    expect(result.shots).toBeUndefined();
    expect(result.stages?.portraitStudio).toBeUndefined();
    expect(input.calls).toEqual(["G7_FINAL"]);
    expect(readFileSync(join(input.directory, "native/production-1.json"))).toEqual(readFileSync(input.original.path));
    expect(readFileSync(join(input.directory, "native/g6-reviewed-1.json"))).toEqual(readFileSync(input.reviewedFile.path));
  });
});

describe("approved marketing portrait in the native spoken fusion request", () => {
  const pin = digest("synthetic product selection");
  const heading = "## 本镜已审出镜要求";
  const sample = (shotId: string, duration: number) => ({
    shotId, duration, scene: "合成场景原文", mood: "平静", dialogue: "", _skillContext: "保留原有摄影指令",
  });

  async function captureFusion() {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("../../../vendor/supermickey/hyperreality-system/index.js");
    const { acquireVendorRequirementEntry } = await import("./vendor-requirement-entry.js");
    const { installVendorPrdProductionBridge, productionModelInput } = await import("./prd-authority-bridge.js");
    const lease = acquireVendorRequirementEntry(entry);
    disposers.push(lease.release);
    disposers.push(installVendorPrdProductionBridge(lease.exports.HyperrealitySystem, entry));
    const { PromptFusionAgent } = require("../../../vendor/supermickey/hyperreality-system/engines/production-engine/agents/prompt-fusion-agent.js");
    // Phase 3 works through a run-local view. Stop at the actual model boundary.
    const agent = new PromptFusionAgent({ semanticRefinement: false });
    const stop = new Error("Synthetic test reached the model boundary");
    const sent: string[] = [];
    const args = ["9:16", [{ character_id: "builtin-person", name: "合成人物" }], { config: { aspectRatio: "9:16" } }];
    return {
      sent, productionModelInput,
      baseline: (shot: RequirementRecord) => agent._buildBatchPrompt([shot], ...args) as string,
      async request(shot: RequirementRecord) {
        const scoped = Object.create(agent);
        const capture = vi.fn((prompt: string) => { sent.push(prompt); throw stop; });
        scoped._callLLM = capture;
        try { await scoped._fuseSingleShot(shot, ...args); }
        catch (error) { if (error !== stop) throw error; }
        expect(capture).toHaveBeenCalledTimes(1);
        return capture.mock.calls[0]![0];
      },
    };
  }

  function screenplay(prd: RequirementRecord, workDir: string) {
    const require = createRequire(import.meta.url);
    const { ScriptGenerator } = require("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-generator.js");
    const { ScriptBlueprintAdapter } = require("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/adapter.js");
    const { ShotNormalizer } = require("../../../vendor/supermickey/hyperreality-system/engines/production-engine/utils/shot-normalizer.js");
    const writer = Object.create(ScriptGenerator.prototype);
    const actor = { character_id: "builtin-person", name: "合成人物", role: "protagonist" };
    const intent = { intent_id: "synthetic", metadata: {
      _prd: prd, target_duration: 30, characters: [actor], _originalStoryText: "原文保留 SC01",
    }, parsed: { primary_mode: "commercial" } };
    const scenes: RequirementRecord[] = ["opening", "scene-1", "ending"].map((id, i) => ({
      scene_id: id, scene_type: ["opening", "establishing", "resolution"][i], timing: { duration: [8, 14, 8][i] },
      characters: i === 1 ? [] : [actor.character_id], visual_notes: "保留合成动作 " + i,
      dialogue: { has_dialogue: false, lines: [], blocks: [] },
    }));
    const source = { meta: { title: "合成剧本" }, character_system: { characters: [structuredClone(actor)] }, structure: { scenes } };
    const parse = (text: string) => writer._parseLLMResponse(text, intent);
    const references = (text: string) => {
      const adapted = new ScriptBlueprintAdapter({ charactersDir: workDir }).adapt(parse(text));
      const normalizer = new ShotNormalizer({ charactersDir: workDir });
      return adapted.scenes.map((scene: RequirementRecord) => normalizer.buildCharacterRef(scene, adapted.characters));
    };
    return { source, scenes, parse, references, writer, intent,
      prompt: () => writer._buildGenerationPrompt(intent, writer._getDefaultTemplate()) as string };
  }

  it("ties the script to exact approved ids and preserves a verified empty cast through the native adapter", async () => {
    const input = fixture(4, { pin });
    await captureFusion();
    await review(input, true, async prd => {
      const s = screenplay(prd, input.f.workDir);
      const prompt = s.prompt();
      expect(prompt).toContain("原文保留 SC01");
      expect(prompt).toContain("## 已审场景与出镜名单");
      expect(prompt).toContain('{"scene_id":"opening","characters":["builtin-person"]}');
      expect(prompt).toContain('{"scene_id":"scene-1","characters":[]}');
      expect(prompt).toContain('{"scene_id":"ending","characters":["builtin-person"]}');
      const text = JSON.stringify(s.source);
      expect(s.references(text)).toEqual([expect.stringContaining("合成人物"), "NONE", expect.stringContaining("合成人物")]);
      const result = s.parse(text);
      expect(result.structure.scenes[1]).toMatchObject({ characters: [], visual_notes: "保留合成动作 1" });
      expect(text).toBe(JSON.stringify(s.source));
    });
  });

  it("keeps the original script parser and prompt for unrelated marketing projects", async () => {
    const input = fixture(4, {});
    await captureFusion();
    await review(input, true, async prd => {
      const s = screenplay(prd, input.f.workDir);
      expect(s.prompt()).not.toContain("## 已审场景与出镜名单");
      // Native validIds.slice(0, scene.characters.length || 1) adds a person even for [].
      expect(s.references(JSON.stringify(s.source))[1]).toContain("合成人物");
    });
  });

  it("rejects a copied PRD even if the caller retains the same metadata", async () => {
    const input = fixture(4, { pin });
    await captureFusion();
    await expect(review(input, true, async prd => {
      screenplay(structuredClone(prd), input.f.workDir).prompt();
    })).rejects.toThrow(/PRD_REVIEW_UNVERIFIED/);
  });

  it.each(["duplicate", "truncated", "count", "order", "actor"])("rejects invalid script evidence: %s", async kind => {
    const input = fixture(4, { pin });
    await captureFusion();
    await expect(review(input, true, async prd => {
      const s = screenplay(prd, input.f.workDir);
      if (kind === "count") s.scenes.pop();
      if (kind === "order") s.scenes.reverse();
      if (kind === "actor") s.source.character_system.characters[0]!.name = "另一人";
      const text = JSON.stringify(s.source);
      s.parse(kind === "duplicate" ? text.replace('"characters":[]', '"characters":["wrong"],"characters":[]')
        : kind === "truncated" ? text.slice(0, -1) : text);
    })).rejects.toThrow(kind === "actor" ? /PRD_CAST_UNVERIFIED/ : /PRD_SCENE_UNVERIFIED/);
  });

  it("prevents the native retry loop dispatching a second request after a cast violation", async () => {
    const input = fixture(4, { pin });
    await captureFusion();
    const call = vi.fn();
    await expect(review(input, true, async prd => {
      const s = screenplay(prd, input.f.workDir);
      s.scenes[1]!.characters = ["builtin-person"];
      s.writer._callLLM = call.mockResolvedValue(JSON.stringify(s.source));
      const attempt = expect(s.writer.generate(s.intent, s.writer._getDefaultTemplate())).rejects.toThrow(/PRD_SCENE_UNVERIFIED/);
      await vi.advanceTimersByTimeAsync(6_000);
      await attempt;
    })).rejects.toThrow(/PRD_SCENE_UNVERIFIED/);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([
    { index: 0, body: { characters: [] } },
    { index: 0, body: { characters: ["wrong"] } },
    { index: 1, body: { characters: ["builtin-person"] } },
    { index: 1, body: { characters: undefined } },
    { index: 1, body: { scene_id: "SC02" } },
    { index: 1, body: { source_scene_id: "ending" } },
    { index: 2, body: { scene_id: "opening" } },
  ])("rejects a mismatched original scene before the parser can conceal it %j", async ({ index, body }) => {
    const input = fixture(4, { pin });
    await captureFusion();
    await expect(review(input, true, async prd => {
      const s = screenplay(prd, input.f.workDir);
      Object.assign(s.scenes[index]!, body);
      s.parse(JSON.stringify(s.source));
    })).rejects.toThrow(/PRD_SCENE_UNVERIFIED/);
  });

  it.each([4, 10])("derives only the active shot cast from signed actions with %i portrait sources", async count => {
    const input = fixture(count, { pin });
    const h = await captureFusion();
    await review(input, true, async () => {
      const scenes = currentApprovedMarketingContract()!.scenes;
      const shots = scenes.map(({ id, duration }, i) => ({
        ...sample(id, duration), source_scene_id: id,
        // Shot hints deliberately disagree with the approved actor actions.
        characters: i === 1 ? ["builtin-person"] : [], noPeople: i !== 1,
      }));
      const before = structuredClone(shots);
      const results = await Promise.all(shots.map(h.request));
      expect(shots).toEqual(before);
      for (const [i, prompt] of results.entries()) {
        const original = h.baseline(shots[i]!);
        expect(original).not.toContain(heading);
        expect(original).toContain("9:16画幅，480p分辨率，24fps");
        expect(original).toContain("保留原有摄影指令");
        expect(prompt.startsWith(original)).toBe(true);
        const addition = prompt.slice(original.length);
        expect(addition).toContain(heading);
        expect(addition).toContain(JSON.stringify(shots[i]!.shotId));
        expect(addition).not.toContain(input.archive.manifestPath);
        if (i === 1) {
          expect(addition).toContain("无人物出场，");
          const portraits = /portraits 只填“([^”]+)”/u.exec(addition)?.[1];
          expect(portraits).toBe("NONE");
          expect(addition).toContain("服装和化妆填写“无角色出场，不适用”");
          expect(addition).toContain("无人物入镜");
          const { RuleChecker } = createRequire(import.meta.url)(
            "../../../vendor/supermickey/hyperreality-system/engines/field-quality/field-check-agent.js");
          const fields = { portraits, character: "无人物出场，商品立于桌面中央。",
            bright_constraint: "商品轮廓明亮，细节清晰可见。", character_constraint: "无人物入镜，禁止肢体与倒影。" };
          const issues = new RuleChecker()._checkFormat({ ...fields, fields, characterRef: "NONE", characters: [] });
          expect(issues).toEqual([]);
          expect(addition).toContain("所有字段");
          expect(addition).toContain("画外");
          expect(addition).not.toContain("合成人物");
        } else {
          expect(addition).toContain("character");
          expect(addition).toContain("合成人物");
          expect(addition).toContain("仅此人出镜");
        }
      }
      const ordinary = h.productionModelInput("其他环节");
      expect(ordinary.prompt).not.toContain(heading);
      ordinary.verify();
      const matched = await h.request(sample("opening", scenes[0]!.duration));
      expect(matched).toContain(heading);
    });
  });

  it.each([{}, { pin, explicit: true }, { pin, current: digest("changed") }])(
    "keeps the original native batch without a valid single product selection %j", async options => {
      const input = fixture(4, options), h = await captureFusion();
      await review(input, true, async () => {
        const shot = sample("SC01", 8);
        expect(await h.request(shot)).toBe(h.baseline(shot));
      });
    });

  it.each([
    { shotId: "SC01" }, { shot_id: "scene-1" }, { source_scene_id: "scene-1" }, { scene_id: "ending" },
  ])("does not guess when the primary shot link is ambiguous %j", async extra => {
    const input = fixture(4, { pin }), h = await captureFusion();
    await expect(review(input, true, async () => {
      await h.request({ ...sample("opening", 8), ...extra });
    })).rejects.toThrow(/PRD_SCENE_UNVERIFIED/);
    expect(h.sent).toHaveLength(0);
  });

  it("cannot use a rejected G4", async () => {
    const input = fixture(4, { pin }), h = await captureFusion();
    await expect(review(input, false, async () => {
      await h.request(sample("opening", 8));
    })).rejects.toThrow(/PRD_REVIEW_UNVERIFIED/);
    expect(h.sent).toHaveLength(0);
  });

  it("rechecks source receipts even after G4", async () => {
    const input = fixture(4, { pin }), h = await captureFusion();
    await expect(review(input, true, async () => {
      writeFileSync(input.archive.manifestPath, "{}");
      await h.request(sample("opening", 8));
    })).rejects.toThrow(/PRD_PORTRAIT_SOURCE_UNVERIFIED/);
    expect(h.sent).toHaveLength(0);
  });
});
