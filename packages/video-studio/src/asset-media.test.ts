import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { sceneHash } from "./scene-image.js";
import { decodeRaster, encodeRaster } from "./asset-media-raster.js";
import {
  auditAssetViews, compareAssetMedia, deriveAssetMedia, inspectAssetMedia, searchAssetMedia, verifyAssetMedia,
  type AssetMediaRecipe,
} from "./asset-media.js";

type Color = [number, number, number, number];
const white: Color = [255, 255, 255, 255], blue: Color = [0, 40, 160, 255];
const clear: Color = [0, 0, 0, 0], red: Color = [255, 0, 0, 255];

function fixture(width: number, height: number, color: (x: number, y: number) => Color) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.set(color(x, y), (y * width + x) * 4);
  return encodeRaster({ width, height, pixels });
}

function pixel(data: Buffer, x: number, y: number) {
  const { pixels, width } = decodeRaster(data);
  const p = (width * y + x) * 4;
  return [...pixels.subarray(p, p + 4)];
}

const label = fixture(72, 64, (x, y) => (x > 9 && x < 60 && y > 8 && y < 55 && !(x === 21 && y === 23)) ? blue : white);
const plain = fixture(72, 64, () => white);
const transparent = fixture(72, 64, () => clear);
const varied = fixture(72, 64, (x, y) => (x > 9 && x < 60 && y > 8 && y < 55) ? [1, 40, 160, 255] : white);
const reversed = fixture(72, 64, x => x < 36 ? white : red);

describe("asset media local inspection", () => {
  it("decodes real JPEG and PNG content and retains the original source fingerprint", () => {
    const jpg = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", [
      "-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=1",
      "-threads", "1", "-frames:v", "1", "-f", "mjpeg", "pipe:1",
    ], { env: { PATH: process.env.PATH } });
    expect(jpg.status).toBe(0);
    const result = inspectAssetMedia(jpg.stdout);
    expect(result).toMatchObject({ sha256: sceneHash(jpg.stdout), width: 640, height: 360, quality: { issues: [] } });
    expect(result.visualHash).toMatch(/^[0-9a-f]{16}$/);
    expect(inspectAssetMedia(label)).toMatchObject({ width: 72, height: 64, quality: { issues: [] } });
    expect(inspectAssetMedia(transparent).quality).toMatchObject({ issues: ["EMPTY_OR_FLAT"], visibleFraction: 0 });
  });

  it("rejects damaged, oversized or multi-image payloads", () => {
    const badCrc = Buffer.from(label);
    badCrc[30] = 0;
    badCrc[31] = 0;
    const huge = Buffer.from(label);
    huge.writeUInt32BE(5000, 16);
    huge.writeUInt32BE(5000, 20);
    for (const data of [Buffer.alloc(0), Buffer.from("file:///path.jpg"), label.subarray(0, -1), badCrc,
      Buffer.concat([label, label]), huge]) expect(() => inspectAssetMedia(data)).toThrow();
  });

  it("uses spatial colors in addition to dHash and ranks exact bytes before near duplicates", () => {
    const solid = inspectAssetMedia(plain);
    const other = inspectAssetMedia(fixture(72, 64, () => blue));
    expect(solid.visualHash).toBe(other.visualHash);
    expect(compareAssetMedia(solid, other).duplicate).toBe(false);
    const found = searchAssetMedia(label, [
      { id: "A", view: "front", data: varied }, { id: "B", view: "front", data: label },
      { id: "C", view: "side", data: reversed },
    ], true);
    expect(found.map(match => match.id)).toEqual(["B", "C", "A"]);
    expect(found[0]).toMatchObject({ score: 1, exact: true });
    expect(found[2]).toMatchObject({ duplicate: true, exact: false, duplicateOf: "B" });
  });

  it("does not count the same view twice, treats missing closeup as a gap and reconciles angle vocabulary", () => {
    const rows = [
      { id: "半侧", view: "three-quarter", data: label }, { id: "背面", view: "back", data: label },
      { id: "正面", view: "front", data: varied }, { id: "空白", view: "side", data: plain },
    ];
    const required = ["threeQuarter", "front", "back", "side", "closeup"];
    const result = auditAssetViews(rows, required);
    expect(result.gaps).toEqual(["front", "back", "side", "closeup"]);
    expect(result.duplicates).toEqual([{ id: "背面", duplicateOf: "半侧" }, { id: "正面", duplicateOf: "半侧" }]);
    expect(result.reviewRequired).toBe(true);
    expect(auditAssetViews([rows[0]!], required, { minWidth: 73 }).gaps).toEqual(required);
    expect(auditAssetViews([], required).gaps).toEqual(required);
  });

  it("checks the same camera across time for structural alignment and expected light direction", () => {
    const dark = fixture(72, 64, (x, y) => (x > 9 && x < 60 && y > 8 && y < 55) ? [0, 20, 80, 255] : [125, 125, 125, 255]);
    const result = auditAssetViews([
      { id: "1", view: "entrance", data: label, time: "day" },
      { id: "2", view: "entrance", data: dark, time: "night" },
      { id: "3", view: "entrance", data: reversed, time: "night" },
      { id: "4", view: "entrance", data: dark, time: "day" },
    ], ["entrance"]);
    expect(result.pairs[0]?.issues).toEqual([]);
    expect(result.pairs[1]?.issues).toContain("CHECK_ALIGNMENT");
    expect(result.pairs[2]?.issues).toContain("EXPOSURE_DRIFT");
    expect(auditAssetViews([
      { id: "1", view: "entrance", data: dark, time: "day" },
      { id: "2", view: "entrance", data: label, time: "night" },
    ], []).pairs[0]?.issues).toContain("CHECK_DAY_NIGHT");
  });

  it("bounds the batch before decoding and rejects ambiguous keys", () => {
    const row = { id: "图1", view: "front", data: label };
    expect(() => auditAssetViews([row, row], [])).toThrow("ASSET_MEDIA_ID");
    expect(() => auditAssetViews([{ ...row, view: " " }], [])).toThrow("ASSET_MEDIA_LABEL");
    expect(() => auditAssetViews(Array(25).fill(row), [])).toThrow("ASSET_MEDIA_BATCH_COUNT");
    expect(() => auditAssetViews([row], [], { minWidth: NaN })).toThrow("ASSET_MEDIA_RESOLUTION");
  });
});

