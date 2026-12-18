import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { compilePromptShot, promptFieldPolicy, validatePromptContract, type PromptCompileOptions } from "@hyperreality/video-studio";
import { attachProductBindings, checkProductSelection, productPin, productSelectionMetadata, verifiedProduct } from "./product-binding.js";
import { productFixture } from "./product-binding.test-support.js";

const scope = { tenantId: "t-test", workspaceId: "w-test", projectId: "test-project" };
function shot(shotId: string, props: unknown) {
  const fields = Object.fromEntries(promptFieldPolicy("workloom.video-shot-card/v2", false).fields.map(f => [f.key, f.label + "完整内容"]));
  Object.assign(fields, { props, character: "无人物出镜", portraits: "NONE", negative: "不出现雪耳兔摆件",
    constraint: "16:9画幅，480p，24fps", timeline: "0秒到5秒", dialogue: "无台词" });
  const compile: PromptCompileOptions = {
    model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "test",
      modes: ["t2v", "r2v"], maxPromptChars: 25000, maxReferenceImages: 50, durationSec: { min: 2, max: 45 },
      resolutions: ["480p"], aspectRatios: ["16:9"] },
    delivery: { aspectRatio: "16:9", fps: 24, resolution: "480p", format: "mp4", generateAudio: true },
  };
  return { source: { shotId, duration: 5, fields }, compile };
}

describe("workshop product placement", () => {
  let dir: string;
  beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "product-bind-"))); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("matches names, aliases and exact model boundaries independently, preserves G7 order and read checks", () => {
    const { settings, data, sha256, revision, shop } = productFixture(dir, scope, scope.projectId, "photo");
    const pin = productPin(settings)!;
    checkProductSelection(pin, scope);
    const shots = ["雪耳兔摆件", "桌面摆着雪耳兔", "左侧 kit+2 (A)", ["Ｐ２  pRO"],
      { string: "拿起 A-6" }, "A-67", "XＰ2 PRO", "茶几", "Kit222 a", "不出现雪耳兔摆件"].map((value, i) => shot("S" + i, value));
    const id = attachProductBindings(pin, scope, 1, shots)!;
    const selected = shots.slice(0, 5).map(s => s.source.shotId);
    expect(shots.filter(s => s.compile.productReference).map(s => s.source.shotId)).toEqual(selected);
    expect(shop.impacts({ revisionId: revision.revisionId }).map(s => s.shotId)).toEqual(selected);
    const again = shots.map(s => {
      const result = compilePromptShot(s.source, s.compile);
      expect(result.hardErrors).toEqual([]);
      expect(result.contract.fieldCount).toBe(25);
      expect(result.contract.request.inputMode).toBe(s.compile.productReference ? "reference-image" : "text");
      return { source: { ...s.source, fields: result.fieldValues }, compile: shot(s.source.shotId, "").compile };
    });
    expect(attachProductBindings(pin, scope, 1, again, id)).toBe(id);
    expect(again.map(s => s.compile.assets)).toEqual(shots.map(s => s.compile.assets));
    const read = { scope, round: 1, bindingId: id, env: settings, shotId: "S0", shots: again.map(s => s.source),
      field: again[0]!.source.fields.productReferences, product: again[0]!.compile.productReference };
    expect(verifiedProduct(read)).toMatchObject({ url: "data:image/jpeg;base64," + data.toString("base64"), purpose: { sha256 } });
    expect(() => verifiedProduct({ ...read, round: 2 })).toThrow("PRODUCT_BINDING_CHANGED");
    expect(() => verifiedProduct({ ...read, field: {} })).toThrow("PRODUCT_REFERENCE_CHANGED");
    expect(() => verifiedProduct({ ...read, shots: read.shots.slice().reverse() })).toThrow("PRODUCT_BINDING_CHANGED");
    expect(() => verifiedProduct({ ...read, shotId: "S7" })).toThrow("PRODUCT_REFERENCE_CHANGED");
    const first = again[0]!;
    const contract = compilePromptShot(first.source, first.compile).contract;
    contract.productReference!.packId = "changed";
    expect(validatePromptContract(contract).valid).toBe(false);
    first.compile.assets = [];
    expect(compilePromptShot(first.source, first.compile).hardErrors.map(e => e.code)).toContain("HARD_PRODUCT_ASSET_MISMATCH");
  });

  it("fails closed on a missing or cross-scope product, view, partial config and zero matches", () => {
    const { settings } = productFixture(dir, scope, scope.projectId);
    expect(productPin({ EDIT_ASSET_WORKSHOP_ROOT: dir })).toBeUndefined();
    expect(() => productPin({ ...settings, EDIT_PRODUCT_ASSET_ID: undefined })).toThrow("PRODUCT_CONFIG_INVALID");
    const pin = productPin(settings)!;
    for (const key of ["tenantId", "workspaceId", "projectId"]) {
      expect(() => checkProductSelection(pin, { ...scope, [key]: "other" })).toThrow("PRODUCT_REVISION_UNAVAILABLE");
    }
    expect(() => checkProductSelection({ ...pin, view: "rear" }, scope)).toThrow("PRODUCT_VIEW_UNAVAILABLE");
    expect(() => attachProductBindings(pin, scope, 1, [shot("S1", "玻璃杯")])).toThrow("PRODUCT_SHOT_MISSING");
    const input = shot("S2", "玻璃杯");
    const forged = { ...input.source, fields: { ...input.source.fields, productReferences: { description: "雪耳兔" } } };
    expect(compilePromptShot(forged, input.compile).hardErrors.map(e => e.code)).toContain("HARD_PRODUCT_PROJECTION_MISMATCH");
  });

  it("binds G1 metadata to the same service-controlled digest, including project starts and same-run resumes", () => {
    const { settings } = productFixture(dir, scope, scope.projectId);
    const pin = productPin(settings)!;
    const client = { brief: { duration: 30 }, _requiredProductSelection: "client override" };
    const snapshot = productSelectionMetadata(client, pin, false);
    expect(snapshot).toEqual({ brief: client.brief, _requiredProductSelection: pin.digest });
    expect(client._requiredProductSelection).toBe("client override");
    expect(JSON.stringify(snapshot)).not.toContain(dir);
    expect(productSelectionMetadata(snapshot, pin, true)).toEqual(snapshot);
    expect(() => productSelectionMetadata(snapshot, undefined, true)).toThrow("PRODUCT_RESUME_CONFIG_CHANGED");
    expect(() => productSelectionMetadata(snapshot, productPin({ ...settings, EDIT_PRODUCT_VIEW: "front" }), true))
      .toThrow("PRODUCT_RESUME_CONFIG_CHANGED");
    const empty = productSelectionMetadata(client, undefined, false);
    expect(empty).toEqual({ brief: client.brief });
    expect(() => productSelectionMetadata(empty, pin, true)).toThrow("PRODUCT_RESUME_CONFIG_CHANGED");
    expect(productSelectionMetadata(empty, undefined, true)).toEqual(empty);
  });

  it.each(["png", "generated"])("rejects %s in the service before any model call", kind => {
    const { settings } = productFixture(dir, scope, scope.projectId, kind === "png" ? "photo" : "generated",
      kind === "png" ? "png" : "mjpeg");
    expect(() => checkProductSelection(productPin(settings)!, scope))
      .toThrow(kind === "png" ? "HAPPYWAN_REFERENCE_INVALID" : "PRODUCT_REVISION_UNAVAILABLE");
  });
});
