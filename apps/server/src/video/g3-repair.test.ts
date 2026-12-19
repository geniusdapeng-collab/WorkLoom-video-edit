import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeG3Repair, individualCheckStatus, interruptedMarketingGate } from "./g3-repair.js";
import { createMarketingGateEvidenceGuard } from "./marketing-gate-evidence.js";
import { renderSha256 } from "./gen/compiled-request.js";

const target = (reason: string) => ({
  gates: [{ gate: "G3_INSIGHT", approved: false, reason }],
  previousOutput: {}, resumeGate: "G3_INSIGHT" as const,
  failure: { errorClass: "GATE_REJECTED", errorMsg: null, decisionId: "d1", outputSha256: "4".repeat(64) },
});
let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: false });
  root = undefined;
});

describe("marketing checkpoint editorial input", () => {
  it.each(["相机镜头必须标明卡口兼容性", "课程体验与付费服务范围不一致"])("uses the recorded decision, including %s", reason => {
    const input = target(reason);
    const text = composeG3Repair(input, "独立案例的来源标记");
    expect(text).toContain(reason);
    expect(text).toContain(input.failure.outputSha256);
    expect(text).toContain("独立案例的来源标记");
    expect(composeG3Repair(input, "")).not.toContain("独立案例的来源标记");
  });
  it("distinguishes a rejected creative timing proposal from the customer's fixed words and clock", () => {
    const t = target("口播抢在动作之前");
    const draft = composeG3Repair(t, "录音建议");
    expect(draft).toContain("客户明确指定的原句和时间窗逐字保留");
    expect(draft).toContain("只对退修涉及的编导自拟台词和时点");
    expect(draft).toContain("同一份分场时钟");
    expect(draft).not.toContain("保留原语种、说话人、原句和时间窗");
    expect(t.gates[0]?.reason).toBe("口播抢在动作之前");
  });
  it.each(["G2_THEME", "G4_PRD", "G6_PROMPT", "G7_FINAL"] as const)("does not reopen dialogue at %s", gate => {
    const input = target("旧稿节奏不符");
    const prompt = composeG3Repair({ ...input, resumeGate: gate, gates: [{ ...input.gates[0], gate }] }, "");
    expect(prompt).toContain("保留原语种、说话人、原句和时间窗");
    expect(prompt).not.toContain("只对退修涉及的编导自拟台词和时点");
    if (gate !== "G2_THEME") expect(prompt).toContain("逐字保留已审分场");
  });
  it("does not inherit a different gate or guess which decision was final", () => {
    const input = target("资料不符");
    expect(() => composeG3Repair({ ...input, resumeGate: "G4_PRD" }, "")).toThrow("DIAGNOSTIC_INVALID");
    expect(() => composeG3Repair({ ...input, gates: input.gates.concat(input.gates) }, "")).toThrow("AMBIGUOUS");
    expect(() => composeG3Repair(target("x".repeat(16001)), "")).toThrow("DIAGNOSTIC_INVALID");
  });
  it("keeps source authority in the original directory and requires exact continuation bytes", () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "g3-evidence-")));
    const scope = { tenantId: "T", workspaceId: "W", projectId: "P", runId: "R" };
    const digest = "a".repeat(64);
    const guard = createMarketingGateEvidenceGuard({ workDir: root, scope, insightSourceSha256: digest });
    expect(() => createMarketingGateEvidenceGuard({ workDir: root!, scope, insightSourceSha256: "../" })).toThrow();
    const dir = join(root, "gates", scope.projectId, "attempt-5");
    const fresh = join(dir, "g3-continuation", digest);
    mkdirSync(fresh, { recursive: true });
    guard.reset(5);
    const identity = { ...scope, attempt: 5 };
    const content = JSON.stringify({ facts: { schemaVersion: "workloom.marketing-facts/v1",
      issuer: "workloom.marketing-authority", scope: identity } });
    const path = join(dir, "G1_DOSSIER.md");
    writeFileSync(path, content);
    guard.acceptG1({ scope: identity, content, proof: { gate: "G1_DOSSIER", approved: true, degraded: false,
      status: "passed", model: "test", via: "llm", evidence: [{ path, sha256: renderSha256(content), scope: "complete-text" }] } });
    for (const gate of ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]) {
      const bind = (where: string) => guard.forReview(gate, { path: join(where, gate + ".md"), kind: "text",
        expectedSha256: renderSha256("content") })!.deterministic[0]!.pass;
      writeFileSync(join(dir, gate + ".md"), "content");
      writeFileSync(join(fresh, gate + ".md"), "content");
      expect(bind(dir)).toBe(false);
      expect(bind(fresh)).toBe(true);
      writeFileSync(join(fresh, gate + ".md"), "altered");
      expect(bind(fresh)).toBe(false);
    }
  });
});

describe("truthful local failures", () => {
  const gates = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD"];
  const proofs = (length: number) => new Map(gates.slice(0, length).map(g => [g, { approved: true }]));
  it.each(["SKILL_SELECTION_INVALID", "SKILL_SELECTION_UNVERIFIED", "PHASE3_FUSION_UNVERIFIED", "PRD_PRODUCTION_MODEL_UNVERIFIED"])(
    "distinguishes a completed selection rejected by local validation from unresolved calls (%s)", code => {
      const err = Object.assign(new Error(code + ": validation"), { name: "CinematicSkillError", code });
      expect(interruptedMarketingGate(err, proofs(4), new Set(), undefined))
        .toBe(code === "SKILL_SELECTION_INVALID" ? "G6_PROMPT" : undefined);
      expect(interruptedMarketingGate(err, proofs(4), new Set(["G6_PROMPT"]), undefined)).toBeUndefined();
    });
  it("keeps independent check results even after a different review fails", () => {
    expect(individualCheckStatus({ pass: true })).toEqual("passed");
    expect(individualCheckStatus({ pass: true, status: "failed" })).toEqual("failed");
    expect(individualCheckStatus({ pass: false, status: "not_applicable" })).toEqual("not_applicable");
    expect(individualCheckStatus({ pass: false, status: "passed" })).toEqual("failed");
  });
  it.each([
    [2, "RequirementContractError", "REQUIREMENT_CONTRACT_INVALID", "G3_INSIGHT"],
    [3, "PrdAuthorityError", "PRD_PRODUCTION_FIELDS_INVALID", "G4_PRD"],
    [4, "CinematicSkillError", "PHASE3_EXECUTION_FAILED", "G6_PROMPT"],
  ] as const)("tracks a pre-review fault with %s approved gates", (length, name, code, gate) => {
    const err = Object.assign(new Error(code + ": validation"), { name, code });
    expect(interruptedMarketingGate(err, proofs(length), new Set(), "voice-floor")).toEqual(gate);
    expect(interruptedMarketingGate(err, proofs(length), new Set([gate]), "voice-floor")).toBeUndefined();
    expect(interruptedMarketingGate(new Error("timeout"), proofs(length), new Set(), undefined)).toBeUndefined();
    if (length === 4) expect(interruptedMarketingGate(err, proofs(length), new Set(), undefined)).toBeUndefined();
    const failed = proofs(length);
    failed.set("G2_THEME", { approved: false });
    expect(interruptedMarketingGate(err, failed, new Set(), "voice-floor")).toBeUndefined();
  });
});
