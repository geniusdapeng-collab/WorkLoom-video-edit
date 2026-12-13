import { afterEach, describe, expect, it } from "vitest";
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePromptShot, promptContractManifestHash, promptFieldPolicy, sha256Json, sha256Text, SHOT_FIELD_SCHEMA_V2 } from "@hyperreality/video-studio";
import { evaluateVideoSystemAutoApproval } from "@hyperreality/video-pipeline";
import { createPreproductionResumeSnapshot } from "./archive-resume.js";
import { readNarrativeDraftSource } from "./narrative-draft-source.js";
import type { AppPool } from "./gen/db.js";

type Row = Record<string, unknown>;
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "narrative-history-")));
  roots.push(workDir);
  const scope = { tenantId: "org-a", workspaceId: "ws-a" }, projectId = "VID-9", runId = "RUN-3", attempt = 3;
  const projectCreatedAt = "2026-01-02T00:00:00.000Z", stem = "stages/preproduction/attempt-3";
  const archive = join(workDir, "archive", scope.workspaceId, projectId);
  const relative = "gates/" + projectId + "/attempt-3";
  const root = join(workDir, "workspaces", scope.workspaceId, relative);
  const directory = join(root, "prompt-quality");
  mkdirSync(join(archive, "stages/preproduction"), { recursive: true });
  mkdirSync(directory, { recursive: true });
  const scenePolicy = { id: null, version: null, sourceSha256: null, evidence: [], reason: "无专用片型" };
  const productionRequirements = { frameRate: 24, resolution: "480p", nativeAudio: true, speechPolicy: "none",
    subtitleMode: "none", titleCard: false, openWithCover: false, coverIntroSeconds: 0, durationToleranceFrames: 1 };
  const brief = { videoModelId: "happywan", duration: 4, character: "none", audio: true, aspectRatio: "16:9",
    title: "风车", audience: "大众", description: "只有一个风车", requirements: "无台词", platform: "douyin", productionRequirements };
  const request = { intent: "风中转动", rawIntent: "一架风车", isMarketing: false,
    metadata: { brief, pipelineRoute: { kind: "narrative" }, customerOriginalIntent: "初次输入" } };
  const selection = { schemaVersion: "workloom.video-character-selection/v1", mode: "none",
    reason: "无人", characters: [], registryPath: null, registrySha256: null };
  const resolvedMetadata = { ...request.metadata, customerOriginalIntent: request.rawIntent, platform: "douyin",
    platformSelection: { id: "douyin" }, scenePolicySelection: scenePolicy, hasPerson: false,
    noCharacters: true, characters: [], builtinCharacterSelection: selection };
  const identity = { ...scope, projectId, runId }, source = { ...identity, attempt, kind: "system-preproduction",
    issuer: "workloom.studio-worker", resultPath: "result.shots" };
  const inputFile = { stageId: "preproduction", attempt, input: {
    intent: request.intent + "\n[平台]", pipelineKind: "narrative", scenePolicy, isMarketing: false,
    resumeSnapshot: createPreproductionResumeSnapshot({ scope: identity, projectCreatedAt, request }),
  } };
  const fieldNames = promptFieldPolicy(SHOT_FIELD_SCHEMA_V2, false).fields;
  const fields: Row = { ...Object.fromEntries(fieldNames.map(f => [f.key, "青色风车转动"])),
    character: "无人物出场，只有一架风车", portraits: "NONE", dialogue: "无台词。",
    constraint: "16:9画幅，480p分辨率，24fps，MP4格式", costume: "无角色出场，本字段不适用", makeup: "无角色出场，不适用" };
  const basic = { shotId: "S1-opening", duration: 4, sceneType: "opening" };
  const compiled = compilePromptShot({ ...basic, fields }, {
    titleCard: false, createdAt: projectCreatedAt, delivery: {
      aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true,
    },
    model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", cameraFixedSupported: false,
      version: "test", modes: ["t2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"],
      resolutions: ["480p"], maxReferenceImages: 0, maxPromptChars: 25000 },
    requiredClauses: [
      "声音须遵守本镜台词和音频字段；禁止镜头外 BGM 与配乐。",
      "人物与场景必须服从镜头卡；不得用参考图背景、光线或色调替换本镜场景。",
    ],
  });
  expect(compiled.hardErrors).toEqual([]);
  const { prompt, contract } = compiled;
  const { shotId, fieldCount, fieldSchema, fieldsSha256, promptSha256, requestSha256 } = contract;
  const summaries = [{ shotId, fieldCount, fieldSchema, fieldsSha256, promptSha256, requestSha256 }];
  const schemaVersion = "workloom.video-prompt-quality/v2", quality = {
    schemaVersion, mode: "enforce", status: "passed", decisionId: "PQ-1", g6Eligible: true, renderEligible: false,
  };
  const pack = { stageId: "preproduction", attempt, pipelineKind: "narrative", scenePolicy, generatedAt: projectCreatedAt,
    shotCount: 1, totalPromptChars: prompt.length, promptContract: { schemaVersion, contracts: summaries, fieldSchema, fieldCount },
    promptQuality: quality, dossier: null, shots: [{ shotId, sceneType: basic.sceneType, sceneId: null,
      durationSec: 4, prompt, fields, promptCharCount: prompt.length, degraded: false, fieldKeys: Object.keys(fields),
      promptFieldNames: fieldNames.map(f => f.label) }] };
  const timing = { start: 0, duration: 4, end: 4 }, characters = ["CH-1"];
  const negative = { character: fields.character, portraits: "无角色出场，不适用", dialogue: fields.dialogue };
  const native = { ...basic, ...negative, characters, timing, degraded: false, fields: { ...fields, ...negative },
    characterRef: "风车: PENDING_GENERATION", characterDescs: "风车: human, 青色", dialogueText: "", dialogueBlocks: [] };
  const card = { ...basic, timing, fields, prompt, character: fields.character, degraded: false, character_ref: "",
    character_cards: [], characterCards: [], characters, portraits: [negative.portraits],
    dialogue: [{ speaker: "", text: fields.dialogue }] };
  const prd = { characterSystem: { characters: [] }, _workloomNarrativeContractNormalization: { castMode: "none" } };
  const stages = { prdGeneration: { data: prd }, sceneNumberMap: [{ ...basic, timing, characters, keyDialogue: null }],
    productionEngine: { shots: [{ ...basic, ...negative }], prompts: [native] },
    portraitStudio: { status: "completed", products: 0, characters: 1, completedPortraits: 0, totalPortraits: 8, pendingPortraits: 8, errors: [] },
    portraitResolver: { studioCount: 0, uploadedCount: 0, textCount: 1, bindings: [{ character: "风车", mode: "text",
      source: "文字定妆：青色", description: { core_features: ["青色"] } }] } };
  const requirementList = { characters: [], _workloomRequirementContract: { cast: { mode: "none", characters: [], selection } } };
  const list = { schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId, title: "风车",
    draft: true, aspect: "16:9", resolution: "480p", durationSeconds: 4, metadata: { ...resolvedMetadata, source },
    scenePolicySelection: scenePolicy, characters: [], source, shots: [card],
    preproduction: { stages, confirmations: { requirementList: { requirementList }, prd: { prd } } } };
  function write(path: string, value: unknown) {
    const body = typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(path, body);
    return { path, scope: "complete-text", sha256: sha256Text(body) };
  }
  const gates: Row[] = [];
  const reports: Row = {};
  for (const [gate, action] of Object.entries({ G2_THEME: "theme.confirm", G3_INSIGHT: "insight.confirm",
    G4_PRD: "prd.confirm", G6_PROMPT: "prompt.confirm", G7_FINAL: "preproduction.finalize" })) {
    const file = gate + ".md", body = "  # 原件 " + gate + "\n第二行。  \n";
    const fileRef = write(join(root, file), body), sha = fileRef.sha256;
    const passed = { status: "passed" as const, detail: "test", evidenceRef: file };
    const autoApproval = evaluateVideoSystemAutoApproval(true, { gateKey: gate, action, artifactSha256: sha, factHash: sha,
      expectedFactHash: sha, deterministicChecks: [{ ...passed, category: "deterministic", id: "fixture" }],
      budget: passed, qualification: passed, permission: passed, fence: passed,
      evidenceRefs: [{ id: "gate:" + gate, kind: "file", ref: relative + "/" + file, sha256: sha }] }).receipt;
    const common = { gate, autoApproval, approved: true, status: "passed", hardFailures: [], rerun: false, degraded: false };
    if (gate === "G6_PROMPT") {
      gates.push({ gate: "G5_PORTRAIT", approved: true, status: "not_applicable", via: "deterministic", degraded: false,
        model: null, evidence: [], basis: "no-characters-or-products" });
      const c = write(join(directory, "prompt-contract-" + shotId + ".json"), contract);
      const checks = ["SQ1_SUBJECT_ACTION", "SQ2_SCENE_PROPS", "SQ3_CAMERA_FEASIBLE", "SQ4_LIGHT_COLOR", "SQ5_PURPOSE"]
        .map(id => ({ id, pass: true }));
      const s = write(join(directory, "semantic-quality-report.json"), { schemaVersion, repairAttempt: null,
        reports: [{ shotId, checks, valid: true, errors: [] }], findings: [] });
      const d = write(join(directory, "prompt-quality-decision.json"), { id: quality.decisionId, runId, gateId: gate,
        status: "passed", findings: [], authority: "llm_review", artifactManifestHash: promptContractManifestHash([contract]) });
      gates.push({ ...common, via: "llm", model: "mock", decisionId: quality.decisionId, promptContract: summaries,
        evidence: [c, s, d], promptQuality: { ...quality, evidence: { schemaVersion, status: "passed", mode: "enforce",
          contracts: [{ shotId, path: c.path, sha256: c.sha256, contract }],
          semanticReportPath: s.path, decisionPath: d.path, sha256: {
            contracts: sha256Json([{ shotId, sha256: c.sha256 }]), semanticReport: s.sha256, decision: d.sha256,
          } } } });
    } else if (gate === "G7_FINAL") {
      const approved = { schemaVersion: "workloom.video-render-eligibility/v2", eligible: true, reasons: [] };
      const ref = write(join(root, "render-eligibility.json"), { ...approved, runId, attempt, projectId,
        g6DecisionId: quality.decisionId, promptContracts: summaries, current: true });
      gates.push({ ...common, via: "deterministic", model: null, promptContract: summaries, evidence: [ref],
        renderEligibility: { ...approved, path: ref.path, sha256: ref.sha256 } });
    } else {
      reports[gate] = body;
      gates.push({ ...common, via: "llm", model: "mock", evidence: [fileRef], dispatchEvidence: { receiptUnverified: false },
        receipts: [{ finishReason: "stop", requestHash: sha, responseHash: sha }] });
    }
  }
  const output = { success: true, degraded: false, productionEvidence: {
    ...identity, attempt, pipelineKind: "narrative", gates, issuer: "workloom.studio-worker", schemaVersion: "workloom.preproduction-authority/v1",
  }, promptShotCount: 1, stages: Object.keys(stages), cliShotlistRef: stem + ".shotlist.json",
  cliShotlistSha256: "", promptsRef: stem + ".prompts.json", promptsSha256: "" };
  const ledger = { id: "SR-3", run_id: runId, input_ref: stem + ".input.json", output_ref: stem + ".output.json",
    output_sha256: "", project_created_at: new Date(projectCreatedAt) };
  const records = [ledger], sql: { q: string; args?: unknown[] }[] = [];
  let releases = 0;
  const app = { async connect() {
    return { async query(q: string, args?: unknown[]) {
      sql.push({ q, args });
      return { rows: q.includes("FROM production_stage_runs") ? records : [] };
    }, release() { releases++; } };
  } } as unknown as AppPool;
  const input = { app, scope, workDir, projectId, projectCreatedAt, currentAttempt: 7, sourceAttempt: attempt,
    sourceOutputSha256: "", resumeRequest: structuredClone(request), resolvedMetadata: structuredClone(resolvedMetadata) };
  function save() {
    write(join(archive, ledger.input_ref), inputFile);
    output.cliShotlistSha256 = write(join(archive, stem + ".shotlist.json"), list).sha256;
    output.promptsSha256 = write(join(archive, stem + ".prompts.json"), pack).sha256;
    input.sourceOutputSha256 = ledger.output_sha256 = write(join(archive, ledger.output_ref), output).sha256;
  }
  save();
  return { input, save, sql, released: () => releases, archive, ledger, records, inputFile, list, pack, output, gates,
    root, directory, stages, card, native, reports, fields, productionRequirements, scenePolicy, selection, request, contract };
}
type Fixture = ReturnType<typeof fixture>;

