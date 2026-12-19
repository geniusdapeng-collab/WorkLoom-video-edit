import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32, deflateSync } from "node:zlib";
import { sceneHash } from "./scene-image.js";
import {
  AssetWorkshop, type WorkshopDraftInput, type WorkshopPlanInput, type WorkshopRemoteRequest,
} from "./asset-workshop.js";

function sample(seed = 1, size = 240) {
  // Local generated pixels stand in for image inputs. No identity or product claims.
  const uint = (value: number) => { const n = Buffer.alloc(4); n.writeUInt32BE(value); return n; };
  const chunk = (tag: string, data: Buffer) => {
    const value = Buffer.concat([Buffer.from(tag), data]);
    return Buffer.concat([uint(data.length), value, uint(crc32(value))]);
  };
  const rows = Buffer.alloc(size * (size + 1));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++)
    rows[y * (size + 1) + x + 1] = ((y * seed + x) / 40) % 2 >= 1 ? 192 : seed;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([uint(size), uint(size), Buffer.from([8, 0, 0, 0, 0])])),
    chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const scope = { projectId: "film-a", purpose: "edit.reference" };
const product = { kind: "product" as const, assetId: "glass", fields: { skuId: "T35", packId: "B" } };
const picture = (view: string, seed = 1) => ({ view, origin: "photo" as const, evidence: "fixture", data: sample(seed) });
const image = picture("front");
const draft: WorkshopDraftInput = {
  ...product, purpose: scope.purpose, name: "产品 T35", requiredViews: ["front"], views: [image],
};
const review = { reviewer: "fixture", note: "check fixture identity" };
const request: WorkshopPlanInput = { ...scope, shots: [{ shotId: "s1", items: [{ ...product, views: ["front"] }] }] };
const row = { projectId: scope.projectId, shotId: "s1", ordinal: 0 };
const identity = { tenantId: "studio", workspaceId: "assets" };

