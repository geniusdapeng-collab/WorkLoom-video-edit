/**
 * Same-attempt repair after a rejected narrative G2/G3/G4 gate.
 *
 * The server has already authenticated the previous failed output and its gate
 * proofs. This module only replays the approved earlier gates from the exact
 * native snapshots bound into that output, then lets the rejected gate (and
 * every later gate) run through the ordinary generators and reviewe handler.
 * A snapshot is never an approval and never replaces `onApproval`.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { currentRequirementMetadata } from "./requirement-contract-bridge.js";
import { normalizeDiscoveryTiming, verifiedRequirementContract, type RequirementRecord } from "./requirement-contract.js";

type Row = Record<string, unknown>;
export type NarrativeGateKey = "G2_THEME" | "G3_INSIGHT" | "G4_PRD";
export type NarrativeResumeGate = NarrativeGateKey | "G6_PROMPT";

export interface NarrativeGateResume {
  /** The exact failed output already authenticated by the server runner. */
  previousOutput: Row;
  resumeGate: NarrativeResumeGate;
  /** Server-composed diagnostic from the rejected gate; never accepted from a client. */
  note: string;
  /** Exclusive continuation directory; Studio only writes new gate material below it. */
  directory: string;
}

export interface NarrativeGateResumePreparation {
  supplement: string;
  resumeGate: NarrativeResumeGate;
  passedGates: NarrativeGateKey[];
  verify(): void;
  applyMetadata(metadata: RequirementRecord): void;
  bind(system: object): void;
}

function fail(message: string): never {
  throw Object.assign(new Error("NARRATIVE_GATE_RESUME_INVALID: " + message), { retryable: false });
}

const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);
function row(value: unknown, what = "值"): Row {
  if (!isRow(value)) fail(what + " 不是对象");
  return value;
}
function str(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) fail(what + " 为空");
  return value;
}
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function readPinned(file: string, digest: unknown, limit = 32 * 1024 * 1024): Buffer {
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) fail("快照缺少有效摘要");
  if (realpathSync(file) !== file) fail("快照路径经过链接");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > limit) fail("快照文件类型或大小非法");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size || hash(bytes) !== digest || realpathSync(file) !== file
      || statSync(file).ino !== stat.ino) fail("快照字节或引用发生变化");
    return bytes;
  } finally { closeSync(fd); }
}

function initialGateProofs(previous: Row, resumeGate: NarrativeResumeGate): { gates: Row[]; passed: NarrativeGateKey[] } {
  const evidence = row(previous.productionEvidence, "原生产证据");
  if (evidence.schemaVersion !== "workloom.preproduction-authority/v1"
    || evidence.issuer !== "workloom.studio-worker" || evidence.pipelineKind !== "narrative") {
    fail("原生产证据不属于叙事片");
  }
  if (evidence.attempt === undefined || evidence.runId === undefined || evidence.projectId === undefined) fail("原生产证据缺少身份");
  if (!Array.isArray(evidence.gates) || evidence.gates.length === 0) fail("原生产证据缺少审核链");
  const gates = evidence.gates.map((value, i) => row(value, "门记录" + i));
  const ordered = ["G2_THEME", "G3_INSIGHT", "G4_PRD"] as const;
  for (const [i, gate] of gates.entries()) {
    if (gate.gate !== ordered[i]) fail("门记录顺序不是 G2→G4 前缀");
  }
  if (resumeGate === "G6_PROMPT") {
    if (gates.length !== ordered.length
      || gates.some(gate => gate.approved !== true || gate.status !== "passed" || gate.degraded !== false)) {
      fail("G4 后中断续办需要 G2–G4 全部通过的记录");
    }
    return { gates, passed: gates.map(gate => str(gate.gate, "通过门名") as NarrativeGateKey) };
  }
  const last = gates.at(-1)!;
  if (last.gate !== resumeGate) fail("退修门与门记录末项不一致");
  for (const gate of gates.slice(0, -1)) {
    if (gate.approved !== true || gate.status !== "passed" || gate.degraded !== false) {
      fail("先前门不是完整通过记录");
    }
  }
  if (last.approved !== false || !["failed", "blocked"].includes(String(last.status)) || last.degraded === true) {
    fail("最后一道门不是退修记录");
  }
  return { gates, passed: gates.slice(0, -1).map(gate => str(gate.gate, "通过门名") as NarrativeGateKey) };
}

