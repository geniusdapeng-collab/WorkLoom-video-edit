import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sceneInventoryFixture } from "./scene-archive.fixture.js";
import { inspectSceneInventory, lockSceneArchive, resolveScenePlan } from "./scene-archive.js";
import { exportSceneMedia, importedSceneMedia } from "./scene-media.js";

const clean: string[] = [];
afterEach(() => { for (const dir of clean.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "scene-media-test-"));
  clean.push(base);
  const authorizedScope = { tenantId: "T", workspaceId: "W", projectId: "P" };
  const project = { ...authorizedScope, modelId: "happywan", aspectRatio: "9:16", shotIds: ["A"] };
  const { draft, root, grant, save } = sceneInventoryFixture(base, project);
  const view = draft.views[0]!;
  const sha = view.sourceSha256;
  const mediaRoot = join(base, "library"), outputDir = join(base, "export");
  mkdirSync(join(mediaRoot, "image", "W"), { recursive: true });
  mkdirSync(outputDir, { mode: 0o700 });
  const bytes = readFileSync(join(root, "source.png"));
  writeFileSync(join(mediaRoot, "image", "W", sha + ".png"), bytes);
  writeFileSync(join(root, "inventory.json"), JSON.stringify(draft));
  const row = {
    id: "VA-1", chainId: "VA-source", version: 2, status: "registered", kind: "reference_image",
    sourceType: "imported", projectId: "P", hasLocalFile: true, syncState: "local_only", tags: ["江岸", "清晨"],
    localPath: "image/W/" + sha + ".png", bytes: bytes.length, url: "private-url", prompt: "private-prompt",
  };
  const detail = { project: { id: "P", status: "preproduction" }, versions: [{ id: "VA-1", version: 2, sha256: sha, status: row.status }],
    licenseRisk: "unknown" };
  const media = {
    list: vi.fn(async ({ cursor }: { cursor?: string }) => cursor
      ? { items: [row], nextCursor: null } : { items: [{ ...row, id: "other" }], nextCursor: "page-two" }),
    get: vi.fn(async () => ({ ...row, ...detail })),
  };
  const input = { authorizedScope, mediaRoot, outputDir, media, assetIds: [row.id], requiredTags: ["江岸"] };
  const target = { root, exportDir: outputDir, requiredTags: ["江岸"] };
  return { root, project, view, save, grant, input, target, row, detail };
}

it("paginates through the guarded RPC and imports only a selected, locally verified image", async () => {
  const { input, target, row, grant, view, save, root, project } = setup();
  const { sha256 } = await exportSceneMedia(input);
  expect(input.media.list).toHaveBeenCalledTimes(2);
  expect(input.media.list).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: "P", cursor: "page-two", tags: ["江岸"] }));
  expect(input.media.get).toHaveBeenCalledWith({ id: row.id });
  expect(readFileSync(join(input.outputDir, "media.json"), "utf8")).not.toMatch(/private-|localPath|rightsRef/);
  const options = { ...target, catalogSha256: sha256 };
  expect(importedSceneMedia({ ...options, requiredTags: ["岸"] })).toEqual({ candidates: [] });
  expect(importedSceneMedia(options).candidates).toHaveLength(1);
  const result = importedSceneMedia({ ...options, assetId: row.id });
  expect(result).toMatchObject({ licenseRisk: "unknown", requiresSeparateGrant: true });
  Object.assign(view, result.candidate);
  grant.status = "pending";
  expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_RIGHTS_DENIED");
  grant.status = "approved";
  const manifest = lockSceneArchive(save());
  expect(resolveScenePlan({ ...project, manifest }).shots[0]?.scene?.viewId).toBe(view.viewId);
  const proof = join(root, "media-receipt-" + view.mediaReceiptSha256 + ".json");
  writeFileSync(proof, "{}");
  expect(() => resolveScenePlan({ ...project, manifest })).toThrow("SCENE_MEDIA_RECEIPT_INVALID");
});

it.each([
  { projectId: "foreign" }, { projectId: null }, { status: "archived" }, { kind: "portrait" },
  { hasLocalFile: false }, { syncState: "conflict" }, { tags: ["江岸远景"] },
])("never reads details of an ineligible list row %j", async patch => {
  const { row, input } = setup();
  Object.assign(row, patch);
  await expect(exportSceneMedia(input)).rejects.toThrow("SCENE_MEDIA_NOT_AVAILABLE");
  expect(input.media.get).not.toHaveBeenCalled();
  expect(readdirSync(input.outputDir)).toEqual([]);
});

it("propagates permission denial and rejects changed versions and foreign paths", async () => {
  const { input, detail, row } = setup();
  input.media.list.mockRejectedValueOnce(new Error("private access denied"));
  await expect(exportSceneMedia(input)).rejects.toThrow("SCENE_MEDIA_ACCESS_FAILED");
  detail.versions[0]!.version++;
  await expect(exportSceneMedia(input)).rejects.toThrow("SCENE_MEDIA_VERSION_INVALID");
  detail.versions[0]!.version--;
  row.localPath = row.localPath.replace("/W/", "/OTHER/");
  await expect(exportSceneMedia(input)).rejects.toThrow("SCENE_MEDIA_PATH_INVALID");
  expect(readdirSync(input.outputDir)).toEqual([]);
});

it("blocks altered exports and cross-tenant selections before copying", async () => {
  const { input, target, row, root } = setup();
  const { sha256 } = await exportSceneMedia(input);
  const options = { ...target, catalogSha256: sha256, assetId: row.id };
  expect(() => importedSceneMedia({ ...options, catalogSha256: "a".repeat(64) })).toThrow("SCENE_MEDIA_EXPORT_CHANGED");
  const inventory = join(root, "inventory.json");
  const data = JSON.parse(readFileSync(inventory, "utf8"));
  data.scope.tenantId = "other";
  writeFileSync(inventory, JSON.stringify(data));
  expect(() => importedSceneMedia(options)).toThrow("SCENE_MEDIA_SCOPE_MISMATCH");
  expect(readdirSync(root).some(name => name.startsWith("media-"))).toBe(false);
});

it("does not relabel generated media as location photography, including CLI imports", async () => {
  const { input, target, row, view, save, root } = setup();
  row.sourceType = "generated";
  const { sha256 } = await exportSceneMedia(input);
  const cli = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/scene-media.mts", "import",
    "--root", root, "--export", target.exportDir, "--sha256", sha256, "--asset", row.id, "--tag", "江岸"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8", env: { PATH: process.env.PATH },
  });
  expect(cli.status, cli.stderr).toBe(0);
  expect(cli.stdout).not.toContain(root);
  Object.assign(view, JSON.parse(cli.stdout).candidate, { origin: "photo", locationVerified: true });
  expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_LOCATION_UNVERIFIED");
  const path = join(input.outputDir, "image-" + view.sourceSha256 + ".bin");
  writeFileSync(path, "changed");
  expect(() => importedSceneMedia({ ...target, catalogSha256: sha256, assetId: row.id })).toThrow("SCENE_MEDIA_BYTES_CHANGED");
}, 15_000);
