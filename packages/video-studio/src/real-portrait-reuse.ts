/** A single owner-supplied reference set, bound to one HappyWan job.
 * Local consent does not establish identity verification by any provider. */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadCharacterEntry, REQUIRED_PORTRAIT_ANGLES, type PortraitSet } from "./character-archive.js";
import { assessPortraitDecision, selectPortraitDecisionRecord } from "./portrait-decision.js";
import type { ArchivedPortraitCharacters, PortraitInputReceipt } from "./portrait-runtime.js";
import { shotIntentHash } from "./shot-intent.js";

export interface RealPersonConsent {
  schemaVersion: "workloom.real-portrait-consent/v1";
  tenantId: string; workspaceId: string; taskId: string;
  modelId: "happywan"; purpose: "video-reference-only"; ownerStatement: string;
}
export interface RealPortraitProject { workDir: string; projectId: string }
function fail(message: string): never { throw new Error(`REAL_PORTRAIT_UNVERIFIED: ${message}`); }
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();

/** This is the approved order, not a quota to fill from the rest of the catalog. */
export function happyWanPortraitAngles(set: PortraitSet & { happyWanAngles?: readonly string[] }): string[] {
  const angles = set.happyWanAngles === undefined ? REQUIRED_PORTRAIT_ANGLES : set.happyWanAngles;
  if (!Array.isArray(angles) || angles.length < REQUIRED_PORTRAIT_ANGLES.length || angles.length > 50
    || new Set(angles).size !== angles.length || REQUIRED_PORTRAIT_ANGLES.some((angle, i) => angles[i] !== angle)
    || !set.files || !Array.isArray(set.angles) || Array.from(angles).some(angle =>
      typeof angle !== "string" || !/^[a-zA-Z][a-zA-Z0-9]{0,63}$/u.test(angle)
      || angle === "prototype" || Object.hasOwn(Object.prototype, angle)
      || !set.angles.includes(angle) || !Object.hasOwn(set.files!, angle) || !text(set.files![angle]))) {
    fail("HappyWan 须指定 4–50 个不重复且有原图路径的角度，前四个按标准顺序");
  }
  return [...angles];
}
function readJson(file: string): { value: unknown; receipt: PortraitInputReceipt } {
  if (realpathSync(file) !== file) fail("授权来源不得经过符号链接");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size < 1 || stat.size > 2_000_000) fail("授权文件类型或大小无效");
  const bytes = readFileSync(file);
  if (bytes.length !== stat.size || realpathSync(file) !== file) fail("读取期间授权来源变化");
  return { value: JSON.parse(bytes.toString("utf8")), receipt: { path: file, realPath: file, bytes: bytes.length, sha256: hash(bytes) } };
}

