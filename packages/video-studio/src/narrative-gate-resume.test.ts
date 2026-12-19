import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareNarrativeGateResume } from "./narrative-gate-resume.js";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function save(previous: Record<string, unknown>, root: string, step: string, value: unknown) {
  const file = join(root, "native", step + "-1.json");
  const text = JSON.stringify(value);
  writeFileSync(file, text, { mode: 0o600 });
  writeFileSync(file + ".sha256", hash(text) + "\n", { mode: 0o600 });
  (previous.narrativeArtifacts as array).push({ path: file, sha256: hash(text), bytes: Buffer.byteLength(text) });
  return file;
}
type array = Array<Record<string, unknown>>;

function fixture(resumeGate: "G2_THEME" | "G3_INSIGHT" | "G4_PRD" | "G6_PROMPT") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "narrative-gate-resume-")));
  roots.push(root);
  const directory = join(root, "continuation");
  mkdirSync(join(root, "native"), { recursive: true });
  mkdirSync(directory, { mode: 0o700 });
  const gates: Record<string, unknown>[] = [];
  const gate = (key: string, approved: boolean) => ({ gate: key, approved, status: approved ? "passed" : "failed", degraded: false,
    via: "llm", evidence: [{ path: join(root, key + ".md"), sha256: "a".repeat(64), scope: "complete-text" }] });
  if (resumeGate === "G6_PROMPT") {
    for (const key of ["G2_THEME", "G3_INSIGHT", "G4_PRD"]) gates.push(gate(key, true));
  } else {
    gates.push(gate("G2_THEME", resumeGate !== "G2_THEME"));
    if (resumeGate === "G4_PRD") gates.push(gate("G3_INSIGHT", true));
    gates.push(gate(resumeGate, false));
  }
  const previous: Record<string, unknown> = { success: false, narrativeArtifacts: [],
    productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
      pipelineKind: "narrative", tenantId: "tenant", workspaceId: "ws", projectId: "P1", runId: "RUN-1", attempt: 1, gates } };
  const theme = { task: "做一部关于灯塔的短片", description: "海边的灯塔和守灯人", type: "story", duration_sec: 10 };
  if (resumeGate !== "G2_THEME") save(previous, root, "theme", { approved: true, theme, reviewedAt: "2026-01-01T00:00:00Z",
    reason: "ok", suggestions: [] });
  if (resumeGate === "G4_PRD" || resumeGate === "G6_PROMPT") {
    save(previous, root, "discovery", { sceneStructure: { opening: {}, scenes: [] }, audienceProfile: {} });
    save(previous, root, "requirements", { characters: [], keyPoints: [], _workloomRequirementContract: { hash: "b".repeat(64) } });
    save(previous, root, "G3", { approved: true, requirementList: { _workloomRequirementContract: { hash: "b".repeat(64) } } });
  }
  if (resumeGate === "G6_PROMPT") {
    save(previous, root, "prd", { scenePlan: { scenes: [] } });
    save(previous, root, "G4", { approved: true, prd: { scenePlan: { scenes: [] } } });
    previous.narrativeInterruption = { schemaVersion: "workloom.narrative-interruption/v1", gate: "G6_PROMPT",
      dispatchOutcome: "not-dispatched", errorName: "CinematicSkillError", errorCode: "PHASE3_FUSION_UNVERIFIED",
      errorMessage: "PHASE3_FUSION_UNVERIFIED: phase3 local", dispatchState: { pending: 0, unverified: 0, verified: 3,
        receiptsSha256: "c".repeat(64) } };
  }
  return { root, directory, previous, theme };
}

function system() {
  const calls = { generate: 0, discover: 0, convert: 0, confirmRequirements: 0, prd: 0, discoverInput: undefined as unknown[] | undefined };
  const value = {
    calls,
    creativeThemeGenerator: {
      generate(input: string) { calls.generate++; return { tasks: [{ theme: "new", description: "fresh " + input }] }; },
      generateConfirmationSummary(value: unknown) { return "summary:" + JSON.stringify(value); },
      _confirmCreativeTheme: undefined,
    },
    async _confirmCreativeTheme(_actual?: unknown) { return { approved: true, waitTimeMs: 0 }; },
    requirementDiscoveryEngine: { discover(input: unknown) { calls.discover++; calls.discoverInput = [input]; return { fresh: true }; } },
    _convertDiscoveryToRequirementList(_discovery?: unknown, _upstream?: unknown) { calls.convert++; return { fresh: true }; },
    _confirmRequirementList(_markdown?: unknown, _list?: unknown) { calls.confirmRequirements++; return { approved: true, waitTimeMs: 0 }; },
    prdGenerator: { generate(input: unknown) { calls.prd++; return { prd: { input } }; } },
    async _confirmPRD(_markdown?: unknown, _prd?: unknown) { return { approved: true, waitTimeMs: 0 }; },
  };
  return value;
}

