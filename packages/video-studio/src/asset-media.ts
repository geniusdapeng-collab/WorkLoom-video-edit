/** Byte-only local asset inspection. Inventory access, factual evidence and
 * publication stay with the caller. The scores below are visual hints only. */
import { computeProductPhotoDHash, PRODUCT_PHOTO_COVERAGE_POLICY } from "./product-photo-coverage.js";
import { sceneHash } from "./scene-image.js";
import { checkBatch, checkMedia, decodeRaster, resizeRaster, type Raster } from "./asset-media-raster.js";

export { deriveAssetMedia, verifyAssetMedia, type AssetMediaRecipe, type AssetMediaResult } from "./asset-media-derive.js";

const columns = 36, rows = 32;

function luminance(image: Raster) {
  const gray = new Uint8Array(image.width * image.height);
  for (let i = 0; i < gray.length; i++) {
    const k = i * 4, p = image.pixels;
    const y = 0.299 * p[k]! + 0.587 * p[k + 1]! + 0.114 * p[k + 2]!;
    gray[i] = Math.round(128 + (y - 128) * p[k + 3]! / 255);
  }
  return gray;
}

function analyze(data: Buffer) {
  const image = decodeRaster(data);
  const grid = resizeRaster(image, columns, rows);
  const gray = luminance(grid);
  const small = resizeRaster(grid, 9, 8);
  const meanLuma = gray.reduce((sum, n) => sum + n, 0) / gray.length;
  const contrast = Math.sqrt(gray.reduce((sum, n) => sum + (n - meanLuma) ** 2, 0) / gray.length);
  let edgeStrength = 0, edgeCount = 0;
  const edges = new Uint8Array(gray.length);
  for (let y = 1; y < rows - 1; y++) for (let x = 1; x < columns - 1; x++) {
    const i = y * columns + x;
    const gradient = Math.hypot(gray[i + 1]! - gray[i - 1]!, gray[i + columns]! - gray[i - columns]!);
    edgeStrength += gradient;
    if (gradient >= Math.max(12, contrast * 0.65)) {
      edges[i] = 1;
      edgeCount++;
    }
  }
  let visible = 0;
  for (let i = 3; i < image.pixels.length; i += 4) if (image.pixels[i]) visible++;
  const issues: string[] = [];
  if (visible === 0 || contrast < 3) issues.push("EMPTY_OR_FLAT");
  const quality = { issues, meanLuma, contrast, visibleFraction: visible / (image.width * image.height),
    edgeStrength: edgeStrength / ((columns - 2) * (rows - 2)) };
  const report = { sha256: sceneHash(data), width: image.width, height: image.height,
    visualHash: computeProductPhotoDHash(luminance(small)), thumbnailRGBA: small.pixels.toString("base64"), quality };
  return { report, edges, edgeCount };
}

export function inspectAssetMedia(data: Buffer) {
  return analyze(data).report;
}

export type AssetMediaInspection = ReturnType<typeof inspectAssetMedia>;

/** dHash alone collapses very different colors and flat backgrounds to the
 * same value. Confirm the distance on a spatial RGBA grid as well. */
export function compareAssetMedia(a: AssetMediaInspection, b: AssetMediaInspection) {
  const left = Buffer.from(a.thumbnailRGBA, "base64"), right = Buffer.from(b.thumbnailRGBA, "base64");
  checkMedia(left.length === 288 && right.length === 288 && [a, b].every(row =>
    /^[a-f0-9]{16}$/.test(row.visualHash) && /^[a-f0-9]{64}$/.test(row.sha256)), "FEATURES");
  let hamming = 0;
  for (let bits = BigInt("0x" + a.visualHash) ^ BigInt("0x" + b.visualHash); bits; bits &= bits - 1n) hamming++;
  let delta = 0;
  for (let i = 0; i < left.length; i++) delta += Math.abs(left[i]! - right[i]!);
  const colorDelta = delta / left.length;
  const aspect = Math.min(a.width * b.height, a.height * b.width) / Math.max(a.width * b.height, a.height * b.width);
  const exact = a.sha256 === b.sha256;
  const duplicate = exact || (aspect >= 0.99 && colorDelta <= 6 && hamming <= PRODUCT_PHOTO_COVERAGE_POLICY.maxHammingDistance);
  const score = exact ? 1 : Math.min(0.99999, 0.4 * (1 - hamming / 64) + 0.5 / (1 + colorDelta / 28) + 0.1 * aspect);
  return { score, duplicate, exact, hamming, colorDelta };
}

export interface AssetMediaView {
  id: string;
  view: string;
  data: Buffer;
  time?: "day" | "night";
}

function label(value: string) {
  checkMedia(typeof value === "string" && value.trim().length > 0 && value.length <= 128 && !/\p{Cc}/u.test(value), "LABEL");
  return value.trim();
}

function angle(view: string) {
  const name = label(view);
  return name === "three-quarter" ? "threeQuarter" : name;
}

