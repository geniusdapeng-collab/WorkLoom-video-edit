/** Local counterpart of Assets studio derive/composite, using Edit's native
 * integer [left, top, width, height] pixel coordinates. Inputs are ordered
 * from background to foreground. No source file is ever overwritten. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sceneHash, type SceneRect } from "./scene-image.js";
import { checkBatch, checkMedia, decodeRaster, encodeRaster, resizeRaster, type Raster } from "./asset-media-raster.js";

const coordinate = z.number().int().min(0).max(16000);
const length = coordinate.min(1);
const rectangle = z.tuple([coordinate, coordinate, length, length]);
const protect = z.array(rectangle).max(16).optional();
const channel = z.number().int().min(0).max(255);
const layerSpec = z.strictObject({ box: rectangle, protect });
const recipeSpec = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("crop"), box: rectangle, protect }),
  z.strictObject({ op: z.literal("cutout"), background: z.tuple([channel, channel, channel]).optional(),
    tolerance: channel.max(128).optional(), protect }),
  z.strictObject({ op: z.literal("composite"), layers: z.array(layerSpec).min(1).max(8), protect }),
]);

export type AssetMediaRecipe = z.infer<typeof recipeSpec>;
type Lock = { box: SceneRect; sha256: string; input: number };

function contains([x, y, w, h]: SceneRect, [left, top, width, height]: SceneRect) {
  return left >= x && top >= y && left + width <= x + w && top + height <= y + h;
}

function bounds(image: Raster): SceneRect {
  return [0, 0, image.width, image.height];
}

function rows(image: Raster, box: SceneRect, visit: (row: Buffer, index: number) => void) {
  checkMedia(contains(bounds(image), box), "BOX");
  const [x, y, w, h] = box;
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * image.width + x) * 4;
    visit(image.pixels.subarray(start, start + w * 4), row);
  }
}

function digest(image: Raster, box: SceneRect, opaque = false) {
  const hash = createHash("sha256");
  rows(image, box, row => {
    if (opaque) for (let p = 3; p < row.length; p += 4) checkMedia(row[p] === 255, "TRANSPARENT_LOCK");
    hash.update(row);
  });
  return hash.digest("hex");
}

function crop(image: Raster, box: SceneRect, locks: Lock[]): Raster {
  const [x, y, width, height] = box;
  checkMedia(contains(bounds(image), box), "BOX");
  for (const lock of locks) {
    checkMedia(contains(box, lock.box), "PROTECTED");
    lock.box = [lock.box[0] - x, lock.box[1] - y, lock.box[2], lock.box[3]];
  }
  const pixels = Buffer.alloc(width * height * 4);
  rows(image, box, (row, i) => row.copy(pixels, i * width * 4));
  return { width, height, pixels };
}

function cornerColor({ pixels, width }: Raster) {
  const bottom = pixels.length - width * 4;
  return [0, 1, 2].map(c => {
    const values = [0, width * 4 - 4, bottom, pixels.length - 4].map(k => pixels[k + c]!).sort((a, b) => a - b);
    return Math.floor((values[1]! + values[2]!) / 2);
  });
}

/** Flood only the edge-connected background. Enclosed highlights, white
 * lettering and locked labels are retained. No implicit chroma key. */
function cutout(image: Raster, recipe: Extract<AssetMediaRecipe, { op: "cutout" }>): Raster {
  const { width, height, pixels } = image;
  const n = width * height;
  let visible = 0, opaque = 0;
  for (let p = 3; p < pixels.length; p += 4) {
    if (pixels[p]) visible++;
    if (pixels[p] === 255) opaque++;
  }
  checkMedia(visible > 0, "EMPTY");
  if (opaque < n && !recipe.background && recipe.tolerance === undefined) return image;
  const blocked = new Uint8Array(n);
  for (const [x, y, w, h] of recipe.protect ?? []) {
    for (let j = y; j < y + h; j++) blocked.fill(1, j * width + x, j * width + x + w);
  }
  const bg = recipe.background ?? cornerColor(image);
  const tolerance = recipe.tolerance ?? 23;
  const queue = new Uint32Array(n);
  let tail = 0, removed = 0;
  function enqueue(i: number) {
    if (blocked[i]) return;
    blocked[i] = 1;
    const k = i * 4;
    if (pixels[k + 3]) {
      for (let c = 0; c < 3; c++) if (Math.abs(pixels[k + c]! - bg[c]!) > tolerance) return;
      removed++;
    }
    queue[tail++] = i;
  }
  for (let x = 0; x < width; x++) {
    enqueue(x);
    enqueue(n - width + x);
  }
  for (let y = 0; y < height; y++) {
    enqueue(y * width);
    enqueue((y + 1) * width - 1);
  }
  for (let head = 0; head < tail; head++) {
    const i = queue[head]!;
    pixels.fill(0, i * 4, i * 4 + 4);
    if (i % width) enqueue(i - 1);
    if ((i + 1) % width) enqueue(i + 1);
    if (i >= width) enqueue(i - width);
    if (i + width < n) enqueue(i + width);
  }
  checkMedia(removed > 0 && removed < visible, "MATTE");
  return image;
}