describe("narrative gate resume precondition snapshots", () => {
  it("restores an approved G2 theme and only runs the rejected G3 generator", async () => {
    const f = fixture("G3_INSIGHT"), s = system();
    const resume = prepareNarrativeGateResume({ previousOutput: f.previous, resumeGate: "G3_INSIGHT", note: "场景重复", directory: f.directory });
    expect(resume.passedGates).toEqual(["G2_THEME"]);
    resume.bind(s);
    const generated = await s.creativeThemeGenerator.generate("ignored");
    expect(generated).toMatchObject({ tasks: [f.theme] });
    expect(s.calls.generate).toBe(0);
    const confirmation = await s._confirmCreativeTheme(generated);
    expect(confirmation).toMatchObject({ approved: true, theme: f.theme, waitTimeMs: 0 });
    const discovery = s.requirementDiscoveryEngine.discover({ description: "原始主题", special_notes: "" });
    expect(s.calls.discover).toBe(1);
    const input = s.calls.discoverInput![0] as Record<string, unknown>;
    expect(String(input.description)).toContain("场景重复");
    expect(String(input.special_notes)).toContain("场景重复");
    expect(discovery).toEqual({ fresh: true });
    expect(s.calls.convert).toBe(0);
  });

  it("restores G2 and G3 for a rejected G4 without calling their generators or confirmation handlers", async () => {
    const f = fixture("G4_PRD"), s = system();
    const resume = prepareNarrativeGateResume({ previousOutput: f.previous, resumeGate: "G4_PRD", note: "时长冲突", directory: f.directory });
    resume.applyMetadata({ brief: {} });
    resume.bind(s);
    const theme = await s.creativeThemeGenerator.generate("ignored");
    await s._confirmCreativeTheme(theme);
    expect(await s.requirementDiscoveryEngine.discover({})).toMatchObject({ sceneStructure: { scenes: [] } });
    const converted = await s._convertDiscoveryToRequirementList({}, {});
    expect(converted).toMatchObject({ _workloomRequirementContract: { hash: "b".repeat(64) } });
    const g3 = await s._confirmRequirementList("report", converted);
    expect(g3).toMatchObject({ approved: true });
    expect(s.calls.discover).toBe(0);
    expect(s.calls.convert).toBe(0);
    expect(s.calls.confirmRequirements).toBe(0);
    const prd = await s.prdGenerator.generate({ sceneStructure: {} });
    expect(s.calls.prd).toBe(1);
    expect(JSON.stringify(prd)).toContain("时长冲突");
  });

  it("restores approved G2–G4 and G4 approval after a phase3 interruption, leaving G6/G7 to review", async () => {
    const f = fixture("G6_PROMPT"), s = system();
    const resume = prepareNarrativeGateResume({ previousOutput: f.previous, resumeGate: "G6_PROMPT",
      note: "phase3 local failure; continue", directory: f.directory });
    expect(resume.passedGates).toEqual(["G2_THEME", "G3_INSIGHT", "G4_PRD"]);
    resume.applyMetadata({ brief: {} });
    resume.bind(s);
    const theme = await s.creativeThemeGenerator.generate("ignored");
    await s._confirmCreativeTheme(theme);
    expect(await s.requirementDiscoveryEngine.discover({})).toMatchObject({ sceneStructure: { scenes: [] } });
    const converted = await s._convertDiscoveryToRequirementList({}, {});
    await s._confirmRequirementList("report", converted);
    const prd = await s.prdGenerator.generate({});
    expect(prd).toMatchObject({ scenePlan: { scenes: [] } });
    expect(s.calls.prd).toBe(0);
    const approved = await s._confirmPRD("markdown", prd);
    expect(approved).toMatchObject({ approved: true, prd });
  });

  it("rejects a changed snapshot and an unbound earlier gate", async () => {
    const f = fixture("G3_INSIGHT");
    const resume = prepareNarrativeGateResume({ previousOutput: f.previous, resumeGate: "G3_INSIGHT", note: "场景重复", directory: f.directory });
    resume.verify();
    const artifact = (f.previous.narrativeArtifacts as array)[0]!;
    writeFileSync(artifact.path as string, JSON.stringify({ approved: true, theme: { description: "changed" } }));
    expect(() => resume.verify()).toThrow("NARRATIVE_GATE_RESUME_INVALID");
    const bad = structuredClone(f.previous);
    (bad.productionEvidence as Record<string, unknown>).gates = (bad.productionEvidence as Record<string, unknown>).gates as unknown;
    const gates = (bad.productionEvidence as Record<string, unknown>).gates as array;
    gates[0]!.approved = false;
    expect(() => prepareNarrativeGateResume({ previousOutput: bad, resumeGate: "G3_INSIGHT", note: "n", directory: f.directory }))
      .toThrow("NARRATIVE_GATE_RESUME_INVALID");
  });
});
