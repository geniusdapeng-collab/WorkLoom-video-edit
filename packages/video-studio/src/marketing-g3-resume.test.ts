import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { installPrdAuthorityBridge, productionModelInput, withPrdAuthorityScope } from "./prd-authority-bridge.js";
import { installMarketingResumeArchive } from "./marketing-resume-archive.js";
import { prepareMarketingG3Resume, type MarketingResume } from "./marketing-g3-resume.js";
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

function prdRecovery(interrupted: boolean, retained = false) {
  const f = fixture("工作空间预约服务");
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
  expectedDraft?: RequirementRecord[]) {
  const resume = prepareMarketingG3Resume(input, f.authority);
  f.authority.marketingReviewSupplement = resume.supplement;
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
    async _confirmPRD(_markdown: string, prd: unknown) {
      calls.push("G4");
      return { approved: approve, suggestions: approve ? [] : ["再次退修"], prd,
        reason: approve ? "审核通过" : "场景制作规格不符合要求", reviewedAt: "2026-10-03T08:00:00Z", waitTimeMs: 2 };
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
        expect(prompt).toContain(input.note);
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
      const verdict = await system._confirmPRD(report, prd);
      if (input.resumeGate === "G6_PROMPT") {
        expect(verdict.approved).toBe(true);
        expect(productionModelInput("制作任务").prompt).toContain(input.note);
        expect(productionModelInput("制作任务").prompt).toContain(report);
        const script = await system.scriptEngine.process("任务", { _prd: prd });
        expect(script.adapted.scenes[0]!.name).toBe(calls.includes("script") ? "new" : "original");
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
    return { calls, result, report: report + resume.supplement };
  } finally { dispose(); }
}

async function promptRecovery(stage: "script" | "production" | "rejected") {
  const f = prdRecovery(true);
  const saved = await runPrd(f, f.input, true);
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

async function rejectedDraft(kind: "mixed" | "legacy" | "complete" = "mixed") {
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
function finalFixture(kind: "local" | "rejected" | "retained" = "rejected") {
  const f = fixture("合成展示服务", 0), root = dirname(f.file);
  const { dir, insightContinuation, review } = followup(f);
  const prior = kind === "retained" ? dir : root;
  const qualityDir = join(root, "prompt-quality"), native = join(prior, "native");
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
  const g6 = { ...review("G6_PROMPT", "原始待审文本", true, root), decisionId, promptContract,
    promptQuality: { mode: "enforce", status: "passed", decisionId, g6Eligible: true, renderEligible: false,
      evidence: { mode: "enforce", status: "passed", contracts, decisionPath: decision.path, sha256: { decision: decision.sha256 } } } };
  const gates = [f.gates[0]!, f.gates[1]!, review("G3_INSIGHT", "原始已审需求", true, root),
    review("G4_PRD", "原始已审计划", true, root), g6];
  if (kind !== "local") {
    const eligibility = write(join(prior, "render-eligibility.json"), { schemaVersion: "workloom.video-render-eligibility/v2",
      ...f.scope, g6DecisionId: decisionId, promptContracts: promptContract, eligible: false, current: false });
    gates.push({ ...review("G7_FINAL", "先前未通过的终审稿", false, prior), via: "deterministic",
      ...{ renderEligibility: { ...eligibility, eligible: false } } });
  }
  const directory = join(root, "g3-continuation", digest("newest"));
  mkdirSync(directory);
  const previousOutput = { success: false, degraded: false, insightArtifacts: [reviewed],
    productionEvidence: { ...f.input.previousOutput.productionEvidence, gates },
    ...(kind === "retained" ? { insightContinuation } : {}),
    ...(kind === "local" ? { insightInterruption: { gate: "G7_FINAL", dispatchOutcome: "not-dispatched" },
      failureMessage: "local preparation failed" } : { vendorConfirmations: { prompts: { approved: true },
        preproduction: { approved: false, reason: "old decision" } } }),
  };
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
    production(data: unknown) {
      const ref = write(join(native, "production-1.json"), data);
      writeFileSync(ref.path + ".sha256", ref.sha256 + "\n");
      previousOutput.insightArtifacts.push(ref);
      return ref;
    } };
}

describe("marketing G7 through VideoStudio without repeated G6 calls", () => {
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
