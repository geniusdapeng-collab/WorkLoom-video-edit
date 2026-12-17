import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { OpenAiCompatibleProvider } from "@workloom/base/model-router";
import { WorkloomLLMEngine } from "./llm-adapter.js";
import { installPrdAuthorityBridge, productionModelInput, withPrdAuthorityScope } from "./prd-authority-bridge.js";
import { installMarketingResumeArchive } from "./marketing-resume-archive.js";
import { withMarketingFusionCheckpoint } from "./marketing-fusion-checkpoint.js";
import { legacyG6DraftProjection } from "./marketing-g6-draft.js";
import { prepareMarketingG3Resume, type MarketingResume } from "./marketing-g3-resume.js";
import { isMarketingReportInterruption } from "./marketing-report-interruption.js";
import { prdAuthorityPrompt } from "./prd-authority.js";
import { requirementAuthorityPrompt, requirementThemeApprovalPayload, type RequirementApprovedTheme } from "./requirement-authority.js";
import { bindRequirementContract, requirementCast, requirementHash, requirementRecord, renderRequirementContract, type RequirementContract, type RequirementRecord } from "./requirement-contract.js";
import { digest, prdFixture, PRDGenerator, PRDSchema } from "./prd-authority.test-support.js";
import { VideoStudio, type ApprovalCallback, type StudioConfig } from "./studio.js";
import { compilePromptShot } from "./prompt-compiler.js";
import { promptContractManifestHash, promptFieldPolicy, sha256Json, SHOT_FIELD_SCHEMA_V2 } from "./prompt-contract.js";

const { CreativeThemeGenerator } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/skills/creative-theme-generator/index.js"
);
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function fixture(subject = "合成商品", cast = 1) {
  const f = prdFixture("synthetic", [8, 14, 8], cast);
  cleanups.push(f.cleanup);
  const { authority, file } = f;
  requirementRecord(authority.metadata.brief, "Brief").product = subject;
  const productQuery = { name: subject }, rawByAgent = { A1: {}, A2: {}, A3: {} };
  authority.metadata.dataMining = productQuery;
  const g1 = JSON.parse(f.content);
  Object.assign(g1.facts, { productQuery, rawByAgent, rawSha256: requirementHash(rawByAgent) });
  const content = JSON.stringify(g1);
  authority.marketing.g1Artifact = { path: file, sha256: digest(content), content };
  const directory = join(dirname(file), "revision");
  mkdirSync(directory);
  const generator = Object.create(CreativeThemeGenerator.prototype);
  const task = { theme: "合成主题", description: "完整描述", type: "商业广告", duration_sec: 30 };
  const story = "原始需求𠮷", suffix = "\n【情报证据】（PRD）\n合成事实";
  const draft = generator.generateConfirmationSummary({ tasks: [task], _originalStoryText: story });
  const theme = { ...task, description: task.description + suffix, _originalStoryText: story };
  const g2 = requirementThemeApprovalPayload(authority, draft);
  const gates = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT"].map((gate, index) => {
    const body = [content, g2, "原拒绝稿"][index]!;
    const path = join(dirname(file), gate + ".md");
    writeFileSync(path, body);
    const passed = index < 2, sha256 = digest(body);
    return {
      gate, approved: passed, status: passed ? "passed" : "failed", via: "llm", degraded: false,
      model: "synthetic", rerun: !passed, dispatchEvidence: { receiptUnverified: false, invocations: 1 },
      receipts: [{ modelId: "synthetic", responseId: "test-" + gate, finishReason: "stop",
        requestHash: digest(gate), responseHash: digest("test-" + gate) }],
      autoApproval: { authority: "system_auto_approval", gateKey: gate, outcome: passed ? "passed" : "repair",
        artifactSha256: sha256, factHash: sha256, expectedFactHash: sha256 },
      evidence: [{ path, sha256, scope: "complete-text" }, ...(index ? [{ path: file, sha256: digest(content), scope: "complete-text" }] : [])]
    };
  });
  const previousOutput = {
    success: false, degraded: false, productionEvidence: { ...f.scope, gates,
      schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker", pipelineKind: "marketing" },
    vendorConfirmations: { creativeTheme: { approved: true, theme, suggestions: [], reason: "合成测试", reviewedAt: "2026-10-01T00:00:00Z" },
      requirementList: { approved: false } },
  };
  const input = { previousOutput, note: "仅作独立复审的背景资料", directory };
  const system = {
    creativeThemeGenerator: generator,
    async _confirmCreativeTheme(_value: unknown): Promise<RequirementRecord> { throw new Error("unexpected new G2 approval"); },
    _runProductTruthCheckGate(_meta: unknown, _output: unknown) { return "native truth"; },
  };
  const stages = { dataMining: { status: "confirmed", data: { ok: true } }, dossierEvidence: { injected: true } };
  return { ...f, input, gates, g2, system, stages, suffix, story };
}