function composite(base: Raster, inputs: readonly Buffer[], layers: z.infer<typeof layerSpec>[], locks: Lock[]) {
  const output = { ...base, pixels: Buffer.from(base.pixels) };
  const dst = output.pixels;
  for (const [index, layer] of layers.entries()) {
    const [x, y, w, h] = layer.box;
    checkMedia(contains(bounds(base), layer.box), "BOX");
    const source = decodeRaster(inputs[index + 1]!);
    checkMedia(w <= source.width && h <= source.height && Math.round(w * source.height / source.width) === h, "SCALE");
    const fg = resizeRaster(source, w, h);
    for (const box of layer.protect ?? []) {
      checkMedia(contains(bounds(source), box), "BOX");
      const [l, t, bw, bh] = box;
      const left = Math.floor(l * w / source.width), top = Math.floor(t * h / source.height);
      const width = Math.ceil((l + bw) * w / source.width) - left;
      const height = Math.ceil((t + bh) * h / source.height) - top;
      locks.push({ input: index + 1, box: [x + left, y + top, width, height],
        sha256: digest(fg, [left, top, width, height], true) });
    }
    let changed = false;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const src = (j * w + i) * 4;
      const alpha = fg.pixels[src + 3]! / 255;
      if (!alpha) continue;
      const p = ((j + y) * base.width + x + i) * 4;
      const underneath = (1 - alpha) * dst[p + 3]! / 255;
      const total = alpha + underneath;
      for (let c = 0; c < 4; c++) {
        const value = Math.round(c === 3 ? total * 255 :
          (fg.pixels[src + c]! * alpha + dst[p + c]! * underneath) / total);
        if (dst[p + c] !== value) changed = true;
        dst[p + c] = value;
      }
    }
    checkMedia(changed, "NO_CHANGE");
    assertLocks(output, locks);
  }
  checkMedia(!dst.equals(base.pixels), "NO_CHANGE");
  return output;
}

function assertLocks(image: Raster, locks: Lock[]) {
  for (const lock of locks) checkMedia(digest(image, lock.box) === lock.sha256, "PROTECTED");
}

export function deriveAssetMedia(inputs: readonly Buffer[], request: AssetMediaRecipe) {
  const parsed = recipeSpec.safeParse(request);
  checkMedia(parsed.success, "RECIPE");
  const recipe = parsed.data;
  const count = recipe.op === "composite" ? 1 + recipe.layers.length : 1;
  checkMedia(Array.isArray(inputs) && inputs.length === count, "INPUTS");
  checkBatch(inputs, 24_000_000);
  const source = decodeRaster(inputs[0]!);
  const locks = (recipe.protect ?? []).map(box => ({ input: 0, box, sha256: digest(source, box) }));
  const output = recipe.op === "composite" ? composite(source, inputs, recipe.layers, locks)
    : recipe.op === "crop" ? crop(source, recipe.box, locks)
    : cutout(source, recipe);
  assertLocks(output, locks);
  const data = encodeRaster(output);
  const plan = { engine: "workloom.asset-media/v1" as const, recipe, inputSha256: inputs.map(sceneHash) };
  return { data, receipt: { ...plan, recipeHash: sceneHash(JSON.stringify(plan)), outputSha256: sceneHash(data),
    mime: "image/png" as const, width: output.width, height: output.height, protectedAreas: locks, reviewRequired: true as const } };
}

export type AssetMediaResult = ReturnType<typeof deriveAssetMedia>;

/** Verify by deterministic replay. This checks derivation, not ownership,
 * permission, product identity or final visual acceptance. */
export function verifyAssetMedia(inputs: readonly Buffer[], result: AssetMediaResult): boolean {
  if (!Buffer.isBuffer(result?.data) || !result.receipt || sceneHash(result.data) !== result.receipt.outputSha256) return false;
  const replay = deriveAssetMedia(inputs, result.receipt.recipe);
  return isDeepStrictEqual(replay.receipt, result.receipt) && replay.data.equals(result.data);
}