describe("local workshop", () => {
  let root: string;
  let shop: AssetWorkshop;
  const publish = (input = draft) => shop.publish({ draftId: shop.draft(input).draftId, ...review });
  const lock = (plan = request, round = 1) => shop.bind({ ...plan, round, planHash: shop.plan(plan).planHash });
  const file = () => join(root, readdirSync(root)[0]!, "workshop.db");
  function teamBinding(data: Buffer) {
    const remote = { ...product, source: "assets" as const, revisionId: "private-team-rev", views: ["front"] };
    const plan = { ...scope, shots: [{ shotId: "s1", items: [remote] }] };
    let active = true;
    const live = new AssetWorkshop({ root, ...identity, resolveRemote() {
      if (!active) throw new Error("withdrawn");
      return { data, decisionId: "private-decision", useId: "private-use", sha256: sceneHash(data) };
    } });
    const binding = live.bind({ ...plan, round: 7, planHash: live.plan(plan).planHash });
    const key = { ...row, bindingId: binding.bindingId };
    return { live, key, withdraw: () => { active = false; } };
  }
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "video-workshop-")));
    shop = new AssetWorkshop({ root, ...identity });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("publishes three independent types, completes just one missing angle and reuses across projects", () => {
    const actor = { kind: "character" as const, assetId: "host", fields: { lookId: "summer" } };
    const space = { kind: "scene" as const, assetId: "place", fields: { spaceId: "shop", stateId: "day" } };
    const first = shop.draft({
      ...draft, ...actor, name: "host", views: [image, picture("three-quarter", 2), picture("side", 3), picture("back", 4)],
    });
    expect(first.gaps).toEqual(["closeup"]);
    expect(() => shop.publish({ draftId: first.draftId, ...review })).toThrow("WORKSHOP_VIEWS_MISSING");
    expect(() => shop.supplement({ draftId: first.draftId, views: [image] })).toThrow("WORKSHOP_NOT_MISSING");
    const second = shop.supplement({ draftId: first.draftId, views: [picture("closeup", 5)] });
    expect(second.gaps).toEqual([]);
    expect(shop.candidates(scope).map(item => item.draftId)).toEqual([second.draftId]);
    expect(shop.supplement({ draftId: first.draftId, views: [picture("closeup", 5)] }).draftId).toBe(second.draftId);
    expect(() => shop.supplement({ draftId: first.draftId, views: [picture("closeup", 6)] })).toThrow("WORKSHOP_SUPPLEMENT_CONFLICT");
    expect(second.views[1]?.view).toBe("threeQuarter");
    expect(shop.candidate({ draftId: first.draftId }).gaps).toEqual(["closeup"]);
    shop.publish({ draftId: second.draftId, ...review });
    expect(shop.candidates(scope)).toEqual([]);
    expect(() => shop.preview({ ...scope, draftId: first.draftId, view: "side" })).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE");
    publish();
    const scene = publish({ ...draft, ...space, name: "city", views: [{ ...picture("front", 6), origin: "generated" }] });
    expect(scene.truth).toBe("creative");
    const demand = { ...scope, shots: [{ shotId: "s1", items: [
      { ...actor, views: ["front", "three-quarter"] },
      { ...product, views: ["front"] },
      { ...space, views: ["front"] },
    ] }] };
    const a = lock(demand);
    const b = lock({ ...demand, projectId: "film-b" });
    expect(a.bindingId).not.toBe(b.bindingId);
    expect(a.shots).toEqual(b.shots);
    expect(a.shots[0]?.items.map(item => item.ordinal)).toEqual([0, 1, 2, 3]);
    expect(shop.read({ ...row, bindingId: a.bindingId, ordinal: 1 })).toEqual(sample(2));
    expect(() => shop.read({ ...row, bindingId: a.bindingId, projectId: "film-b" })).toThrow("WORKSHOP_PROJECT_MISMATCH");
    expect(shop.impacts({ revisionId: scene.revisionId, view: "front" }).map(r => r.projectId)).toEqual(["film-a", "film-b"]);
  });

  it("preserves exact identity, rejects ambiguous names, and merges only identical missing requirements", () => {
    publish();
    publish({ ...draft, assetId: "other", fields: { skuId: "T35", packId: "A" } });
    const alias = { kind: product.kind, name: "产品Ｔ３５", views: ["front"] };
    const plan = { ...scope, shots: ["s1", "s2"].map(shotId => ({ shotId, items: [alias, { ...product, views: ["back"] }] })) };
    expect(shop.plan(plan).gaps).toMatchObject([
      { code: "WORKSHOP_AMBIGUOUS", shotIds: ["s1", "s2"] },
      { code: "WORKSHOP_VIEW_MISSING", shotIds: ["s1", "s2"] },
    ]);
    expect(() => lock(plan)).toThrow("WORKSHOP_AMBIGUOUS");
    expect(shop.search({ ...scope, ...product })).toHaveLength(1);
    expect(shop.search({ ...scope, ...product, fields: { packId: "A" } })).toEqual([]);
    expect(shop.similar({ ...scope, ...product, data: image.data })).toMatchObject([{ assetId: "glass", exact: true }]);
    expect(JSON.stringify(shop.search({ ...scope, ...product }))).not.toContain("thumbnailRGBA");
  });

  it("does not turn a creative rendition into verified photography", () => {
    const synthetic: WorkshopDraftInput = { ...draft, views: [{ ...image, origin: "generated" }] };
    expect(() => shop.draft({ ...synthetic, truth: "factual" })).toThrow("WORKSHOP_PHOTO_REQUIRED");
    expect(() => shop.draft({ ...draft, views: [{ ...image, origin: "derived" }] })).toThrow("WORKSHOP_DERIVATION_MISSING");
    publish(synthetic);
    expect(shop.search({ ...scope, ...product, truth: "factual" })).toEqual([]);
  });

  it("admits traceable official product references without claiming photography or other asset identities", () => {
    const evidence = "https://manufacturer.example/products/T35";
    const view = { ...image, origin: "catalog" as const, evidence, parentSha256: sceneHash(image.data) };
    const input = { ...draft, views: [view], truth: "factual" as const };
    expect(() => shop.draft({ ...input, kind: "scene", fields: { spaceId: "shop", stateId: "day" } })).toThrow("WORKSHOP_CATALOG_EVIDENCE");
    for (const url of ["file:///tmp", "https://127.0.0.1", "https://person@manufacturer.example/", evidence + "?q=1", evidence + "#token"])
      expect(() => shop.draft({ ...input, views: [{ ...view, evidence: url }] })).toThrow("WORKSHOP_CATALOG_EVIDENCE");
    const converted = { ...view, data: sample(5) };
    expect(() => shop.draft({ ...input, views: [converted] })).toThrow("WORKSHOP_CATALOG_EVIDENCE");
    const v = publish({ ...input, views: [{ ...converted, recipe: "lossless conversion" }] });
    expect(v.views[0]).toMatchObject({ origin: "catalog", evidence, parentSha256: view.parentSha256 });
    expect(shop.read({ ...row, bindingId: lock().bindingId })).toEqual(converted.data);
  });

  it("checks sizes, required identities, duplicates, unsafe fields and empty plans before using them", () => {
    const claim = { field: "skuId", value: product.fields.skuId, evidence: "brochure, p1" };
    expect(() => shop.draft({ ...draft, claims: [claim, claim] })).toThrow("WORKSHOP_CLAIM_CONFLICT");
    expect(() => shop.draft({ ...draft, claims: [{ ...claim, value: "T36" }] })).toThrow("WORKSHOP_CLAIM_CONFLICT");
    expect(shop.draft({ ...draft, claims: [claim] }).claims).toEqual([claim]);
    expect(() => shop.draft({ ...draft, fields: { skuId: "T35" } })).toThrow("WORKSHOP_IDENTITY_INCOMPLETE");
    expect(() => shop.draft({ ...draft, views: [image, image] })).toThrow("WORKSHOP_DUPLICATE_VIEW");
    expect(() => shop.draft({ ...draft, views: [image, { ...image, view: "rear" }] })).toThrow("WORKSHOP_DUPLICATE_IMAGE");
    expect(() => shop.draft({ ...draft, views: [{ ...image, data: sample(4, 239) }] })).toThrow("WORKSHOP_LOW_RESOLUTION");
    expect(() => shop.draft({ ...draft, views: [{ ...image, data: Buffer.alloc(0) }] })).toThrow("WORKSHOP_INVALID");
    expect(() => shop.draft({ ...draft, requiredViews: Array.from({ length: 65 }, (_, k) => String(k)) })).toThrow("WORKSHOP_INVALID");
    const max = Array.from({ length: 64 }, (_, k) => String(k));
    expect(shop.draft({ ...draft, requiredViews: max, views: [] }).gaps).toEqual(max);
    expect(() => shop.draft({ ...draft, requiredViews: max })).toThrow("WORKSHOP_TOO_MANY_VIEWS");
    expect(() => shop.draft({ ...draft, assetId: "../outside" })).toThrow("WORKSHOP_INVALID");
    expect(() => shop.plan({ ...scope, shots: [] })).toThrow("WORKSHOP_INVALID");
    expect(() => shop.plan({ ...scope, shots: [...request.shots, ...request.shots] })).toThrow("WORKSHOP_DUPLICATE_SHOT");
    expect(() => shop.plan({ ...scope, shots: [{ shotId: "s1", items: [] }] })).toThrow("WORKSHOP_PLAN_SIZE");
  });

  it("keeps a flat image in the review queue without making it available as a real input", () => {
    const proposal = shop.draft({ ...draft, views: [picture("front", 192)] });
    expect(proposal.views[0]?.inspection.quality.issues).toContain("EMPTY_OR_FLAT");
    expect(() => shop.publish({ draftId: proposal.draftId, ...review })).toThrow("WORKSHOP_EMPTY_MEDIA");
    expect(shop.plan(request).ready).toBe(false);
  });

  it("replaces draft views without losing validated angles or resurrecting a retired draft", () => {
    const first = shop.draft({ ...draft, views: [image, picture("side", 3)] });
    const change = { draftId: first.draftId, view: picture("front", 2) };
    expect(() => shop.replaceView({ ...change, view: image })).toThrow("WORKSHOP_NOT_REPLACEABLE");
    expect(() => shop.replaceView({ ...change, view: picture("back", 2) })).toThrow("WORKSHOP_NOT_REPLACEABLE");
    const second = shop.replaceView(change);
    expect(shop.replaceView(change)).toEqual(second);
    expect(second.views[1]).toEqual(first.views[1]);
    expect(second.parentDraftId).toBe(first.draftId);
    expect(() => shop.replaceView({ ...change, view: picture("front", 5) })).toThrow("WORKSHOP_SUPPLEMENT_CONFLICT");
    expect(() => shop.publish({ draftId: first.draftId, ...review })).toThrow("WORKSHOP_REPLACED");
    const restored = shop.replaceView({ draftId: second.draftId, view: image });
    expect(restored.draftId).not.toBe(first.draftId);
    expect(shop.candidates(scope)).toEqual([restored]);
    shop.publish({ draftId: restored.draftId, ...review });
    expect(() => shop.replaceView({ ...change, draftId: restored.draftId })).toThrow("WORKSHOP_REPLACED");
    expect(shop.candidates(scope)).toEqual([]);
  });

  it("rechecks expiry for already bound views and blocks access without rewriting history", () => {
    const deadline = Date.now() + 60_000;
    const published = publish({ ...draft, expiresAt: new Date(deadline).toISOString() });
    const bound = lock();
    const clock = Date.now;
    try {
      Date.now = () => deadline;
      expect(shop.search({ ...scope, ...product })).toEqual([]);
      expect(() => shop.read({ ...row, bindingId: bound.bindingId })).toThrow("WORKSHOP_USE_DENIED");
      expect(() => shop.preview({ ...scope, revisionId: published.revisionId, view: "front" })).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE");
      expect(() => shop.bind({ ...request, round: 1, planHash: bound.planHash })).toThrow("WORKSHOP_USE_DENIED");
      expect(shop.impacts({ revisionId: published.revisionId })[0]?.bindingId).toBe(bound.bindingId);
    } finally { Date.now = clock; }
  });

  it("keeps variants separate, requires unique selection, and supersedes only an explicit live predecessor", () => {
    const original = publish();
    const other = publish({ ...draft, fields: { ...product.fields, packId: "C" }, views: [picture("front", 3)] });
    const byId = { kind: product.kind, assetId: product.assetId };
    const ambiguous = { ...scope, shots: [{ shotId: "s1", items: [{ ...byId, views: ["front"] }] }] };
    expect(shop.plan(ambiguous).gaps[0]?.code).toBe("WORKSHOP_AMBIGUOUS");
    expect(shop.preview({ ...scope, revisionId: original.revisionId, view: "front" })).toEqual(image.data);
    expect(shop.search({ ...scope, ...product })).toEqual([original]);
    const revise = { ...draft, previousRevisionId: original.revisionId, views: [picture("front", 4)] };
    expect(() => publish({ ...revise, fields: other.fields })).toThrow("WORKSHOP_VERSION_CONFLICT");
    expect(() => publish({ ...revise, purpose: "other" })).toThrow("WORKSHOP_VERSION_CONFLICT");
    expect(() => publish({ ...revise, projectId: scope.projectId })).toThrow("WORKSHOP_VERSION_CONFLICT");
    const replacement = publish({ ...revise, fields: { ...product.fields, packId: "D" } });
    expect(shop.search({ ...scope, ...byId })).toEqual([replacement, other]);
    expect(shop.search({ ...scope, ...product })).toEqual([]);
    expect(shop.search({ ...scope, ...product, revisionId: original.revisionId })).toEqual([original]);
  });

  it("enforces tenant, workspace, purpose and project restrictions for drafts, previews and locks", () => {
    const proposal = shop.draft({ ...draft, projectId: scope.projectId });
    const preview = { ...scope, draftId: proposal.draftId, view: "front" };
    expect(shop.preview(preview)).toEqual(image.data);
    expect(shop.candidates({ ...scope, projectId: "other" })).toEqual([]);
    expect(() => shop.preview({ ...preview, purpose: "other" })).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE");
    const version = shop.publish({ draftId: proposal.draftId, ...review });
    expect(() => shop.preview(preview)).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE");
    expect(() => shop.preview({ ...scope, revisionId: version.revisionId, view: "rear" })).toThrow("WORKSHOP_VIEW_UNKNOWN");
    const bound = lock();
    expect(shop.search({ ...scope, ...product, projectId: "other" })).toEqual([]);
    expect(shop.search({ ...scope, ...product, purpose: "other" })).toEqual([]);
    for (const changed of [{ workspaceId: "other" }, { tenantId: "other" }]) {
      const isolated = new AssetWorkshop({ root, ...identity, ...changed });
      expect(isolated.search({ ...scope, ...product })).toEqual([]);
      expect(() => isolated.binding({ projectId: scope.projectId, bindingId: bound.bindingId })).toThrow("WORKSHOP_NOT_FOUND");
      expect(() => isolated.candidate({ draftId: proposal.draftId })).toThrow("WORKSHOP_NOT_FOUND");
    }
    expect(() => shop.draft({ ...draft, expiresAt: new Date(0).toISOString() })).toThrow("WORKSHOP_EXPIRED");
  });

  it("rejects stale writes from a second host, freezes the old shot and allows a new round", () => {
    const old = publish();
    expect(publish()).toEqual(old);
    expect(() => shop.publish({ draftId: old.draftId, ...review, note: "changed" })).toThrow("WORKSHOP_REVIEW_CONFLICT");
    const binding = lock();
    const second = new AssetWorkshop({ root, ...identity });
    const proposal = { ...draft, previousRevisionId: old.revisionId, views: [picture("front", 2)] };
    const stale = second.draft({ ...proposal, name: "renamed" });
    const current = publish(proposal);
    expect(() => second.publish({ draftId: stale.draftId, ...review })).toThrow("WORKSHOP_VERSION_CONFLICT");
    expect(() => second.bind({ ...request, round: 2, planHash: binding.planHash })).toThrow("WORKSHOP_PLAN_CHANGED");
    expect(second.bind({ ...request, round: 1, planHash: binding.planHash })).toEqual(binding);
    expect(() => lock()).toThrow("WORKSHOP_LOCKED");
    expect(second.read({ ...row, bindingId: binding.bindingId })).toEqual(image.data);
    expect(() => shop.preview({ ...scope, revisionId: old.revisionId, view: "front" })).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE");
    expect(lock(request, 2).shots[0]?.items[0]?.revisionId).toBe(current.revisionId);
    expect(shop.impacts({ revisionId: old.revisionId })[0]?.round).toBe(1);
  });

  it("suspends one local angle, checks at use time and retains historical metadata", () => {
    const version = publish({ ...draft, views: [image, picture("side", 4)] });
    const binding = lock();
    const preview = { ...scope, revisionId: version.revisionId, view: "front" };
    expect(shop.preview(preview)).toEqual(image.data);
    const decision = { revisionId: version.revisionId, view: "front", reason: "wrong variant", reviewer: "fixture" };
    shop.suspend(decision);
    expect(shop.suspend(decision)).toEqual(decision);
    expect(() => shop.suspend({ ...decision, reason: "changed" })).toThrow("WORKSHOP_SUSPENSION_CONFLICT");
    expect(() => shop.read({ ...row, bindingId: binding.bindingId })).toThrow("WORKSHOP_SUSPENDED");
    expect(() => shop.preview(preview)).toThrow("WORKSHOP_SUSPENDED");
    expect(() => lock(request, 2)).toThrow("WORKSHOP_VIEW_MISSING");
    expect(shop.preview({ ...preview, view: "side" })).toEqual(sample(4));
    expect(shop.binding({ projectId: scope.projectId, bindingId: binding.bindingId })).toEqual(binding);
  });

  it("requires ordered, immutable, repeatable host receipts and ties diagnosis to a real bound input", () => {
    const { revisionId } = publish();
    const ref = { ...row, bindingId: lock().bindingId };
    const event = { ...ref, sha256: sceneHash(image.data), evidence: "receipt" };
    const enter = { ...event, stage: "submitted" as const };
    expect(() => shop.usage({ ...enter, sha256: "0".repeat(64) })).toThrow("WORKSHOP_WRONG_INPUT");
    expect(() => shop.usage({ ...event, stage: "adopted" })).toThrow("WORKSHOP_REVIEW_MISSING");
    const sent = shop.usage(enter);
    expect(shop.usage(enter)).toEqual(sent);
    expect(() => shop.usage({ ...enter, evidence: "changed" })).toThrow("WORKSHOP_CONFLICT");
    const source = { ...event, sha256: "a".repeat(64) };
    shop.usage({ ...source, stage: "received" });
    expect(() => shop.usage({ ...event, stage: "reviewed" })).toThrow("WORKSHOP_UNREVIEWED_OUTPUT");
    shop.usage({ ...source, stage: "reviewed" });
    shop.usage({ ...event, stage: "adopted", sha256: "f".repeat(64) });
    expect(shop.history(ref)).toHaveLength(4);
    const ask = { ...ref, text: "包装不对" };
    expect(shop.feedback(ask).cause).toBe("unresolved");
    expect(shop.feedback({ ...ask, archiveCorrect: false }).cause).toBe("archive");
    expect(shop.feedback({ ...ask, expectedRevisionId: "B" }).cause).toBe("selection");
    expect(shop.feedback({ ...ask, inputSha256: null }).cause).toBe("submission");
    expect(shop.feedback({ ...ask, archiveCorrect: true, expectedRevisionId: revisionId, sourceCorrect: false }).cause).toBe("generation");
    expect(shop.feedback({ ...ask, sourceCorrect: true, finalCorrect: false }).cause).toBe("edit");
    expect(shop.history(ref)).toHaveLength(10);
    expect(shop.read(ref)).toEqual(image.data);
  });

  it("keeps local inputs available during disconnection and never persists platform image data", () => {
    publish();
    const supplied = sample(6);
    let available = true;
    let bytes = supplied;
    let calls = 0;
    const fetched: WorkshopRemoteRequest[] = [];
    const connected = new AssetWorkshop({ root, ...identity, resolveRemote: req => {
      calls++;
      fetched.push(req);
      if (!available) throw new Error("private host diagnostic");
      return { data: bytes, decisionId: "grant-" + calls, sha256: sceneHash(bytes) };
    } });
    const provided = { ...product, source: "assets" as const, revisionId: "supplier-version", views: ["side"], truth: "factual" as const };
    const mixed = { ...scope, shots: [{ shotId: "s1", items: [{ ...product, views: ["front"] }, provided] }] };
    expect(shop.plan(mixed).gaps[0]?.code).toBe("WORKSHOP_REMOTE_UNAVAILABLE");
    const plan = connected.plan(mixed);
    expect(fetched[0]).toEqual({ ...scope, ...identity, ...product, revisionId: provided.revisionId, view: "side", truth: "factual" });
    const binding = connected.bind({ ...mixed, planHash: plan.planHash, round: 1 });
    expect(binding.shots[0]?.items[1]?.decisionId).toBe("grant-2");
    const remote = { ...row, bindingId: binding.bindingId, ordinal: 1 };
    expect(connected.read(remote)).toEqual(supplied);
    bytes = sample(7);
    expect(() => connected.read(remote)).toThrow("WORKSHOP_REMOTE_CHANGED");
    available = false;
    expect(() => connected.read(remote)).toThrow("WORKSHOP_REMOTE_UNVERIFIED");
    expect(() => shop.read(remote)).toThrow("WORKSHOP_REMOTE_UNAVAILABLE");
    expect(shop.read({ ...remote, ordinal: 0 })).toEqual(image.data);
    expect(shop.impacts({ revisionId: provided.revisionId, source: "assets" })).toHaveLength(1);
    const db = new DatabaseSync(file(), { readOnly: true });
    try {
      expect(db.prepare("SELECT sha FROM blob").all().map(r => r.sha)).toEqual([sceneHash(image.data)]);
    } finally { db.close(); }
  });

  it("denies local copies and claimed derivatives of bound team inputs, including after withdrawal or disconnection", () => {
    const { live, key, withdraw } = teamBinding(image.data);
    const data = live.read(key);
    const sha256 = sceneHash(data);
    live.recordDelivery({ ...key, decisionId: "private-decision", useId: "private-use", sha256 });
    withdraw();
    expect(() => live.read(key)).toThrow("WORKSHOP_REMOTE_UNVERIFIED");
    const offline = new AssetWorkshop({ root, ...identity });
    const input = { ...draft, projectId: "another-project", purpose: "another-purpose", assetId: "another-name" };
    for (const view of [
      { ...image, data },
      { ...image, origin: "generated" as const },
      { ...image, origin: "derived" as const, parentSha256: "a".repeat(64), recipe: "misleading parent" },
      { ...picture("front", 2), origin: "derived" as const, parentSha256: sha256, recipe: "crop" },
      { ...picture("front", 2), origin: "catalog" as const, parentSha256: sha256, recipe: "jpeg",
        evidence: "https://manufacturer.example/catalog" },
    ]) {
      // The denial discloses no project, platform, hash, or grant data.
      expect(() => offline.draft({ ...input, views: [view] })).toThrow(/^WORKSHOP_USE_DENIED$/);
    }
    expect(() => offline.draft({ ...draft, views: [picture("front", 3), { ...image, view: "back" }] }))
      .toThrow("WORKSHOP_USE_DENIED");
    expect(offline.candidates(scope)).toEqual([]);
    const db = new DatabaseSync(file(), { readOnly: true });
    try {
      for (const name of ["draft", "blob", "revision"]) expect(db.prepare("SELECT count(*) AS n FROM " + name).get()?.n).toBe(0);
    } finally { db.close(); }
    // The policy sees only records in this exact tenant/workspace. A different workspace
    // receives neither information about the binding nor a veto over its own source.
    for (const change of [{ tenantId: "other" }, { workspaceId: "other" }]) {
      const other = new AssetWorkshop({ root, ...identity, ...change });
      expect(other.draft(draft).views[0]?.sha256).toBe(sha256);
    }
  });

  it("checks drafts at publication after a competing binding and prevents partial additions or swaps", () => {
    const front = shop.draft(draft);
    const missing = shop.draft({ ...draft, views: [] });
    const other = shop.draft({ ...draft, views: [picture("front", 3)] });
    teamBinding(image.data);
    expect(() => shop.publish({ draftId: front.draftId, ...review })).toThrow("WORKSHOP_USE_DENIED");
    expect(() => shop.supplement({ draftId: missing.draftId, views: [image] })).toThrow("WORKSHOP_USE_DENIED");
    expect(() => shop.replaceView({ draftId: other.draftId, view: image })).toThrow("WORKSHOP_USE_DENIED");
    expect(shop.search({ ...scope, ...product })).toEqual([]);
    expect(shop.candidate({ draftId: missing.draftId }).gaps).toEqual(["front"]);
    const repaired = shop.replaceView({ draftId: front.draftId, view: picture("front", 4) });
    expect(shop.publish({ draftId: repaired.draftId, ...review }).views[0]?.sha256).toBe(sceneHash(sample(4)));
  });

  it("preserves a prior independent local release with matching bytes without expanding its rights", () => {
    const local = { ...draft, projectId: scope.projectId, expiresAt: new Date(Date.now() + 600_000).toISOString() };
    const original = publish(local);
    const { bindingId } = lock();
    teamBinding(image.data).withdraw();
    expect(publish(local)).toEqual(original);
    expect(shop.read({ ...row, bindingId })).toEqual(image.data);
    expect(shop.read({ ...row, bindingId: lock(request, 2).bindingId })).toEqual(image.data);
    const revise = { ...local, previousRevisionId: original.revisionId, views: [image, picture("back", 5)] };
    for (const changed of [
      { projectId: "elsewhere" }, { purpose: "other" }, { assetId: "other" }, { expiresAt: undefined },
      { fields: { ...product.fields, packId: "other" } }, { views: [{ ...image, evidence: "other" }] },
    ]) expect(() => shop.draft({ ...revise, ...changed })).toThrow("WORKSHOP_USE_DENIED");
    const next = publish(revise);
    expect(shop.read({ ...row, bindingId })).toEqual(image.data);
    expect(shop.preview({ ...scope, revisionId: next.revisionId, view: "front" })).toEqual(image.data);
    shop.suspend({ revisionId: next.revisionId, view: "front", reviewer: review.reviewer, reason: "withdrawn" });
    expect(() => shop.draft({ ...local, previousRevisionId: next.revisionId })).toThrow("WORKSHOP_USE_DENIED");
  });

  it("rolls back the entire receipt batch when a later shot fails, including a repeat import conflict", () => {
    publish();
    const target = { ...request, shots: ["s1", "s2"].map(shotId => ({ ...request.shots[0]!, shotId })) };
    const { bindingId } = lock(target);
    const first = { ...row, bindingId };
    const second = { ...first, shotId: "s2" };
    const sent = { ...first, stage: "submitted" as const, sha256: sceneHash(image.data), evidence: "provider" };
    const received = { ...first, stage: "received" as const, sha256: "a".repeat(64), evidence: "clip" };
    expect(() => shop.usageBatch([])).toThrow("WORKSHOP_INVALID");
    expect(() => shop.usageBatch([sent, received, { ...sent, ...second, sha256: "b".repeat(64) }])).toThrow("WORKSHOP_WRONG_INPUT");
    expect(shop.history(first)).toEqual([]);
    expect(shop.history(second)).toEqual([]);
    expect(() => shop.usageBatch([sent, { ...received, projectId: "another" }])).toThrow("WORKSHOP_PROJECT_MISMATCH");
    expect(shop.history(first)).toEqual([]);
    const events = [sent, received, { ...sent, ...second }, { ...received, ...second }];
    const result = shop.usageBatch(events);
    expect(shop.usageBatch(events)).toEqual(result);
    expect(shop.usage(sent)).toEqual(result[0]);
    expect(() => shop.usageBatch([{ ...received, stage: "reviewed" },
      { ...received, ...second, evidence: "different" }])).toThrow("WORKSHOP_CONFLICT");
    expect(shop.history(first)).toEqual(result.slice(0, 2));
    expect(shop.history(second)).toEqual(result.slice(2));
  });

  it("uses the digest-only preflight exclusively during planning, never for binding or download", () => {
    const remote = { ...product, source: "assets" as const, revisionId: "team-v1", views: ["side"] };
    const mixed = { ...scope, shots: [{ shotId: "s1", items: [remote] }] };
    const sha256 = sceneHash(image.data);
    let previews = 0, downloads = 0;
    const previewRemote = () => { previews++; return { sha256 }; };
    const previewOnly = new AssetWorkshop({ root, ...identity, previewRemote });
    const plan = previewOnly.plan(mixed);
    expect(plan.ready).toBe(true);
    expect(plan.shots[0]?.items[0]).not.toHaveProperty("decisionId");
    const bind = { ...mixed, planHash: plan.planHash, round: 1 };
    expect(() => previewOnly.bind(bind)).toThrow("WORKSHOP_REMOTE_UNAVAILABLE");
    const resolveRemote = () => ({ data: image.data, sha256, decisionId: "live-" + ++downloads });
    for (const unavailable of [() => { throw new Error("timeout"); }, () => ({ sha256: "invalid" }), resolveRemote]) {
      const blocked = new AssetWorkshop({ root, ...identity, previewRemote: unavailable, resolveRemote });
      const before = downloads;
      expect(blocked.plan(mixed).gaps[0]?.code).toBe("WORKSHOP_REMOTE_UNVERIFIED");
      expect(downloads).toBe(before + Number(unavailable === resolveRemote));
    }
    downloads = 0;
    const active = new AssetWorkshop({ root, ...identity, previewRemote, resolveRemote });
    expect(active.plan(mixed)).toEqual(plan);
    expect(downloads).toBe(0);
    const { bindingId } = active.bind(bind);
    expect(downloads).toBe(1);
    expect(() => previewOnly.read({ ...row, bindingId })).toThrow("WORKSHOP_REMOTE_UNAVAILABLE");
    expect(active.read({ ...row, bindingId })).toEqual(image.data);
    expect(downloads).toBe(2);
    expect(previews).toBe(2);
    const changed = new AssetWorkshop({ root, ...identity, previewRemote: () => ({ sha256: "1".repeat(64) }), resolveRemote });
    expect(() => changed.bind({ ...bind, round: 2, planHash: changed.plan(mixed).planHash })).toThrow("WORKSHOP_PLAN_CHANGED");
  });

  it("ties the platform receipt to the successful read, renews before use and freezes the decision after use", () => {
    publish();
    const remote = { ...product, source: "assets" as const, revisionId: "team-v1", views: ["side"] };
    const mixed = { ...scope, shots: [{ shotId: "s1", items: [{ ...product, views: ["front"] }, remote] }] };
    const data = sample(5), sha256 = sceneHash(data);
    let decision = "plan", fail = false;
    const live = new AssetWorkshop({ root, ...identity, resolveRemote: () => {
      if (fail) throw new Error("withdrawn");
      return { data, sha256, decisionId: decision, useId: "use-" + decision };
    } });
    const plan = live.plan(mixed);
    decision = "bind";
    const { bindingId } = live.bind({ ...mixed, round: 1, planHash: plan.planHash });
    const input = { ...row, bindingId, ordinal: 1 };
    const proof = (id: string) => ({ ...input, sha256, decisionId: id, useId: "use-" + id });
    const event = { ...input, sha256, stage: "composited" as const, evidence: "layer" };
    expect(shop.delivery(input)).toBeUndefined();
    expect(() => live.recordDelivery(proof("bind"))).toThrow("WORKSHOP_DELIVERY_UNVERIFIED");
    expect(() => live.usage(event)).toThrow("WORKSHOP_DELIVERY_MISSING");
    decision = "download";
    expect(live.read(input)).toEqual(data);
    expect(() => live.recordDelivery({ ...proof(decision), ordinal: 0 })).toThrow("WORKSHOP_WRONG_INPUT");
    expect(() => live.recordDelivery({ ...proof(decision), useId: "bogus" })).toThrow("WORKSHOP_DELIVERY_UNVERIFIED");
    expect(live.recordDelivery(proof(decision))).toEqual(proof(decision));
    expect(shop.delivery(input)).toEqual(proof(decision));
    expect(shop.recordDelivery(proof(decision))).toEqual(proof(decision));
    expect(() => shop.delivery({ ...input, projectId: "other" })).toThrow("WORKSHOP_PROJECT_MISMATCH");
    shop.feedback({ ...input, text: "wrong package?" });
    decision = "renew";
    live.read(input);
    fail = true;
    expect(() => live.read(input)).toThrow("WORKSHOP_REMOTE_UNVERIFIED");
    expect(() => live.recordDelivery(proof(decision))).toThrow("WORKSHOP_DELIVERY_UNVERIFIED");
    fail = false;
    live.read(input);
    expect(live.recordDelivery(proof(decision))).toEqual(proof(decision));
    expect(() => shop.usage({ ...event, stage: "submitted" })).toThrow("WORKSHOP_REMOTE_SUBMISSION_DENIED");
    expect(() => shop.usage({ ...event, stage: "received" })).toThrow("WORKSHOP_INPUT_MISSING");
    const composite = { ...event, stage: "received" as const, sha256: "a".repeat(64), evidence: "composite result" };
    expect(shop.usageBatch([event, composite]).map(row => row.stage)).toEqual(["composited", "received"]);
    decision = "later";
    live.read(input);
    expect(() => live.recordDelivery(proof(decision))).toThrow("WORKSHOP_DELIVERY_CONFLICT");
    expect(shop.delivery(input)).toEqual(proof("renew"));
    expect(shop.recordDelivery(proof("renew"))).toEqual(proof("renew"));
  });

  it("denies changed bytes and untrusted storage paths", () => {
    publish();
    const pinned = lock();
    const db = new DatabaseSync(file());
    try { db.exec("UPDATE blob SET bytes=zeroblob(4)"); } finally { db.close(); }
    expect(() => shop.read({ ...row, bindingId: pinned.bindingId })).toThrow("WORKSHOP_MEDIA_CHANGED");
    if (process.platform !== "win32") {
      const link = join(root, "unsafe");
      symlinkSync(root, link);
      expect(() => new AssetWorkshop({ root: link, ...identity })).toThrow("WORKSHOP_STORAGE_NOT_PRIVATE");
    }
  });

  it("compares three types across versions and counts a shot once across views, rounds and matching targets", () => {
    const actor = { kind: "character" as const, assetId: "host", fields: { lookId: "summer" } };
    const place = { kind: "scene" as const, assetId: "place", fields: { spaceId: "shop", stateId: "day" } };
    const character = publish({ ...draft, ...actor, views: [
      image, picture("threeQuarter", 2), picture("side", 3), picture("closeup", 4),
    ] });
    const scene = publish({ ...draft, ...place });
    const before = publish();
    const plan = { ...scope, shots: [
      { shotId: "s1", items: [{ ...actor, views: ["front", "three-quarter"] },
        { ...product, views: ["front"] }, { ...place, views: ["front"] }] },
      { shotId: "s2", items: [{ ...product, views: ["front"] }] },
    ] };
    const first = lock(plan);
    const ref = { ...row, bindingId: first.bindingId };
    const stage = (ordinal: number, shotId: string, n: number) => {
      const source = { ...ref, ordinal, shotId, sha256: sceneHash(image.data), evidence: "private description" };
      const result = { ...source, sha256: "a".repeat(64) };
      shop.usage({ ...source, stage: "composited" });
      if (n >= 1) shop.usage({ ...result, stage: "received" });
      if (n >= 2) shop.usage({ ...result, stage: "reviewed" });
      if (n >= 3) shop.usage({ ...result, stage: "adopted" });
    };
    stage(0, "s1", 3);
    stage(2, "s1", 2);
    stage(3, "s1", 0);
    stage(0, "s2", 1);
    shop.feedback({ ...ref, text: "private note 1", archiveCorrect: false });
    shop.feedback({ ...ref, text: "private note 2", archiveCorrect: false });
    shop.feedback({ ...ref, ordinal: 1, text: "odd", expectedRevisionId: "other" });
    const after = publish({ ...draft, previousRevisionId: before.revisionId, views: [picture("front", 9)] });
    lock(plan, 2);
    lock({ ...plan, projectId: "film-b" });
    shop.suspend({ revisionId: before.revisionId, reason: "archive", reviewer: "review" });
    const local = (revisionId: string, view?: string) => ({ source: "local" as const, revisionId, view });
    const targets = [local(character.revisionId), local(character.revisionId, "three-quarter"),
      local(before.revisionId), local(after.revisionId), local(scene.revisionId), local(scene.revisionId, "rear")];
    const report = shop.impactReport({ targets });
    expect(report.totals).toEqual({ referenced: 4, received: 2, reviewed: 1, adopted: 1, feedback: 1,
      feedbackCauses: { archive: 1, selection: 1 } });
    expect(report.items.map(r => r.revisionId)).toEqual(targets.map(t => t.revisionId));
    const [person, angle, oldProduct, newProduct, location, missing] = report.items;
    expect(person?.counts).toMatchObject({ referenced: 2, received: 1, reviewed: 1, adopted: 1, feedback: 1 });
    expect(person?.shots.map(s => s.views.length)).toEqual([4, 2]);
    expect(person?.shots[0]?.views[0]).toEqual({ bindingId: first.bindingId, round: 1, ordinal: 0,
      kind: "character", assetId: "host", view: "front", received: true, reviewed: true, adopted: true,
      feedbackCauses: ["archive"] });
    expect(angle).toMatchObject({ view: "threeQuarter", counts: { referenced: 2, received: 0, feedbackCauses: { selection: 1 } } });
    expect(angle?.shots[0]?.views.map(v => [v.round, v.ordinal])).toEqual([[1, 1], [2, 1]]);
    expect(oldProduct?.counts).toMatchObject({ referenced: 2, received: 2, reviewed: 1, adopted: 0 });
    expect(newProduct?.counts).toMatchObject({ referenced: 4, received: 0, reviewed: 0, adopted: 0 });
    expect(location?.counts).toMatchObject({ referenced: 2, received: 0 });
    expect(missing).toMatchObject({ counts: { referenced: 0, received: 0, reviewed: 0, adopted: 0, feedback: 0 }, shots: [] });
    expect(JSON.stringify(report)).not.toMatch(/private|decisionId|sha256|useId|evidence|fields|thumbnail/);
    const scoped = shop.impactReport({ targets, projectId: "film-b" });
    expect(scoped.totals).toEqual({ referenced: 2, received: 0, reviewed: 0, adopted: 0, feedback: 0, feedbackCauses: {} });
    expect(scoped.items[2]?.shots).toEqual([]);
    expect(JSON.stringify(scoped)).not.toContain("film-a");
    for (const change of [{ tenantId: "other" }, { workspaceId: "other" }]) {
      const isolated = new AssetWorkshop({ root, ...identity, ...change });
      expect(isolated.impactReport({ targets }).totals.referenced).toBe(0);
    }
  });

  it("never resolves or downloads a report target and keeps the same identifier in different sources separate", () => {
    const { revisionId } = publish();
    let calls = 0;
    const live = new AssetWorkshop({ root, ...identity, resolveRemote: () => {
      calls++;
      return { data: image.data, sha256: sceneHash(image.data), decisionId: "hidden" };
    } });
    const local = { ...product, revisionId, views: ["front"], source: "local" as const };
    const team = { ...local, source: "assets" as const };
    const plan = { ...scope, shots: [{ shotId: "local-shot", items: [local] }, { shotId: "team-shot", items: [team] }] };
    live.bind({ ...plan, round: 1, planHash: live.plan(plan).planHash });
    const before = calls;
    const targets = [{ revisionId, source: team.source }, { revisionId, source: local.source }];
    const result = live.impactReport({ targets });
    expect(result).toEqual(shop.impactReport({ targets }));
    expect(calls).toBe(before);
    expect(result.items.map(r => r.shots.map(s => s.shotId))).toEqual([["team-shot"], ["local-shot"]]);
    expect(JSON.stringify(result)).not.toContain("hidden");
    expect(result.totals).toMatchObject({ referenced: 2, received: 0, reviewed: 0, adopted: 0 });
  });

  it("checks empty, oversized, ambiguous and malformed batch inputs and preserves zero rows", () => {
    const one = { revisionId: "未使用-0", source: "assets" as const };
    const targets = Array.from({ length: 128 }, (_, n) => ({ ...one, revisionId: "未使用-" + n }));
    const report = shop.impactReport({ targets });
    expect(report.items).toHaveLength(128);
    expect(report.items.every(r => r.counts.referenced === 0 && !r.shots.length)).toBe(true);
    for (const input of [{}, { targets: null }, { targets: [] }, { targets: [...targets, { ...one, revisionId: "extra" }] },
      { targets: [{ revisionId: "r" }] }, { targets: [{ ...one, source: "both" }] },
      { targets: [{ ...one, view: "" }] }, { targets: [{ ...one, revisionId: "" }] },
      { targets: [one], projectId: "*" }, { targets: [one], tenantId: "other" },
      { targets: [one], workspaceId: "other" }, { targets: [{ ...one, projectId: "other" }] }]) {
      expect(() => shop.impactReport(input as never)).toThrow("WORKSHOP_INVALID");
    }
    expect(() => shop.impactReport({ targets: [{ ...one, view: "three-quarter" },
      { ...one, view: "threeQuarter" }] })).toThrow("WORKSHOP_DUPLICATE_TARGET");
  });

  it("rejects altered historical joins rather than attributing another view or project", () => {
    const { revisionId } = publish();
    lock();
    const db = new DatabaseSync(file());
    try { db.exec("UPDATE selection SET view='other'"); } finally { db.close(); }
    expect(() => shop.impactReport({ targets: [{ source: "local", revisionId }] })).toThrow("WORKSHOP_RECORD_CHANGED");
  });
});