describe("same-attempt G3 marketing recovery", () => {
  it("restores the exact native G2 document, preserving its time and isolating the supplement", async () => {
    const f = fixture(), recovery = prepareMarketingG3Resume(f.input, f.authority);
    expect(recovery.createDossierStore()).toBe(join(f.input.directory, "native-dossier"));
    expect(() => recovery.createDossierStore()).toThrow();
    f.authority.marketingReviewSupplement = recovery.supplement;
    let approved: RequirementApprovedTheme | undefined;
    recovery.bind(f.system, value => { approved = value; });
    const draft = await f.system.creativeThemeGenerator.generate();
    const confirmation = await f.system._confirmCreativeTheme(draft);
    expect(confirmation.reviewedAt).toBe(f.input.previousOutput.vendorConfirmations.creativeTheme.reviewedAt);
    expect(approved?.contentMd).toBe(f.g2);
    expect(draft._originalStoryText).toBe(f.story);
    expect(requirementAuthorityPrompt(f.authority, approved)).toContain(f.input.note);
    const prdContext = prdAuthorityPrompt(f.authority, f.contract);
    expect(prdContext).toContain(f.input.note);
    expect(prdContext).toContain("按真实时间窗相减");
    expect(prdContext).toContain("研究档案由宿主按独立核验的索引列入交付标准");
    expect(prdContext).not.toContain("product_research_archive");
    draft.tasks[0].description += f.suffix;
    expect(f.system._runProductTruthCheckGate({ _creativeTheme: draft.tasks[0] }, { stages: f.stages })).toBe("native truth");
    expect(readFileSync(f.gates[1]!.evidence[0]!.path, "utf8")).toBe(f.g2);
    await expect(f.system._confirmCreativeTheme(draft)).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    draft.tasks[0].description += "替换";
    expect(() => f.system._runProductTruthCheckGate({ _creativeTheme: draft.tasks[0] }, { stages: f.stages })).toThrow();
  });
  it.each(["scope", "receipt", "degraded", "note", "G3", "directory"])("rejects invalid %s", kind => {
    const f = fixture();
    if (kind === "scope") f.input.previousOutput.productionEvidence.attempt++;
    if (kind === "receipt") f.gates[1]!.receipts = [];
    if (kind === "degraded") f.gates[1]!.degraded = true;
    if (kind === "note") f.input.note = "";
    if (kind === "G3") f.gates[2]!.approved = true;
    if (kind === "directory") f.input.directory = f.workDir;
    expect(() => prepareMarketingG3Resume(f.input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
  });
  it("fails before discovery on a changed G2, including if the vendor catches the error", async () => {
    const f = fixture(), recovery = prepareMarketingG3Resume(f.input, f.authority);
    recovery.bind(f.system, () => { throw new Error("unexpected approval"); });
    const draft = await f.system.creativeThemeGenerator.generate();
    draft.tasks[0].theme += "改写";
    await expect(f.system._confirmCreativeTheme(draft)).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(() => f.system._runProductTruthCheckGate({ _creativeTheme: draft.tasks[0] }, { stages: f.stages })).toThrow();
    writeFileSync(f.gates[2]!.evidence[0]!.path, "替换拒绝稿");
    expect(() => recovery.verify()).toThrow("MARKETING_G3_RESUME_INVALID");
  });
});

const { RequirementDiscoveryEngine } = createRequire(import.meta.url)(
  "../../../vendor/supermickey/hyperreality-system/engines/requirement-discovery-engine.js"
);

function followup(f: ReturnType<typeof fixture>) {
  const sourceOutputSha256 = digest("prior result");
  const dir = join(dirname(f.file), "g3-continuation", sourceOutputSha256);
  mkdirSync(dir, { recursive: true });
  const insightContinuation = { runId: f.scope.runId, attempt: f.scope.attempt, sourceOutputSha256 };
  const review = (key: string, content: string, passed: boolean, source = dir) => {
    mkdirSync(source, { recursive: true });
    const file = join(source, key + ".md"), sha256 = digest(content);
    writeFileSync(file, content);
    const gate = structuredClone(f.gates[2]!);
    Object.assign(gate, { gate: key, approved: passed, status: passed ? "passed" : "failed", rerun: !passed });
    Object.assign(gate.autoApproval, { gateKey: key, artifactSha256: sha256, factHash: sha256,
      expectedFactHash: sha256, outcome: passed ? "passed" : "repair" });
    Object.assign(gate.evidence[0]!, { path: file, sha256 });
    return gate;
  };
  return { dir, review, insightContinuation };
}

function prdRecovery(interrupted: boolean, retained = false, cast = 1) {
  const f = fixture("工作空间预约服务", cast);
  const { dir, review, insightContinuation } = followup(f);
  const native = join(dir, "native");
  mkdirSync(native);
  const theme = f.input.previousOutput.vendorConfirmations.creativeTheme;
  const engine = Object.create(RequirementDiscoveryEngine.prototype);
  const discovery = { ...f.discovery, upstreamFields: engine._sanitizeUpstreamFields(theme.theme),
    audienceProfile: { ...requirementRecord(f.discovery.audienceProfile, "受众"), emotionTriggers: [], contentExpectations: [] },
    riskAssessment: { technicalRisks: [], mitigationSuggestions: [], businessConstraints: [] } };
  f.list = bindRequirementContract({ keyPoints: [] }, discovery, theme.theme, structuredClone(f.authority.metadata),
    requirementCast(f.authority.metadata).hash, "原始年轻消费者");
  f.contract = f.list._workloomRequirementContract as RequirementContract;
  const approval = { approved: true, reason: "已通过审核", suggestions: [], waitTimeMs: 15,
    reviewedAt: "2026-10-02T00:00:00Z", requirementList: f.list };
  const snapshot = (name: string, data: unknown) => {
    const path = join(native, name + "-1.json");
    const body = JSON.stringify(data);
    writeFileSync(path, body);
    return { path, bytes: Buffer.byteLength(body), sha256: digest(body) };
  };
  const insightArtifacts = [snapshot("discovery", discovery), snapshot("requirements", f.list), snapshot("G3", approval)];
  const markdown = (value: unknown) => engine.generateMarkdown(value) + renderRequirementContract(f.contract, f.authority.metadata);
  const g3 = markdown(discovery).replace(/> 生成时间: [^\n]+/, "> 生成时间: 2026-10-02T00:00:00.000Z")
    + prepareMarketingG3Resume(f.input, f.authority).supplement;
  f.gates[2] = review("G3_INSIGHT", g3, true, retained ? join(dirname(dir), digest("first G3 pass")) : dir);
  if (!interrupted) f.gates.push(review("G4_PRD", "待修改的制作方案", false));
  const previousOutput = { ...f.input.previousOutput, insightArtifacts, insightContinuation,
    vendorConfirmations: { creativeTheme: theme, ...(interrupted ? {} : { requirementList: { ...approval,
      requirementList: { ...f.list, emotionProfile: { intensity: 0.3 } } }, prd: { approved: false } }) },
    ...(interrupted ? { insightInterruption: { gate: "G4_PRD", dispatchOutcome: "not-dispatched" } } : {}) };
  return { ...f, approval, markdown, engine, review, dir, snapshot,
    input: { ...f.input, previousOutput, resumeGate: "G4_PRD" as const, note: "只修正制作计划中的受众表述" } };
}

async function runPrd(f: ReturnType<typeof prdRecovery>, input: MarketingResume = f.input, approve = false,
  expectedDraft?: RequirementRecord[], review?: {
    check?(resume: ReturnType<typeof prepareMarketingG3Resume>): Promise<void>; initialG4?: boolean; concurrent?: boolean;
    duringReview?(markdown: string, verdict: RequirementRecord): void;
  }) {
  const resume = prepareMarketingG3Resume(input, f.authority);
  f.authority.marketingReviewSupplement = review?.initialG4 ? undefined : resume.supplement;
  const recheck = (input.previousOutput.insightInterruption as RequirementRecord | undefined)?.dispatchOutcome === "provider-refused";
  const calls: string[] = [];
  let report = "";
  class System {
    creativeThemeGenerator = Object.create(CreativeThemeGenerator.prototype);
    _confirmCreativeTheme = f.system._confirmCreativeTheme;
    _runProductTruthCheckGate = f.system._runProductTruthCheckGate;
    requirementDiscoveryEngine = Object.create(RequirementDiscoveryEngine.prototype);
    prdGenerator = new PRDGenerator();
    scriptEngine = { process(_intent: string, _metadata: RequirementRecord) {
      calls.push("script");
      return { adapted: { scenes: [{ name: "new" }] }, report: { scenes_count: 1 }, validation: { passed: true } };
    } };
    productionEngine = { async produce(_blueprint: unknown): Promise<RequirementRecord> { throw new Error("Unexpected production"); } };
    async _optimizeOpeningTitle(_result: unknown) { throw new Error("Unexpected title rewrite"); }
    async _convertDiscoveryToRequirementList(_discovery: unknown, _theme: unknown, _metadata: unknown): Promise<unknown> {
      throw new Error("Unexpected ProfileResolver");
    }
    async _confirmRequirementList(markdown: string, list: unknown): Promise<RequirementRecord> {
      return { ...resume.restoreApproval!(markdown), requirementList: list };
    }
    _generateMinimalPRD() { throw new Error("Unexpected fallback"); }
    async _confirmPRD(markdown: string, prd: unknown) {
      calls.push("G4");
      const verdict = { approved: approve, suggestions: approve ? [] : ["再次退修"], prd,
        reason: approve ? recheck ? "本轮独立重审通过" : "审核通过" : "场景制作规格不符合要求",
        reviewedAt: recheck ? "2026-10-04T08:00:00Z" : "2026-10-03T08:00:00Z", waitTimeMs: 2 };
      review?.duringReview?.(markdown, verdict);
      return verdict;
    }
  }
  const dispose = installPrdAuthorityBridge(System.prototype as unknown as RequirementRecord, PRDGenerator.prototype, PRDSchema);
  try {
    const system = new System();
    system.requirementDiscoveryEngine.discover = () => { throw new Error("Unexpected discovery"); };
    for (const [key, payload] of [["agent2", f.creative], ["agent3", f.production]] as const) {
      const agent = requirementRecord(system.prdGenerator[key], key);
      agent._llmEngineLoaded = true;
      agent._llmEngine = { async reasonStructured(prompt: string) {
        calls.push(key);
        if (review?.initialG4) expect(prompt).not.toContain(input.note);
        else expect(prompt).toContain(input.note);
        return { success: true, data: structuredClone(payload) };
      } };
    }
    resume.bind(system, approved => { expect(approved.contentMd).toBe(f.g2); });
    const archive = installMarketingResumeArchive(system, resume.directory);
    const result = await withPrdAuthorityScope(f.authority, async () => {
      const draft = await system.creativeThemeGenerator.generate();
      await system._confirmCreativeTheme(draft);
      const theme = draft.tasks[0];
      theme.description += f.suffix;
      system._runProductTruthCheckGate({ _creativeTheme: theme }, { stages: f.stages });
      const discovery = await system.requirementDiscoveryEngine.discover(theme);
      const list = await system._convertDiscoveryToRequirementList(discovery, theme, structuredClone(f.authority.metadata));
      const markdown = f.markdown(discovery);
      const confirmation = await system._confirmRequirementList(markdown, list);
      expect(confirmation).toEqual(f.approval);
      expect(() => resume.restoreApproval!(markdown)).toThrow("MARKETING_G3_RESUME_INVALID");
      const generator = system.prdGenerator;
      const prd = await Reflect.apply(generator.generate as (value: unknown) => Promise<RequirementRecord>, generator, [discovery]);
      report = Reflect.apply(generator.generateMarkdown as (value: unknown) => string, generator, [prd]);
      const request = system._confirmPRD(report, prd);
      if (review?.concurrent) await Promise.all([request, system._confirmPRD(report, prd)]);
      const verdict = await request;
      if (review?.check) {
        expect(verdict.approved).toBe(true);
        await review.check(resume);
      }
      if (recheck && !verdict.approved) {
        expect(productionModelInput("任务").prompt).toBe("任务");
        await expect(system.scriptEngine.process("任务", { _prd: prd })).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
      }
      if (input.resumeGate === "G6_PROMPT" || recheck && verdict.approved) {
        expect(verdict.approved).toBe(true);
        expect(productionModelInput("制作任务").prompt).toContain(input.note);
        expect(productionModelInput("制作任务").prompt).toContain(report);
        const script = await system.scriptEngine.process("任务", { _prd: prd });
        const scene = requirementRecord(script.adapted.scenes[0], "恢复首场");
        expect(scene.name ?? scene.scene_name).toBe(calls.includes("script") ? "new" : "original");
        if (resume.restorePrompts) {
          const production = await system.productionEngine.produce(script.adapted);
          const rows = production.prompts as RequirementRecord[];
          await system._optimizeOpeningTitle(production);
          expect(rows[0]!.prompt).toBe("原生完整制作");
          resume.restorePrompts(rows);
          if (expectedDraft) expect(rows).toEqual(expectedDraft);
          else expect(rows[0]!.prompt).toBe("实际送审文本");
          archive.beforeReview(rows);
          rows[0]!.prompt = "本轮局部修改";
          archive.afterReview(rows);
          expect(() => resume.restorePrompts?.(rows)).toThrow("MARKETING_G3_RESUME_INVALID");
          calls.push("review");
        }
      }
      return verdict;
    }, resume.verify);
    return { calls, result, report: report + (f.authority.marketingReviewSupplement ?? "") };
  } finally { dispose(); }
}

describe("marketing G6 semantic dispatch across continuations", () => {
  it.each([true, false])("reconstructs the approved G4 wire without inheriting new repair notes (initial=%s)", async initialG4 => {
    const f = prdRecovery(true);
    if (!initialG4) f.input.note += "\n\n## 同轮营销修订附录（供独立核验）\n原始来源原文𠮷";
    const bodies: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(String(init?.body));
      return Response.json({ id: "fixture-" + bodies.length, model: "deepseek-flash",
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 300, completion_tokens: 100, total_tokens: 400 } });
    };
    const engine = () => {
      const config = { baseUrl: "https://review.invalid/v1", apiKey: "test-only", fetchImpl };
      const provider = new OpenAiCompatibleProvider("deepseek-flash", config);
      return new WorkloomLLMEngine({ ...config, model: provider.modelId, router: {
        forceModel: provider.modelId, providers: new Map([[provider.modelId, provider]]),
        sink: { recordModelTrace: async () => undefined, recordCircuitBreak: async () => undefined,
          recordDegradation: async () => undefined },
      } });
    };
    const base = { scene: "preproduction", temperature: 0, maxTokens: 2200 };
    const options = { ...base, reviewScope: "g6-semantic" as const };
    const prompt = "核验已审镜头 S02", schema = { shotId: "S02", checks: [], commonSense: [] };
    let digestBefore: string | undefined;
    const saved = await runPrd(f, f.input, true, undefined, { initialG4, async check() {
      const llm = engine();
      const route = llm.marketingFusionRouteSha256();
      expect(route).toMatch(/^[0-9a-f]{64}$/u);
      expect(engine().marketingFusionRouteSha256()).toBe(route);
      expect(bodies).toHaveLength(0);
      const { proof } = await llm.reasonStructuredWithProof(prompt, schema, options);
      digestBefore = proof?.inputSha256;
      expect(digestBefore).toMatch(/^[0-9a-f]{64}$/u);
      expect(llm.structuredReviewInputSha256(prompt, schema, base)).toBe(digestBefore);
      expect(proof?.matchesCurrent(prompt, schema, options)).toBe(true);
      expect(JSON.parse(bodies[0]!).messages.at(-1).content.includes(f.input.note)).toBe(!initialG4);
    } });
    const prior = f.input.previousOutput;
    const gates = [...f.gates, f.review("G4_PRD", saved.report, true),
      Object.assign(f.review("G6_PROMPT", "退修镜头 S01", false), { rerun: false, decisionId: "review-1",
        promptQuality: { mode: "enforce", decisionId: "review-1" } })];
    const generated = JSON.parse(readFileSync(join(f.input.directory, "native/prd-1.json"), "utf8"));
    const insightArtifacts = [...prior.insightArtifacts, f.snapshot("prd", generated), f.snapshot("G4", saved.result),
      f.snapshot("script", { adapted: { scenes: [{ name: "original" }] },
        report: { scenes_count: 1 }, validation: { passed: true } })];
    const previousOutput = { ...prior, productionEvidence: { ...prior.productionEvidence, gates },
      vendorConfirmations: { ...prior.vendorConfirmations, prd: saved.result }, insightArtifacts, insightInterruption: undefined };
    const directory = join(dirname(f.file), "g3-continuation", digest("resume semantic"));
    mkdirSync(directory);
    const input: MarketingResume = { directory, previousOutput, resumeGate: "G6_PROMPT", note: "仅修复 S01 的道具接触动作" };
    addCompletedProduction(f, input);
    if (initialG4) initialArtifacts(f, input);
    await runPrd(f, input, false, undefined, { async check() {
      const next = engine();
      expect(next.structuredReviewInputSha256(prompt, schema, options)).toBe(digestBefore);
      expect(next.structuredReviewInputSha256(prompt + "，背景已变更", schema, options)).not.toBe(digestBefore);
      expect(next.structuredReviewInputSha256(prompt, schema, base)).not.toBe(digestBefore);
      expect(next.stats.totalCalls).toBe(0);
      expect(bodies).toHaveLength(1);
      // Deliberately exercise a fresh dispatch against the in-memory transport
      // to check both local proof reconstruction and the actual wire bytes.
      const fresh = await next.reasonStructuredWithProof(prompt, schema, options);
      expect(fresh.proof?.inputSha256).toBe(digestBefore);
      expect(fresh.proof?.matchesCurrent(prompt, schema, options)).toBe(true);
      expect(bodies[1]).toBe(bodies[0]);
      await next.reasonStructured(prompt, schema, base);
      expect(JSON.parse(bodies[2]!).messages.at(-1).content).toContain(input.note);
    } });
  });
});

