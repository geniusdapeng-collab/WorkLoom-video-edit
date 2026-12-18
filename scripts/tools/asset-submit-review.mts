/** Operator-only, explicit local release selection → externally permitted Assets draft. */
import { createPublicKey, randomUUID, verify } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AssetWorkshop, type WorkshopBinding, type WorkshopKind } from "../../packages/video-studio/src/asset-workshop.js";
import { check, digest, WorkshopError, WorkshopStore } from "../../packages/video-studio/src/asset-workshop-store.js";
import { checkBatch, decodeRaster, encodeRaster } from "../../packages/video-studio/src/asset-media-raster.js";
import { privateFile, sceneHash } from "../../packages/video-studio/src/scene-image.js";
import { reviewDraftName, sendReview, type ReviewMapping, type ReviewTarget } from "./lib/asset-review-client.mjs";

type Row = Record<string, unknown>;
const sha = /^[a-f0-9]{64}$/;
const roles = new Set(["front", "side", "back", "threeQuarter", "closeup", "label", "detail", "wide", "reverse",
  "rear", "top", "action", "left", "right", "packaging", "interior", "exterior", "day", "night"]);
const id = (value: unknown): value is string => typeof value === "string"
  && /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,159}$/u.test(value);
function exact(value: unknown, fields: string[]): asserts value is Row {
  check(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)), "REVIEW_SCHEMA");
}
function env(key: string) {
  const value = process.env[key];
  check(value && value.trim() === value, "REVIEW_MISSING_" + key);
  return value;
}

function request(value: unknown) {
  exact(value, ["source", "kind", "assetId", "revisionId", "purpose", "views"]);
  const { source, kind, assetId, revisionId, purpose, views } = value;
  check(source === "local" && purpose === "edit.reference" && (kind === "product" || kind === "scene" || kind === "character")
    && id(assetId) && typeof revisionId === "string" && sha.test(revisionId), "REVIEW_SELECTION");
  check(Array.isArray(views) && views.length >= 1 && views.length <= roles.size && views.every(view => roles.has(view))
    && new Set(views).size === views.length, "REVIEW_VIEWS");
  // The same set of approved roles represents one draft, irrespective of input ordering.
  return { source: "local" as const, kind: kind as WorkshopKind, assetId, revisionId, purpose: "edit.reference" as const,
    views: [...views].sort() as string[] };
}

function destination(tenant: string, workspace: string): ReviewTarget {
  const raw = env("ASSETS_REVIEW_URL"), parsed = URL.parse(raw);
  check(parsed && (raw === parsed.origin || raw === parsed.origin + "/") && !parsed.username && !parsed.password
    && (parsed.protocol === "https:" || parsed.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(parsed.hostname)),
  "REVIEW_ENDPOINT");
  const publicKey = env("ASSETS_REVIEW_PUBLIC_KEY"), actor = env("ASSETS_REVIEW_ACTOR"), consumer = env("ASSETS_REVIEW_CONSUMER");
  check(sha.test(publicKey) && id(actor) && id(consumer) && actor !== process.env.ASSETS_ACTOR
    && consumer !== process.env.ASSETS_CONSUMER, "REVIEW_EDITOR_CONFIG");
  return { endpoint: parsed.origin, publicKey, actor, consumer, tenant, workspace, purpose: "edit.reference" };
}

function restricted(path: string, directory: boolean) {
  const stat = lstatSync(path);
  check(realpathSync(path) === path && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    && (process.platform === "win32" || (stat.uid === process.getuid?.() && !(stat.mode & 0o077))),
  "REVIEW_PRIVATE_PATH");
}
function file(path: string, max = 1024 * 1024) {
  restricted(path, false);
  return privateFile(dirname(path), basename(path), max);
}
function exists(path: string) {
  try { restricted(path, false); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw error;
  }
}