function batch(items: readonly AssetMediaView[]) {
  checkMedia(Array.isArray(items) && items.length <= 24, "BATCH_COUNT");
  const ids = new Set<string>();
  for (const item of items) {
    const id = label(item?.id);
    label(item.view);
    checkMedia(!ids.has(id) && id === item.id, "ID");
    ids.add(id);
    checkMedia(item.time === undefined || item.time === "day" || item.time === "night", "TIME");
  }
  checkBatch(items.map(item => item.data), 80_000_000);
}

/** Use on an already scoped and exact-filtered candidate set. Repeated views
 * are deferred only if requested. Duplicate files stay discoverable. */
export function searchAssetMedia(query: Buffer, items: readonly AssetMediaView[], diverseViews = false) {
  batch(items);
  const reference = inspectAssetMedia(query);
  const ranked = items.map(item => {
    const info = inspectAssetMedia(item.data);
    return { id: item.id, view: item.view, info, ...compareAssetMedia(reference, info) };
  }).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  const selected: typeof ranked = [];
  const results = ranked.map(row => {
    const { info, ...match } = row;
    const duplicateOf = selected.find(other => compareAssetMedia(info, other.info).duplicate)?.id;
    const deferred = !!duplicateOf || (diverseViews && selected.some(other => angle(other.view) === angle(row.view)));
    if (!deferred) selected.push(row);
    return { ...match, sha256: info.sha256, quality: info.quality, duplicateOf, deferred };
  });
  return results.sort((a, b) => Number(a.deferred) - Number(b.deferred));
}

type Analysis = ReturnType<typeof analyze>;

/** Symmetric edge overlap with one-cell tolerance, for the *same* viewpoint.
 * No claim of 3D continuity or identity matching between different cameras. */
function overlap(a: Analysis, b: Analysis) {
  if (Math.min(a.edgeCount, b.edgeCount) < 10) return null;
  const hits = (from: Analysis, to: Analysis) => {
    let count = 0;
    for (let i = 0; i < from.edges.length; i++) {
      if (!from.edges[i]) continue;
      for (let j = -columns; j <= columns; j += columns) {
        if (to.edges[i + j - 1] || to.edges[i + j] || to.edges[i + j + 1]) {
          count++;
          break;
        }
      }
    }
    return count / from.edgeCount;
  };
  return Math.min(hits(a, b), hits(b, a));
}

export function auditAssetViews(items: readonly AssetMediaView[], requiredViews: readonly string[],
  options: { minWidth?: number; minHeight?: number } = {}) {
  batch(items);
  checkMedia(Array.isArray(requiredViews) && requiredViews.length <= 24, "VIEWS");
  const required = new Set(requiredViews.map(angle));
  const { minWidth = 1, minHeight = 1 } = options;
  checkMedia([minWidth, minHeight].every(n => Number.isInteger(n) && n >= 1 && n <= 16000), "RESOLUTION");
  const accepted: Array<{ id: string; view: string; time?: AssetMediaView["time"]; analysis: Analysis }> = [];
  const duplicates: Array<{ id: string; duplicateOf: string }> = [];
  const pairs: Array<{ id: string; reference: string; overlap: number | null; lumaDelta: number; issues: string[] }> = [];
  const checks = items.map(({ id, view, time, data }) => {
    const analysis = analyze(data);
    const { report } = analysis;
    const issues = [...report.quality.issues];
    if (report.width < minWidth || report.height < minHeight) issues.push("RESOLUTION");
    const duplicate = accepted.find(row => compareAssetMedia(report, row.analysis.report).duplicate);
    if (duplicate) {
      duplicates.push({ id, duplicateOf: duplicate.id });
      issues.push(report.sha256 === duplicate.analysis.report.sha256 ? "DUPLICATE" : "NEAR_DUPLICATE");
    }
    const reference = accepted.find(row => row.view === angle(view));
    if (reference) {
      const alignment = overlap(reference.analysis, analysis);
      const lumaDelta = report.quality.meanLuma - reference.analysis.report.quality.meanLuma;
      const warnings = [];
      if (alignment === null || alignment < 0.62) warnings.push("CHECK_ALIGNMENT");
      if (time && reference.time && time !== reference.time) {
        if ((time === "day" ? lumaDelta : -lumaDelta) < 15) warnings.push("CHECK_DAY_NIGHT");
      } else if (time === reference.time && Math.abs(lumaDelta) > 32) warnings.push("EXPOSURE_DRIFT");
      pairs.push({ id, reference: reference.id, overlap: alignment, lumaDelta, issues: warnings });
      issues.push(...warnings);
    }
    if (!issues.length) {
      accepted.push({ id, view: angle(view), time, analysis });
      required.delete(angle(view));
    }
    return { id, view, time, sha256: report.sha256, quality: report.quality, issues };
  });
  return { checks, duplicates, pairs, gaps: [...required], reviewRequired: true as const };
}