async function promptRecovery(stage: "script" | "production" | "rejected", cast = 1, afterApproval?: () => Promise<void>) {
  const f = prdRecovery(true, false, cast);
  const saved = await runPrd(f, f.input, true, undefined, afterApproval && { check: afterApproval });
  expect(saved.calls).toEqual(["agent2", "agent3", "G4"]);
  const { previousOutput: prior } = f.input;
  const gates = [...f.gates, f.review("G4_PRD", saved.report, true)];
  const generated = JSON.parse(readFileSync(join(f.input.directory, "native", "prd-1.json"), "utf8"));
  const insightArtifacts = [...prior.insightArtifacts, f.snapshot("prd", generated), f.snapshot("G4", saved.result)];
  if (stage !== "script") insightArtifacts.push(f.snapshot("script", { adapted: { scenes: [{ name: "original" }] },
    report: { scenes_count: 1 }, validation: { passed: true } }));
  if (stage === "rejected") gates.push(Object.assign(f.review("G6_PROMPT", "待重新审核的提示词", false),
    { rerun: false, decisionId: "review-1", promptQuality: { mode: "enforce", decisionId: "review-1" } }));
  const previousOutput = { ...prior, productionEvidence: { ...prior.productionEvidence, gates },
    vendorConfirmations: { ...prior.vendorConfirmations, prd: saved.result }, insightArtifacts,
    failureMessage: stage === "production" ? "DURATION_PROJECTION_INFEASIBLE" : "本地中断",
    insightInterruption: stage === "rejected" ? undefined : { gate: "G6_PROMPT", dispatchOutcome: "not-dispatched" } };
  const directory = join(dirname(f.file), "g3-continuation", digest("current"));
  mkdirSync(directory);
  const input = { directory, previousOutput, resumeGate: "G6_PROMPT" as const, note: "按原有合同重新制作待审镜头" };
  if (stage === "rejected") addCompletedProduction(f, input);
  return { f, input, saved };
}

describe("marketing production input on recovery", () => {
  it.each(["production", "rejected"] as const)("preserves the exact original G4 input only for an interruption (%s)", async stage => {
    const task = "按核准的制作方案确定镜头与摄影方案";
    let original = "";
    const { f, input } = await promptRecovery(stage, 1, async () => {
      original = productionModelInput(task).prompt;
    });
    expect(original).toContain(f.input.note);
    expect(original).not.toContain(input.note);
    await runPrd(f, input, false, undefined, { async check(resume) {
      expect(Boolean(resume.fusionSource)).toBe(stage === "production");
      const request = withMarketingFusionCheckpoint({
        directory: resume.directory, scope: f.authority.marketing.scope,
        ...resume.fusionSource, verify: resume.verify,
      }, () => productionModelInput(task));
      request.verify();
      if (stage === "production") expect(request.prompt).toBe(original);
      else {
        expect(request.prompt).not.toBe(original);
        expect(request.prompt).toContain(input.note);
      }
    } });
  });
});

async function nativeScriptRecovery(stage: "production" | "rejected", fault = "") {
  const withActor = fault.startsWith("actor");
  const { f, input, saved } = await promptRecovery(stage, fault === "cast" || withActor ? 1 : 0);
  const load = createRequire(import.meta.url);
  const { ScriptBlueprint } = load("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-blueprint.js");
  const { ScriptValidator } = load("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/script-validator.js");
  const { ScriptBlueprintAdapter } = load("../../../vendor/supermickey/hyperreality-system/engines/script-engine/core/adapter.js");
  const prd = structuredClone(saved.result.prd);
  const userIntent = { intent_id: "intent-1", metadata: { ...structuredClone(f.authority.metadata), _prd: structuredClone(prd) } };
  const scenes = f.contract.scenes.map(({ id, duration }, index) => {
    const start = f.contract.scenes.slice(0, index).reduce((sum, scene) => sum + scene.duration, 0);
    return { scene_id: id, scene_name: "original", scene_type: ["opening", "conflict", "resolution"][index],
      timing: { start, duration, end: start + duration }, characters: withActor ? ["builtin-person"] : [],
      dialogue: { has_dialogue: true, lines: [{ speaker: "旁白", text: "Observe the light." }] } };
  });
  const blueprint = new ScriptBlueprint({ blueprint_id: "native-1", intent_ref: userIntent.intent_id,
    meta: { title: "合成展品", target_duration: 30, scenes_count: scenes.length, _metadata: { voiceoverAllowed: true, _prd: prd } },
    structure: { acts: [{ act_id: "A1" }], scenes }, character_system: { characters: withActor ? [{
      character_id: "builtin-person", name: "合成人物", role: "protagonist", visual_anchor: { reference_images: ["front.png"] },
    }] : [] } });
  if (fault === "extra critical") blueprint.structure.scenes[0].setting = "金属光泽";
  if (fault === "extra warning") blueprint.structure.scenes[0].dialogue.lines[0].text = "x".repeat(51);
  const validator = new ScriptValidator(), adapter = new ScriptBlueprintAdapter();
  const validation = validator.validate(blueprint), adapted = adapter.adapt(blueprint);
  expect(validation.passed).toBe(withActor);
  expect(validation.checks.filter((c: RequirementRecord) => !c.passed)).toHaveLength(withActor ? 0 : fault.startsWith("extra ") ? 2 : 1);
  const report = adapter.generateReport(adapted), repairPlan = validation.passed ? null : validator.generateRepairPlan(validation);
  if (fault === "actor validation") validation.overall_score--;
  if (fault === "actor adapted") adapted.scenes[0].scene_name = "changed";
  if (fault === "actor PRD") userIntent.metadata._prd = {};
  if (fault === "native character") blueprint.character_system.characters.push({ character_id: "stray" });
  if (fault === "scene character") blueprint.structure.scenes[1].characters.push("stray");
  if (fault === "adapted character") adapted.characters.push({ character_id: "stray" });
  if (fault === "intent cast") Object.assign(userIntent.metadata, { builtinCharacterSelection: { ...requirementRecord(
    f.authority.metadata.builtinCharacterSelection, "选角"), reason: "来源变更" } });
  if (fault === "intent PRD") userIntent.metadata._prd = {};
  if (fault === "blueprint PRD") blueprint.meta._metadata._prd = {};
  if (fault === "issue") validation.issues = [];
  if (fault === "truncated") validation.checks.shift();
  if (fault === "score") validation.overall_score = 50;
  if (fault === "other check") validation.checks.find((c: RequirementRecord) => !c.passed).name = "has_dialogue";
  if (fault === "repair") repairPlan.repairs[0].action = "rewrite_dialogue";
  if (fault === "report") report.adaptation_status = "failed";
  if (fault === "duration") report.total_duration++;
  const script = { userIntent, blueprint, validation, adapted, report, repairPlan, degraded: fault === "degraded", degradeReason: "" };
  const refs = input.previousOutput.insightArtifacts;
  const snapshot = f.snapshot("script", script);
  Object.assign(refs.find(ref => ref.path.endsWith("/script-1.json"))!, snapshot);
  if (stage === "rejected") Object.assign(refs.find(ref => ref.path.endsWith("/blueprint-1.json"))!, f.snapshot("blueprint", adapted));
  return { f, input, snapshot };
}

async function refusedBeforePrompts(scriptFault = "") {
  const { f, input, snapshot } = await nativeScriptRecovery("production", scriptFault);
  const { productionEvidence, insightArtifacts, vendorConfirmations, insightContinuation } = input.previousOutput;
  const gate = productionEvidence.gates.pop()!;
  insightArtifacts.push(f.snapshot("theme", vendorConfirmations.creativeTheme),
    f.snapshot("blueprint", JSON.parse(readFileSync(snapshot.path, "utf8")).adapted));
  const report = gate.evidence[0]!;
  const insightInterruption = { gate: "G4_PRD", dispatchOutcome: "provider-refused",
    reportSha256: report.sha256, refusalSha256: digest("reconciled refused request") };
  const providerRecovery = { requestHash: insightInterruption.refusalSha256, status: 402,
    code: "insufficient_balance_error", taskHoldPreserved: true };
  const previousOutput = { success: false, degraded: false, productionEvidence, insightArtifacts, insightContinuation,
    insightInterruption, providerRecovery };
  return { f, snapshot, report, gate, input: { ...input, previousOutput, resumeGate: "G4_PRD" as const,
    note: "上游拒绝已核对，按客户原要求重新独立审核。" } };
}

