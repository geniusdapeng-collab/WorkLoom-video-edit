import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readPortraitArtifact } from "./character-archive.js";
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
  const actor = (f.metadata.characters as RequirementRecord[])[0]!;
  Object.assign(actor, { kind: "authorized-real", authorization });
  const source = { profilePath, profileSha256: profile.sha256 };
  Object.assign(requirementRecord(actor.builtinCharacterSource, "actor"), source);
  Object.assign((requirementRecord(f.metadata.builtinCharacterSelection, "cast").characters as RequirementRecord[])[0]!, source);
  const g1 = JSON.parse(f.content);
  g1.requestedMetadata = { brief, _requiredProductSelection: options.pin };
  g1.facts.productQuery = { name: options.product ?? brief.product };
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
  const authority = preparePrdAuthority({ metadata: f.metadata, marketing: f.marketing, workDir: f.workDir, projectId });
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
  return { f, list, authority, runtime, portrait, plan, selected, archive, resolver };
}

async function review(input: ReturnType<typeof fixture>, approved: boolean, test: (prd: RequirementRecord) => Promise<void>) {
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
    await test(prd);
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
