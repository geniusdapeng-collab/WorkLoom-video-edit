import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { productFixture } from "./product-binding.test-support.js";
import { productPin, productReviewEvidence } from "./product-binding.js";

const scope = { tenantId: "tenant", workspaceId: "ws", projectId: "film", runId: "run", attempt: 1 };
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(origin: "catalog" | "photo" | "generated" = "catalog", codec?: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-evidence-"))); roots.push(dir);
  const f = productFixture(dir, scope, scope.projectId, origin, codec);
  const root = f.settings.EDIT_ASSET_WORKSHOP_ROOT;
  const dbPath = join(root, readdirSync(root)[0]!, "workshop.db");
  function g1(images: unknown[] = [{ license_risk: "high", url: "https://research.example.test/file.jpg?q=secret" }],
    env: NodeJS.ProcessEnv = f.settings, identity = scope) {
    return JSON.stringify({ requestedMetadata: { brief: { product: f.revision.name }, _requiredProductSelection: productPin(env)?.digest },
      facts: { scope: identity, productQuery: { name: f.revision.name }, dossier: { visual_assets: { images } } } });
  }
  const get = (content = g1(), env: NodeJS.ProcessEnv = f.settings) => productReviewEvidence(env, scope, content);
  return { ...f, root, dbPath, get, g1 };
}