/** Recheck the independent service pins, exact consent and the catalog's actual selected views. */
export function verifyRealPortraitSource(archive: ArchivedPortraitCharacters): RealPersonConsent {
  const consent = archive.realPersonConsent, selection = archive.approvedSelection;
  if (consent?.schemaVersion !== "workloom.real-portrait-consent/v1" || consent.modelId !== "happywan"
    || consent.purpose !== "video-reference-only" || !text(consent.ownerStatement) || !text(consent.tenantId)
    || !text(consent.workspaceId) || !text(consent.taskId) || Object.keys(consent).length !== 7
    || !text(selection.rawIntent) || !Number.isSafeInteger(selection.expectedPortraits)
    || selection.schemaVersion !== "workloom.portrait-reuse-selection/v1" || !Number.isFinite(Date.parse(selection.selectedAt))
    || !Number.isSafeInteger(selection.selectedVersion) || selection.selectedVersion < 1) fail("缺少本人本次授权、用途、版本或选图数量");
  if (process.env.HR_REAL_PORTRAIT_TASK_ID?.trim() !== consent.taskId
    || process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256?.trim() !== archive.manifestSha256
    || process.env.HR_PORTRAIT_REUSE_MANIFEST?.trim() !== archive.manifestPath) fail("服务端未绑定本次真人授权清单和任务");
  const manifest = readJson(archive.manifestPath);
  if (manifest.receipt.sha256 !== archive.manifestSha256 || !isDeepStrictEqual(manifest.value, {
    schemaVersion: "workloom.portrait-reuse-manifest/v1", realPersonConsent: consent,
    approvedSelection: selection, characters: archive.characters,
  })) fail("授权清单与本次归档、原话或图资产不一致");
  const item = archive.characters[0];
  if (archive.characters.length !== 1 || !item || item.authorization?.status !== "real-authorized"
    || item.version !== selection.selectedVersion || basename(item.profile.path) !== "profile.json"
    || !isDeepStrictEqual(readJson(item.profile.path).receipt, item.profile)) fail("真人身份、档案或版本与授权不一致");
  const dir = dirname(item.profile.path), entry = loadCharacterEntry(dir, { pinnedVersion: item.version });
  const set = entry?.activeSet;
  if (!entry || entry.kind !== "authorized-real" || entry.id !== item.id || entry.name !== item.name
    || entry.authorization?.status !== "real-authorized" || !text(entry.authorization.evidence)
    || (entry.authorization.expiresAt !== undefined && !(Date.parse(entry.authorization.expiresAt) > Date.now()))
    || set?.source !== "real-authorized" || set.active !== true || set.status !== "ready" || entry.verification.status !== "passed"
    || !isDeepStrictEqual(item.wardrobe, set.wardrobe) || set.wardrobeHash !== shotIntentHash(item.wardrobe ?? {})
    || item.aliases?.some(alias => alias !== item.id && alias !== item.name && !entry.aliases?.includes(alias))) {
    fail("真人档案、服装、别名、授权或生效版本无效");
  }
  const ledger = join(dir, "gates.jsonl");
  if (existsSync(ledger)) {
    if (realpathSync(ledger) !== ledger || !lstatSync(ledger).isFile() || lstatSync(ledger).size > 2_000_000) fail("角色账本无效");
    const rows = readFileSync(ledger, "utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
    if (assessPortraitDecision(selectPortraitDecisionRecord(rows, `portrait:${item.id}:v${item.version}`)).blocking) fail("角色账本已否决当前版本");
  }
  // Deep object equality and the canonical JSON digest do not preserve key
  // order. Compare both the signed file and the live view against the profile.
  const angles = happyWanPortraitAngles(set);
  const stored = (manifest.value as ArchivedPortraitCharacters).characters[0]!;
  if (!item.files || selection.expectedPortraits !== angles.length
    || !isDeepStrictEqual(Object.keys(stored.files), angles) || !isDeepStrictEqual(Object.keys(item.files), angles)) {
    fail("授权清单、选图顺序或数量与本版本的 HappyWan 选择不符");
  }
  const seen = new Set<string>();
  for (const angle of angles) {
    const file = item.files[angle];
    if (!file || file.path !== file.realPath || file.path !== resolve(dir, set.files![angle]!)
      || !isDeepStrictEqual(file, entry.verification.assets[angle]) || seen.has(file.sha256)
      || !/\.jpe?g$/iu.test(file.path) || file.bytes > 25 * 1024 * 1024) {
      fail("所有角度必须逐一绑定当前真人档案的不同 JPEG 源图");
    }
    const bytes = readFileSync(file.path);
    if (bytes.length !== file.bytes || bytes.readUInt16BE(0) !== 0xffd8 || bytes[2] !== 0xff
      || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9 || hash(bytes) !== file.sha256 || realpathSync(file.path) !== file.path) {
      fail("真人 JPEG 格式、路径或摘要无效");
    }
    seen.add(file.sha256);
  }
  return consent;
}

function claimFile(archive: ArchivedPortraitCharacters, consent: RealPersonConsent): string {
  return join(dirname(archive.manifestPath), `.real-portrait-${hash(consent.taskId)}.json`);
}

/** One private task receipt per owner authorization. No customer-supplied location or project alias. */
export function realPortraitProjectClaim(archive: ArchivedPortraitCharacters, project: RealPortraitProject) {
  const consent = verifyRealPortraitSource(archive);
  const workDir = resolve(project.workDir);
  if (!text(project.projectId) || /[\\/\0]/u.test(project.projectId) || [".", ".."].includes(project.projectId)
    || basename(workDir) !== consent.workspaceId || basename(dirname(workDir)) !== "workspaces"
    || realpathSync(workDir) !== workDir) fail("项目或工作区与授权范围不符");
  const file = claimFile(archive, consent);
  const value = { schemaVersion: "workloom.real-portrait-project/v1", tenantId: consent.tenantId, workspaceId: consent.workspaceId,
    taskId: consent.taskId, modelId: consent.modelId, projectId: project.projectId, workDir, manifestSha256: archive.manifestSha256 };
  return { file, value };
}

export function verifyRealPortraitProject(archive: ArchivedPortraitCharacters, project: RealPortraitProject): PortraitInputReceipt {
  const claim = realPortraitProjectClaim(archive, project);
  const current = readJson(claim.file);
  if (!isDeepStrictEqual(current.value, claim.value)) fail("本人授权已绑定其他项目或本次授权范围改变");
  return current.receipt;
}

/** G4 cites the actual local project claim, independently of the owner's authorization manifest. */
export function realPortraitProjectLedger(archive: ArchivedPortraitCharacters): PortraitInputReceipt {
  const file = claimFile(archive, verifyRealPortraitSource(archive));
  const claim = readJson(file).value as Partial<RealPortraitProject> | null;
  if (!text(claim?.workDir) || !text(claim?.projectId)) fail("缺少项目绑定");
  return verifyRealPortraitProject(archive, { workDir: claim.workDir, projectId: claim.projectId });
}