describe("same-attempt marketing G4 independent recheck after a reconciled refusal", () => {
  it.each(["settled", "unsettled", "different exception", "no journal", "no log"])("verifies a settled fusion failure: %s", async mode => {
    const { f, input } = await refusedBeforePrompts();
    const { providerRecovery: _prior, insightInterruption: old, ...rest } = input.previousOutput;
    const exceptionSha256 = digest("exception");
    const previousOutput = { ...rest, insightInterruption: { gate: "G4_PRD", reportSha256: old.reportSha256,
        dispatchOutcome: "fusion-invalid", exceptionSha256 },
      fusionRecovery: { settlements: mode === "unsettled" ? 0 : 5, diagnosticSha256: mode === "no log" ? "" : digest("log"),
        journalSha256: mode === "no journal" ? "" : digest("journal"),
        exceptionSha256: mode === "different exception" ? digest("changed") : exceptionSha256 } };
    const prepare = () => prepareMarketingG3Resume({ ...input, previousOutput }, f.authority);
    if (mode !== "settled") expect(prepare).toThrow();
    else expect(prepare().fusionSource?.priorFiles).toHaveLength(rest.insightArtifacts.length);
  });

  it.each([true, false])("submits only the unchanged PRD and respects the new decision (approved=%s)", async approve => {
    const { f, input, report, snapshot } = await refusedBeforePrompts();
    const old = readFileSync(report.path, "utf8");
    const { calls, result, report: submitted } = await runPrd(f, input, approve, undefined, {
      duringReview(markdown) {
        expect(old).toBe(markdown + f.authority.marketingReviewSupplement!.replace(input.note, f.input.note));
        expect(productionModelInput("任务").prompt).toBe("任务");
      },
      ...(approve ? { async check() {
        for (const kind of [undefined, "g6-semantic"] as const) {
          const prompt = productionModelInput("制作任务", kind).prompt;
          expect(prompt).toContain(input.note);
          expect(prompt).not.toContain(f.input.note);
          expect(prompt).toContain("本轮独立重审通过");
          expect(prompt).not.toContain("2026-10-03T08:00:00Z");
        }
      } } : {}),
    });
    expect(calls).toEqual(["G4"]);
    expect(result).toMatchObject({ approved: approve, reviewedAt: "2026-10-04T08:00:00Z" });
    expect(submitted).toBe(old.replace(f.input.note, input.note));
    expect(readFileSync(report.path, "utf8")).toBe(old);
    const dir = join(input.directory, "native");
    expect(JSON.parse(readFileSync(join(dir, "G4-1.json"), "utf8"))).toEqual(result);
    expect(readdirSync(dir).includes("script-1.json")).toBe(approve);
    if (approve) expect(digest(readFileSync(join(dir, "script-1.json"), "utf8"))).toBe(snapshot.sha256);
  });

  it.each(["receipt", "digest", "other request", "hold", "changed file", "wrong gate", "extra field", "initial", "G4", "native confirmation",
    "script", "production", "g6-source", "g6-reviewed", "unverified", "unknown"])("blocks %s before review", async fault => {
    const { f, input, gate, report } = await refusedBeforePrompts();
    const prior = input.previousOutput, interruption = prior.insightInterruption;
    if (fault === "receipt") interruption.refusalSha256 = "";
    if (fault === "other request") interruption.refusalSha256 = digest("unrelated request");
    if (fault === "hold") prior.providerRecovery.taskHoldPreserved = false;
    if (fault === "digest") interruption.reportSha256 = digest("another document");
    if (fault === "changed file") writeFileSync(report.path, "changed");
    if (fault === "wrong gate") interruption.gate = "G6_PROMPT";
    if (fault === "extra field") Object.assign(interruption, { approved: true });
    if (fault === "initial") Reflect.deleteProperty(prior, "insightContinuation");
    if (fault === "G4") prior.productionEvidence.gates.push(gate);
    if (fault === "native confirmation") Object.assign(prior, { vendorConfirmations: { prd: { approved: true } } });
    if (fault === "script") prior.insightArtifacts = prior.insightArtifacts.filter(ref => !ref.path.endsWith("/script-1.json"));
    if (["production", "g6-source", "g6-reviewed"].includes(fault)) prior.insightArtifacts.push(f.snapshot(fault, {}));
    if (fault === "unverified") Object.assign(prior, { receiptUnverified: true });
    if (fault === "unknown") Object.assign(prior, { modelCallOutcomes: [{ dispatchOutcome: "unknown" }] });
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
  });

  it.each(["actor", "actor validation", "actor PRD", "actor adapted", "extra warning", "degraded"])(
    "reuses only a fully verified native script after fresh approval (%s)", async fault => {
      const { f, input, snapshot } = await refusedBeforePrompts(fault);
      const { calls } = await runPrd(f, input, true);
      const reused = fault === "actor";
      expect(calls).toEqual(reused ? ["G4"] : ["G4", "script"]);
      const raw = readFileSync(join(input.directory, "native", "script-1.json"), "utf8");
      expect(digest(raw) === snapshot.sha256).toBe(reused);
    });

  it("compares the rendered body before dispatch even with a matching archive hash", async () => {
    const { f, input, report } = await refusedBeforePrompts();
    const changed = "different body\n" + readFileSync(report.path, "utf8");
    writeFileSync(report.path, changed);
    input.previousOutput.insightInterruption.reportSha256 = digest(changed);
    let reviews = 0;
    await expect(runPrd(f, input, true, undefined, { duringReview() { reviews++; } }))
      .rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(reviews).toBe(0);
  });

  it("never dispatches a second review of the same PRD concurrently", async () => {
    const { f, input } = await refusedBeforePrompts();
    let reviews = 0;
    await expect(runPrd(f, input, true, undefined, { concurrent: true, duringReview() { reviews++; } }))
      .rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(reviews).toBe(1);
    expect(readdirSync(join(input.directory, "native"))).not.toContain("script-1.json");
  });

  it.each(["source", "script", "verdict", "adjustments", "fatal", "identity"])("rejects %s drift during review", async fault => {
    const { f, input, report, snapshot } = await refusedBeforePrompts();
    await expect(runPrd(f, input, true, undefined, { duringReview(_markdown, verdict) {
      if (fault === "source") writeFileSync(report.path, "changed");
      if (fault === "script") writeFileSync(snapshot.path, "{}");
      if (fault === "verdict") verdict.suggestions = ["修改后重审"];
      if (fault === "adjustments") verdict.adjustments = {};
      if (fault === "fatal") verdict.fatal = "blocked";
      if (fault === "identity") verdict.prd = structuredClone(verdict.prd);
    } })).rejects.toThrow(/MARKETING_G3_RESUME_INVALID|PRD_REVIEW_CHANGED/u);
    expect(readdirSync(join(input.directory, "native"))).not.toContain("script-1.json");
  });
});

describe("same-attempt marketing G6 without on-screen characters", () => {
  it.each(["production", "rejected"] as const)("retains the exact native report and script after %s", async stage => {
    const { f, input, snapshot } = await nativeScriptRecovery(stage);
    const { calls } = await runPrd(f, input);
    expect(calls).toEqual(stage === "rejected" ? ["review"] : []);
    const raw = readFileSync(join(input.directory, "native", "script-1.json"), "utf8");
    expect(digest(raw)).toEqual(snapshot.sha256);
    expect(JSON.parse(raw).validation).toMatchObject({ passed: false, issues: [{ category: "character", severity: "critical" }] });
  });
  it.each(["cast", "extra critical", "extra warning", "native character", "scene character", "adapted character",
    "intent cast", "intent PRD", "blueprint PRD", "issue", "truncated", "score", "other check", "repair", "report", "duration",
    "degraded"])("does not reuse a failed script with %s", async fault => {
    const { f, input } = await nativeScriptRecovery("rejected", fault);
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
  });
});

