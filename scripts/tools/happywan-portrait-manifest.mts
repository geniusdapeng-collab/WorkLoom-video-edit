/** Offline operator tool. Select a verified built-in version, never a caller-supplied file list.
 * The operator must first check the actual owner's permission. This tool cannot grant it. */
import { activeCharacterRoot } from "./edit-character-root.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { bundlesRoot, loadVerifiedBundleManifest } from "@workloom/base/bundles";
import { loadCharacterEntry, readPortraitArtifact } from "../../packages/video-studio/src/character-archive.js";
import { happyWanPortraitAngles } from "../../packages/video-studio/src/real-portrait-reuse.js";
import { assessPortraitDecision, selectPortraitDecisionRecord } from "../../packages/video-studio/src/portrait-decision.js";
import { shotIntentHash } from "../../packages/video-studio/src/shot-intent.js";
import { resolveBuiltinCharacters } from "../../apps/server/src/video/builtin-character-selection.js";
import { happyWanReferences } from "../../apps/server/src/video/gen/happywan-reference.js";

function privatePath(file: string | undefined, input = false) {
  if (!file || resolve(file) !== file || realpathSync(dirname(file)) !== dirname(file)) throw new Error("须提供规范绝对路径");
  const directory = lstatSync(dirname(file));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) throw new Error("需要当前用户的私有目录");
  if (input) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 65536 || stat.uid !== directory.uid || (stat.mode & 0o077)) {
      throw new Error("授权输入须为私有普通文件");
    }
  }
  return file;
}

/** Match the service's version-scoped veto before creating an immutable manifest.
 * A runtime decision ledger may exist outside the bundle's asset index. */
function checkPortraitLedger(dir: string, characterId: string, version: number) {
  const file = join(dir, "gates.jsonl");
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 2_000_000 || realpathSync(file) !== file) throw new Error("角色账本无效");
  const bytes = readFileSync(file);
  if (bytes.length !== stat.size || realpathSync(file) !== file) throw new Error("读取期间角色账本变化");
  const rows = bytes.toString("utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  if (rows.some(row => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("角色账本格式无效");
  const latest = selectPortraitDecisionRecord(rows, `portrait:${characterId}:v${version}`);
  if (assessPortraitDecision(latest).blocking) throw new Error("角色账本已否决当前版本");
}

function prepare() {
  const { values } = parseArgs({ options: { decision: { type: "string" }, out: { type: "string" } } });
  const out = privatePath(values.out);
  const decision = JSON.parse(readFileSync(privatePath(values.decision, true), "utf8"));
  const { tenantId, workspaceId, taskId, characterId, version, ownerStatement, rawIntent, modelId, purpose } = decision;
  if ([tenantId, workspaceId, taskId, characterId, rawIntent, ownerStatement].some(value => typeof value !== "string" || !value.trim())
    || !Number.isSafeInteger(version) || version < 1 || modelId !== "happywan" || purpose !== "video-reference-only"
    || Object.keys(decision).length !== 9) throw new Error("缺少或混入其他任务、模型、用途、本人授权、原话、角色或版本");
  const selection = resolveBuiltinCharacters(rawIntent, { brief: { character: characterId } });
  const actor = selection.decision.characters[0];
  if (selection.mode !== "builtin" || selection.characters.length !== 1 || !actor?.profilePath || actor.id !== characterId) {
    throw new Error("必须明确选中一名内置角色的 ID");
  }
  const profile = readPortraitArtifact(actor.profilePath);
  const entry = loadCharacterEntry(dirname(actor.profilePath), { pinnedVersion: version });
  const set = entry?.activeSet;
  if (profile.sha256 !== actor.profileSha256 || !entry || entry.id !== characterId || entry.name !== actor.name || entry.kind !== "authorized-real"
    || entry.authorization?.status !== "real-authorized" || !entry.authorization.evidence?.trim()
    || (entry.authorization.expiresAt !== undefined && !(Date.parse(entry.authorization.expiresAt) > Date.now()))
    || entry.verification.status !== "passed" || set?.active !== true || set.status !== "ready" || set.source !== "real-authorized"
    || set.version !== version || entry.verification.version !== version || set.dir !== `portraits/v${version}`
    || !set.wardrobe || set.wardrobeHash !== shotIntentHash(set.wardrobe)
    || (entry.activeWardrobeId !== undefined && (entry.activeWardrobeId !== set.wardrobe.id
      || !entry.wardrobe?.some(item => item.id === entry.activeWardrobeId && shotIntentHash(item) === set.wardrobeHash)))) {
    throw new Error("真人档案、肖像授权或生效版本不符");
  }
  const root = activeCharacterRoot(bundlesRoot());
  const assets = loadVerifiedBundleManifest("ai-video", root).integrity?.assets;
  const angles = happyWanPortraitAngles(set);
  if (assets?.[relative(join(root, "ai-video"), profile.path)] !== profile.sha256 || profile.path !== profile.realPath
    || !set.files || Object.keys(set.files).length !== set.angles.length) throw new Error("角色或版本文件索引不完整");
  // Check even the archive-only views. Only the profile's explicit selection enters the grant.
  const seen = new Set<string>();
  for (const angle of set.angles) {
    const receipt = entry.verification.assets[angle];
    const recorded = set.files[angle];
    if (recorded !== `${set.dir}/${entry.id}-${angle}.jpg` || !receipt || resolve(entry.dir, recorded) !== receipt.path
      || receipt.path !== receipt.realPath || seen.has(receipt.sha256)
      || assets[relative(join(root, "ai-video"), receipt.path)] !== receipt.sha256) {
      throw new Error("定妆照与行业包登记不一致");
    }
    const [image] = happyWanReferences(["data:image/jpeg;base64," + readFileSync(receipt.path).toString("base64")]);
    if (image?.sha256 !== receipt.sha256 || image.bytes !== receipt.bytes || realpathSync(receipt.path) !== receipt.realPath) {
      throw new Error("读取期间定妆照变化");
    }
    seen.add(receipt.sha256);
  }
  const files = Object.fromEntries(angles.map(angle => [angle, entry.verification.assets[angle]!]));
  checkPortraitLedger(entry.dir, characterId, version);
  const data = JSON.stringify({ schemaVersion: "workloom.portrait-reuse-manifest/v1",
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", tenantId, workspaceId, taskId, modelId, purpose, ownerStatement },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent, selectedVersion: version,
      expectedPortraits: angles.length, selectedAt: new Date().toISOString() },
    characters: [{ id: actor.id, name: actor.name, version, authorization: { status: "real-authorized" }, profile, files, wardrobe: set.wardrobe }],
  }) + "\n";
  writeFileSync(out, data, { flag: "wx", mode: 0o600, flush: true });
  return { character: characterId, constraints: { portraitReuseSha256: createHash("sha256").update(data).digest("hex") } };
}

try {
  process.stdout.write(JSON.stringify(prepare()) + "\n");
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  process.stderr.write("HAPPYWAN_PORTRAIT_MANIFEST_INVALID: " + (code === "EEXIST" ? "已有清单，禁止覆盖"
    : code || error instanceof SyntaxError ? "检查路径、权限和 JSON" : "核对角色、版本、原图及授权范围") + "\n");
  process.exitCode = 1;
}