describe("asset media production and replay", () => {
  it("retains pixels and moves lock coordinates on an unscaled crop", () => {
    const original = Buffer.from(label);
    const result = deriveAssetMedia([label], { op: "crop", box: [10, 10, 40, 40], protect: [[20, 22, 3, 3]] });
    expect(result.receipt).toMatchObject({ width: 40, height: 40, mime: "image/png", protectedAreas: [{ box: [10, 12, 3, 3] }] });
    expect(pixel(result.data, 11, 13)).toEqual(white);
    expect(pixel(result.data, 12, 13)).toEqual(blue);
    expect(label.equals(original)).toBe(true);
    expect(() => deriveAssetMedia([label], { op: "crop", box: [10, 10, 40, 40], protect: [[5, 5, 10, 10]] }))
      .toThrow("ASSET_MEDIA_PROTECTED");
  });

  it("removes only reachable matte, preserving enclosed white detail and locked border pixels", () => {
    const cut = deriveAssetMedia([label], { op: "cutout", protect: [[0, 0, 2, 3]] });
    expect(pixel(cut.data, 0, 0)).toEqual(white);
    expect(pixel(cut.data, 2, 0)).toEqual(clear);
    expect(pixel(cut.data, 21, 23)).toEqual(white);
    expect(pixel(cut.data, 20, 23)).toEqual(blue);
    expect(deriveAssetMedia([cut.data], { op: "cutout" }).data.equals(cut.data)).toBe(true);
    expect(() => deriveAssetMedia([plain], { op: "cutout" })).toThrow("ASSET_MEDIA_MATTE");
    expect(() => deriveAssetMedia([transparent], { op: "cutout" })).toThrow("ASSET_MEDIA_EMPTY");
  });

  it("downsamples premultiplied colors and respects opaque locks after reduction", () => {
    const fg = fixture(4, 4, x => x === 0 ? [255, 255, 255, 0] : blue);
    const composite = deriveAssetMedia([plain, fg], {
      op: "composite", layers: [{ box: [10, 20, 2, 2], protect: [[2, 0, 2, 4]] }],
    });
    expect(composite.receipt.protectedAreas[0]?.box).toEqual([11, 20, 1, 2]);
    expect(pixel(composite.data, 11, 20)).toEqual(blue);
    expect(pixel(composite.data, 10, 20)).toEqual([127, 147, 207, 255]);
    expect(() => deriveAssetMedia([plain, fg], {
      op: "composite", layers: [{ box: [10, 20, 2, 2], protect: [[0, 0, 1, 1]] }],
    })).toThrow("ASSET_MEDIA_TRANSPARENT_LOCK");
  });

  it("rejects every layer that changes a protected area or adds no visible pixels", () => {
    const blueLayer = fixture(8, 8, () => blue);
    const redLayer = fixture(8, 8, () => red);
    expect(() => deriveAssetMedia([plain, blueLayer], { op: "composite", protect: [[0, 0, 1, 1]],
      layers: [{ box: [0, 0, 8, 8] }] })).toThrow("ASSET_MEDIA_PROTECTED");
    expect(() => deriveAssetMedia([plain, blueLayer, redLayer], { op: "composite", layers: [
      { box: [0, 0, 8, 8], protect: [[0, 0, 4, 4]] }, { box: [2, 2, 8, 8] },
    ] })).toThrow("ASSET_MEDIA_PROTECTED");
    expect(() => deriveAssetMedia([plain, transparent], { op: "composite", layers: [{ box: [0, 0, 72, 64] }] }))
      .toThrow("ASSET_MEDIA_NO_CHANGE");
    const result = deriveAssetMedia([plain, blueLayer, redLayer], { op: "composite", layers: [
      { box: [0, 0, 8, 8], protect: [[0, 0, 4, 4]] }, { box: [4, 4, 8, 8] },
    ] });
    expect(pixel(result.data, 2, 2)).toEqual(blue);
    expect(pixel(result.data, 5, 5)).toEqual(red);
  });

  it("replays from the real inputs, rejects changed bytes, source and forged recipe assertions", () => {
    const result = deriveAssetMedia([label], { op: "crop", box: [0, 0, 60, 40] });
    expect(verifyAssetMedia([label], { ...result, receipt: JSON.parse(JSON.stringify(result.receipt)) })).toBe(true);
    expect(verifyAssetMedia([varied], result)).toBe(false);
    expect(verifyAssetMedia([label], { ...result, data: plain })).toBe(false);
    expect(verifyAssetMedia([label], { ...result, data: plain,
      receipt: { ...result.receipt, outputSha256: sceneHash(plain) } })).toBe(false);
    expect(verifyAssetMedia([label], { ...result, receipt: { ...result.receipt, width: 61 } })).toBe(false);
  });

  it("rejects unrecognized inputs and unsafe geometry", () => {
    for (const invalid of [{ op: "other" }, { op: "cutout", tolerance: 129 }, { op: "cutout", url: "ignored" },
      { op: "crop", box: [-1, 0, 5, 5] }, { op: "crop", box: [0, 0, 73, 64] }, { op: "crop", box: [0, 0, 1.1, 3] },
      { op: "crop", box: [0, 0, 0, 0] }, { op: "cutout", protect: [[30, 20, 80, 90]] }]) {
      expect(() => deriveAssetMedia([label], invalid as AssetMediaRecipe)).toThrow(/ASSET_MEDIA_(RECIPE|BOX)/);
    }
    expect(() => deriveAssetMedia([label], { op: "composite", layers: [{ box: [0, 0, 2, 2] }] })).toThrow("ASSET_MEDIA_INPUTS");
    expect(() => deriveAssetMedia([label, reversed], { op: "composite", layers: [{ box: [0, 0, 42, 42] }] }))
      .toThrow("ASSET_MEDIA_SCALE");
    expect(() => deriveAssetMedia([label, fixture(2, 2, () => blue)], { op: "composite", layers: [{ box: [0, 0, 8, 8] }] }))
      .toThrow("ASSET_MEDIA_SCALE");
  });
});