describe("host-only product review evidence", () => {
  it("exports an exact reviewed JPEG and catalogue identity without leaking bytes, paths or credentials", () => {
    const f = fixture(), content = f.g1(), before = readFileSync(f.dbPath), modified = statSync(f.dbPath).mtimeMs;
    const result = f.get(content);
    expect(result).toMatchObject({
      selectionSha256: productPin(f.settings)!.digest, assetId: f.revision.assetId, revisionId: f.revision.revisionId,
      name: f.revision.name, skuId: "A-6", packId: "Pack-blue", model: "P2 Pro", viewOrdinal: 1,
      origin: "catalog", view: "side", sourceHost: "catalog.example.test", purpose: "edit.reference",
      sha256: f.sha256, parentSha256: f.revision.views[0]!.parentSha256, bytes: f.data.length,
      researchComparison: { candidates: 1, highRisk: 1, differentLocations: 1, unknownLocations: 0 },
    });
    expect(JSON.stringify(result)).not.toMatch(/source\.jpg|secret|workshop\.db|synthetic|offline-test|data:image|https?:|\/Users\//u);
    expect(JSON.stringify(result)).toContain("不授予商业发布许可");
    expect(f.get()).toEqual(result);
    expect(content).toBe(f.g1());
    expect(readFileSync(f.dbPath)).toEqual(before);
    expect(statSync(f.dbPath).mtimeMs).toBe(modified);
    expect(f.shop.impacts({ revisionId: f.revision.revisionId })).toEqual([]);
  });

  it("never upgrades evidence from an unknown candidate or an archive photo label", () => {
    const f = fixture("photo");
    expect(f.get(f.g1([{ id: "unresolved", license_risk: "high" }]))).toMatchObject({
      sourceHost: null, origin: "photo", researchComparison: { unknownLocations: 1, differentLocations: 0, highRisk: 1 },
    });
    expect(f.get(f.g1([]))?.researchComparison.candidates).toBe(0);
  });

  it("reports shared locations and hashes without changing the approved input or inferring rights", () => {
    const f = fixture();
    const matches = [
      { url: "http://CATALOG.example.test/source.jpg?width=300#frag" }, { url: "https://catalog.example.test/%73ource.jpg" },
      { sha256: f.sha256.toUpperCase() }, { sha256: f.revision.views[0]!.parentSha256 },
    ];
    const proof = f.get(f.g1(matches.map(row => ({ ...row, license_risk: "high" }))));
    expect(proof).toMatchObject({ sha256: f.sha256, revisionId: f.revision.revisionId,
      researchComparison: { candidates: 4, highRisk: 4, sameLocations: 2, differentLocations: 0, matchingHashes: 2,
        unknownLocations: 2, sameHost: 2 } });
    expect(f.get(f.g1([{ url: "https://catalog.example.test/other.jpg", license_risk: "high" }]))?.researchComparison)
      .toEqual({ candidates: 1, highRisk: 1, differentLocations: 1, unknownLocations: 0, sameHost: 1,
        sameLocations: 0, matchingHashes: 0 });
  });

  it("supports exact archived aliases, spacing and model variants but never an unrelated brief or model", () => {
    const f = fixture(), input = JSON.parse(f.g1());
    input.requestedMetadata.brief.product = "雪耳兔";
    input.facts.productQuery = { name: "Ｋit+2 (A)", model: "Ｐ２ Pro" };
    expect(f.get(JSON.stringify(input))?.name).toBe(f.revision.name);
    input.facts.productQuery.model = "P2 Pro MAX";
    expect(() => f.get(JSON.stringify(input))).toThrow("PRODUCT_IDENTITY_MISMATCH");
  });

  it("uses publication order across partial suspensions, enforces purpose and checks expiry on every read", () => {
    const f = fixture(), alt = fixture("photo", "png");
    const { assetId, fields, name, revisionId } = f.revision;
    const publish = (purpose: string, expiresAt?: string) => {
      const draft = f.shop.draft({ assetId, fields, purpose, name, kind: "product", projectId: scope.projectId,
        expiresAt, requiredViews: ["side", "back"], previousRevisionId: purpose === f.revision.purpose ? revisionId : undefined,
        views: [{ view: "back", data: alt.data, origin: "photo", evidence: "study" },
          { view: "side", data: f.data, origin: "photo", evidence: "fixture" }] });
      const revision = f.shop.publish({ draftId: draft.draftId, reviewer: "reviewer", note: "checked" });
      const env = { ...f.settings, EDIT_PRODUCT_REVISION_ID: revision.revisionId };
      return { revisionId: revision.revisionId, get: () => f.get(f.g1([], env), env) };
    };
    const wrongPurpose = publish("study.reference");
    expect(wrongPurpose.get).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE");
    const end = Date.now() + 60_000, current = publish("edit.reference", new Date(end).toISOString());
    f.shop.suspend({ revisionId: current.revisionId, view: "back", reason: "retired", reviewer: "reviewer" });
    expect(current.get()?.viewOrdinal).toBe(2);
    const now = vi.spyOn(Date, "now").mockReturnValue(end);
    try { expect(current.get).toThrow("WORKSHOP_PREVIEW_UNAVAILABLE"); }
    finally { now.mockRestore(); }
  });

  it("does not create binding state or wait for a writer to commit a pending change", () => {
    const f = fixture(), db = new DatabaseSync(f.dbPath);
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec("UPDATE revision SET body='{}'");
      expect(f.get()?.sha256).toBe(f.sha256);
    } finally {
      if (db.isTransaction) db.exec("ROLLBACK");
      db.close();
    }
    expect(f.shop.impacts({ revisionId: f.revision.revisionId })).toEqual([]);
  });

  it("refuses drift, mismatched project, unpinned metadata, names and replacement roots", () => {
    const f = fixture(), g1 = f.g1();
    expect(productReviewEvidence({}, scope, "{}")).toBeUndefined();
    expect(() => f.get(g1, {})).toThrow();
    expect(() => f.get("{}")).toThrow();
    expect(() => f.get("not-json")).toThrow("PRODUCT_G1_INVALID");
    expect(() => f.get(g1.replace(f.revision.name, "新雪耳兔"))).toThrow("PRODUCT_IDENTITY_MISMATCH");
    expect(() => f.get(g1, { ...f.settings, EDIT_PRODUCT_VIEW: "front" })).toThrow();
    const missing = join(f.root, "no-workshop");
    expect(() => f.get(g1, { ...f.settings, EDIT_ASSET_WORKSHOP_ROOT: missing })).toThrow("WORKSHOP_STORAGE_FAILURE");
    expect(existsSync(missing)).toBe(false);
    for (const key of ["tenantId", "workspaceId", "projectId"]) {
      const other = { ...scope, [key]: "other" };
      expect(() => productReviewEvidence(f.settings, other, g1)).toThrow("PRODUCT_SCOPE_MISMATCH");
      expect(() => productReviewEvidence(f.settings, other, f.g1([], f.settings, other))).toThrow();
    }
    expect(readdirSync(f.root)).toHaveLength(1);
  });

  it("refuses unapproved drafts, wrong assets, unavailable views, superseded or suspended publications", () => {
    const f = fixture();
    for (const change of [{ EDIT_PRODUCT_ASSET_ID: "another" }, { EDIT_PRODUCT_REVISION_ID: f.revision.draftId },
      { EDIT_PRODUCT_VIEW: "front" }]) {
      const env = { ...f.settings, ...change };
      expect(() => f.get(f.g1([], env), env)).toThrow();
    }
    const { assetId, fields, purpose, name, revisionId } = f.revision;
    const draft = f.shop.draft({ assetId, fields, purpose, name, kind: "product", projectId: scope.projectId,
      requiredViews: ["side"], previousRevisionId: revisionId,
      views: [{ view: "side", data: f.data, origin: "photo", evidence: "/private/path?token=secret" }] });
    const next = f.shop.publish({ draftId: draft.draftId, reviewer: "reviewer", note: "private note" });
    expect(() => f.get()).toThrow();
    const env = { ...f.settings, EDIT_PRODUCT_REVISION_ID: next.revisionId };
    expect(JSON.stringify(f.get(f.g1([], env), env))).not.toMatch(/private|secret/u);
    f.shop.suspend({ revisionId: next.revisionId, reviewer: "reviewer", reason: "revoked" });
    expect(() => f.get(f.g1([], env), env)).toThrow("WORKSHOP_SUSPENDED");
  });

  it("rejects creative images and non-JPEG originals", () => {
    expect(() => fixture("generated").get()).toThrow();
    expect(() => fixture("catalog", "png").get()).toThrow();
  });

  it.each(["revision", "draft", "blob", "index"])("checks %s integrity against the publication", table => {
    const f = fixture(), db = new DatabaseSync(f.dbPath);
    try {
      db.exec(table === "blob" ? "UPDATE blob SET bytes=x'01'" : table === "index"
        ? "UPDATE revision SET project='another'" : `UPDATE ${table} SET body='{}'`);
    } finally { db.close(); }
    expect(() => f.get()).toThrow(table === "blob" ? "WORKSHOP_MEDIA_CHANGED" : "WORKSHOP_RECORD_CHANGED");
  });
});