/** Publish complete files exclusively. Repeated previews and simultaneous submissions cannot replace earlier evidence. */
function save(path: string, data: Buffer, exclusive = false) {
  const temp = join(dirname(path), ".writing-" + randomUUID());
  writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
  try {
    linkSync(temp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
    check(!exclusive, "REVIEW_PENDING");
    check(file(path, data.length).equals(data), "REVIEW_RECORD_CHANGED");
  } finally { unlinkSync(temp); }
}
function bytes(value: unknown) { return Buffer.from(JSON.stringify(value) + "\n"); }

/** The independent sharing authority signs the ASCII hex SHA-256 of the canonical payload.
 * No local CLI flag, platform role or previously approved workshop note can grant this permission. */
function permitted(previewHash: string, target: ReviewTarget) {
  const location = env("EDIT_ASSET_SHARE_PERMIT");
  check(isAbsolute(location) && resolve(location) === location, "REVIEW_PERMIT_PATH");
  const envelope: unknown = JSON.parse(file(location, 16384).toString("utf8"));
  exact(envelope, ["payload", "signature"]);
  const { payload, signature } = envelope;
  exact(payload, ["schemaVersion", "grantId", "issuer", "action", "purpose", "previewHash", "editorTokenSha256", "issuedAt", "expiresAt"]);
  const key = env("EDIT_ASSET_SHARE_PUBLIC_KEY");
  check(sha.test(key) && key !== target.publicKey && typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature),
    "REVIEW_PERMIT_INVALID", 403);
  const publicKey = createPublicKey({ key: Buffer.from("302a300506032b6570032100" + key, "hex"), type: "spki", format: "der" });
  const grantHash = digest(payload);
  check(verify(null, Buffer.from(grantHash), publicKey, Buffer.from(signature, "hex")), "REVIEW_SIGNATURE_INVALID", 403);
  const token = env("ASSETS_REVIEW_TOKEN");
  check(payload.schemaVersion === "workloom.asset-share-permit/v1" && id(payload.grantId) && id(payload.issuer)
    && payload.issuer !== target.actor && payload.action === "create-review-draft" && payload.purpose === target.purpose
    && payload.previewHash === previewHash && /^[!-~]{32,256}$/.test(token) && token !== process.env.ASSETS_TOKEN
    && payload.editorTokenSha256 === sceneHash(token), "REVIEW_PERMIT_SCOPE", 403);
  const time = (value: unknown) => {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)) return NaN;
    const stamp = Date.parse(value);
    // Reject auto-corrected calendar dates and the 24:00 rollover.
    return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 19) === value.slice(0, 19) ? stamp : NaN;
  };
  const now = Date.now();
  check(time(payload.issuedAt) <= now && time(payload.expiresAt) > now, "REVIEW_PERMIT_EXPIRED", 403);
  return { token, permitHash: digest([key, grantHash]) };
}

/** Refuse both platform selectors and known platform copies presented as fresh local files. */
function rejectRemoteCopies(store: WorkshopStore, hashes: Set<string>) {
  store.run(false, db => {
    for (const { binding } of db.prepare("SELECT DISTINCT binding FROM selection WHERE source='assets'").iterate()) {
      const checked = store.read<Omit<WorkshopBinding, "bindingId">>(db, "binding", String(binding));
      for (const shot of checked.shots) for (const item of shot.items) {
        check(item.source !== "assets" || !hashes.has(item.sha256), "REVIEW_PLATFORM_CACHE", 403);
      }
    }
  });
}

function prepare(input: unknown) {
  const selection = request(input);
  const root = env("EDIT_ASSET_WORKSHOP_ROOT"), tenantId = env("EDIT_ASSET_TENANT_ID");
  const workspaceId = env("EDIT_ASSET_WORKSPACE_ID"), projectId = env("EDIT_ASSET_PROJECT_ID");
  const target = destination(tenantId, workspaceId);
  const workshop = new AssetWorkshop({ root, tenantId, workspaceId });
  const store = new WorkshopStore(root, tenantId, workspaceId);
  const { kind, purpose, assetId, revisionId, views } = selection;
  const current = () => {
    // Search current releases, then require the precise chosen id. Never upgrade silently.
    const revision = workshop.search({ kind, projectId, assetId, purpose }).find(row => row.revisionId === revisionId);
    check(revision, "REVIEW_REVISION_UNAVAILABLE", 403);
    return views.map(view => {
      const picture = revision.views.find(row => row.view === view);
      check(picture, "REVIEW_VIEW_UNAVAILABLE", 403);
      return picture;
    });
  };
  const images = current();
  const raw = views.map(view => workshop.preview({ projectId, purpose, revisionId, view }));
  checkBatch(raw, 80_000_000);
  let total = 0;
  const copies = images.map(({ view, sha256: sourceSha256, origin, width, height }, index) => {
    const data = raw[index]!;
    check(sceneHash(data) === sourceSha256, "REVIEW_SOURCE_CHANGED");
    // Full raster only. Never pass through EXIF, textual PNG chunks or RGB hidden under fully transparent pixels.
    const raster = decodeRaster(data);
    for (let k = 3; k < raster.pixels.length; k += 4) if (raster.pixels[k] === 0) raster.pixels.fill(0, k - 3, k);
    const png = encodeRaster(raster);
    total += png.length;
    check(total <= 96 * 1024 * 1024, "REVIEW_BATCH_TOO_LARGE");
    return { view, width, height, sourceSha256, sourceOrigin: origin, sha256: sceneHash(png), bytes: png.length,
      origin: origin === "photo" ? "photo" as const : "illustration" as const, data: png };
  });
  check(new Set(copies.map(c => c.sha256)).size === copies.length, "REVIEW_DUPLICATE_MEDIA");
  const hashes = new Set(copies.flatMap(c => [c.sha256, c.sourceSha256]));
  for (const row of images) if (row.parentSha256) hashes.add(row.parentSha256);
  const live = () => { current(); rejectRemoteCopies(store, hashes); };
  live();
  const manifest = {
    schemaVersion: "workloom.asset-review-preview/v1", action: "create-review-draft",
    local: { tenantId, workspaceId, projectId, ...selection }, target,
    copies: copies.map(({ data: _bytes, ...meta }) => meta),
  };
  const previewHash = digest(manifest);
  const preview = { ...manifest, previewHash, draftName: reviewDraftName(kind, previewHash),
    localDirectory: join(store.scope, "review-" + previewHash) };
  const directory = join(root, preview.localDirectory);
  return { directory, preview, copies, live };
}

