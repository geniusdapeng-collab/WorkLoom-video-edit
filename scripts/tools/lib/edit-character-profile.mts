/** Offline imports are portable byte records, never provider receipts or G5 approvals. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REQUIRED_PORTRAIT_ANGLES, type CharacterProfile, type PortraitSet } from "../../../packages/video-studio/src/character-archive.js";
import { happyWanPortraitAngles } from "../../../packages/video-studio/src/real-portrait-reuse.js";
import { happyWanReferences } from "../../../apps/server/src/video/gen/happywan-reference.js";
import { shotIntentHash } from "../../../packages/video-studio/src/shot-intent.js";

export type Row = Record<string, unknown>;
export type SetRecord = PortraitSet & { happyWanAngles?: string[]; provenanceFile?: string; importRights?: string };
export type Profile = Omit<CharacterProfile, "portraitSets"> & {
  ordinal: number; portraitSets: SetRecord[]; modelRole?: string; provenanceFile?: string;
};
export type Model = { id: string; name: string; ordinal: number; aliases: string[]; archive: string; authorization: string; note?: string };
export type Registry = { schemaVersion: string; defaultModel: string; rules: string[]; models: Model[] };
export const isObject = (value: unknown): value is Row => Boolean(value && typeof value === "object" && !Array.isArray(value));
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
export const builtins = new Set(["li-dapeng", "chen-zhuo", "lin-yu-an", "young-rider-01"]);
export function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
export function text(value: unknown, label: string) {
  requireValue(typeof value === "string" && value.trim() && !/[\u0000-\u001f]/u.test(value), label + " 需为非空单行文本");
  return value.trim();
}
export function idOf(value: unknown) {
  const id = text(value, "id");
  requireValue(/^[a-z][a-z0-9-]{0,63}$/u.test(id) && !["prototype", "constructor", "default", "null", "none"].includes(id),
    "id 须为小写字母开头的 1–64 位小写字母、数字或连字符");
  return id;
}
function list(value: unknown, label: string) {
  requireValue(Array.isArray(value), label + " 需为文本数组");
  return value.map(item => text(item, label));
}
function clean(value: unknown, depth = 0): void {
  requireValue(depth <= 12, "档案嵌套过深");
  if (Array.isArray(value)) return value.forEach(child => clean(child, depth + 1));
  if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      requireValue(key.trim() && key !== "prototype" && !Object.hasOwn(Object.prototype, key), "数据字段不安全");
      clean(child, depth + 1);
    }
  } else {
    requireValue(typeof value === "string" ? Boolean(value.trim()) : typeof value === "boolean" || Number.isFinite(value),
      "资料值须为非空文本、数值或布尔值");
  }
}

const inputFields = new Set(["id", "name", "kind", "aliases", "identity", "appearance", "persona", "biography", "tags",
  "speakingStyle", "behavioralRules", "wardrobe", "portraits", "source", "rights", "consent", "publishConsent",
  "expiresAt", "reviewed", "happyWanAngles", "activateVersion"]);
export function readInput(path: string): Row {
  const stat = lstatSync(path);
  requireValue(stat.isFile() && stat.size > 0 && stat.size < 1_000_000, "输入应为小于 1 MB 的普通 JSON 文件");
  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  requireValue(isObject(data) && Object.keys(data).length, "请输入非空 JSON 对象");
  clean(data);
  requireValue(Object.keys(data).every(field => inputFields.has(field)), "不支持该输入字段，编号、路径和摘要由工具管理");
  for (const flag of ["consent", "publishConsent", "reviewed"]) {
    requireValue(!(flag in data) || data[flag] === true, flag + " 只能依据实际授权或核对结果填写 true");
  }
  return data;
}

const ordinalToken = /^(?:第\s*)?(?:[0-9]+|[一二两三四五六七八九十百]+)\s*号(?:\s*(?:模特|演员|人物|角色))?$/u;
const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();
function alias(value: string) {
  const key = normalize(value);
  requireValue(key.length <= 80 && !ordinalToken.test(key) && !/^(?:\d+|默认(?:人物|角色|模特|演员)?|无|无人|无人物|无角色|none|null|default)$/u.test(key)
    && !/[、,，;；|/&:：<>]/u.test(key), "姓名或别名与选角保留词、编号或分隔符冲突");
  return value;
}
export function checkRegistry(registry: Registry) {
  const ordinals = new Set<number>(), ids = new Set<string>(), names = new Map<string, string>();
  requireValue(registry.schemaVersion === "workloom.character-registry/v1" && Array.isArray(registry.models)
    && registry.models.some(model => model.ordinal === 1 && model.id === registry.defaultModel), "默认人物必须为 1 号");
  for (const model of registry.models) {
    idOf(model.id);
    requireValue(!ids.has(model.id) && Number.isSafeInteger(model.ordinal) && model.ordinal > 0 && !ordinals.has(model.ordinal), "人物 ID 或编号重复或无效");
    ids.add(model.id);
    ordinals.add(model.ordinal);
    requireValue(/^bundles\/ai-video\/library\/characters\/[a-z0-9-]+$/u.test(model.archive), "人物档案路径无效");
    for (const label of [model.id, model.name, ...model.aliases]) {
      const token = normalize(text(label, "人物标识"));
      // resolveShotCast also accepts the legacy name-front and name-side references.
      for (const key of [token, token + "-front", token + "-side"]) {
        requireValue(!names.has(key) || names.get(key) === model.id, "人物名称、别名或 ID 冲突");
        names.set(key, model.id);
      }
    }
  }
}
function setOrdinal(model: Model, profile: Profile, ordinal: number, names: string[]) {
  const chinese = "〇一二三四五六七八九十"[ordinal];
  const labels = [ordinal + "号模特", ...(chinese ? [chinese + "号模特"] : [])];
  profile.ordinal = model.ordinal = ordinal;
  model.name = profile.name;
  model.aliases = profile.aliases = [...new Set([model.name, ...names, ...labels])];
  if (profile.tags) profile.tags = profile.tags.filter(tag => !ordinalToken.test(tag) && !["默认", "非默认"].includes(tag));
  profile.modelRole = model.note = ordinal === 1 ? "当前 1 号默认人物" : "第 " + ordinal + " 号人物，点名选用";
}
export function switchDefault(registry: Registry, profiles: Map<string, Profile>, target: Model) {
  const previous = registry.models.find(item => item.id === registry.defaultModel)!;
  const profile = profiles.get(target.id)!;
  if (profile.kind === "authorized-real") {
    requireValue(profile.authorization?.status === "real-authorized" && profile.authorization.evidence
      && (!profile.authorization.expiresAt || Date.parse(profile.authorization.expiresAt) > Date.now()), "选定真人授权无效或已过期");
  }
  if (previous.id === target.id) return [];
  const now = new Date().toISOString(), next = target.ordinal;
  for (const model of [target, previous]) {
    const profile = profiles.get(model.id)!;
    setOrdinal(model, profile, model === target ? 1 : next, model.aliases.filter(item => !ordinalToken.test(item)));
    profile.updatedAt = now;
  }
  registry.defaultModel = target.id;
  registry.rules[0] = "需要人物且未指定人选时使用 defaultModel，无人项目和空镜不加人。";
  registry.models.sort((a, b) => a.ordinal - b.ordinal);
  return [previous, target];
}

function picture(path: string, real: boolean) {
  const stat = lstatSync(path);
  requireValue(stat.isFile() && stat.size > 50_000 && stat.size <= 25 * 1024 * 1024, "定妆图须为 50 KB 以上、25 MiB 以内的普通文件");
  const bytes = readFileSync(path);
  requireValue(bytes.length === stat.size, "读取期间图片已改变");
  const jpg = bytes.readUIntBE(0, 3) === 0xffd8ff && bytes.readUInt16BE(bytes.length - 2) === 0xffd9;
  const png = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && bytes.subarray(-8).toString("hex") === "49454e44ae426082";
  requireValue(jpg || (!real && png), "真人定妆照须为 JPEG，虚构人物可用 JPEG 或 PNG");
  if (jpg) happyWanReferences(["data:image/jpeg;base64," + bytes.toString("base64")]);
  if (png) {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    requireValue(Math.min(width, height) >= 240 && Math.max(width, height) <= 8000, "PNG 长宽须为 240–8000 像素");
  }
  // Some damaged JPEGs exit zero after logging a decode error. Require one
  // decoded frame, successful exit and no error diagnostics.
  const decode = spawnSync("ffmpeg", ["-v", "error", "-xerror", "-protocol_whitelist", "pipe", "-f", "image2pipe",
    "-c:v", jpg ? "mjpeg" : "png", "-i", "pipe:0", "-map", "0:v:0", "-frames:v", "1", "-progress", "pipe:1", "-f", "null", "-"],
  { input: bytes, encoding: "utf8", timeout: 15_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  requireValue((decode.error as NodeJS.ErrnoException)?.code !== "ENOENT", "请先安装 Edit 所需的 ffmpeg");
  requireValue(!decode.error && decode.status === 0 && !decode.stderr.trim() && /^frame=1$/mu.test(decode.stdout), "定妆图解码失败");
  return { bytes, ext: jpg ? "jpg" : "png" };
}

/** A new version always gets its own sealed outfit, even for a reshoot of the same clothing. */
function importSet(profile: Profile, input: Row, parent: string, writes: Map<string, Buffer>) {
  const real = profile.kind === "authorized-real", version = Math.max(0, ...profile.portraitSets.map(item => item.version)) + 1;
  requireValue(input.reviewed === true && isObject(input.portraits), "先逐图核对身份、角度、造型与使用范围，再提供 portraits 和 reviewed:true");
  requireValue(real ? input.source === "real-authorized" : input.source === "pure-t2i" || input.source === "img2img", "图片来源与人物类型不符");
  const wardrobe = input.wardrobe ?? profile.wardrobe?.find(item => item.id === profile.activeWardrobeId);
  requireValue(isObject(wardrobe) && (!input.wardrobe || !("id" in wardrobe)), "需提供 wardrobe 对象，服装 ID 自动分配");
  let number = version;
  while (profile.wardrobe?.some(item => item.id === "w" + number)) number++;
  const outfit = { ...wardrobe, name: text(wardrobe.name, "wardrobe.name"), id: "w" + number };
  profile.wardrobe!.push(outfit);
  const angles = Object.keys(input.portraits);
  requireValue(REQUIRED_PORTRAIT_ANGLES.every(angle => angles.includes(angle)), "缺少 front、threeQuarter、closeup、side 中的必需角度");
  requireValue(new Set(angles.map(normalize)).size === angles.length, "角度名称重复");
  const root = "portraits/v" + version, files: Record<string, string> = {};
  const hashes = new Set<string>();
  const records = angles.map(angle => {
    requireValue(/^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(angle), "角度须为英文字母开头的 1–64 位字母或数字");
    const path = resolve(parent, text((input.portraits as Row)[angle], "定妆照路径"));
    const { bytes, ext } = picture(path, real);
    const file = root + "/" + profile.id + "-" + angle + "." + ext;
    const sha256 = hash(bytes);
    requireValue(!hashes.has(sha256), "定妆照不得用相同图片重复充当不同角度");
    hashes.add(sha256);
    files[angle] = file;
    writes.set(file, bytes);
    return { angle, file, sha256, bytes: bytes.length };
  });
  const provenanceFile = "provenance/v" + version + ".json";
  const set: SetRecord = {
    version, dir: root, angles, files, source: input.source as PortraitSet["source"], active: true,
    status: "ready", wardrobe: outfit, wardrobeHash: shotIntentHash(outfit), createdAt: profile.updatedAt,
    provenanceFile, importRights: text(input.rights, "rights"),
  };
  if (real) {
    set.happyWanAngles = input.happyWanAngles === undefined ? [...REQUIRED_PORTRAIT_ANGLES] : list(input.happyWanAngles, "happyWanAngles");
    happyWanPortraitAngles(set);
  } else requireValue(input.happyWanAngles === undefined, "happyWanAngles 仅用于真人参考");
  writes.set(provenanceFile, json({
    schemaVersion: "workloom.character-import/v1", characterId: profile.id, portraitVersion: version,
    source: set.source, rights: set.importRights, reviewed: true, importedAt: profile.updatedAt, angles: records,
  }));
  writes.set("portrait-sets/v" + version + ".json", json(set));
  profile.portraitSets.push(set);
  return set;
}

