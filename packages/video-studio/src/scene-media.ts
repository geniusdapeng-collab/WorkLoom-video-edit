/** Bridge to Edit's authenticated video.media.list/get. No database or HTTP clients here.
 * The host supplies a permission-checked reader and already authorized project scope.
 * Snapshots intentionally exclude signed URLs, prompts, private paths and image-use grants.
 */
import { realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { privateFile, SCENE_IMAGE_MAX_BYTES, SceneArchiveError, sceneCheck, sceneHash } from "./scene-image.js";

const id = z.string().regex(/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,63}$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const kinds = ["reference_image", "upload_image", "shot_plate"] as const;
const scopeSchema = z.object({ tenantId: id, workspaceId: id, projectId: id });
const tags = z.array(z.string().min(1).max(40)).max(20);
const asset = z.strictObject({
  id, chainId: id, version: z.number().int().positive(), kind: z.enum(kinds), projectId: id,
  sourceType: z.enum(["uploaded", "imported", "generated"]), licenseRisk: z.enum(["none", "low", "unknown", "high"]),
  sha256: digest, bytes: z.number().int().positive().max(SCENE_IMAGE_MAX_BYTES), tags,
});
const catalog = z.strictObject({ schemaVersion: z.literal("workloom.scene-media/v1"),
  scope: scopeSchema.strict(), assets: z.array(asset).max(200) });
const receipt = z.strictObject({ scope: scopeSchema.strict(), catalogSha256: digest, asset });
type Scope = z.infer<typeof scopeSchema>;
type Asset = z.infer<typeof asset>;
export type SceneMediaReader = {
  list(input: { kind: (typeof kinds)[number][]; tags: string[]; projectId: string; status: "active";
    limit: number; cursor?: string }): Promise<unknown>;
  get(input: { id: string }): Promise<unknown>;
};
const active = z.enum(["registered", "draft", "scheduled", "published"]);
const localAsset = asset.omit({ sha256: true, licenseRisk: true }).extend({
  status: active, localPath: z.string().max(240), hasLocalFile: z.literal(true), syncState: z.enum(["local_only", "synced"]),
}).strip();
const detail = localAsset.extend({
  licenseRisk: asset.shape.licenseRisk,
  project: z.object({ id, status: z.enum(["preproduction", "production", "published"]) }),
  versions: z.array(z.object({ id, version: asset.shape.version, status: z.string(), sha256: digest })),
});

function decode(raw: Buffer): unknown {
  try { return JSON.parse(raw.toString("utf8")); }
  catch { throw new SceneArchiveError("SCENE_MEDIA_INVALID"); }
}
function privateDir(root: string) {
  try {
    const stat = statSync(root);
    sceneCheck(stat.isDirectory() && realpathSync(root) === root && (process.platform === "win32"
      || (!(stat.mode & 0o077) && stat.uid === process.getuid?.())), "SCENE_DIRECTORY_NOT_PRIVATE");
  } catch { throw new SceneArchiveError("SCENE_DIRECTORY_NOT_PRIVATE"); }
}
function writePrivate(root: string, file: string, bytes: Buffer) {
  privateDir(root);
  try { writeFileSync(join(root, file), bytes, { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new SceneArchiveError("SCENE_WRITE_FAILED");
    sceneCheck(privateFile(root, file, SCENE_IMAGE_MAX_BYTES).equals(bytes), "SCENE_MEDIA_CONFLICT");
  }
}
function imageMatches(row: Asset, bytes: Buffer) {
  sceneCheck(row.bytes === bytes.length && sceneHash(bytes) === row.sha256, "SCENE_MEDIA_BYTES_CHANGED");
  sceneCheck(bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ||
    (bytes.subarray(0, 2).toString("hex") === "ffd8" && bytes.subarray(-2).toString("hex") === "ffd9"), "SCENE_IMAGE_INVALID");
}
function sameScope(a: Scope, b: Scope) {
  return a.tenantId === b.tenantId && a.workspaceId === b.workspaceId && a.projectId === b.projectId;
}

/** Called in a trusted host, not by the CLI. Exact, operator-selected IDs only.
 * Read only workspace-owned, hash-addressed local files. Never fetch media URLs.
 */
export async function exportSceneMedia(input: {
  authorizedScope: Scope; media: SceneMediaReader; assetIds: string[]; requiredTags: string[]; outputDir: string;
  mediaRoot: string;
}) {
  const scope = scopeSchema.safeParse(input.authorizedScope);
  const requested = z.array(id).min(1).max(200).safeParse(input.assetIds);
  sceneCheck(scope.success && requested.success && new Set(requested.data).size === requested.data.length
    && tags.safeParse(input.requiredTags).success, "SCENE_MEDIA_SELECTION_INVALID");
  privateDir(input.outputDir);
  const projectId = scope.data.projectId;
  const candidates = new Map<string, z.infer<typeof localAsset>>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  try {
    do {
      const page = z.object({ items: z.array(z.unknown()).max(200), nextCursor: z.string().min(1).max(200).nullable() })
        .safeParse(await input.media.list({ projectId, tags: input.requiredTags, kind: [...kinds], status: "active", limit: 200, cursor }));
      sceneCheck(page.success, "SCENE_MEDIA_RESPONSE_INVALID");
      for (const value of page.data.items) {
        const row = localAsset.safeParse(value);
        if (!row.success || row.data.projectId !== projectId || !requested.data.includes(row.data.id)
          || !input.requiredTags.every(tag => row.data.tags.includes(tag))) continue;
        sceneCheck(!candidates.has(row.data.id), "SCENE_MEDIA_AMBIGUOUS");
        candidates.set(row.data.id, row.data);
      }
      cursor = page.data.nextCursor ?? undefined;
      if (cursor) {
        sceneCheck(!seen.has(cursor), "SCENE_MEDIA_CURSOR_INVALID");
        seen.add(cursor);
      }
    } while (cursor && candidates.size < requested.data.length);
    sceneCheck(candidates.size === requested.data.length, "SCENE_MEDIA_NOT_AVAILABLE");
    const assets: Asset[] = [];
    for (const key of requested.data) {
      const selected = candidates.get(key)!;
      const info = detail.safeParse(await input.media.get({ id: key }));
      sceneCheck(info.success && info.data.project.id === projectId
        && JSON.stringify(localAsset.parse(info.data)) === JSON.stringify(selected), "SCENE_MEDIA_CHANGED");
      const matches = info.data.versions.filter(v => v.id === key || v.version === selected.version);
      sceneCheck(matches.length === 1 && matches[0]!.id === key && matches[0]!.version === selected.version
        && matches[0]!.status === selected.status, "SCENE_MEDIA_VERSION_INVALID");
      const { status, hasLocalFile, syncState, localPath, ...base } = selected;
      const parts = localPath.split("/");
      sceneCheck(parts.length === 3 && ["image", "upload"].includes(parts[0]!) && parts[1] === scope.data.workspaceId
        && ["jpg", "jpeg", "png"].some(ext => parts[2] === matches[0]!.sha256 + "." + ext), "SCENE_MEDIA_PATH_INVALID");
      assets.push({ ...base, sha256: matches[0]!.sha256, licenseRisk: info.data.licenseRisk });
    }
    for (const row of assets) {
      const bytes = privateFile(input.mediaRoot, candidates.get(row.id)!.localPath, SCENE_IMAGE_MAX_BYTES);
      imageMatches(row, bytes);
      writePrivate(input.outputDir, `image-${row.sha256}.bin`, bytes);
    }
    const data = Buffer.from(JSON.stringify({ schemaVersion: "workloom.scene-media/v1", scope: scope.data, assets }) + "\n");
    writePrivate(input.outputDir, "media.json", data);
    return { sha256: sceneHash(data), count: assets.length };
  } catch (error) {
    if (error instanceof SceneArchiveError) throw error;
    throw new SceneArchiveError("SCENE_MEDIA_ACCESS_FAILED");
  }
}

export function importedSceneMedia(input: {
  root: string; exportDir: string; catalogSha256: string; requiredTags: string[]; assetId?: string;
}) {
  privateDir(input.root);
  privateDir(input.exportDir);
  const dest = z.object({ schemaVersion: z.literal("workloom.scene-inventory/v1"), scope: scopeSchema })
    .safeParse(decode(privateFile(input.root, "inventory.json", 4 * 1024 * 1024)));
  const data = privateFile(input.exportDir, "media.json", 4 * 1024 * 1024);
  sceneCheck(sceneHash(data) === input.catalogSha256, "SCENE_MEDIA_EXPORT_CHANGED");
  const source = catalog.safeParse(decode(data));
  sceneCheck(source.success && dest.success && sameScope(source.data.scope, dest.data.scope)
    && tags.safeParse(input.requiredTags).success, "SCENE_MEDIA_SCOPE_MISMATCH");
  const { assets, scope } = source.data;
  sceneCheck(assets.every(row => row.projectId === scope.projectId) && new Set(assets.map(row => row.id)).size === assets.length,
    "SCENE_MEDIA_SCOPE_MISMATCH");
  const matches = assets.filter(row => input.requiredTags.every(tag => row.tags.includes(tag)));
  if (input.assetId === undefined) {
    return { candidates: matches.map(({ id, kind, version, licenseRisk, sourceType }) =>
      ({ id, kind, version, licenseRisk, sourceType })) };
  }
  const chosen = matches.find(row => row.id === input.assetId);
  sceneCheck(chosen, "SCENE_MEDIA_NOT_AVAILABLE");
  const image = privateFile(input.exportDir, `image-${chosen.sha256}.bin`, SCENE_IMAGE_MAX_BYTES);
  imageMatches(chosen, image);
  const sourceRef = `media-${chosen.sha256}.${image[0] === 0xff ? "jpg" : "png"}`;
  const bytes = Buffer.from(JSON.stringify({ scope, asset: chosen, catalogSha256: input.catalogSha256 }) + "\n");
  const mediaReceiptSha256 = sceneHash(bytes);
  writePrivate(input.root, sourceRef, image);
  writePrivate(input.root, `media-receipt-${mediaReceiptSha256}.json`, bytes);
  return { candidate: { sourceRef, sourceSha256: chosen.sha256, mediaReceiptSha256 },
    sourceType: chosen.sourceType, licenseRisk: chosen.licenseRisk, requiresSeparateGrant: true };
}

/** Check an imported source again on preview, lock and production reads. */
export function verifySceneMedia(root: string, scope: Scope, view: {
  sourceRef: string; sourceSha256: string; mediaReceiptSha256?: string; origin: string;
}) {
  if (!view.mediaReceiptSha256 && !/^media-[a-f0-9]{64}\.(jpg|png)$/.test(view.sourceRef)) return;
  sceneCheck(digest.safeParse(view.mediaReceiptSha256).success, "SCENE_MEDIA_RECEIPT_INVALID");
  const bytes = privateFile(root, `media-receipt-${view.mediaReceiptSha256}.json`, 64 * 1024);
  const proof = receipt.safeParse(decode(bytes));
  sceneCheck(proof.success && sceneHash(bytes) === view.mediaReceiptSha256 && sameScope(proof.data.scope, scope)
    && proof.data.asset.projectId === scope.projectId && proof.data.asset.sha256 === view.sourceSha256
    && ["jpg", "png"].some(ext => view.sourceRef === `media-${view.sourceSha256}.${ext}`), "SCENE_MEDIA_RECEIPT_INVALID");
  sceneCheck(proof.data.asset.sourceType !== "generated" || view.origin === "generated", "SCENE_LOCATION_UNVERIFIED");
}