function snapshot(previous: Row, step: string): { data: unknown; verify: () => void } {
  if (!Array.isArray(previous.narrativeArtifacts)) fail("缺少原生快照索引");
  const matches = previous.narrativeArtifacts.map((item, i) => row(item, "原生快照索引" + i)).filter(item =>
    typeof item.path === "string" && basename(item.path).startsWith(step + "-"));
  if (matches.length !== 1) fail(step + " 快照缺失或重复");
  const ref = matches[0]!;
  const file = ref.path as string;
  if (basename(file) !== step + "-1.json" || !file.endsWith("/native/" + step + "-1.json")) {
    fail(step + " 快照路径不符合约定");
  }
  if (typeof ref.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(ref.sha256)) fail(step + " 快照缺少摘要");
  const read = () => {
    const bytes = readPinned(file, ref.sha256);
    if (typeof ref.bytes === "number" && ref.bytes !== bytes.length) fail(step + " 快照长度不符");
    if (bytes.includes('"[redacted]"')) fail(step + " 快照含不可恢复字段");
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { return fail(step + " 快照不是完整 JSON"); }
  };
  const data = read();
  return { data, verify: () => { if (!equal(read(), data)) fail(step + " 快照内容变化"); } };
}

/** Restore already-approved gates from hash-pinned native snapshots. The rejected
 * gate itself always calls the real generator and the real onApproval handler. */