export function updateProfile(data: Row, parent: string, registry: Registry, existing?: { model: Model; profile: Profile }) {
  const id = existing?.model.id ?? idOf(data.id);
  const now = new Date().toISOString();
  const kind = existing?.profile.kind ?? data.kind;
  requireValue(kind === "generated" || kind === "authorized-real", "kind 仅支持 generated 或 authorized-real");
  requireValue((data.id === undefined || data.id === id) && (data.kind === undefined || data.kind === kind), "更新不能替换人物 ID 或类型");
  const ordinal = existing?.model.ordinal ?? Math.max(...registry.models.map(model => model.ordinal)) + 1;
  const profile: Profile = existing?.profile ?? {
    schemaVersion: "workloom.character-profile/v1", id, kind, ordinal, name: "", wardrobe: [], portraitSets: [], createdAt: now,
    ...(kind === "generated" ? { subjectType: "synthetic-digital-human" } : {}),
  };
  const real = kind === "authorized-real", authorization = real ? "real-authorized" : "synthetic-no-real-person";
  const model: Model = existing?.model ?? {
    id, ordinal, name: "", aliases: [], authorization, archive: "bundles/ai-video/library/characters/model-" + String(ordinal).padStart(2, "0") + "-" + id,
  };
  const oldName = profile.name;
  profile.name = alias(text(data.name ?? profile.name, "name"));
  for (const key of ["identity", "appearance", "persona"] as const) {
    if (key in data) {
      const patch = data[key];
      requireValue(isObject(patch) && Object.keys(patch).length, key + " 须为非空对象");
      profile[key] = { ...profile[key], ...patch };
    }
    requireValue(isObject(profile[key]) && Object.keys(profile[key]!).length, "缺少 " + key);
  }
  if ("aliases" in data || !existing || oldName !== profile.name) {
    const names = "aliases" in data ? list(data.aliases, "aliases").map(alias)
      : model.aliases.filter(name => name !== oldName && !ordinalToken.test(name));
    setOrdinal(model, profile, ordinal, names);
  }
  for (const key of ["biography", "tags"] as const) if (key in data) profile[key] = list(data[key], key);
  for (const key of ["speakingStyle", "behavioralRules"] as const) if (key in data) {
    const persona = profile.persona!;
    if (key in profile) Object.assign(profile, { [key]: data[key] });
    persona[key] = data[key];
  }
  if (real) requireValue(data.consent === true && text(data.rights, "rights"), "真人档案须有实际授权，请填写 consent:true 和 rights");
  else requireValue(!("consent" in data), "虚构人物不得使用真人授权字段");
  if (!existing || "rights" in data) {
    const evidence = text(data.rights, "rights");
    profile.authorization = { ...profile.authorization, status: authorization, evidence };
    model.authorization = authorization;
  }
  if ("expiresAt" in data) {
    const expiresAt = text(data.expiresAt, "expiresAt");
    requireValue(real && Date.parse(expiresAt) > Date.now(), "仅真人可填写未来的授权截止时间");
    profile.authorization!.expiresAt = expiresAt;
  }
  if (real && profile.authorization?.expiresAt) requireValue(Date.parse(profile.authorization.expiresAt) > Date.now(), "原授权已过期");
  profile.updatedAt = now;
  const writes = new Map<string, Buffer>();
  if (!existing || "portraits" in data || "activateVersion" in data) {
    requireValue(!("activateVersion" in data && ("portraits" in data || "wardrobe" in data || "source" in data || "happyWanAngles" in data)), "回切版本和导入新版本不能混用");
    const set = "activateVersion" in data ? profile.portraitSets.find(item => item.version === data.activateVersion)
      : importSet(profile, data, parent, writes);
    requireValue(set && set.wardrobeHash && set.wardrobe?.id && set.wardrobeHash === shotIntentHash(set.wardrobe), "版本不存在或缺少服装封存凭证");
    for (const item of profile.portraitSets) item.active = item === set;
    profile.activeWardrobeId = String(set.wardrobe.id);
    if (set.provenanceFile) profile.provenanceFile = set.provenanceFile;
    if (!real && !("rights" in data) && set.importRights) profile.authorization = { status: authorization, evidence: set.importRights };
  } else requireValue(!["source", "happyWanAngles", "wardrobe", "reviewed"].some(key => key in data), "换装、变更选图或图片来源需要完整新图");
  return { model, profile, writes };
}