describe("same-attempt marketing repair boundaries", () => {
  it.each(["便携式录音机", "自行车维修服务"])("keeps independent context separate from G1 for %s", async subject => {
    const f = fixture(subject);
    const original = structuredClone(f.authority);
    const note = "合成背景资料，仅供说明场景设计，不能证明本商品效果";
    const recovery = prepareMarketingG3Resume({ ...f.input, note }, f.authority);
    let theme: RequirementApprovedTheme | undefined;
    recovery.bind(f.system, value => { theme = value; });
    await f.system._confirmCreativeTheme(await f.system.creativeThemeGenerator.generate());
    const withContext = { ...f.authority, marketingReviewSupplement: recovery.supplement };
    const prompts = [requirementAuthorityPrompt(withContext, theme), prdAuthorityPrompt(withContext, f.contract)];
    for (const prompt of prompts) {
      expect(prompt).toContain(subject);
      expect(prompt.split(note)).toHaveLength(2);
      expect(prompt).toContain("不得将背景升级为商品或服务主张");
      expect(prompt).not.toMatch(/菜肴|山羊|饮食|烹饪|餐桌|品种身份|短时英语/);
    }
    expect(requirementAuthorityPrompt(withContext)).not.toContain(note);
    expect(f.authority).toEqual(original);
  });

  it("requires the latest rejection artifact, never the initial G3 or a sibling attempt", () => {
    const f = fixture();
    const { insightContinuation, review } = followup(f);
    const initial = f.gates[2]!;
    const current = review("G3_INSIGHT", "二次退修意见", false);
    f.gates[2] = current;
    const input = { ...f.input, previousOutput: { ...f.input.previousOutput, insightContinuation } };
    const resume = prepareMarketingG3Resume(input, f.authority);
    expect(resume.restoreApproval).toBeUndefined();
    f.gates[2] = initial;
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
    f.gates[2] = current;
    insightContinuation.attempt++;
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
    writeFileSync(current.evidence[0]!.path, "伪造内容");
    expect(() => resume.verify()).toThrow("MARKETING_G3_RESUME_INVALID");
  });

  it.each(["rejected", "not-dispatched", "second-rejection"])("restores a verified G3 without model replay and submits a new PRD after %s", async stage => {
    const f = prdRecovery(stage === "not-dispatched", stage === "second-rejection");
    const { result, calls } = await runPrd(f);
    expect(result.approved).toBe(false);
    expect(calls).toEqual(["agent2", "agent3", "G4"]);
    for (const ref of f.input.previousOutput.insightArtifacts) {
      const name = ref.path.split("/").at(-1)!;
      expect(digest(readFileSync(join(f.input.directory, "native", name), "utf8"))).toEqual(ref.sha256);
    }
  });

  it.each(["script", "production", "rejected"] as const)("reuses G4 for a prompt-stage %s failure without model or approval replay", async stage => {
    const { f, input, saved } = await promptRecovery(stage);
    const { calls, result } = await runPrd(f, input);
    expect(calls).toEqual(stage === "script" ? ["script"] : stage === "rejected" ? ["review"] : []);
    expect(result).toEqual(saved.result);
    for (const ref of input.previousOutput.insightArtifacts) {
      const name = ref.path.split("/").at(-1)!;
      expect(digest(readFileSync(join(input.directory, "native", name), "utf8"))).toEqual(ref.sha256);
    }
  });

  it.each(["G4", "prd", "receipt", "script", "gate", "interruption"])("blocks invalid G6 restore on changed %s", async fault => {
    const { f, input } = await promptRecovery("rejected");
    const { insightArtifacts, productionEvidence } = input.previousOutput;
    if (["G4", "prd", "script"].includes(fault)) {
      writeFileSync(insightArtifacts.find(ref => ref.path.endsWith("/" + fault + "-1.json"))!.path, "{}");
    }
    if (fault === "receipt") input.previousOutput.vendorConfirmations.prd.approved = false;
    if (fault === "gate") productionEvidence.gates[3]!.approved = false;
    if (fault === "interruption") input.previousOutput.insightInterruption = { gate: "G6_PROMPT", dispatchOutcome: "unknown" };
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
  });

  it.each(["missing", "changed", "path", "duplicate", "scope", "unknown", "wrong gate", "rejected G3"])("refuses %s before G4", fault => {
    const f = prdRecovery(true);
    const prior = f.input.previousOutput, refs = prior.insightArtifacts;
    if (fault === "missing") refs.pop();
    if (fault === "changed") writeFileSync(refs[0]!.path, "{}");
    if (fault === "path") refs[1]!.path = f.file;
    if (fault === "duplicate") refs.push({ ...refs[2]! });
    if (fault === "scope") prior.insightContinuation.runId += "other";
    if (fault === "unknown") prior.insightInterruption!.dispatchOutcome = "unknown";
    if (fault === "wrong gate") prior.insightInterruption!.gate = "G3_INSIGHT";
    if (fault === "rejected G3") f.gates[2]!.approved = false;
    expect(() => prepareMarketingG3Resume(f.input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
  });
});

describe("first-attempt marketing gate recovery", () => {
  it.each(["rejected", "not-dispatched", "retained"])("only restores G1 and runs a fresh G2 after %s", async stage => {
    const f = fixture("配音服务");
    const prior = followup(f);
    const previous = f.input.previousOutput;
    const interrupted = stage === "not-dispatched";
    const dir = stage === "retained" ? prior.dir : dirname(f.file);
    f.gates.splice(1);
    if (!interrupted) {
      // Build a native rejection from the original fixture without reusing its pass.
      const failed = structuredClone(previous.productionEvidence.gates[0]!);
      const path = join(dir, "G2_THEME.md");
      const sha256 = digest(f.g2);
      writeFileSync(path, f.g2);
      Object.assign(failed, { gate: "G2_THEME", status: "failed", approved: false, rerun: true });
      Object.assign(failed.autoApproval, { gateKey: "G2_THEME", outcome: "repair", artifactSha256: sha256,
        factHash: sha256, expectedFactHash: sha256 });
      failed.evidence.push({ path, scope: "complete-text", sha256 });
      f.gates.push(failed);
    }
    const input: MarketingResume = { ...f.input, resumeGate: "G2_THEME", previousOutput: { ...previous,
      ...(interrupted ? { insightInterruption: { gate: "G2_THEME", dispatchOutcome: "not-dispatched" } } : {}),
      ...(stage === "retained" ? { insightContinuation: prior.insightContinuation } : {}),
      vendorConfirmations: interrupted ? undefined : { creativeTheme: { approved: false } } } };
    const resume = prepareMarketingG3Resume(input, f.authority);
    expect(resume.reviseTheme).toBe(true);
    expect(resume.restoreApproval).toBeUndefined();
    const prompt = requirementAuthorityPrompt({ ...f.authority, reviseMarketingTheme: true, marketingReviewSupplement: resume.supplement });
    expect(prompt).toContain(f.input.note);
    expect(prompt).toContain("本轮 G2 尚未通过");
    const calls: string[] = [];
    const theme = { description: "本轮创意" };
    f.system.creativeThemeGenerator.generate = async () => { calls.push("generate"); return theme; };
    f.system._confirmCreativeTheme = async value => { calls.push("review"); return { approved: true, theme: value }; };
    resume.bind(f.system, () => { throw new Error("Cannot restore a rejected theme"); });
    const creativeTheme = await f.system._confirmCreativeTheme(await f.system.creativeThemeGenerator.generate());
    expect(calls).toEqual(["generate", "review"]);
    const truth = (approval: unknown) => f.system._runProductTruthCheckGate({ _creativeTheme: theme },
      { stages: f.stages, confirmations: { creativeTheme: approval } });
    expect(() => truth({ ...creativeTheme, approved: false })).toThrow("MARKETING_G3_RESUME_INVALID");
    expect(() => truth({ ...creativeTheme, theme: structuredClone(theme) })).toThrow("MARKETING_G3_RESUME_INVALID");
    expect(truth(creativeTheme)).toBe("native truth");
  });

  it.each(["approved", "rejected", "receipt-error"])("persists the original G4 before any downstream step (%s)", async mode => {
    const f = fixture(), dir = dirname(f.file), order: string[] = [];
    const unexpected = () => { throw new Error("unexpected"); };
    const result = { approved: mode !== "rejected", prd: { subject: "合成商品" } };
    const system = { _runProductTruthCheckGate: unexpected, _confirmRequirementList: unexpected,
      requirementDiscoveryEngine: { discover: unexpected }, _convertDiscoveryToRequirementList: unexpected,
      _confirmPRD: async () => result, prdGenerator: { generate: unexpected },
      scriptEngine: { process: unexpected }, productionEngine: { produce: unexpected } };
    installMarketingResumeArchive(system, dir, async () => {
      const file = join(dir, "native", "G4-1.json");
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(result);
      expect(readFileSync(file + ".sha256", "utf8").trim()).toBe(digest(JSON.stringify(result)));
      await Promise.resolve();
      order.push("receipt");
      if (mode === "receipt-error") throw new Error("receipt unavailable");
    });
    const request = system._confirmPRD().then(value => {
      if (value.approved) order.push("script");
      return value;
    });
    if (mode === "receipt-error") await expect(request).rejects.toThrow("receipt unavailable");
    else expect(await request).toBe(result);
    expect(order).toEqual(mode === "approved" ? ["receipt", "script"] : mode === "rejected" ? [] : ["receipt"]);
  });

  it("refuses foreign and duplicate history directories even for an otherwise valid interruption", async () => {
    const { f, input } = await promptRecovery("production");
    const resume = (priorDirectory: string) => prepareMarketingG3Resume({
      ...input, fusionHistory: [{ priorDirectory, priorFiles: [] }],
    }, f.authority);
    for (const dir of [input.directory, dirname(dirname(f.file)), f.input.directory]) {
      expect(() => resume(dir)).toThrow("MARKETING_G3_RESUME_INVALID");
    }
    const previous = join(dirname(f.file), "g3-continuation", digest("older"));
    mkdirSync(previous);
    expect(resume(previous).fusionSource?.priorGroups).toEqual([{ priorDirectory: previous, priorFiles: [] }]);
  });

  it("recovers a local G3 interruption from an output-bound post-injection theme", async () => {
    const f = fixture(), prior = f.input.previousOutput;
    const dir = dirname(f.file), native = join(dir, "native");
    f.gates.pop();
    const done = prior.vendorConfirmations.creativeTheme;
    const archive = installMarketingResumeArchive(Object.assign(f.system, {
      requirementDiscoveryEngine: { discover() { throw new Error("unexpected"); } },
      _convertDiscoveryToRequirementList() { throw new Error("unexpected"); },
      _confirmRequirementList() { throw new Error("unexpected"); },
      prdGenerator: { generate() { throw new Error("unexpected"); } },
      _confirmPRD() { throw new Error("unexpected"); },
      scriptEngine: { process() { throw new Error("unexpected"); } },
      productionEngine: { produce() { throw new Error("unexpected"); } },
    }), dir);
    f.system._runProductTruthCheckGate({ _creativeTheme: done.theme }, { confirmations: { creativeTheme: done } });
    expect(archive.beforeReview).toBeTypeOf("function");
    const path = join(native, "theme-1.json"), bytes = readFileSync(path, "utf8");
    const input: MarketingResume = { ...f.input, previousOutput: { ...prior, vendorConfirmations: undefined,
      insightArtifacts: [{ path, bytes: Buffer.byteLength(bytes), sha256: digest(bytes) }],
      insightInterruption: { gate: "G3_INSIGHT", dispatchOutcome: "not-dispatched" } } };
    const recovery = prepareMarketingG3Resume(input, f.authority);
    let captured: RequirementApprovedTheme | undefined;
    recovery.bind(f.system, value => { captured = value; });
    await f.system._confirmCreativeTheme(await f.system.creativeThemeGenerator.generate());
    expect(captured?.contentMd).toBe(f.g2);
    writeFileSync(path, "changed");
    expect(() => recovery.verify()).toThrow("MARKETING_G3_RESUME_INVALID");
  });

  it("restores G2 from the actual continuation that approved it", async () => {
    const f = fixture(), { review, insightContinuation } = followup(f);
    const fresh = review("G2_THEME", f.g2, true);
    f.gates[1] = fresh;
    f.gates[2] = review("G3_INSIGHT", "原生 G3 退修", false);
    const recovery = prepareMarketingG3Resume({ ...f.input, previousOutput: { ...f.input.previousOutput, insightContinuation } }, f.authority);
    recovery.bind(f.system, value => { expect(value.contentMd).toBe(f.g2); });
    await f.system._confirmCreativeTheme(await f.system.creativeThemeGenerator.generate());
    writeFileSync(fresh.evidence[0]!.path, "stale");
    expect(() => recovery.verify()).toThrow("MARKETING_G3_RESUME_INVALID");
  });

  it.each(["unknown model", "wrong gate", "prior approval"])("does not replay G2 after %s", cause => {
    const f = fixture();
    f.gates.splice(1);
    const previousOutput = { ...f.input.previousOutput,
      vendorConfirmations: cause === "prior approval" ? { creativeTheme: { approved: true } } : undefined,
      modelCallOutcomes: [{ dispatchOutcome: cause === "unknown model" ? "unknown" : "verified-complete" }],
      insightInterruption: { gate: cause === "wrong gate" ? "G3_INSIGHT" : "G2_THEME", dispatchOutcome: "not-dispatched" } };
    expect(() => prepareMarketingG3Resume({ ...f.input, previousOutput, resumeGate: "G2_THEME" }, f.authority))
      .toThrow("MARKETING_G3_RESUME_INVALID");
  });
});

function initialArtifacts(f: ReturnType<typeof prdRecovery>, input: MarketingResume) {
  const previous = input.previousOutput, dir = dirname(f.file);
  const gates = (previous.productionEvidence as { gates: typeof f.gates }).gates;
  for (const [index, gate] of gates.entries()) {
    if (index < 2) continue;
    const body = readFileSync(gate.evidence[0]!.path, "utf8").split("\n\n## 同轮营销修订附录")[0]!;
    const fresh = f.review(gate.gate, body, gate.approved, dir);
    gates[index] = { ...gate, autoApproval: fresh.autoApproval, evidence: fresh.evidence };
  }
  mkdirSync(join(dir, "native"));
  for (const ref of previous.insightArtifacts as Array<{ path: string }>) {
    const bytes = readFileSync(ref.path);
    ref.path = join(dir, "native", ref.path.split("/").at(-1)!);
    writeFileSync(ref.path, bytes);
  }
  delete previous.insightContinuation;
}

function addCompletedProduction(f: ReturnType<typeof prdRecovery>, input: MarketingResume, fault = "") {
  const rows = [{ shotId: "S01", prompt: "原生完整制作" }, { shotId: "S02", prompt: "保留原镜" }];
  const prompts = structuredClone(rows);
  prompts[0]!.prompt = "实际送审文本";
  if (fault === "shot") prompts[0]!.shotId = "S02";
  if (fault === "order") prompts.reverse();
  const files = input.previousOutput.insightArtifacts as Array<{ path: string; sha256: string; bytes: number }>;
  if (fault) files.splice(-3);
  if (fault === "no completed artifacts") return;
  files.push(f.snapshot("blueprint", { scenes: [{ name: fault === "blueprint" ? "stale" : "original" }] }),
    f.snapshot("production", { success: true, degraded: fault === "degraded", shots: rows, prompts: rows, stages: {} }),
    f.snapshot("g6-source", prompts));
  if (fault === "missing") files.splice(files.findIndex(file => file.path.endsWith("/production-1.json")), 1);
}

describe("first G4/G6 rejection and local fault", () => {
  it.each([true, false])("approves only the exact original G3 without an annex (interrupted=%s)", async interrupted => {
    const f = prdRecovery(interrupted);
    initialArtifacts(f, f.input);
    const { calls, result } = await runPrd(f);
    expect(result.approved).toBe(false);
    expect(calls).toEqual(["agent2", "agent3", "G4"]);
  });

  it.each(["rejected", "production", "retained"] as const)("keeps completed shots but runs review after %s", async stage => {
    const { f, input, saved } = await promptRecovery(stage === "retained" ? "rejected" : stage);
    if (stage === "production") addCompletedProduction(f, input);
    if (stage !== "retained") initialArtifacts(f, input);
    const { calls, result } = await runPrd(f, input);
    expect(calls).toEqual(["review"]);
    expect(result).toEqual(saved.result);
    const before = readFileSync(join(input.directory, "native/g6-source-1.json"), "utf8");
    const after = readFileSync(join(input.directory, "native/g6-reviewed-1.json"), "utf8");
    expect(JSON.parse(before)[0].prompt).toBe("实际送审文本");
    expect(JSON.parse(after)[0].prompt).toBe("本轮局部修改");
    expect(JSON.parse(before)[1]).toEqual(JSON.parse(after)[1]);
  });

  it.each(["order", "shot", "missing", "degraded", "blueprint", "no completed artifacts"])("refuses a mismatched %s without regenerating production", async fault => {
    const { f, input } = await promptRecovery("rejected");
    addCompletedProduction(f, input, fault);
    await expect(runPrd(f, input)).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
  });
});

const nativeScene = { scene_id: "first-𠮷", scene_name: "original", setting: "室内展厅" };
const oldPrefix = JSON.stringify(nativeScene).slice(0, 30) + "，";
function oldCard() {
  const scene = oldPrefix + "晨光洒入，保留其余文字。",
    director = oldPrefix + "靠近后停住。";
  const prompt = "02.【导演意图】" + director + " 05.【场景】" + oldPrefix + "晨光洒入， 06.【灯光设计】自然光";
  return { scene, director_instruction: director, directorInstruction: director, fusionText: scene,
    _promptLengthSyncedBy: "FieldRepairAgent", prompt, promptCharCount: prompt.length,
    _qualityDegraded: { remainingMinor: ["原始审核引用 " + oldPrefix] } };
}

async function rejectedDraft(kind: "mixed" | "legacy" | "complete" = "mixed", withAnchor = false) {
  const { f, input, saved } = await promptRecovery("rejected");
  const { insightArtifacts, productionEvidence } = input.previousOutput;
  const gate = productionEvidence.gates.at(-1)!;
  const folder = join(f.dir, "prompt-quality");
  mkdirSync(folder);
  const write = (name: string, data: unknown) => {
    const path = join(folder, name + ".json"), text = JSON.stringify(data), sha256 = digest(text);
    writeFileSync(path, text);
    gate.evidence.push({ path, sha256, scope: "complete-text" });
    return { path, sha256 };
  };
  const source = ["S01", "S02"].map(shotId => {
    const fields: RequirementRecord = Object.fromEntries(promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(({ key }) =>
      [key, "实景细节和动作清楚可见"]));
    Object.assign(fields, { portraits: "NONE", character: "全片无人", dialogue: "Watch the light change.",
      constraint: "9:16画幅，1080p分辨率，30fps，MP4格式", durationSec: 15 });
    if (shotId === "S02" && kind === "mixed") delete fields.mood;
    return { shotId, fields, duration: 15, prompt: "实际送审文本", promptCharCount: 6, noPeople: true, sceneId: "native-" + shotId };
  });
  if (withAnchor) {
    const card = oldCard();
    const shot = source[1]!;
    Object.assign(shot, card);
    Object.assign(shot.fields, { scene: card.scene, director_instruction: card.director_instruction });
    const replace = (step: string, data: unknown) => {
      const file = insightArtifacts.find(ref => ref.path.endsWith("/" + step + "-1.json"))!;
      Object.assign(file, f.snapshot(step, data));
    };
    const adapted = { scenes: [nativeScene] };
    replace("script", { adapted, report: { scenes_count: 1 }, validation: { passed: true } });
    replace("blueprint", adapted);
    const shots = [{ shotId: "S01", prompt: "原生完整制作" }, shot];
    replace("production", { success: true, degraded: false, shots, prompts: shots, stages: {} });
  }
  const reviewed = structuredClone(source);
  const contracts = source.map((row, i) => {
    const fields = { ...row.fields, action: "光斑沿边缘从左移向右，停在表面。" };
    const item = compilePromptShot({ ...row, fields }, {
      delivery: { fps: 30, aspectRatio: "9:16", resolution: "1080p", format: "mp4", generateAudio: true },
      model: { modelId: "offline", provider: "offline", providerModel: "offline", version: "fixture",
        modes: ["t2v"], durationSec: { min: 1, max: 30 }, aspectRatios: ["9:16"], resolutions: ["1080p"],
        maxReferenceImages: 0, maxPromptChars: 5000 },
    });
    expect(item.hardErrors.length > 0).toBe(kind === "mixed" && i === 1);
    if (kind !== "legacy" && !item.hardErrors.length) {
      Object.assign(reviewed[i]!, { fields, prompt: item.prompt, promptCharCount: item.prompt.length });
    }
    return { shotId: row.shotId, contract: item.contract, ...write("prompt-contract-" + row.shotId, item.contract) };
  });
  const decisionId = "review-1";
  const decision = write("prompt-quality-decision", { id: decisionId, runId: f.scope.runId,
    stageRunId: f.scope.runId + ":g6", gateId: "G6_PROMPT", status: "rejected",
    artifactManifestHash: promptContractManifestHash(contracts.map(c => c.contract)) });
  const promptContract = contracts.map(({ contract }) => {
    const { shotId, fieldCount, fieldSchema, fieldsSha256, requestSha256, promptSha256 } = contract;
    return { shotId, fieldCount, fieldSchema, fieldsSha256, requestSha256, promptSha256 };
  });
  const sha256 = { decision: decision.sha256, contracts: sha256Json(contracts.map(({ shotId, sha256 }) => ({ shotId, sha256 }))) };
  const status = kind === "complete" ? "rejected" : "stalled";
  Object.assign(gate, { promptContract, promptQuality: { mode: "enforce", status, decisionId,
    g6Eligible: false, renderEligible: false, evidence: { mode: "enforce", status, contracts, decisionPath: decision.path, sha256 } } });
  const revision = f.snapshot("g6-reviewed", reviewed);
  insightArtifacts.splice(-1, 1, f.snapshot("g6-source", source), revision);
  return { f, input, saved, source, reviewed, revision, contracts, decision, promptContract, sha256,
    rewrite: () => Object.assign(revision, f.snapshot("g6-reviewed", reviewed)) };
}

describe("marketing G6 rejected drafts", () => {
  it.each(["legacy", "complete", "mixed"] as const)("reissues a %s draft after verifying and removing the exact native fragment", async kind => {
    const { f, input, reviewed, contracts } = await rejectedDraft(kind, true);
    const saved = input.previousOutput.insightArtifacts.map(ref => [ref.path, readFileSync(ref.path)] as const);
    const expected = structuredClone(reviewed);
    const shots = expected[1]!;
    const clean = { scene: "晨光洒入，保留其余文字。", director_instruction: "靠近后停住。" };
    Object.assign(shots.fields, clean);
    Object.assign(shots, clean, { directorInstruction: clean.director_instruction, fusionText: clean.scene });
    shots.prompt = shots.prompt.replaceAll(oldPrefix, "");
    shots.promptCharCount = shots.prompt.length;
    const { calls } = await runPrd(f, input, false, expected);
    expect(calls).toEqual(["review"]);
    const read = (key: string) => JSON.parse(readFileSync(join(input.directory, "native", key + "-1.json"), "utf8"));
    const production = read("production");
    for (const list of [production.prompts, production.shots, read("g6-source")]) {
      expect(list[1]).toMatchObject({ ...clean, fields: clean, directorInstruction: clean.director_instruction,
        _qualityDegraded: oldCard()._qualityDegraded });
      expect(list[1].prompt).not.toContain(oldPrefix);
      expect(list[1].promptCharCount).toBe(list[1].prompt.length);
    }
    for (const [file, bytes] of saved) expect(readFileSync(file)).toEqual(bytes);
    if (kind === "complete") {
      const old = contracts[1]!.contract;
      const current = compilePromptShot(shots, {
        delivery: { fps: 30, aspectRatio: "9:16", resolution: "1080p", format: "mp4", generateAudio: true },
        model: old.modelCapabilities,
      });
      expect(current.hardErrors).toEqual([]);
      expect(current.prompt).toBe(shots.prompt);
      expect(current.contract.fieldsSha256).not.toBe(old.fieldsSha256);
      expect(promptContractManifestHash([current.contract])).not.toBe(promptContractManifestHash([old]));
    }
  });

  it("does not accept an approved prompt confirmation as a draft", async () => {
    const { f, input } = await rejectedDraft("legacy", true);
    Object.assign(input.previousOutput.vendorConfirmations, { prompts: { approved: true } });
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("不得重送已批准");
  });

  it.each(["blueprint", "g6-source"])("rejects changed %s bytes before projecting old field prefixes", async step => {
    const { f, input } = await rejectedDraft("complete", true);
    const file = input.previousOutput.insightArtifacts.find(ref => ref.path.endsWith("/" + step + "-1.json"))!;
    const replacement = readFileSync(file.path, "utf8") + " ";
    writeFileSync(file.path, replacement);
    writeFileSync(file.path + ".sha256", digest(replacement) + "\n");
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("原件字节或引用发生变化");
    expect(readdirSync(input.directory)).toEqual([]);
  });

  it("preserves unrelated text, diagnostics, unrecognized sources and ambiguous serializations", () => {
    const card = oldCard();
    const source = { ...card, fields: { scene: card.scene, director_instruction: card.director_instruction } };
    for (const blueprint of [
      { scenes: [{ ...nativeScene, purpose: "原有文案" }] }, { scenes: [{ ...nativeScene, description: "晨光" }] },
      { scenes: [{ ...nativeScene, scene: "晨光" }] }, { scenes: [{ name: "short" }] },
      { scenes: [JSON.stringify(nativeScene)] }, { scenes: [Object.fromEntries(Object.entries(nativeScene).reverse())] },
      { scenes: [nativeScene], _metadata: { styleDirection: "轻松" } }, { scenes: [nativeScene], style: { primary: "轻松" } },
    ]) expect(legacyG6DraftProjection(blueprint, [source])).toBeUndefined();
    const untouched = { ...source, _promptLengthSyncedBy: "other" };
    const changed = { ...source, prompt: card.prompt + " 07.【备注】" + oldPrefix + "原文" };
    const ordinary = { ...source, fields: { scene: "前景" + card.scene, director_instruction: oldPrefix } };
    const input = [source, untouched, changed, ordinary];
    const draft = input.map(row => structuredClone(row));
    const project = legacyG6DraftProjection({ scenes: [nativeScene] }, input)!;
    project(draft);
    expect(draft[0]!.prompt).toBe(card.prompt.replaceAll(oldPrefix, ""));
    expect(draft[1]).toEqual(untouched);
    expect(draft[2]!.prompt).toBe(draft[0]!.prompt + " 07.【备注】" + oldPrefix + "原文");
    expect(draft[3]).toEqual(ordinary);
    const once = structuredClone(draft);
    project(draft);
    expect(draft).toEqual(once);
  });

  it.each(["mixed", "legacy", "complete"] as const)("retains only contract-bound changes in a %s package", async kind => {
    const { f, input, saved, source, reviewed } = await rejectedDraft(kind);
    const expected = kind === "legacy" ? source : reviewed;
    const { calls, result } = await runPrd(f, input, false, expected);
    expect(calls).toEqual(["review"]);
    expect(result).toEqual(saved.result);
    const next = JSON.parse(readFileSync(join(input.directory, "native/g6-source-1.json"), "utf8"));
    expect(next).toEqual(expected);
    if (kind === "mixed") expect(next[1]).toEqual(source[1]);
    if (kind !== "legacy") expect(next[0].fields.action).not.toBe(source[0]!.fields.action);
  });

  it.each(["field", "text", "duration", "metadata", "auxiliary", "order", "incomplete", "contract", "manifest",
    "hash", "path", "duplicate", "no source", "other run"])("blocks %s drift before review", async fault => {
    const { f, input, reviewed, revision, contracts, decision, promptContract, sha256, rewrite } = await rejectedDraft();
    const refs = input.previousOutput.insightArtifacts, shot = reviewed[0]!;
    if (fault === "field") shot.fields.action = "未经认证";
    if (fault === "text") shot.prompt += "未经认证";
    if (fault === "duration") shot.duration++;
    if (fault === "metadata") shot.sceneId = "other";
    if (fault === "auxiliary") shot.fields.durationSec = 10;
    if (fault === "order") reviewed.reverse();
    if (fault === "incomplete") reviewed[1]!.prompt = "不应在编译失败后更新";
    rewrite();
    if (fault === "contract") contracts[0]!.contract.prompt += "other";
    if (fault === "manifest") promptContract[0]!.requestSha256 = digest("other");
    if (fault === "hash") sha256.contracts = digest("other");
    if (fault === "path") contracts[0]!.path = decision.path;
    if (fault === "duplicate") refs.push(revision);
    if (fault === "no source") refs.splice(-2, 1);
    if (fault === "other run") {
      const updated = JSON.stringify({ ...JSON.parse(readFileSync(decision.path, "utf8")), runId: "other" });
      writeFileSync(decision.path, updated);
      sha256.decision = digest(updated);
      input.previousOutput.productionEvidence.gates.at(-1)!.evidence.find(e => e.path === decision.path)!.sha256 = sha256.decision;
    }
    expect(() => prepareMarketingG3Resume(input, f.authority)).toThrow("MARKETING_G3_RESUME_INVALID");
  });

  it.each(["contract", "decision", "reviewed"])("rechecks the original %s after binding", async key => {
    const { f, input, contracts, decision, revision } = await rejectedDraft();
    const resume = prepareMarketingG3Resume(input, f.authority);
    writeFileSync(({ contract: contracts[0]!, decision, reviewed: revision })[key]!.path, "{}");
    expect(() => resume.verify()).toThrow("MARKETING_G3_RESUME_INVALID");
  });
});

/** Use the real compiler, native guard, accepted G1 boundary and Studio entry,
 * with only local files and a failing model double. */
function finalFixture(kind: "local" | "rejected" | "retained" | "report" = "rejected", withAnchor = false) {
  const f = fixture("合成展示服务", 0), root = dirname(f.file);
  const { dir, insightContinuation, review } = followup(f);
  const prior = kind === "retained" || kind === "report" ? dir : root;
  const g6Dir = kind === "report" ? prior : root;
  const qualityDir = join(g6Dir, "prompt-quality"), native = join(prior, "native");
  mkdirSync(qualityDir);
  mkdirSync(native);
  const write = (path: string, data: unknown) => {
    const text = JSON.stringify(data), sha256 = digest(text);
    writeFileSync(path, text);
    return { path, sha256, bytes: Buffer.byteLength(text) };
  };
  const cards = ["S02", "S01"].map(shotId => {
    const fields = Object.fromEntries(promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields.map(({ key }) =>
      [key, "实景细节和动作清楚可见"]));
    Object.assign(fields, { dialogue: "Watch the light change.", character: "全片无人", portraits: "NONE",
      costume: "本片无角色，服装字段不适用", constraint: "9:16画幅，1080p分辨率，30fps，MP4格式" });
    if (withAnchor) fields.scene = oldCard().scene;
    const item = compilePromptShot({ shotId, duration: 15, fields, noPeople: true }, {
      delivery: { fps: 30, aspectRatio: "9:16", resolution: "1080p", format: "mp4", generateAudio: true },
      model: { modelId: "offline", provider: "offline", providerModel: "offline", version: "fixture",
        modes: ["t2v"], durationSec: { min: 1, max: 30 }, aspectRatios: ["9:16"], resolutions: ["1080p"],
        maxReferenceImages: 0, maxPromptChars: 5000 },
    });
    expect(item.hardErrors).toEqual([]);
    return item;
  });
  const prompts = cards.map(({ contract, fieldValues }) => ({
    shotId: contract.shotId, fields: fieldValues, duration: 15, prompt: contract.prompt, noPeople: true,
    ...(withAnchor ? { scene: oldCard().scene, _promptLengthSyncedBy: "FieldRepairAgent" } : {}),
  }));
  const reviewed = write(join(native, "g6-reviewed-1.json"), prompts);
  const rewrite = () => {
    Object.assign(reviewed, write(reviewed.path, prompts));
    writeFileSync(reviewed.path + ".sha256", reviewed.sha256 + "\n");
  };
  rewrite();
  const contracts = cards.map(({ contract }) => ({ shotId: contract.shotId, contract,
    ...write(join(qualityDir, "prompt-contract-" + contract.shotId + ".json"), contract) }));
  const promptContract = contracts.map(({ contract }) => {
    const { shotId, fieldCount, fieldSchema, fieldsSha256, requestSha256, promptSha256 } = contract;
    return { shotId, fieldCount, fieldSchema, fieldsSha256, requestSha256, promptSha256 };
  }).sort((a,b) => a.shotId.localeCompare(b.shotId));
  const decisionId = "PQ-test", decision = write(join(qualityDir, "prompt-quality-decision.json"),
    { id: decisionId, runId: f.scope.runId, stageRunId: f.scope.runId + ":g6", gateId: "G6_PROMPT", status: "passed",
      artifactManifestHash: promptContractManifestHash(cards.map(c => c.contract)) });
  const g6 = { ...review("G6_PROMPT", "原始待审文本", true, g6Dir), decisionId, promptContract,
    promptQuality: { mode: "enforce", status: "passed", decisionId, g6Eligible: true, renderEligible: false,
      evidence: { mode: "enforce", status: "passed", contracts, decisionPath: decision.path, sha256: { decision: decision.sha256 } } } };
  const gates = [f.gates[0]!, f.gates[1]!, review("G3_INSIGHT", "原始已审需求", true, root),
    review("G4_PRD", "原始已审计划", true, root), g6];
  if (kind === "retained" || kind === "rejected") {
    const eligibility = write(join(prior, "render-eligibility.json"), { schemaVersion: "workloom.video-render-eligibility/v2",
      ...f.scope, g6DecisionId: decisionId, promptContracts: promptContract, eligible: false, current: false });
    gates.push({ ...review("G7_FINAL", "先前未通过的终审稿", false, prior), via: "deterministic",
      ...{ renderEligibility: { ...eligibility, eligible: false } } });
  }
  const directory = join(root, "g3-continuation", digest("newest"));
  mkdirSync(directory);
  const previousOutput = { success: false, degraded: false, insightArtifacts: [reviewed],
    productionEvidence: { ...f.input.previousOutput.productionEvidence, gates },
    ...(kind === "retained" || kind === "report" ? { insightContinuation } : {}),
    ...(kind === "local" ? { insightInterruption: { gate: "G7_FINAL", dispatchOutcome: "not-dispatched" },
      failureMessage: "local preparation failed" } : { vendorConfirmations: { prompts: { approved: true },
        preproduction: { approved: false, reason: "old decision" } } }),
  };
  if (withAnchor) previousOutput.insightArtifacts.push(write(join(native, "blueprint-1.json"), { scenes: [nativeScene] }));
  const marketingResume: MarketingResume = { previousOutput, resumeGate: "G7_FINAL", note: "只对原件执行终审核验", directory };
  const rawJson = JSON.stringify({ A1: {}, A2: {}, A3: {} });
  const projectId = f.scope.projectId;
  f.authority.marketing.g1Proof.evidence = gates[0]!.evidence as typeof f.authority.marketing.g1Proof.evidence;
  const events: string[] = [], requests: Parameters<ApprovalCallback>[0][] = [];
  const run = (review: ApprovalCallback) => {
    const config: StudioConfig = {
      workDir: f.workDir, marketingResume, deferRender: true, portraits: { enabled: false },
      dataMining: { verifiedRaw: { projectId, rawJson, sha256: digest(rawJson),
        productQuery: requirementRecord(f.authority.metadata.dataMining, "原查询"), prdAuthority: f.authority.marketing } },
      get llm(): never { throw new Error("G7 cannot access the model"); },
      async onApproval(req) { requests.push(req); return review(req); },
      onEvent(e) { events.push(e.kind); },
    };
    return new VideoStudio(config).runPreproduction({ projectId, intent: "用英文旁白介绍服务", isMarketing: true,
      metadata: f.authority.metadata });
  };
  return { run, events, requests, reviewed, prompts, rewrite, contracts, g6, gates, previousOutput, directory,
    prior, review, write, scope: f.scope, authority: f.authority, marketingResume,
    production(data: unknown) {
      const ref = write(join(native, "production-1.json"), data);
      writeFileSync(ref.path + ".sha256", ref.sha256 + "\n");
      previousOutput.insightArtifacts.push(ref);
      return ref;
    } };
}

/** The prior G7 was approved, but the local writer failed before the worker
 * produced any handoff. Its report, eligibility file and G6 contracts are
 * separate artifacts, each with its own binding. */
function interruptedFinalReport() {
  const f = finalFixture("report");
  const message = "Cannot read properties of undefined (reading 'title')";
  const stack = "TypeError: " + message
    + "\n    at HyperrealitySystem._generateFinalReport (/fixture/edit/vendor/supermickey/hyperreality-system/index.js:3730:41)"
    + "\n    at HyperrealitySystem.create (/fixture/edit/vendor/supermickey/hyperreality-system/index.js:2284:33)";
  const failure = { stage: "HYPERREALITY_SYSTEM", message, stack };
  const report = "# 预生产结果报告\n\n原终审稿，合成测试𠮷\n";
  const eligibility = { schemaVersion: "workloom.video-render-eligibility/v2", ...f.scope,
    g6DecisionId: f.g6.decisionId, promptContracts: structuredClone(f.g6.promptContract), current: true, eligible: true };
  const { gate, approved, status, degraded, autoApproval } = f.review("G7_FINAL", report, true, f.prior);
  const renderEligibility = { ...f.write(join(f.prior, "render-eligibility.json"), eligibility),
    scope: "complete-text", eligible: true };
  const g7 = { gate, approved, status, degraded, autoApproval, via: "deterministic",
    evidence: [renderEligibility], renderEligibility, promptContract: structuredClone(f.g6.promptContract) };
  const g5 = { gate: "G5_PORTRAIT", approved: true, degraded: false, via: "deterministic",
    status: "not_applicable", basis: "no-characters-or-products", evidence: [] };
  const gates = [...f.gates.slice(0, 4), g5, f.g6, g7];
  const confirmation = { approved: true, report, reason: "原审批通过", reviewedAt: "2026-10-04T08:00:00Z" };
  const previous = { ...f.previousOutput, resumed: true, failureMessage: message, failures: [failure],
    insightContinuation: { ...f.previousOutput.insightContinuation!, stageRunId: "SR-synthetic", sourceDecisionId: "prior-G6" },
    modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
    vendorConfirmations: { prompts: { approved: true }, preproduction: confirmation },
    productionEvidence: { ...f.previousOutput.productionEvidence, gates } };
  f.marketingResume.previousOutput = previous;
  return { ...f, previous, gates, g5, g7, confirmation, failure, eligibility,
    reportPath: join(f.prior, "G7_FINAL.md") };
}

describe("marketing continuation interrupted after G7 by the native report writer", () => {
  it.each([true, false])("runs G7 alone using the approved cards and respects its new decision (%s)", async approved => {
    const f = interruptedFinalReport();
    const original = structuredClone(f.previous);
    expect(isMarketingReportInterruption(f.previous)).toBe(true);
    const result = await f.run(async () => ({ approved, reason: "本次终审", suggestions: [] }));
    expect(f.requests.map(r => r.gate)).toEqual(["G7_FINAL"]);
    expect(f.requests[0]).toMatchObject({ vendorType: "preproduction", runId: f.scope.runId, structuredArtifact: f.prompts });
    expect(f.requests[0]!.contentMd).toContain("G6 决定 " + f.g6.decisionId);
    expect(f.requests[0]!.contentMd).toContain("合同摘要 " + sha256Json(f.g6.promptContract));
    expect(f.requests[0]!.contentMd).not.toContain("原终审稿");
    expect(result).toMatchObject({ success: approved, resumed: true, degraded: false,
      confirmations: { preproduction: { approved, reason: "本次终审", report: f.requests[0]!.contentMd } } });
    expect(result.shots).toEqual(approved ? f.prompts : undefined);
    expect(result.prompts).toEqual(approved ? f.prompts : undefined);
    expect(f.events.at(-1)).toBe(approved ? "pipeline.finished" : "pipeline.failed");
    expect(f.previous).toEqual(original);
    expect(readFileSync(f.reportPath, "utf8")).toBe(f.confirmation.report);
    expect(readFileSync(join(f.directory, "native/g6-reviewed-1.json"))).toEqual(readFileSync(f.reviewed.path));
    await expect(f.run(async () => ({ approved: true }))).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
  });

  it("prevents two concurrent final reviews from sharing a recovery", async () => {
    const f = interruptedFinalReport();
    const final = prepareMarketingG3Resume(f.marketingResume, f.authority).final!;
    const calls: string[] = [];
    const review = async () => { calls.push("G7"); return { approved: true }; };
    const first = final.run(review);
    await expect(final.run(review)).rejects.toThrow("禁止重复进入终审");
    expect((await first).success).toBe(true);
    expect(calls).toEqual(["G7"]);
  });

  it.each(["initial", "source hash", "not resumed", "mixed failures", "other stage", "other error", "different message",
    "different caller", "not top frame", "other file", "unverified", "no outcomes", "unknown transport", "other interruption",
    "handoff", "missing G5", "G5 order", "G6 order", "portrait", "degraded", "G6 ineligible", "G7 rejected",
    "fatal", "confirmation changed", "report hash"])("does not classify %s as a report interruption", async fault => {
    const f = interruptedFinalReport();
    const { previous, failure, gates, g5, g6, g7, confirmation } = f;
    if (fault === "initial") Reflect.deleteProperty(previous, "insightContinuation");
    if (fault === "source hash") previous.insightContinuation.sourceOutputSha256 = "invalid";
    if (fault === "not resumed") previous.resumed = false;
    if (fault === "mixed failures") previous.failures.push({ ...failure, stage: "PipelineGuard" });
    if (fault === "other stage") failure.stage = "PipelineGuard";
    if (fault === "other error") failure.message = "Cannot read properties of undefined (reading 'meta')";
    if (fault === "different message") previous.failureMessage += " unrelated";
    if (fault === "different caller") failure.stack = failure.stack.replace("_generateFinalReport", "_generatePreproductionReport");
    if (fault === "not top frame") failure.stack = failure.stack.replace("\n", "\n    at other (/fixture/other.js:1:1)\n");
    if (fault === "other file") failure.stack = failure.stack.replace("index.js", "other.js");
    if (fault === "unverified") Object.assign(previous, { receiptUnverified: true });
    if (fault === "no outcomes") Reflect.deleteProperty(previous, "modelCallOutcomes");
    if (fault === "unknown transport") previous.modelCallOutcomes.push({ dispatchOutcome: "unknown" });
    if (fault === "other interruption") Object.assign(previous, { insightInterruption: { gate: "G7_FINAL", dispatchOutcome: "not-dispatched" } });
    if (fault === "handoff") Object.assign(previous, { promptsRef: "already-issued.json" });
    if (fault === "missing G5") gates.splice(4, 1);
    if (fault === "G5 order") gates.splice(4, 2, g6, g5);
    if (fault === "G6 order") gates.splice(5, 2, g7, g6);
    if (fault === "portrait") g5.basis = "other";
    if (fault === "degraded") g7.degraded = true;
    if (fault === "G6 ineligible") g6.promptQuality.g6Eligible = false;
    if (fault === "G7 rejected") confirmation.approved = false;
    if (fault === "fatal") Object.assign(confirmation, { fatal: "refused" });
    if (fault === "confirmation changed") confirmation.report += "changed";
    if (fault === "report hash") g7.autoApproval.artifactSha256 = digest("different");
    expect(isMarketingReportInterruption(previous)).toBe(false);
    // Swapping G6 and G7 leaves the G6 slot without a quality decision.
    const expected = fault === "G6 order" ? "REQUIREMENT_CONTRACT_INVALID: G6 质量决定" : "MARKETING_G3_RESUME_INVALID";
    await expect(f.run(async () => ({ approved: true }))).rejects.toThrow(expected);
    expect(f.requests).toHaveLength(0);
  });

  it.each(["report bytes", "receipt", "unverified G3", "G6 contract", "cards reordered", "eligibility hash", "stale",
    "ineligible", "other decision", "other attempt", "manifest"])("checks the authenticated originals for %s", async fault => {
    const f = interruptedFinalReport();
    const { eligibility, g7 } = f;
    if (fault === "report bytes") writeFileSync(f.reportPath, f.confirmation.report + " ");
    if (fault === "receipt") g7.autoApproval.expectedFactHash = digest("changed");
    if (fault === "unverified G3") f.previous.productionEvidence.gates.forEach(gate => {
      if (gate.gate === "G3_INSIGHT" && "dispatchEvidence" in gate) gate.dispatchEvidence.receiptUnverified = true;
    });
    if (fault === "G6 contract") writeFileSync(f.contracts[0]!.path, "{}");
    if (fault === "cards reordered") { f.prompts.reverse(); f.rewrite(); }
    if (fault === "stale") eligibility.current = false;
    if (fault === "ineligible") eligibility.eligible = false;
    if (fault === "other decision") eligibility.g6DecisionId += "-other";
    if (fault === "other attempt") eligibility.attempt++;
    if (fault === "manifest") eligibility.promptContracts[0]!.fieldsSha256 = digest("unreviewed");
    const ref = g7.renderEligibility;
    Object.assign(ref, f.write(ref.path, eligibility));
    if (fault === "eligibility hash") ref.sha256 = digest("other");
    await expect(f.run(async () => ({ approved: true }))).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(f.requests).toHaveLength(0);
  });

  it.each(["G7_FINAL.md", "render-eligibility.json"])("rejects %s drift while G7 is running", async file => {
    const f = interruptedFinalReport();
    await expect(f.run(async () => {
      writeFileSync(join(f.prior, file), "tampered");
      return { approved: true };
    })).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(f.requests.map(r => r.gate)).toEqual(["G7_FINAL"]);
    expect(f.events.at(-1)).toBe("pipeline.failed");
  });
});

describe("marketing G7 through VideoStudio without repeated G6 calls", () => {
  it("keeps even an exact legacy fragment byte-for-byte after G6 approval", async () => {
    const f = finalFixture("rejected", true);
    const result = await f.run(async () => ({ approved: true, reason: "current", suggestions: [] }));
    expect(f.requests.map(r => r.gate)).toEqual(["G7_FINAL"]);
    expect(result.success).toBe(true);
    expect(f.requests[0]!.contentMd).toContain(oldPrefix);
    expect(readFileSync(join(f.directory, "native/g6-reviewed-1.json"))).toEqual(readFileSync(f.reviewed.path));
  });

  it.each(["local", "rejected", "retained"] as const)("only submits the approved post-repair array on %s", async kind => {
    const f = finalFixture(kind);
    const result = await f.run(async () => ({ approved: true, reason: "current", suggestions: [] }));
    expect(result).toMatchObject({ success: true, resumed: true, degraded: false, prompts: f.prompts,
      shots: f.prompts, stages: { pipelineGuard: { pass: true, errors: [] } }, confirmations: { preproduction: { approved: true } } });
    expect(f.requests.map(r => r.gate)).toEqual(["G7_FINAL"]);
    expect(f.requests[0]).toMatchObject({ runId: "RUN-synthetic", vendorType: "preproduction", structuredArtifact: f.prompts });
    expect(f.requests[0]!.contentMd).toContain("Watch the light change.");
    expect(f.requests[0]!.contentMd).not.toContain("原始待审文本");
    expect(f.events).toEqual(["pipeline.started", "pipeline.gate.requested", "pipeline.gate.resolved", "pipeline.finished"]);
    const native = join(f.directory, "native"), target = join(native, "g6-reviewed-1.json");
    expect(readdirSync(native).sort()).toEqual(["g6-reviewed-1.json", "g6-reviewed-1.json.sha256"]);
    expect(readFileSync(target, "utf8")).toBe(readFileSync(f.reviewed.path, "utf8"));
    expect(readFileSync(target + ".sha256", "utf8")).toBe(f.reviewed.sha256 + "\n");
  });

  it("archives a fresh refusal without a successful handoff or a second call", async () => {
    const f = finalFixture();
    const result = await f.run(async () => ({ approved: false, reason: "rejected", fatal: "system_auto_repair" }));
    expect(result).toMatchObject({ success: false, confirmations: { preproduction: { approved: false, reason: "rejected" } } });
    expect(result.shots).toBeUndefined();
    expect(f.events.at(-1)).toBe("pipeline.failed");
    expect(readFileSync(join(f.directory, "native/g6-reviewed-1.json"), "utf8")).toBe(JSON.stringify(f.prompts));
    await expect(f.run(async () => ({ approved: true }))).rejects.toThrow();
    expect(f.requests).toHaveLength(1);
  });

  it("retains native metadata and G6 repairs together, without recording another skill selection", async () => {
    const f = finalFixture();
    const plans = f.prompts.map(p => ({ shotId: p.shotId, matched: [], status: "not_applicable",
      directiveHash: requirementHash([]), contextHash: requirementHash("") }));
    f.prompts.forEach((p, i) => Object.assign(p, { _workloomSkillPlan: plans[i], _cinematicDirectives: [] }));
    f.rewrite();
    const raw = f.prompts.map((p, i) => ({ ...p, scene_id: "native-" + i, prompt: "before repair", fields: { scene: "old" } }));
    const ref = f.production({ success: true, degraded: false, shots: raw, stages: { skillPrematch: plans } });
    const result = await f.run(async () => ({ approved: true }));
    expect(result.stages?.directorSkills).toMatchObject({ status: "not_applicable", visualReview: "unverified",
      details: plans.map(p => ({ shotId: p.shotId, status: "not_applicable" })) });
    expect(result.shots).toMatchObject(f.prompts.map((p, i) => ({ ...p, scene_id: "native-" + i })));
    expect(readFileSync(join(f.directory, "native/production-1.json"), "utf8")).toBe(readFileSync(ref.path, "utf8"));
  });

  it.each(["plan", "duration", "degraded", "order"])("refuses stale native production %s before G7", async fault => {
    const f = finalFixture();
    const shots = structuredClone(f.prompts);
    if (fault === "duration") shots[0]!.duration++;
    if (fault === "order") shots.reverse();
    f.production({ success: true, degraded: fault === "degraded", shots,
      stages: fault === "plan" ? { skillPrematch: [{ shotId: "other" }] } : {} });
    await expect(f.run(async () => ({ approved: true }))).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(f.requests).toHaveLength(0);
  });

  it.each(["G3", "G6", "G7", "fields", "text", "order", "duration", "hash", "contract", "duplicate", "missing", "alias"])(
    "rejects changed %s before the first approval", async fault => {
      const f = finalFixture();
      if (fault === "G3") f.gates[2]!.approved = false;
      if (fault === "G6") f.g6.promptQuality.g6Eligible = false;
      if (fault === "G7") f.gates[5]!.approved = true;
      if (fault === "fields") f.prompts[0]!.fields.scene = "other";
      if (fault === "text") f.prompts[0]!.prompt = "unreviewed";
      if (fault === "order") f.prompts.reverse();
      if (fault === "duration") f.prompts[0]!.duration = 30;
      if (fault === "alias") Object.assign(f.prompts[0]!, { shot_id: "other" });
      f.rewrite();
      if (fault === "hash") writeFileSync(f.reviewed.path, "[]");
      if (fault === "contract") writeFileSync(f.contracts[0]!.path, "{}");
      if (fault === "duplicate") f.previousOutput.insightArtifacts.push(f.reviewed);
      if (fault === "missing") f.previousOutput.insightArtifacts.pop();
      await expect(f.run(async () => ({ approved: true }))).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
      expect(f.requests).toHaveLength(0);
    });

  it.each(["source", "contract", "copy", "callback"])("prevents a handoff on %s drift during review", async fault => {
    const f = finalFixture();
    await expect(f.run(async req => {
      if (fault === "source") writeFileSync(f.reviewed.path, "[]");
      if (fault === "contract") writeFileSync(f.contracts[0]!.path, "{}");
      if (fault === "copy") writeFileSync(join(f.directory, "native/g6-reviewed-1.json"), "[]");
      if (fault === "callback") (req.structuredArtifact as RequirementRecord[])[0]!.prompt = "changed";
      return { approved: true };
    })).rejects.toThrow("MARKETING_G3_RESUME_INVALID");
    expect(f.events.at(-1)).toBe("pipeline.failed");
    expect(f.requests.map(r => r.gate)).toEqual(["G7_FINAL"]);
  });
});