export async function submitReview(command: string, input: unknown, confirm?: string) {
  check(["preview", "submit", "resume"].includes(command), "REVIEW_COMMAND");
  const { directory, preview, copies, live } = prepare(input);
  const { previewHash, target, local } = preview;
  const previewPath = join(directory, "preview.json");
  const copyPath = (index: number) => join(directory, String(index + 1).padStart(2, "0") + ".png");
  if (command === "preview") {
    check(confirm === undefined, "REVIEW_COMMAND");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    restricted(directory, true);
    copies.forEach((copy, index) => save(copyPath(index), copy.data));
    save(previewPath, bytes(preview));
    return preview;
  }
  check(previewHash === confirm, "REVIEW_CONFIRM_MISMATCH", 403);
  restricted(directory, true);
  check(file(previewPath).equals(bytes(preview)) && copies.every((copy, index) => file(copyPath(index), copy.bytes).equals(copy.data)),
    "REVIEW_PREVIEW_CHANGED", 409);
  const { permitHash } = permitted(previewHash, target);
  const authorize = () => {
    live();
    const permit = permitted(previewHash, target);
    check(permit.permitHash === permitHash, "REVIEW_PERMIT_CHANGED", 403);
    return permit.token;
  };
  const pending = join(directory, "submission.json"), receipt = join(directory, "receipt.json");
  const reservation = bytes({ schemaVersion: "workloom.asset-review-submission/v1", previewHash, permitHash });
  if (exists(pending)) {
    check(file(pending).equals(reservation), "REVIEW_PERMIT_CHANGED", 403);
    check(command === "resume" || exists(receipt), "REVIEW_PENDING", 409);
  } else {
    check(command === "submit" && !exists(receipt), "REVIEW_NOT_PENDING");
    save(pending, reservation, true);
  }
  let prior: ReviewMapping | undefined;
  if (exists(receipt)) {
    const saved = JSON.parse(file(receipt).toString("utf8"));
    const { receiptHash, ...body } = saved;
    check(receiptHash === digest(body) && body.previewHash === previewHash && body.permitHash === permitHash
      && body.mapping && body.schemaVersion === "workloom.asset-review-receipt/v1", "REVIEW_RECEIPT_CHANGED");
    prior = body.mapping;
  }
  const mapping = await sendReview(target, local.kind, copies, previewHash, authorize, prior);
  const body = { schemaVersion: "workloom.asset-review-receipt/v1", previewHash, permitHash, local, target, mapping };
  const result = { ...body, receiptHash: digest(body) };
  save(receipt, bytes(result));
  return result;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      input: { type: "string" }, confirm: { type: "string" }, help: { type: "boolean" },
    } });
    if (values.help) console.log("asset-submit-review <preview|submit|resume> --input selection.json [--confirm previewHash]");
    else {
      check(positionals.length === 1 && values.input, "REVIEW_INPUT");
      const path = resolve(values.input);
      const data = JSON.parse(privateFile(dirname(path), basename(path), 16384).toString("utf8"));
      console.log(JSON.stringify(await submitReview(positionals[0]!, data, values.confirm)));
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error instanceof WorkshopError ? error.code : "REVIEW_INVALID" }));
    process.exitCode = 1;
  }
}
