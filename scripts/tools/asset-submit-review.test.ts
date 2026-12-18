import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssetWorkshop } from "../../packages/video-studio/src/asset-workshop.js";
import { digest } from "../../packages/video-studio/src/asset-workshop-store.js";
import { decodeRaster, encodeRaster } from "../../packages/video-studio/src/asset-media-raster.js";
import { sceneHash } from "../../packages/video-studio/src/scene-image.js";
import { submitReview } from "./asset-submit-review.mts";

const tenant = "tenant", workspace = "workspace", purpose = "edit.reference", projectId = "private-project";
const me = { tenant, workspace, role: "editor", actor: "editor_test", consumer: "review",
  publicKey: "a".repeat(64), purposes: [purpose] };
const token = randomBytes(32).toString("hex");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const source = { kind: "product" as const, assetId: "private-id", purpose, source: "local" as const };
const review = { reviewer: "qa", note: "private-note" };
function drawing(shade: number) {
  const pixels = Buffer.alloc(256 * 256 * 4);
  for (let k = 0; k < pixels.length; k += 4) {
    pixels[k] = shade;
    pixels[k + 1] = (k >> 2) % 256;
    pixels[k + 2] = k >> 10;
    pixels[k + 3] = k < 1024 ? 0 : 255;
  }
  return encodeRaster({ width: 256, height: 256, pixels });
}
let temp: string, root: string, workshop: AssetWorkshop, revisionId: string;
let network: ReturnType<typeof vi.fn>;
let front: Buffer;
const select = () => ({ ...source, revisionId, views: ["front"] });
async function preview(views = ["front"]) {
  const value = await submitReview("preview", { ...select(), views });
  if (!("copies" in value)) throw new Error("missing preview");
  return { ...value, directory: join(root, value.localDirectory) };
}
function grant(previewHash: string, changes = {}, invalid = false) {
  const path = join(temp, "permit.json");
  const payload = { schemaVersion: "workloom.asset-share-permit/v1", action: "create-review-draft", purpose,
    grantId: "permit-test", issuer: "rights", previewHash, editorTokenSha256: sceneHash(token),
    issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 300000).toISOString(), ...changes };
  const signature = sign(null, Buffer.from(digest(payload)), privateKey).toString("hex");
  writeFileSync(path, JSON.stringify({ payload, signature: invalid ? "0".repeat(128) : signature }), { mode: 0o600 });
  vi.stubEnv("EDIT_ASSET_SHARE_PUBLIC_KEY", key).stubEnv("EDIT_ASSET_SHARE_PERMIT", path).stubEnv("ASSETS_REVIEW_TOKEN", token);
  return path;
}

beforeEach(() => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), "review-"));
  root = join(temp, "library");
  vi.stubEnv("EDIT_ASSET_TENANT_ID", tenant).stubEnv("EDIT_ASSET_WORKSPACE_ID", workspace)
    .stubEnv("EDIT_ASSET_PROJECT_ID", projectId).stubEnv("EDIT_ASSET_WORKSHOP_ROOT", root)
    .stubEnv("ASSETS_REVIEW_PUBLIC_KEY", me.publicKey).stubEnv("ASSETS_REVIEW_ACTOR", me.actor)
    .stubEnv("ASSETS_REVIEW_CONSUMER", me.consumer).stubEnv("ASSETS_REVIEW_URL", "https://team.invalid")
    .stubEnv("EDIT_ASSET_SHARE_PERMIT", undefined).stubEnv("ASSETS_REVIEW_TOKEN", undefined)
    .stubEnv("ASSETS_ACTOR", undefined).stubEnv("ASSETS_CONSUMER", undefined).stubEnv("ASSETS_TOKEN", undefined);
  network = vi.fn();
  vi.stubGlobal("fetch", network);
  workshop = new AssetWorkshop({ root, tenantId: tenant, workspaceId: workspace });
  front = drawing(90);
  const { draftId } = workshop.draft({
    kind: source.kind, assetId: source.assetId, name: "private-name", purpose, projectId,
    fields: { skuId: "private-sku", packId: "private-pack" }, requiredViews: ["front", "back"],
    views: [front, drawing(40)].map((data, i) => ({
      data, view: i ? "back" : "front", evidence: "private-evidence", origin: "generated" as const,
    })),
  });
  revisionId = workshop.publish({ draftId, ...review }).revisionId;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(temp, { recursive: true, force: true });
});

