import type { ProductArchivePhoto, ProductArchiveSource } from "./product-archive.js";

/** 老档允许缺字段。计入覆盖的照片须有场景、主体证据和可追溯来源，visualHash 可选。 */
export interface ProductPhotoEvidence {
  scene?: string;
  /** 说明来源中的图注、型号、标牌等如何把这张图与目标商品或服务关联起来。 */
  subjectEvidence?: string;
  imageUrl?: string;
  sourceUrl?: string;
  /** 客户上传档案可用原始文件名、页码等代替网址。只作说明，不据此打开文件。 */
  localSource?: string;
  /** 64-bit difference hash encoded as exactly 16 hex digits, including leading zeroes. */
  visualHash?: string;
}

export interface ProductPhotoSearch {
  queries: string[];
  /** HTTP(S) source page URLs. Multiple pages on one host count once. */
  sources: string[];
  rejected: Array<{ url: string; reason: string }>;
  shortfallReason: string;
}

export interface ProductPhotoCoverageProfile {
  type?: "product" | "service" | "company" | "solution";
  source?: Partial<ProductArchiveSource>;
  photos?: readonly (Partial<ProductArchivePhoto> & ProductPhotoEvidence)[];
  photoSearch?: ProductPhotoSearch;
}

export interface ProductPhotoCoverage {
  status: "sufficient" | "insufficient" | "documented-shortfall" | "not-applicable";
  count: number;
  angles: string[];
  scenes: string[];
  issues: string[];
}

export const PRODUCT_PHOTO_COVERAGE_POLICY = {
  minPhotos: 10, minAngles: 3, minScenes: 3,
  minQueries: 3, minSources: 3, maxHammingDistance: 5
} as const;

/** Input is a decoded 9 × 8 grayscale raster in row order, without padding. */
export function computeProductPhotoDHash(gray: Uint8Array): string {
  if (!(gray instanceof Uint8Array) || gray.length !== 72) {
    throw new RangeError("商品配图 dHash 需要 9×8 的单通道灰度数据（72 字节）");
  }
  let hash = 0n;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const left = row * 9 + col;
      hash = (hash << 1n) | (gray[left]! > gray[left + 1]! ? 1n : 0n);
    }
  }
  return hash.toString(16).padStart(16, "0");
}

const angles = new Set<unknown>([
  "front", "three-quarter", "side", "rear", "detail", "action", "top"
] satisfies NonNullable<ProductArchivePhoto["angle"]>[]);

function clean(value: unknown): string {
  return typeof value === "string" ? value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/\s+/gu, " ") : "";
}

function key(value: string): string {
  return value.toLowerCase().replace(/[\p{P}\p{S}\s]/gu, "");
}

function meaningful(value: unknown): boolean {
  const label = key(clean(value));
  return /\p{L}/u.test(label)
    && !/^(?:na|none|null|unknown|undefined|tbd|todo|placeholder|notfound|notenough|unavailable|scene\d*)$/u.test(label)
    && !/^(?:无|暂无|待定|待补|未登记|未知|不详|占位|示例|未找到|找不到|不足|不够|无更多|没有更多|未找到更多|没有找到更多|场景\d*)$/u.test(label);
}

