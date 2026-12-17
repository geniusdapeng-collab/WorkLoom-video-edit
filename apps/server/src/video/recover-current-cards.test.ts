import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compilePromptShot } from "@hyperreality/video-studio";
import { rejectedG6Fixture } from "./g6-resume.test-support.js";
import { resolvePromptAssets } from "./prompt-quality-gate.js";
import { saveG6Checkpoint, readG6Checkpoint } from "./g6-checkpoint.js";
import { recoverCurrentCards } from "./recover-current-cards.js";

const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "recover-cards-"))); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

const fixture = () => rejectedG6Fixture(root);

// Each case copies and verifies the ten catalog JPEGs in an isolated project.
describe("same-attempt transcript recovery", { timeout: 30_000 }, () => {
  it("preserves the over-3000 original, ordered pictures and original bytes without approving or calling a provider", async () => {
    const f = await fixture(), args = f.args();
    const originals = f.entries.map(e => readFileSync(e.path));
    const result = recoverCurrentCards(args);
    expect(result.originalShots).toEqual(f.drafts);
    expect(result.shots).toHaveLength(3);
    expect(result.shots[1]?.prompt).not.toBe(result.originalShots[1]?.prompt);
    expect(result).not.toHaveProperty("approved");
    expect(result.changes).toEqual([]);
    expect(result.sourceContractBytes).toEqual(originals);
    expect(result.shots[1]?.prompt!.length).toBeGreaterThan(3000);
    expect(result.shots[0]?.portraits).toBe("NONE");
    expect(result.shots[0]?.portraitBindings).toBeUndefined();
    for (const [i, shot] of result.shots.entries()) {
      const entry = f.entries[i]!;
      expect(shot.prompt).toBe(entry.contract.prompt);
      expect(compilePromptShot(shot, result.compileOptions[i]!).contract).toEqual(entry.contract);
      const assets = resolvePromptAssets({ source: shot, workDir: args.workDir,
        charactersDir: join(args.workDir, "characters", args.projectId), archiveCopies: result.copies });
      expect(assets).toEqual(result.compileOptions[i]!.assets);
      expect(assets).toHaveLength(i ? 10 : 0);
    }
    expect(recoverCurrentCards(args).shots).toEqual(result.shots);
    expect(f.entries.map(e => readFileSync(e.path))).toEqual(originals);
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });
  it("recovers an environment-only shot, ten portraits plus the environment, and a portrait-only shot without new dispatch", async () => {
    const f = await rejectedG6Fixture(root, true);
    const args = f.args(), pin = f.pin!;
    expect(() => recoverCurrentCards(args)).toThrow("SCENE_ARCHIVE_CHANGED");
    vi.stubEnv("HR_SCENE_ARCHIVE_MANIFEST", pin.path);
    vi.stubEnv("HR_SCENE_ARCHIVE_SHA256", pin.sha256);
    const recovered = recoverCurrentCards(args);
    expect(recovered.compileOptions.map(c => c.assets?.length)).toEqual([1, 11, 10]);
    for (const [i, shot] of recovered.shots.entries()) {
      expect(compilePromptShot(shot, recovered.compileOptions[i]!).contract).toEqual(f.entries[i]!.contract);
      expect(Boolean(shot.fields?.sceneReferences)).toBe(i < 2);
    }
    writeFileSync(join(pin.path, "..", "rights.json"), "{}");
    expect(() => recoverCurrentCards(args)).toThrow("SCENE_RIGHTS_INVALID");
    expect(f.options.fetchImpl).not.toHaveBeenCalled();
  });
  it("rejects wrong identity or byte pins and missing service authorization", async () => {
    const f = await fixture(), args = f.args();
    for (const patch of [{ runId: "different" }, { attempt: 1 }, { tenantId: "another" }, { projectId: "../P1" },
      { inputSha256: "0".repeat(64) }, { outputSha256: "" }]) {
      expect(() => recoverCurrentCards({ ...args, ...patch })).toThrow();
    }
    vi.stubEnv("HR_REAL_PORTRAIT_TASK_ID", "not-authorized");
    expect(() => recoverCurrentCards(args)).toThrow("REAL_PORTRAIT_UNVERIFIED");
  });
  it("never follows a continuation pointer or reuses a stale quality file in a newer review", async () => {
    const f = await fixture(), source = { stageRunId: "SR-1", decisionId: f.g6.decisionId,
      outputSha256: f.args().outputSha256, continued: true };
    const dir = dirname(f.g6.promptCheckpoint.path);
    const review = join(dir, "g6-continuation", "reviews", source.outputSha256);
    mkdirSync(review, { recursive: true });
    copyFileSync(join(dir, "G6_PROMPT.md"), join(review, "G6_PROMPT.md"));
    Object.assign(f.g6, { supersedesDecisionId: source.decisionId });
    Object.assign(f.output, { promptContinuation: { stageRunId: source.stageRunId, runId: f.args().runId,
      attempt: f.args().attempt, sourceOutputSha256: source.outputSha256, sourceDecisionId: source.decisionId } });
    expect(() => recoverCurrentCards(f.args())).toThrow("LINEAGE");
    expect(() => recoverCurrentCards({ ...f.args(), source: { ...source, stageRunId: "SR-2" } })).toThrow("LINEAGE");
    expect(() => recoverCurrentCards({ ...f.args(), source })).toThrow("PROOF_PATH");
  });
  it("blocks stale order, duration, cast, summary or changed embedded contract even with fresh outer digests", async () => {
    const f = await fixture();
    f.scenes[1]!.contractActions[0]!.actorId = "$scene";
    expect(() => recoverCurrentCards(f.args())).toThrow("PLACEMENT");
    f.scenes[1]!.contractActions[0]!.actorId = f.copies.character.id;
    f.g6.promptQuality.evidence.contracts.reverse();
    expect(() => recoverCurrentCards(f.args())).toThrow("CONTRACT_SET");
    f.g6.promptQuality.evidence.contracts.reverse();
    f.g6.promptContract[0]!.fieldsSha256 = "0".repeat(64);
    expect(() => recoverCurrentCards(f.args())).toThrow("G6_SUMMARY");
    f.entries[0]!.contract.prompt = "改写";
    expect(() => recoverCurrentCards(f.args())).toThrow("CURRENT_CARDS_CONTRACT");
  });
  it("refuses a missing copy, semantic evidence drift or altered contract file", async () => {
    const f = await fixture();
    const restore = readFileSync(f.semantic.path);
    writeFileSync(f.semantic.path, "modified");
    expect(() => recoverCurrentCards(f.args())).toThrow("ARTIFACT_SHA256");
    writeFileSync(f.semantic.path, restore);
    const file = f.entries[0]!.path, body = readFileSync(file);
    writeFileSync(file, Buffer.concat([body, Buffer.from(" ")]));
    expect(() => recoverCurrentCards(f.args())).toThrow("ARTIFACT_SHA256");
    writeFileSync(file, body);
    rmSync(f.copies.outputs[9]!.path);
    expect(() => recoverCurrentCards(f.args())).toThrow();
  });
  it("publishes one complete file, refuses a second snapshot and rejects altered inputs or redirected receipts", async () => {
    const f = await fixture(), args = f.args(), checkpoint = f.g6.promptCheckpoint;
    expect(saveG6Checkpoint({ ...args, shots: f.drafts })).toEqual(checkpoint);
    f.drafts[0]!.duration++;
    expect(() => saveG6Checkpoint({ ...args, shots: f.drafts })).toThrow("CONFLICT");
    expect(readG6Checkpoint({ ...args, checkpoint }).shots[0]!.duration).toBe(4);
    expect(() => readG6Checkpoint({ ...args, checkpoint: { ...checkpoint, path: f.stage.path } })).toThrow("BINDING");
    expect(() => readG6Checkpoint({ ...args, checkpoint: { ...checkpoint, inputSha256: "a".repeat(64) } })).toThrow("BINDING");
    writeFileSync(f.stage.path, Buffer.concat([readFileSync(f.stage.path), Buffer.from("\n")]));
    expect(() => recoverCurrentCards(args)).toThrow("BINDING");
  });
  it("allows a repair draft without granting approval and stops on unknown receipts", async () => {
    const f = await fixture();
    f.g6.status = "failed";
    f.g6.autoApproval.outcome = "repair";
    expect(recoverCurrentCards(f.args()).shots).toHaveLength(3);
    f.g6.approved = true;
    expect(() => recoverCurrentCards(f.args())).toThrow("GATE_STATUS");
    f.g6.approved = false;
    const report = JSON.parse(readFileSync(f.semantic.path, "utf8"));
    report.shotOutcomes[0].status = "unknown_receipt";
    const text = JSON.stringify(report);
    writeFileSync(f.semantic.path, text);
    f.g6.promptQuality.evidence.sha256.semanticReport = hash(text);
    f.g6.evidence.find(e => e.path === f.semantic.path)!.sha256 = hash(text);
    expect(() => recoverCurrentCards(f.args())).toThrow("RECONCILE_REQUIRED");
  });
  it("rejects a changed or missing checkpoint without falling back to another attempt", async () => {
    const f = await fixture(), args = f.args(), file = f.g6.promptCheckpoint.path;
    expect(() => saveG6Checkpoint({ ...args, shots: [] })).toThrow("SHOTS");
    expect(() => saveG6Checkpoint({ ...args, shots: [f.drafts[0]!, f.drafts[0]!] })).toThrow("SHOTS");
    writeFileSync(file, "{}");
    expect(() => recoverCurrentCards(args)).toThrow("CHECKPOINT_SHA256");
    rmSync(file);
    expect(() => recoverCurrentCards(args)).toThrow();
    symlinkSync(f.stage.path, file);
    expect(() => recoverCurrentCards(args)).toThrow("CHECKPOINT_PATH");
  });
});