it("creates a private offline preview with stable order, cleared transparent RGB and only selected views", async () => {
  const one = await preview();
  expect(one.copies.map(r => r.view)).toEqual(["front"]);
  const data = readFileSync(join(one.directory, "01.png"));
  expect(sceneHash(data)).toEqual(one.copies[0]!.sha256);
  expect(decodeRaster(data).pixels.subarray(0, 4)).toEqual(Buffer.alloc(4));
  expect(decodeRaster(front).pixels[0]).toBe(90);
  expect(JSON.stringify(one)).not.toMatch(/private-(name|sku|pack|note|evidence)/);
  const pair = await preview(["front", "back"]);
  expect(pair).toEqual(await preview(["back", "front"]));
  expect(pair.previewHash).not.toBe(one.previewHash);
  expect(network).not.toHaveBeenCalled();
});
it("rejects platform selectors, unknown keys, unselected variants, out-of-scope projects and unsafe destinations", async () => {
  for (const row of [{ source: "assets" }, { file: "dump.png" }, { purpose: "external" }, { views: [] },
    { views: ["front", "front"] }, { views: ["private-role"] }, { views: ["label"] }, { revisionId: "0".repeat(64) }])
    await expect(submitReview("preview", { ...select(), ...row })).rejects.toThrow(/REVIEW_/);
  for (const url of ["http://example.invalid", "https://u:p@team.invalid", "https://team.invalid/other"]) {
    vi.stubEnv("ASSETS_REVIEW_URL", url);
    await expect(preview()).rejects.toThrow("REVIEW_ENDPOINT");
  }
  vi.stubEnv("ASSETS_REVIEW_URL", "http://127.0.0.1:1234").stubEnv("EDIT_ASSET_PROJECT_ID", "other");
  await expect(preview()).rejects.toThrow("REVIEW_REVISION_UNAVAILABLE");
  expect(network).not.toHaveBeenCalled();
});
it("refuses known team bytes re-imported as local files", async () => {
  const remote = new AssetWorkshop({ root, tenantId: tenant, workspaceId: workspace,
    resolveRemote: () => ({ decisionId: "test", sha256: sceneHash(front), data: front }) });
  const item = { source: "assets" as const, kind: source.kind, assetId: source.assetId, revisionId: "rev_test", views: ["front"] };
  const selection = { projectId, purpose, shots: [{ shotId: "s", items: [item] }] };
  remote.bind({ ...selection, planHash: remote.plan(selection).planHash, round: 1 });
  await expect(preview()).rejects.toThrow("REVIEW_PLATFORM_CACHE");
  expect(network).not.toHaveBeenCalled();
});
it("requires a distinct, signed, live and exact permit before any network request", async () => {
  const { previewHash } = await preview();
  const submit = () => submitReview("submit", select(), previewHash);
  await expect(submit()).rejects.toThrow("REVIEW_MISSING_EDIT_ASSET_SHARE_PERMIT");
  grant(previewHash, {}, true);
  await expect(submit()).rejects.toThrow("REVIEW_SIGNATURE_INVALID");
  for (const change of [{ issuer: me.actor }, { editorTokenSha256: "b".repeat(64) }, { previewHash: "a".repeat(64) },
    { purpose: "*" }, { action: "publish" }, { expiresAt: "2000-01-01T00:00:00Z" },
    { issuedAt: "2001-02-31T00:00:00Z" }, { issuedAt: "2099-01-01T00:00:00Z" }]) {
    grant(previewHash, change);
    await expect(submit()).rejects.toThrow(/REVIEW_PERMIT_(SCOPE|EXPIRED)/);
  }
  const path = grant(previewHash);
  await expect(submitReview("submit", select(), "0".repeat(64))).rejects.toThrow("REVIEW_CONFIRM_MISMATCH");
  await expect(submitReview("resume", select(), previewHash)).rejects.toThrow("REVIEW_NOT_PENDING");
  vi.stubEnv("ASSETS_TOKEN", token);
  await expect(submit()).rejects.toThrow("REVIEW_PERMIT_SCOPE");
  if (process.platform !== "win32") {
    chmodSync(path, 0o644);
    await expect(submit()).rejects.toThrow("REVIEW_PRIVATE_PATH");
  }
  expect(network).not.toHaveBeenCalled();
}, 30000);
it("detects a changed review copy and a revoked view", async () => {
  const { previewHash, directory } = await preview();
  grant(previewHash);
  writeFileSync(join(directory, "01.png"), "altered");
  await expect(submitReview("submit", select(), previewHash)).rejects.toThrow("REVIEW_PREVIEW_CHANGED");
  workshop.suspend({ revisionId, reviewer: "qa", reason: "revoked", view: "front" });
  await expect(submitReview("submit", select(), previewHash)).rejects.toThrow("REVIEW_VIEW_UNAVAILABLE");
  expect(network).not.toHaveBeenCalled();
});
it("checks the exact editor and scope, including on explicit retry", async () => {
  const { previewHash } = await preview();
  grant(previewHash);
  const wrong = [{ role: "consumer" }, { role: "admin" }, { actor: "other" }, { consumer: "other" },
    { tenant: "other" }, { workspace: "other" }, { publicKey: "9".repeat(64) }, { purposes: [purpose, "extra"] }];
  for (const [index, bad] of wrong.entries()) {
    network.mockResolvedValueOnce(Response.json({ ...me, ...bad }));
    await expect(submitReview(index ? "resume" : "submit", select(), previewHash)).rejects.toThrow("REVIEW_AUDIENCE_DENIED");
  }
  expect(network.mock.calls.every(([url, init]) => url.endsWith("/me") && init.method === "GET")).toBe(true);
}, 30000);
it("rechecks a local suspension between opening an upload and sending its bytes", async () => {
  const { previewHash } = await preview();
  grant(previewHash);
  network.mockResolvedValueOnce(Response.json(me)).mockImplementationOnce(() => {
    workshop.suspend({ revisionId, reviewer: "qa", reason: "withdrawn" });
    return Response.json({ uploadId: "upload_" + "0".repeat(24) }, { status: 201 });
  });
  await expect(submitReview("submit", select(), previewHash)).rejects.toThrow("REVIEW_REVISION_UNAVAILABLE");
  expect(network).toHaveBeenCalledTimes(2);
});