export function prepareNarrativeGateResume(input: NarrativeGateResume): NarrativeGateResumePreparation {
  if (!isRow(input.previousOutput)) fail("缺少上一轮失败输出");
  if (!["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT"].includes(input.resumeGate)) fail("本轮只支持叙事 G2–G4 退修或 G4 后中断续办");
  if (typeof input.note !== "string" || !input.note.trim() || input.note.length > 16_000 || input.note.includes("\0")) {
    fail("退修依据为空或超过上限");
  }
  const previous = structuredClone(input.previousOutput);
  const resumeGate = input.resumeGate;
  const { gates, passed } = initialGateProofs(previous, resumeGate);
  const evidence = row(previous.productionEvidence);
  if (evidence.attempt === undefined || evidence.runId === undefined || evidence.projectId === undefined) fail("原生产证据缺少身份");

  let themeSnapshot: ReturnType<typeof snapshot> | undefined;
  let discoverySnapshot: ReturnType<typeof snapshot> | undefined;
  let requirementsSnapshot: ReturnType<typeof snapshot> | undefined;
  let g3Snapshot: ReturnType<typeof snapshot> | undefined;
  let prdSnapshot: ReturnType<typeof snapshot> | undefined;
  let g4Snapshot: ReturnType<typeof snapshot> | undefined;
  if (resumeGate !== "G2_THEME") {
    themeSnapshot = snapshot(previous, "theme");
    const theme = row(themeSnapshot.data, "G2 主题快照");
    if (theme.approved !== true || !isRow(theme.theme)
      || typeof (theme.theme as Row).description !== "string" || !(theme.theme as Row).description) {
      fail("G2 快照不是完整批准");
    }
  }
  if (resumeGate === "G4_PRD" || resumeGate === "G6_PROMPT") {
    discoverySnapshot = snapshot(previous, "discovery");
    if (!isRow(discoverySnapshot.data) || !isRow((discoverySnapshot.data as Row).sceneStructure)) fail("discovery 快照不完整");
    requirementsSnapshot = snapshot(previous, "requirements");
    const requirements = row(requirementsSnapshot.data, "requirements 快照");
    if (!isRow(requirements._workloomRequirementContract)) fail("requirements 快照缺少需求合同");
    g3Snapshot = snapshot(previous, "G3");
    if (row(g3Snapshot.data, "G3 快照").approved !== true) fail("G3 快照不是批准记录");
  }
  if (resumeGate === "G6_PROMPT") {
    if (!isRow(previous.narrativeInterruption)) fail("G4 后续办缺少叙事中断记录");
    prdSnapshot = snapshot(previous, "prd");
    if (!isRow(prdSnapshot.data)) fail("prd 快照不完整");
    g4Snapshot = snapshot(previous, "G4");
    const g4 = row(g4Snapshot.data, "G4 快照");
    if (g4.approved !== true || !isRow(g4.prd)) fail("G4 快照不是批准记录");
  }
  const directory = str(input.directory, "续办目录");
  if (realpathSync(directory) !== directory || !statSync(directory).isDirectory()) fail("续办目录非法");

  const verify = () => {
    if (JSON.stringify(input.previousOutput) !== JSON.stringify(previous)) fail("上一轮输出已变化");
    if (input.resumeGate !== resumeGate || input.note.length > 16_000 || !input.note.trim()) fail("续办输入已变化");
    if (realpathSync(directory) !== directory) fail("续办目录已变化");
    themeSnapshot?.verify(); discoverySnapshot?.verify(); requirementsSnapshot?.verify(); g3Snapshot?.verify();
    prdSnapshot?.verify(); g4Snapshot?.verify();
  };
  verify();

  const themeApproval = themeSnapshot ? row(themeSnapshot.data) : undefined;
  const themeTask = themeApproval ? structuredClone(row(themeApproval.theme)) : undefined;
  const discoveryData = discoverySnapshot ? structuredClone(discoverySnapshot.data) : undefined;
  const requirementsData = requirementsSnapshot ? structuredClone(requirementsSnapshot.data) : undefined;
  const g3Approval = g3Snapshot ? structuredClone(row(g3Snapshot.data)) : undefined;
  const prdData = prdSnapshot ? structuredClone(prdSnapshot.data) : undefined;
  const g4Approval = g4Snapshot ? structuredClone(row(g4Snapshot.data)) : undefined;
  const supplement = "\n\n【同轮退修依据（上一轮审核诊断，仅供修订，不是新授权或新事实）】\n" + input.note + "\n";

  return {
    supplement, resumeGate, passedGates: passed, verify,
    applyMetadata(metadata: RequirementRecord) {
      verify();
      if (!requirementsData) return;
      const contract = (requirementsData as Row)._workloomRequirementContract;
      if (!isRow(contract)) fail("requirements 快照缺少需求合同");
      metadata._workloomRequirementContract = structuredClone(contract);
    },
    bind(system: object): void {
      verify();
      const instance = system as Row;
      const generator = row(instance.creativeThemeGenerator, "creativeThemeGenerator");
      const summary = generator.generateConfirmationSummary;
      if (typeof summary !== "function") fail("主题生成器缺少确认摘要入口");
      const generateTheme = generator.generate;
      if (typeof generateTheme !== "function") fail("主题生成器缺少 generate");

      if (resumeGate === "G2_THEME") {
        // No earlier gate passed. Keep the native generator; only carry the
        // server's rejection diagnostic into its next input.
        generator.generate = function (this: unknown, ...args: unknown[]) {
          verify();
          if (typeof args[0] !== "string" || !args[0].trim()) return Reflect.apply(generateTheme as Function, this, args);
          return Reflect.apply(generateTheme as Function, this, [args[0] + supplement, ...args.slice(1)]);
        };
      } else {
        if (!themeTask || !themeApproval) fail("缺少已审主题快照");
        const draft = structuredClone(themeTask);
        const result = { tasks: [draft], _originalStoryText: themeTask._originalStoryText };
        generator.generate = async function () {
          verify();
          return result;
        };
        const confirmTheme = instance._confirmCreativeTheme;
        if (typeof confirmTheme !== "function") fail("缺少原 G2 确认入口");
        instance._confirmCreativeTheme = async function (actual: unknown) {
          verify();
          if (actual !== result) fail("G2 原生主题对象不一致");
          return { ...structuredClone(themeApproval), approved: true, theme: draft, waitTimeMs: 0 };
        };
      }

      const restoresG3 = resumeGate === "G4_PRD" || resumeGate === "G6_PROMPT";
      if (restoresG3) {
        if (!discoveryData || !requirementsData || !g3Approval) fail("缺少 G3 原件");
        const engine = row(instance.requirementDiscoveryEngine, "requirementDiscoveryEngine");
        engine.discover = async function () { verify(); return structuredClone(discoveryData); };
        const convert = instance._convertDiscoveryToRequirementList;
        if (typeof convert !== "function") fail("缺少原需求清单转换入口");
        instance._convertDiscoveryToRequirementList = async function (discoveryArg: unknown, upstreamArg: unknown) {
          verify();
          const scoped = currentRequirementMetadata();
          if (scoped) {
            const discovery = row(discoveryArg, "G4 discovery 输入");
            const upstream = row(upstreamArg, "G4 上游字段");
            const restrictions = Array.isArray(scoped.marketingRestrictions)
              ? scoped.marketingRestrictions.filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
              : [];
            normalizeDiscoveryTiming(upstream.duration_sec, discovery.sceneStructure, discovery.audienceProfile,
              restrictions, false);
            verifiedRequirementContract(requirementsData, scoped, discoveryArg);
          }
          return structuredClone(requirementsData);
        };
        const confirmRequirements = instance._confirmRequirementList;
        if (typeof confirmRequirements !== "function") fail("缺少原 G3 确认入口");
        instance._confirmRequirementList = async function (markdown: unknown, list: unknown) {
          verify();
          if (!equal(list, requirementsData) && !isRow(list)) fail("G3 需求清单对象无效");
          return { ...structuredClone(g3Approval), approved: true, waitTimeMs: 0 };
        };
        const prdGenerator = row(instance.prdGenerator, "prdGenerator");
        const generatePrd = prdGenerator.generate;
        if (typeof generatePrd !== "function") fail("PRD 生成器缺少 generate");
        if (resumeGate === "G4_PRD") {
          prdGenerator.generate = function (this: unknown, ...args: unknown[]) {
            verify();
            const discovery = row(args[0], "PRD discovery 输入");
            const copy = structuredClone(discovery);
            const existing = Array.isArray(copy.userModifications) ? copy.userModifications : [];
            copy.userModifications = [...existing, "上一轮审核退修依据（仅作修订，不是新授权）：\n" + input.note];
            return Reflect.apply(generatePrd as Function, this, [copy, ...args.slice(1)]);
          };
        } else {
          if (!prdData || !g4Approval) fail("缺少 G4 原件");
          const restoredPrd = structuredClone(prdData);
          prdGenerator.generate = async function () { verify(); return restoredPrd; };
          const confirmPrd = instance._confirmPRD;
          if (typeof confirmPrd !== "function") fail("缺少原 G4 确认入口");
          instance._confirmPRD = async function (markdown: unknown, prd: unknown) {
            verify();
            if (prd !== restoredPrd) fail("G4 PRD 原生对象不一致");
            return { ...structuredClone(g4Approval), approved: true, waitTimeMs: 0, prd: restoredPrd };
          };
        }
      } else if (resumeGate === "G3_INSIGHT") {
        const engine = row(instance.requirementDiscoveryEngine, "requirementDiscoveryEngine");
        const discover = engine.discover;
        if (typeof discover !== "function") fail("需求洞察器缺少 discover");
        engine.discover = function (this: unknown, ...args: unknown[]) {
          verify();
          const inputFields = row(args[0], "需求洞察输入");
          const copy = structuredClone(inputFields);
          if (typeof copy.description === "string") copy.description += supplement;
          copy.special_notes = (typeof copy.special_notes === "string" ? copy.special_notes : "") + supplement;
          return Reflect.apply(discover as Function, this, [copy, ...args.slice(1)]);
        };
      }
    },
  };
}