describe("unapproved creative input from explicitly selected local narrative history", () => {
  it("uses the scoped lease claim, returns only original text and a five-key shot, and never grants approval", async () => {
    const f = fixture();
    const result = await readNarrativeDraftSource(f.input);
    expect(result).toEqual({ runId: "RUN-3", sourceStageRunId: "SR-3", reports: f.reports, stages: f.stages,
      shots: [{ shotId: "S1-opening", sceneType: "opening", duration: 4, fields: f.fields, prompt: f.card.prompt }] });
    const stmt = f.sql.find(s => s.q.includes("FROM production_stage_runs"))!;
    expect(stmt.args).toEqual(["org-a", "ws-a", "VID-9", 3, 7, f.input.sourceOutputSha256]);
    expect(stmt.q).toContain("c.status='running'");
    expect(stmt.q).toContain("NOT EXISTS (SELECT 1 FROM render_jobs");
    expect(stmt.q).toContain("NOT EXISTS (SELECT 1 FROM production_qualifications");
    expect(stmt.q).toContain("q.status <> 'failed'");
    expect(f.sql.map(x => x.q.split(" ")[0])).toEqual(["BEGIN", "SELECT", "SELECT", "SELECT", "COMMIT"]);
    expect(f.released()).toBe(1);
  });
  it("allows a genuine empty shot with no pending text-only prop", async () => {
    const f = fixture();
    f.card.characters.length = 0;
    f.native.characterRef = "NONE";
    f.native.characterDescs = "";
    Object.assign(f.stages.portraitStudio, { characters: 0, totalPortraits: 0, pendingPortraits: 0 });
    Object.assign(f.stages.portraitResolver, { bindings: [], textCount: 0 });
    f.save();
    expect((await readNarrativeDraftSource(f.input)).shots).toHaveLength(1);
  });
  it("isolates simultaneous readers and freezes caller values before awaiting SQL", async () => {
    const f = fixture();
    const good = readNarrativeDraftSource(f.input);
    f.input.resumeRequest.intent = "different";
    await expect(readNarrativeDraftSource(f.input)).rejects.toThrow("REQUEST");
    await expect(good).resolves.toHaveProperty("sourceStageRunId", "SR-3");
    expect(f.released()).toBe(2);
  });
  it("keeps underlying errors and filesystem paths private", async () => {
    const f = fixture();
    const app = { connect: async () => { throw new Error("private"); } } as unknown as AppPool;
    await expect(readNarrativeDraftSource({ ...f.input, app })).rejects.toThrow(/^NARRATIVE_DRAFT_SOURCE_UNVERIFIED$/);
  });
  const mismatches: Record<string, (f: Fixture) => void> = {
    "nonexistent row": f => f.records.pop(),
    "multiple rows": f => f.records.push(f.ledger),
    "different run": f => f.ledger.run_id = "RUN-4",
    "recreated project": f => f.ledger.project_created_at = new Date(0),
    "wrong output path": f => f.ledger.output_ref = "stages/preproduction/attempt-4.output.json",
    "ledger mismatch": f => f.ledger.output_sha256 = "f".repeat(64),
    "invalid hash": f => f.input.sourceOutputSha256 = "invalid",
    "nonpositive attempt": f => f.input.sourceAttempt = 0,
    "fractional attempt": f => f.input.sourceAttempt = 2.5,
    "current attempt as source": f => f.input.currentAttempt = 3,
    "future source": f => f.input.sourceAttempt = 8,
    "escaped workspace": f => f.input.scope.workspaceId = "../ws-a",
    "traversal project": f => f.input.projectId = "..",
    "wrong tenant": f => f.input.scope.tenantId = "org-b",
    "current metadata differs": f => f.input.resolvedMetadata.brief.duration = 8,
    "raw intent differs": f => f.input.resumeRequest.rawIntent = "changed",
    "altered output bytes": f => appendFileSync(join(f.archive, f.ledger.output_ref), " "),
    "altered shotlist bytes": f => appendFileSync(join(f.archive, f.output.cliShotlistRef), " "),
    "altered pack bytes": f => appendFileSync(join(f.archive, f.output.promptsRef), " "),
    "altered report": f => appendFileSync(join(f.root, "G4_PRD.md"), " "),
    "missing G6": f => rmSync(join(f.root, "G6_PROMPT.md")),
    "altered contract": f => appendFileSync(join(f.directory, "prompt-contract-S1-opening.json"), "\n"),
    "altered semantic": f => appendFileSync(join(f.directory, "semantic-quality-report.json"), "\n"),
    "altered render evidence": f => appendFileSync(join(f.root, "render-eligibility.json"), "\n"),
    "hard link": f => linkSync(join(f.root, "G2_THEME.md"), join(f.root, "other")),
    "symlink leaf": f => {
      const file = join(f.root, "G2_THEME.md");
      renameSync(file, file + ".old");
      symlinkSync(file + ".old", file);
    },
    "symlink directory": f => {
      renameSync(f.directory, f.directory + ".old");
      symlinkSync(f.directory + ".old", f.directory);
    },
    "oversize": f => writeFileSync(join(f.archive, f.ledger.input_ref), Buffer.alloc(8_000_001)),
    "malformed utf8": f => writeFileSync(join(f.archive, f.ledger.input_ref), Buffer.from([0xff])),
  };
  for (const [label, mutate] of Object.entries(mismatches)) it("rejects " + label, async () => {
    const f = fixture();
    mutate(f);
    await expect(readNarrativeDraftSource(f.input)).rejects.toThrow(/^NARRATIVE_DRAFT_SOURCE_/);
  });

  // Rehash the changed receipts as a fresh fixture. These tests cannot pass
  // simply because a changed file no longer matches its old digest.
  const contradictions: Record<string, (f: Fixture) => void> = {
    "foreign source": f => f.list.source.projectId = "another",
    "approval receipt mismatch": f => (f.gates[0]!.autoApproval as Row).evidenceDigest = "0".repeat(64),
    "invalid input snapshot": f => f.inputFile.input.resumeSnapshot.sha256 = "0".repeat(64),
    "other intent": f => f.inputFile.input.intent = "conflict",
    "marketing": f => f.inputFile.input.isMarketing = true,
    "unsuccessful output": f => f.output.success = false,
    "degraded result": f => f.output.degraded = true,
    "gates outside project": f => (f.gates[0]!.evidence as Row[])[0]!.path = "/other/G2_THEME.md",
    "duplicate gate": f => f.gates[1] = f.gates[0]!,
    "missing gate": f => f.gates.pop(),
    "degraded review": f => f.gates[2]!.degraded = true,
    "incomplete model receipt": f => (f.gates[0]!.receipts as Row[])[0]!.finishReason = "length",
    "approved cast": f => f.gates[3]!.status = "passed",
    "different G7 manifest": f => f.gates[5]!.promptContract = [],
    "wrong G6 path": f => (f.gates[4]!.evidence as Row[])[0]!.path = "/other/contract.json",
    "wrong G7": f => (f.gates[5]!.renderEligibility as Row).eligible = false,
    "wrong G6 summary": f => f.pack.promptQuality.g6Eligible = false,
    "missing fields": f => delete f.fields.scene,
    "extra field": f => f.fields.other = "bad",
    "different authored value": f => f.fields.lighting = "changed",
    "noncontiguous timing": f => f.card.timing.start = 1,
    "real actor": f => f.fields.character = "无人物出场，男子走入",
    "real portrait": f => f.fields.portraits = "portrait",
    "real reference": f => f.card.character_ref = "actual",
    "nested asset": f => Object.assign(f.card, { old: { reference_image_urls: ["opaque"] } }),
    "embedded url": f => f.fields.camera_movement = "https://example.invalid/image",
    "uploaded image": f => f.stages.portraitResolver.uploadedCount = 1,
    "product": f => f.stages.portraitStudio.products = 1,
    "prop binding mode": f => f.stages.portraitResolver.bindings[0]!.mode = "image",
    "wrong prop id": f => f.card.characters[0] = "CH-2",
    "wrong pending link": f => f.native.characterRef = "another: PENDING_GENERATION",
    "spoken line": f => f.fields.dialogue = "无台词，旁白说话",
    "word card": f => Object.assign(f.card, { title_overlay: "文字" }),
    "voice alias": f => Object.assign(f.native, { voice_over: "有台词" }),
    "cast alias": f => Object.assign(f.card, { characterRef: "other" }),
    "person alias": f => Object.assign(f.native, { hasPerson: true }),
    "portrait alias": f => Object.assign(f.card, { nested: { portrait: "opaque" } }),
    "cast override": f => Object.assign(f.list.metadata, { hasPerson: true }),
    "scene policy": f => Object.assign(f.scenePolicy, { id: "special" }),
    "alternate promoted source": f => Object.assign(f.output, { approvedSourceAdoption: {} }),
  };
  for (const [label, mutate] of Object.entries(contradictions)) it("declines rehashed " + label, async () => {
    const f = fixture();
    mutate(f);
    f.save();
    await expect(readNarrativeDraftSource(f.input)).rejects.toThrow(/^NARRATIVE_DRAFT_SOURCE_/);
  });
});