function webUrl(value: unknown): URL | null {
  if (typeof value !== "string" || !/^https?:\/\/[^\s/\\]/iu.test(value.trim()) || /[\s\\]/u.test(value.trim())) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    url.hash = "";
    return url;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** Remove one set bit at a time, stopping as soon as the distance exceeds the threshold. */
function nearDuplicate(left: bigint, right: bigint): boolean {
  let delta = left ^ right;
  for (let n = 0; n < PRODUCT_PHOTO_COVERAGE_POLICY.maxHammingDistance && delta; n++) delta &= delta - 1n;
  return delta === 0n;
}

function searchIssues(search: ProductPhotoSearch): string[] {
  const { minQueries, minSources } = PRODUCT_PHOTO_COVERAGE_POLICY;
  const issues: string[] = [];
  const queries = new Set<string>();
  const hosts = new Set<string>();
  for (const query of Array.isArray(search.queries) ? search.queries : []) {
    if (meaningful(query)) queries.add(clean(query).toLowerCase().split(/[\p{P}\p{S}\s]+/gu).sort().join(""));
  }
  for (const source of Array.isArray(search.sources) ? search.sources : []) {
    const host = webUrl(source)?.hostname.replace(/^www\./u, "").replace(/\.$/u, "");
    if (host) hosts.add(host);
  }
  if (queries.size < minQueries) issues.push(`photoSearch.queries 仅有 ${queries.size} 条独立检索，至少需要 ${minQueries} 条`);
  if (hosts.size < minSources) issues.push(`photoSearch.sources 仅有 ${hosts.size} 个不同来源，至少需要 ${minSources} 个`);
  if (!Array.isArray(search.rejected) || !search.rejected.length || Array.from(search.rejected).some(entry =>
    !webUrl(entry?.url) || !meaningful(entry?.reason))) {
    issues.push("photoSearch.rejected 至少登记一张被排除的图片，每条都须提供网址和排除原因");
  }
  if (!meaningful(search.shortfallReason)) issues.push("photoSearch.shortfallReason 须说明实际缺少的图片、角度或场景");
  return issues;
}

/**
 * Checks declared evidence only. The archive verifier still checks files, SHA-256, dimensions and source policy.
 * A documented shortfall reports the real counts and deficits. It never establishes visual identity or usage rights.
 */
export function assessProductPhotoCoverage(profile: ProductPhotoCoverageProfile): ProductPhotoCoverage {
  const { minPhotos, minAngles, minScenes } = PRODUCT_PHOTO_COVERAGE_POLICY;
  const result: ProductPhotoCoverage = { status: "insufficient", count: 0, angles: [], scenes: [], issues: [] };
  if (profile?.type === "company" || profile?.type === "solution") return { ...result, status: "not-applicable" };
  if (!profile || (profile.type !== undefined && profile.type !== "product" && profile.type !== "service")) {
    result.issues.push("商品或服务档案类型无效");
    return result;
  }
  const hashes = new Set<string>();
  const visuals: bigint[] = [];
  const imageUrls = new Set<string>();
  const pairs = new Set<string>();
  const scenes = new Map<string, string>();
  const photos: NonNullable<ProductPhotoCoverageProfile["photos"]> = Array.isArray(profile.photos) ? profile.photos : [];
  const uploaded = profile.source?.kind === "user-upload";
  for (const [index, photo] of photos.entries()) {
    const scene = clean(photo?.scene);
    const sha = typeof photo?.sha256 === "string" ? photo.sha256.toLowerCase() : "";
    const image = webUrl(photo?.imageUrl);
    const issues: string[] = [];
    const angle = photo?.angle;
    if (!angles.has(angle)) issues.push("angle 未登记有效角度");
    if (!meaningful(scene)) issues.push("scene 缺具体场景");
    if (!meaningful(photo?.subjectEvidence)) issues.push("subjectEvidence 缺主体关联证据");
    if (!image && !webUrl(photo?.sourceUrl) && !(uploaded && meaningful(photo?.localSource))) {
      issues.push(uploaded ? "缺有效 imageUrl、sourceUrl 或客户原件 localSource" : "缺有效 imageUrl 或 sourceUrl");
    }
    if (!/^[a-f0-9]{64}$/u.test(sha)) issues.push("sha256 格式无效");
    if (photo?.visualHash !== undefined && (typeof photo.visualHash !== "string" || !/^[a-f0-9]{16}$/iu.test(photo.visualHash))) {
      issues.push("visualHash 应为 16 位十六进制 dHash");
    }
    if (issues.length || !angle) {
      result.issues.push(`photos[${index}] 未计入，${issues.join("，")}`);
      continue;
    }
    const visual = photo.visualHash === undefined ? undefined : BigInt("0x" + photo.visualHash);
    const sceneKey = key(scene);
    const pair = `${angle}/${sceneKey}`;
    if (hashes.has(sha)) issues.push("sha256 重复");
    if (image && imageUrls.has(image.href)) issues.push("imageUrl 重复");
    if (visual !== undefined && visuals.some(previous => nearDuplicate(previous, visual))) issues.push("visualHash 近重复");
    if (pairs.has(pair)) issues.push("角度与场景组合重复");
    if (issues.length) {
      result.issues.push(`photos[${index}] 未计入，${issues.join("，")}`);
      continue;
    }
    hashes.add(sha);
    if (image) imageUrls.add(image.href);
    if (visual !== undefined) visuals.push(visual);
    pairs.add(pair);
    if (!result.angles.includes(angle)) result.angles.push(angle);
    if (!scenes.has(sceneKey)) scenes.set(sceneKey, scene);
  }
  result.count = pairs.size;
  result.scenes = [...scenes.values()];
  if (result.count >= minPhotos && result.angles.length >= minAngles && result.scenes.length >= minScenes) {
    result.status = "sufficient";
    return result;
  }
  if (result.count < minPhotos) result.issues.push(`有效配图 ${result.count}/${minPhotos} 张`);
  if (result.angles.length < minAngles) result.issues.push(`有效角度 ${result.angles.length}/${minAngles} 个`);
  if (result.scenes.length < minScenes) result.issues.push(`真实场景 ${result.scenes.length}/${minScenes} 个`);
  if (profile.photoSearch) {
    const missing = searchIssues(profile.photoSearch);
    if (!Array.isArray(profile.photos) || result.count !== photos.length) {
      missing.push("检索缺口只适用于已筛选的照片，请从 photos 移除未计入的图片并在 photoSearch.rejected 中记录");
    }
    if (!missing.length) result.status = "documented-shortfall";
    result.issues.push(...missing);
  } else {
    result.issues.push("缺少 photoSearch 检索记录与缺口说明");
  }
  return result;
}
