/** Read-only, local projection. Only the producer checks the full review chain and grants a continuation. */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const id = key => typeof key === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(key) && !key.includes("..");
const ordered = ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
const labels = new Map([
  ["G1_DOSSIER", "商品事实"], ["G2_THEME", "主题创意"], ["G3_INSIGHT", "需求与场景"],
  ["G4_PRD", "制作规格"], ["G5_PORTRAIT", "定妆照"], ["G6_PROMPT", "逐镜提示词"], ["G7_FINAL", "前期终审"],
]);

function pinnedJson(file, digest) {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest) || realpathSync(file) !== file) return null;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 16_000_000) return null;
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size || sha(bytes) !== digest || realpathSync(file) !== file) return null;
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  } finally { closeSync(fd); }
}

function uncertainReview(gate, gateDir) {
  if (gate.dispatchEvidence?.receiptUnverified === true || gate.autoApproval?.checks?.some(
    check => check?.status === "failed" && check.repairClass === "reconcile")) return true;
  const evidence = gate.promptQuality?.evidence;
  if (gate.gate !== "G6_PROMPT" || !evidence) return false;
  const file = evidence.semanticReportPath;
  // A continuation has its own report, but it may never escape this exact attempt directory.
  if (typeof file !== "string" || !file.startsWith(gateDir + "/") || !file.endsWith("/prompt-quality/semantic-quality-report.json")
    || file.includes("..") || !gate.evidence?.some(item => item.path === file && item.sha256 === evidence.sha256?.semanticReport)) return true;
  const report = pinnedJson(file, evidence.sha256?.semanticReport);
  return !Array.isArray(report?.shotOutcomes) || !report.shotOutcomes.length ||
    report.shotOutcomes.some(shot => !shot || shot.status === "unknown_receipt" || shot.nextAction === "reconcile");
}

export function checkpointDiagnosis({ service, archive, result, env = process.env }) {
  const { projectId, currentAttempt: attempt, runId, pipeline } = result;
  const stage = archive?.stages?.find(row => row?.stageId === "preproduction" && row.attempt === attempt);
  const manifest = archive?.manifest;
  const root = env.WORKLOOM_EDIT_STUDIO_ROOT ?? env.HR_WORK_DIR;
  const blocked = { evidence: "unverified", action: "inspect" };
  if (!stage || stage.runId !== runId || stage.status !== "failed" || stage.errorClass === "RECEIPT_UNVERIFIED") return blocked;
  // Older clients can still request the server's full verification. Do not infer a failed gate from an error message.
  if (root === undefined) return { evidence: "ledger-only", action: "verify-on-service" };
  try {
    const workspace = manifest?.workspaceId;
    if (!isAbsolute(root) || sha(root) !== service.videoStudio.workDirSha256 || realpathSync(root) !== root
      || !id(workspace) || !id(projectId) || manifest.projectId !== projectId || manifest.pipelineKind !== pipeline
      || archive.archiveRoot !== join(root, "archive", workspace, projectId)
      || stage.outputRef !== "stages/preproduction/attempt-" + attempt + ".output.json") return blocked;
    const stat = lstatSync(root);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) return blocked;
    const output = pinnedJson(join(archive.archiveRoot, stage.outputRef), stage.outputSha256);
    const proof = output?.productionEvidence;
    if (output?.success !== false || proof?.schemaVersion !== "workloom.preproduction-authority/v1"
      || proof.issuer !== "workloom.studio-worker" || !id(proof.tenantId) || proof.workspaceId !== workspace
      || proof.projectId !== projectId || proof.pipelineKind !== pipeline || proof.runId !== runId || proof.attempt !== attempt
      || !Array.isArray(proof.gates) || !proof.gates.length || proof.gates.some(row =>
        !labels.has(row?.gate) || typeof row.approved !== "boolean") ||
        new Set(proof.gates.map(g => g.gate)).size !== proof.gates.length) return blocked;
    const rejected = proof.gates.filter(g => !g.approved);
    const interruption = output.insightInterruption;
    const sequence = pipeline === "marketing" ? ordered : ordered.slice(1);
    const reviews = proof.gates.filter(g => g.gate !== "G5_PORTRAIT");
    if (reviews.some((g, i) => g.gate !== sequence[i])) return blocked;
    if (interruption !== undefined) {
      if (pipeline !== "marketing" || rejected.length || stage.errorClass !== "LOCAL_PREPARATION_FAILED"
        || interruption?.dispatchOutcome !== "not-dispatched" || !labels.has(interruption.gate)
        || interruption.gate !== sequence[reviews.length]) return blocked;
    } else if (rejected.length !== 1 || (rejected[0].gate !== "G5_PORTRAIT" && rejected[0] !== reviews.at(-1))) return blocked;
    const gate = interruption?.gate ?? rejected[0].gate;
    const info = { evidence: "archive", gate, label: labels.get(gate), outputSha256: stage.outputSha256,
      cause: interruption ? "local-preparation" : "rejected", ...(interruption ? { dispatchOutcome: "not-dispatched" } : {}),
      passed: proof.gates.filter(g => g.approved).map(g => g.gate) };
    const gateDir = join(root, "workspaces", workspace, "gates", projectId, "attempt-" + attempt);
    if (output.receiptUnverified === true || output.degraded === true || output.promptsRef || output.cliShotlistRef
      || (output.modelCallOutcomes !== undefined && (!Array.isArray(output.modelCallOutcomes)
        || output.modelCallOutcomes.some(call => call?.dispatchOutcome !== "verified-complete")))
      || proof.gates.some(g => uncertainReview(g, gateDir))) return { ...info, action: "inspect", requiresReconciliation: true };
    const eligible = pipeline === "marketing" ? ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"].includes(gate)
      : gate === "G6_PROMPT";
    return { ...info, action: eligible ? "verify-on-service" : "inspect" };
  } catch {
    // Missing, mismatched or unsafe files are never surfaced as a resumable checkpoint.
    return blocked;
  }
}
