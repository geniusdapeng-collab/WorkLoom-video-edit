/** Checkout and personal workspaces never merge. Only changed paths are sealed
 * and installed. Existing indexed bytes must verify before any transaction. */
import { constants, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { loadVerifiedBundleManifest } from "@workloom/base/bundles";
import { canonicalBundleArtifactPayload, parseBundleManifest, type BundleManifest } from "../../../packages/industry-contract/src/index.js";
import { loadCharacterEntry } from "../../../packages/video-studio/src/character-archive.js";
import { assessPortraitDecision, selectPortraitDecisionRecord } from "../../../packages/video-studio/src/portrait-decision.js";
import { happyWanPortraitAngles } from "../../../packages/video-studio/src/real-portrait-reuse.js";
import { shotIntentHash } from "../../../packages/video-studio/src/shot-intent.js";
import { characterBundles, characterHome } from "../edit-character-root.mjs";
import { builtins, checkRegistry, hash, isObject, json, requireValue, type Profile, type Registry } from "./edit-character-profile.mjs";

export const LIBRARY = "bundles/ai-video/library/characters";
export const REGISTRY = LIBRARY + "/registry.json";
const MANIFEST = "bundles/ai-video/bundle.json";
const PREFIX = "bundles/ai-video/";
export const exists = (path: string) => Boolean(lstatSync(path, { throwIfNoEntry: false }));
export type Changes = Map<string, Buffer | null>;

function safeFile(root: string, name: string) {
  requireValue(!name.includes("\\") && name.split("/").every(part => part && part !== "." && part !== ".."), "非法资产路径");
  const file = resolve(root, name);
  requireValue(file.startsWith(root + sep), "资产越界");
  let cursor = file;
  while (!exists(cursor)) cursor = dirname(cursor);
  requireValue(realpathSync(cursor) === cursor, "资产路径不可通过符号链接");
  if (cursor === file) requireValue(lstatSync(file).isFile(), "资产须为普通文件");
  return file;
}

function verifyGate(file: string, key: string) {
  if (!exists(file)) return;
  requireValue(lstatSync(file).size <= 2_000_000, "角色账本过大");
  const records = readFileSync(file, "utf8").split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
  requireValue(records.every(isObject) && !assessPortraitDecision(selectPortraitDecisionRecord(records, key)).blocking,
    "该版本的所有者决定无效或已否决");
}

export function inspect(base: string) {
  const manifestFile = safeFile(base, MANIFEST);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as BundleManifest;
  const verified = loadVerifiedBundleManifest("ai-video", join(base, "bundles"));
  requireValue(verified.integrity && manifest.integrity && verified.integrity.digest === manifest.integrity.digest, "缺少行业包摘要");
  const assets = verified.integrity.assets;
  const read = (name: string) => {
    const bytes = readFileSync(safeFile(base, name));
    requireValue(bytes.length <= 8_000_000 && hash(bytes) === assets[name.slice(PREFIX.length)], "人物资产未登记或内容变化");
    return JSON.parse(bytes.toString("utf8"));
  };
  const registry = read(REGISTRY) as Registry;
  checkRegistry(registry);
  const profiles = new Map<string, Profile>();
  for (const model of registry.models) {
    const profile = read(model.archive + "/profile.json") as Profile;
    const dir = join(base, model.archive);
    requireValue(profile.id === model.id && profile.name === model.name && profile.ordinal === model.ordinal
      && isDeepStrictEqual(model.aliases, profile.aliases) && isObject(profile.appearance) && isObject(profile.identity)
      && Array.isArray(profile.wardrobe) && profile.wardrobe.every(isObject)
      && ["generated", "authorized-real", "virtual-preset"].includes(profile.kind), "人物档案和清单不一致");
    const active = profile.portraitSets.filter(set => set.active === true);
    requireValue(active.length === 1, "人物必须恰好激活一个版本");
    verifyGate(safeFile(base, model.archive + "/gates.jsonl"), "portrait:" + model.id + ":v" + active[0]!.version);
    for (const set of profile.portraitSets) {
      requireValue(set.dir === "portraits/v" + set.version, "非规范版本路径");
      const entry = loadCharacterEntry(dir, { pinnedVersion: set.version });
      requireValue(entry?.verification.status === "passed", "人物定妆照核验失败");
      const records = set.angles.map(angle => {
        const asset = entry.verification.assets[angle]!;
        const file = relative(dir, asset.path).split(sep).join("/");
        const key = model.archive.slice(PREFIX.length) + "/" + file;
        requireValue(asset.bytes > 50_000 && asset.sha256 === assets[key], "人物图片过小或未登记");
        return { angle, file, sha256: asset.sha256, bytes: asset.bytes };
      });
      if (!set.importRights && builtins.has(model.id)) continue; // Portable historical sets predate import receipts.
      requireValue(set.importRights && set.wardrobeHash && set.wardrobeHash === shotIntentHash(set.wardrobe)
        && profile.wardrobe.filter(item => shotIntentHash(item) === set.wardrobeHash).length === 1
        && (!set.active || profile.activeWardrobeId === set.wardrobe?.id), "服装或来源未封存");
      const stored = read(model.archive + "/portrait-sets/v" + set.version + ".json");
      requireValue(isDeepStrictEqual(stored, { ...set, active: true }), "版本文件与档案记录不一致");
      const origin = read(model.archive + "/provenance/v" + set.version + ".json");
      requireValue(origin.characterId === profile.id && origin.portraitVersion === set.version
        && origin.source === set.source && origin.rights === set.importRights && origin.reviewed === true
        && isDeepStrictEqual(origin.angles, records) && new Set(records.map(item => item.sha256)).size === records.length,
      "定妆照来源记录不匹配");
      if (profile.kind === "authorized-real") {
        requireValue(profile.authorization?.status === "real-authorized" && profile.authorization.evidence
          && set.source === "real-authorized" && records.every(item => item.file.endsWith(".jpg")), "真人授权或图片格式无效");
        happyWanPortraitAngles(set);
      }
    }
    profiles.set(model.id, profile);
  }
  return { manifest, registry, profiles, digest: verified.integrity.digest };
}
export type Catalog = ReturnType<typeof inspect>;

/** Adapt the two discovery documents for extensions without rewriting maintained prose. */
export function indexDocs(base: string, registry: Registry, changes: Changes) {
  const start = "<!-- EDIT-CHARACTERS:BEGIN -->", end = "<!-- EDIT-CHARACTERS:END -->";
  const items = registry.models.filter(model => !builtins.has(model.id))
    .map(model => "- " + model.ordinal + " 号 " + model.name.replace(/([\\\x60*_\[\]{}()<>#|!])/gu, "\\$1") + " (" + model.id + ")");
  for (const name of ["docs/character-registry.md", LIBRARY + "/README.md"]) {
    const original = readFileSync(safeFile(base, name), "utf8");
    const i = original.indexOf(start), j = original.indexOf(end);
    requireValue((i === -1 && j === -1) || (i >= 0 && j > i && i === original.lastIndexOf(start) && j === original.lastIndexOf(end)),
      "扩展人物索引标记损坏");
    const block = items.length ? [start, "## 扩展人物", "", ...items, end].join("\n") : "";
    const updated = i < 0 ? original.trimEnd() + "\n\n" + block + "\n" : original.slice(0, i) + block + original.slice(j + end.length);
    if (updated !== original) changes.set(name, Buffer.from(updated.trimEnd() + "\n"));
  }
}

export function seal(catalog: Catalog, changes: Changes) {
  const { manifest, registry } = catalog;
  requireValue(manifest.workloom.status === "candidate" && manifest.integrity && !manifest.integrity.signature,
    "仅可修改未签名的候选行业包，签名制品须单独迁移");
  checkRegistry(registry);
  changes.set(REGISTRY, json(registry));
  const library = new Set(manifest.workloom.provides.library);
  for (const [name, bytes] of changes) {
    if (!name.startsWith(LIBRARY + "/") || name.endsWith("/README.md")) continue;
    const key = name.slice(PREFIX.length);
    if (bytes) {
      library.add(key);
      manifest.integrity.assets[key] = hash(bytes);
    } else {
      requireValue(library.delete(key), "拒绝删除未登记文件");
      delete manifest.integrity.assets[key];
    }
  }
  manifest.workloom.provides.library = [...library];
  manifest.integrity.digest = hash(canonicalBundleArtifactPayload(parseBundleManifest(manifest)));
  changes.set(MANIFEST, json(manifest)); // Last install. Readers reject mixed bytes before this point.
}

function replace(file: string, bytes: Buffer | null) {
  if (!bytes) return unlinkSync(file);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temporary, file);
  } finally {
    if (exists(temporary)) unlinkSync(temporary);
  }
}

function install(base: string, changes: Changes, backup: string) {
  const originals = new Map<string, Buffer | null>();
  for (const [name, bytes] of changes) {
    const file = safeFile(base, name);
    const previous = exists(file) ? readFileSync(file) : null;
    if (bytes && previous?.equals(bytes)) { changes.delete(name); continue; }
    if (previous && bytes) requireValue(name === MANIFEST || name === REGISTRY || name.endsWith("/profile.json")
      || name === LIBRARY + "/README.md" || name === "docs/character-registry.md", "已存在的版本及图片不可覆盖");
    originals.set(name, previous);
    if (previous) replace(join(backup, name), previous);
  }
  replace(join(backup, "changes.json"), json([...changes].map(([file, bytes]) => ({
    file, before: originals.get(file) ? hash(originals.get(file)!) : null, after: bytes ? hash(bytes) : null,
  }))));
  const applied: string[] = [];
  try {
    for (const [name, bytes] of changes) {
      const file = safeFile(base, name);
      const expected = originals.get(name);
      requireValue(expected ? expected.equals(readFileSync(file)) : !exists(file), "写入前文件已变化");
      replace(file, bytes);
      applied.push(name);
    }
    return inspect(base);
  } catch (error) {
    const failed: string[] = [];
    for (const name of applied.reverse()) {
      try {
        const file = safeFile(base, name), written = changes.get(name);
        requireValue(written ? written.equals(readFileSync(file)) : !exists(file), "文件已变化");
        replace(file, originals.get(name)!);
      } catch { failed.push(name); }
    }
    if (failed.length) throw new Error("回滚遇到并发变化，请按私有备份核对 " + backup, { cause: error });
    throw error;
  }
}

export function workspace(repo: string, repoMode: boolean) {
  const home = characterHome(repo);
  const root = characterBundles(repo);
  requireValue(home !== repo && !home.startsWith(repo + sep), "私有目录必须位于仓库外");
  if (exists(home)) {
    const stat = lstatSync(home);
    requireValue(stat.isDirectory() && realpathSync(home) === home &&
      (!process.getuid || (process.getuid() === stat.uid && (stat.mode & 0o077) === 0)), "需要当前用户的私有档案目录");
  }
  return { home, root, base: repoMode || !exists(root) ? repo : home };
}

export function transaction(repo: string, repoMode: boolean, plan: (base: string, catalog: Catalog, changes: Changes) => void) {
  const { home } = workspace(repo, repoMode);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const { base, root } = workspace(repo, repoMode);
  const lock = join(home, ".edit-character.lock");
  const token = json({ pid: process.pid, id: randomUUID() });
  writeFileSync(lock, token, { flag: "wx", mode: 0o600 });
  const changes: Changes = new Map();
  let staging: string | undefined;
  try {
    const catalog = inspect(base);
    plan(base, catalog, changes);
    seal(catalog, changes);
    const first = !repoMode && base === repo;
    if (first) {
      staging = mkdtempSync(join(home, ".init-"));
      cpSync(join(repo, "bundles"), join(staging, "bundles"), {
        recursive: true, mode: constants.COPYFILE_FICLONE,
        filter(path) {
          const stat = lstatSync(path);
          requireValue(stat.isDirectory() || stat.isFile(), "行业包不得包含链接或特殊文件");
          return true;
        },
      });
    }
    const target = staging ?? base;
    requireValue(loadVerifiedBundleManifest("ai-video", join(target, "bundles")).integrity?.digest === catalog.digest,
      "操作期间行业包已变化，请重新核对");
    const backup = mkdtempSync(join(home, "before-"));
    const result = install(target, changes, backup);
    if (staging) {
      requireValue(!exists(root), "本地档案已由其他操作初始化");
      renameSync(join(staging, "bundles"), root);
    }
    return { result, backup, changedFiles: [...changes.keys()] };
  } finally {
    try { if (staging) rmSync(staging, { recursive: true, force: true }); }
    finally {
      requireValue(lstatSync(lock).isFile() && token.equals(readFileSync(lock)), "锁已变化，保留现场，请核对写入结果");
      unlinkSync(lock);
    }
  }
}