it("handles lost replies with the original keys, reads back every copy and never approves or publishes", async () => {
  const { previewHash, directory } = await preview();
  grant(previewHash);
  const name = "front.png", data = readFileSync(join(directory, "01.png"));
  const uploadId = "upload_" + "1".repeat(24), renditionId = "media_" + "2".repeat(24);
  const assetId = "asset_" + "3".repeat(24), draftId = "draft_" + "4".repeat(24), etag = "etag_" + "5".repeat(24);
  const media = { sourceId: renditionId, renditionId, createdBy: me.actor, role: "source", synthetic: true,
    bytes: data.length, sha256: sceneHash(data), mime: "image/png", origin: "illustration",
    source: "Edit review copy", metadata: { name } };
  const post = new Map<string, string>();
  let lost = true, changed = false, corrupt = false, current: Record<string, unknown>;
  const requests: string[] = [];
  network.mockImplementation((url: string, init: {method: string; headers: Record<string, string>; body?: string}) => {
    const path = url.slice("https://team.invalid/v1/".length);
    requests.push(init.method + " " + path);
    expect(init.headers.authorization).toBe("Bearer " + token);
    if (init.method === "POST") {
      const key = init.headers["idempotency-key"]!;
      expect(key.startsWith("edit.review." + previewHash + ".")).toBe(true);
      const body = JSON.parse(init.body!);
      if (post.has(key)) expect(post.get(key)).toBe(path + init.body);
      post.set(key, path + init.body);
      if (path === "uploads") {
        expect(body).toEqual({ name, source: media.source, origin: media.origin, mime: media.mime, bytes: media.bytes, sha256: media.sha256 });
        return Response.json({ uploadId }, { status: 201 });
      }
      if (path === "uploads/" + uploadId + "/complete") {
        expect(body).toEqual({ base64: data.toString("base64") });
        return Response.json(media, { status: 201 });
      }
      expect(path).toBe("assets");
      expect(body).toEqual({ name: "Edit product " + previewHash.slice(0, 16), kind: source.kind,
        content: { truth: "pending", fields: { reviewPurpose: purpose }, media: [{ role: "front", renditionId }] } });
      current = { ...body, assetId, draftId, etag, status: "draft", owner: me.actor, editor: me.actor,
        revisionId: null, seq: 0, gaps: [{ code: "UNVERIFIED", key: "truth" }],
        hash: digest([body.name, body.kind, body.content, etag]) };
      if (lost) { lost = false; throw new Error("socket closed after commit"); }
      return Response.json(current, { status: 201 });
    }
    if (path === "me") return Response.json(me);
    if (path === "media/" + renditionId) return Response.json(media);
    if (path === "media/" + renditionId + "/file")
      return new Response(corrupt ? Buffer.alloc(data.length) : data, { headers: { "content-type": media.mime } });
    expect(path).toBe("assets/" + assetId);
    return Response.json(changed ? { ...current, status: "published" } : current);
  });
  const submit = () => submitReview("submit", select(), previewHash);
  const resume = () => submitReview("resume", select(), previewHash);
  const pending = submit();
  await expect(submit()).rejects.toThrow("REVIEW_PENDING");
  await expect(pending).rejects.toThrow("REVIEW_TRANSPORT_UNVERIFIED");
  await expect(submit()).rejects.toThrow("REVIEW_PENDING");
  const receipt = await resume();
  expect(receipt).toMatchObject({ mapping: { assetId, draftId, status: "draft", revisionId: null } });
  expect(post.size).toBe(3);
  expect(requests.filter(r => r.startsWith("POST "))).toHaveLength(6);
  const before = requests.length;
  expect(await submit()).toEqual(receipt);
  changed = true;
  await expect(resume()).rejects.toThrow("REVIEW_DRAFT_MISMATCH");
  corrupt = true;
  await expect(resume()).rejects.toThrow("REVIEW_MEDIA_MISMATCH");
  expect(requests.slice(before).every(r => r.startsWith("GET "))).toBe(true);
  const saved = readFileSync(join(directory, "receipt.json"), "utf8");
  expect(saved).not.toContain(token);
  expect(JSON.parse(saved)).toEqual(receipt);
  writeFileSync(join(directory, "receipt.json"), saved.replace(assetId, "another"));
  await expect(resume()).rejects.toThrow("REVIEW_RECEIPT_CHANGED");
}, 30000);
