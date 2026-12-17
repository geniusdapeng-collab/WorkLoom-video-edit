import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sceneInventoryFixture } from "./scene-archive.fixture.js";
import { inspectSceneInventory, isSceneReference, lockSceneArchive, readSceneDraft, readSceneImage, resolveScenePlan, sceneBoardPreview } from "./scene-archive.js";
import { sceneHash } from "./scene-image.js";

const project = { tenantId: "T", workspaceId: "W", projectId: "P", aspectRatio: "9:16", modelId: "happywan",
  shotIds: ["S01", "S02", "S03"] };
const temp: string[] = [];
function fixture(required = ["S01"]) {
  const dir = mkdtempSync(join(tmpdir(), "scene-archive-"));
  temp.push(dir);
  const current = sceneInventoryFixture(dir, project, required);
  return { ...current, view: current.draft.views[0]!, state: current.draft.spaces[0]! };
}
afterEach(() => {
  temp.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

describe("scene archive selection", () => {
  it("checks the private board against the same grant and derived JPEG as the selection", () => {
    const { save, view, state, root, grant } = fixture();
    const input = save();
    const { scope } = readSceneDraft(input);
    const preview = () => sceneBoardPreview({ root, view, state, scope, now: Date.now() });
    const { jpeg, crop, grant: checked } = preview();
    expect(checked.evidenceId).toBe(grant.evidenceId);
    expect(crop).toEqual(view.crop);
    expect(sceneHash(jpeg)).toBe(inspectSceneInventory(input).shots[0]!.sha256);
    grant.status = "revoked";
    save();
    expect(preview).toThrow("SCENE_RIGHTS_DENIED");
  });
  it("previews without writes and locks a real JPEG shared across two shots with independent bindings", () => {
    const { root, save, view, draft } = fixture(["S01", "S02"]);
    view.clearAreas = [[300, 0, 100, 400]];
    view.protectedAreas = [[100, 100, 20, 20]];
    Object.assign(draft.shots[0]!, { safeRect: [200, 5, 90, 110] });
    const input = save();
    const report = inspectSceneInventory(input);
    expect(report.ready).toBe(true);
    expect(report.shots.map(row => row.status)).toEqual(["selected", "selected", "none"]);
    expect(JSON.stringify(report)).not.toContain(root);
    expect(readdirSync(root).some(file => file.endsWith(".jpg"))).toBe(false);
    const manifest = lockSceneArchive(input, report.selectionSha256);
    const plan = resolveScenePlan({ manifest, ...project });
    const first = plan.shots[0]!.scene!, second = plan.shots[1]!.scene!;
    expect(plan.shots[2]).toEqual({ shotId: "S03" });
    expect(isSceneReference(first)).toBe(true);
    expect(first.bindingSha256).not.toBe(second.bindingSha256);
    expect(first.sha256).toBe(second.sha256);
    expect(first.sha256).not.toBe(view.sourceSha256);
    const bytes = readSceneImage(manifest, first);
    expect(sceneHash(bytes)).toBe(first.sha256);
    expect(bytes.length).toBe(first.bytes);
    expect(readdirSync(root).filter(file => file.endsWith(".jpg"))).toEqual([first.sourceRef]);
    const decoded = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", ["-v", "error", "-xerror", "-i", "pipe:0",
      "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], { input: bytes, env: { PATH: process.env.PATH } });
    expect(decoded.status).toBe(0);
    expect(decoded.stdout.length).toBe(306 * 544 * 3);
  });
  it("reports true location, missing reverse and unassigned shots separately without substituting the first view", () => {
    const { state, draft, save, root } = fixture(["S01", "S02"]);
    state.truth = "verified-location";
    Object.assign(draft.shots[1]!, { cameraId: "reverse" });
    draft.shots[2] = { shotId: "S03", need: "unassigned" };
    expect(inspectSceneInventory(save()).shots.map(row => row.code)).toEqual([
      "SCENE_LOCATION_UNVERIFIED", "SCENE_REAL_VIEW_MISSING", "SCENE_SHOT_UNASSIGNED",
    ]);
    expect(() => lockSceneArchive(save())).toThrow("SCENE_LOCATION_UNVERIFIED");
    expect(existsSync(join(root, "scene-v1.json"))).toBe(false);
  });
  it("allows only an explicit optional request to become text-only, and records the cause", () => {
    const { draft, save } = fixture(["S01", "S02"]);
    Object.assign(draft.shots[1]!, { need: "optional", spaceId: "interior" });
    const report = inspectSceneInventory(save());
    expect(report.ready).toBe(true);
    expect(report.shots[1]).toMatchObject({ status: "optional-skipped", code: "SCENE_STATE_MISSING" });
    const manifest = lockSceneArchive(save());
    expect(resolveScenePlan({ ...project, manifest }).shots[1]).toEqual({ shotId: "S02" });
    expect(JSON.parse(readFileSync(manifest.path, "utf8")).shots[1].gap).toBe("SCENE_STATE_MISSING");
  });
  it("falls back within the same camera, honors explicit choice, and rejects duplicate IDs", () => {
    const { draft, save, view } = fixture();
    draft.views.unshift({ ...view, viewId: "bad", watermark: "unknown" });
    expect(inspectSceneInventory(save()).shots[0]).toMatchObject({ viewId: "wide",
      rejected: [{ viewId: "bad", code: "SCENE_NOT_CLEAN" }] });
    Object.assign(draft.shots[0]!, { viewId: "bad" });
    expect(inspectSceneInventory(save()).ready).toBe(false);
    draft.views.push(view);
    expect(() => inspectSceneInventory(save())).toThrow("SCENE_DUPLICATE_ID");
  });
  it.each([
    [{ crop: [0, 0, 306, 545] }, "SCENE_CROP_INVALID"],
    [{ crop: [201, 0, 306, 544] }, "SCENE_CROP_INVALID"],
    [{ protectedAreas: [[0, 0, 10, 10]] }, "SCENE_LANDMARK_CUT"],
    [{ clearAreas: [[450, 0, 60, 60]] }, "SCENE_CLEAR_AREA_INVALID"],
    [{ people: "present" }, "SCENE_NOT_CLEAN"],
    [{ stateRevision: 2 }, "SCENE_VIEW_MISMATCH"],
    [{ sourceRef: "../source.png" }, "SCENE_PATH_INVALID"],
    [{ rightsRef: "https://example.invalid" }, "SCENE_PATH_INVALID"],
    [{ sourceRef: "missing.png" }, "SCENE_FILE_UNAVAILABLE"],
  ] as const)("rejects unusable view %j", (patch, code) => {
    const { view, save } = fixture();
    Object.assign(view, patch);
    expect(inspectSceneInventory(save()).shots[0]?.code).toBe(code);
  });
  it("rejects a source-image safe area outside the final crop", () => {
    const { draft, view, save } = fixture();
    Object.assign(draft.shots[0]!, { safeRect: [200, 0, 80, 50] });
    view.clearAreas = [[410, 0, 80, 50]];
    expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_SAFE_AREA_MISSING");
  });
  it("does not count truncated encoded image headers as successful pixel verification", () => {
    const { root, view, grant, save } = fixture();
    const path = join(root, "source.png");
    const broken = readFileSync(path).subarray(0, 34);
    writeFileSync(path, broken);
    view.sourceSha256 = grant.sourceSha256 = sceneHash(broken);
    expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_DECODE_FAILED");
  });
});

describe("scope, permissions and immutable files", () => {
  it("never accepts missing, repeated, reordered or foreign shots", () => {
    const { save } = fixture();
    const manifest = lockSceneArchive(save());
    for (const shotIds of [["S01"], ["S02", "S01", "S03"], ["S01", "S01", "S03"], ["S01", "S02", "S04"]]) {
      expect(() => resolveScenePlan({ ...project, manifest, shotIds })).toThrow("SCENE_SHOTS_MISMATCH");
    }
    for (const key of ["workspaceId", "tenantId", "projectId", "modelId", "aspectRatio"]) {
      expect(() => resolveScenePlan({ ...project, manifest, [key]: "other" })).toThrow("SCENE_SCOPE_MISMATCH");
    }
  });
  it("checks every action, the exact grant scope, inclusive start and exclusive expiry", () => {
    const { grant, save } = fixture();
    const permissions = grant.permissions;
    for (const action of permissions) {
      grant.permissions = permissions.filter(name => name !== action);
      expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_RIGHTS_DENIED");
    }
    grant.permissions = permissions;
    grant.scope = { ...grant.scope, projectId: "foreign" };
    expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_RIGHTS_DENIED");
    grant.scope.projectId = project.projectId;
    const start = Date.parse(grant.validFrom), end = Date.parse(grant.expiresAt);
    expect(inspectSceneInventory({ ...save(), now: start - 1 }).ready).toBe(false);
    const manifest = lockSceneArchive({ ...save(), now: start });
    expect(() => resolveScenePlan({ ...project, manifest, now: end })).toThrow("SCENE_RIGHTS_EXPIRED");
    const scene = resolveScenePlan({ ...project, manifest, now: end - 1 }).shots[0]!.scene!;
    grant.status = "revoked";
    save();
    expect(() => readSceneImage(manifest, scene)).toThrow("SCENE_RIGHTS_DENIED");
    expect(() => resolveScenePlan({ ...project, manifest })).toThrow("SCENE_RIGHTS_DENIED");
  });
  it("invalidates stale selections and pins while preserving earlier locked versions", () => {
    const { save, grant, view, draft } = fixture();
    const preview = inspectSceneInventory(save());
    grant.evidenceId = "new-grant";
    expect(() => lockSceneArchive(save(), preview.selectionSha256)).toThrow("SCENE_SELECTION_CHANGED");
    const first = lockSceneArchive(save());
    expect(() => lockSceneArchive(save())).toThrow("SCENE_REVISION_CONFLICT");
    const scene = resolveScenePlan({ ...project, manifest: first }).shots[0]!.scene!;
    view.revision++;
    view.crop![0] += 8;
    draft.revision++;
    const second = lockSceneArchive(save());
    const changed = resolveScenePlan({ ...project, manifest: second }).shots[0]!.scene!;
    expect(changed.sha256).not.toBe(scene.sha256);
    expect(changed.bindingSha256).not.toBe(scene.bindingSha256);
    expect(sceneHash(readSceneImage(first, scene))).toBe(scene.sha256);
    expect(() => readSceneImage(second, scene)).toThrow("SCENE_BINDING_INVALID");
    grant.evidenceId = "unrelated";
    save();
    expect(() => readSceneImage(first, scene)).toThrow("SCENE_RIGHTS_CHANGED");
  });
  it("rejects caller paths, tampered original and prepared bytes, and changed manifests", () => {
    const { save, root } = fixture();
    const manifest = lockSceneArchive(save());
    const scene = resolveScenePlan({ ...project, manifest }).shots[0]!.scene!;
    for (const patch of [{ sourceRef: "../x.jpg" }, { description: "另一个地方" }, { bytes: 999 }, { extra: true }]) {
      expect(() => readSceneImage(manifest, { ...scene, ...patch })).toThrow(/SCENE_(REFERENCE|BINDING)_INVALID/);
    }
    for (const [name, code] of [["source.png", "SCENE_SOURCE_CHANGED"], [scene.sourceRef, "SCENE_IMAGE_CHANGED"],
      ["scene-v1.json", "SCENE_MANIFEST_CHANGED"]] as const) {
      const file = join(root, name);
      const bytes = readFileSync(file);
      writeFileSync(file, "changed");
      expect(() => readSceneImage(manifest, scene)).toThrow(code);
      expect(() => resolveScenePlan({ ...project, manifest })).toThrow(code);
      writeFileSync(file, bytes);
    }
  });
  it("refuses linked assets and non-private directories", () => {
    const { root, save, view } = fixture();
    symlinkSync(join(root, "source.png"), join(root, "sym.png"));
    view.sourceRef = "sym.png";
    expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_PATH_INVALID");
    linkSync(join(root, "source.png"), join(root, "hard.png"));
    view.sourceRef = "hard.png";
    expect(inspectSceneInventory(save()).shots[0]?.code).toBe("SCENE_FILE_INVALID");
    if (process.platform !== "win32") {
      chmodSync(root, 0o755);
      expect(() => inspectSceneInventory(save())).toThrow("SCENE_DIRECTORY_NOT_PRIVATE");
    }
  });
});

it("imports Edit shot IDs, reports gaps, locks by preview digest and verifies without disclosing paths", () => {
  const { root, draft, save } = fixture();
  save();
  const cwd = fileURLToPath(new URL("../../../", import.meta.url));
  const file = join(root, "project.json"), scope = join(root, "scope.json");
  writeFileSync(file, JSON.stringify({ result: { projectId: "P", shots: project.shotIds.map(shotId => ({ shotId })) } }));
  writeFileSync(scope, JSON.stringify(draft.scope));
  const run = (cmd: string, status: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/scene-archive.mts", cmd,
      "--root", root, "--project", file, "--scope", scope, ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH } });
    expect(result.stdout + result.stderr).not.toContain(root);
    expect(result.status, result.stderr).toBe(status);
    return status === 1 ? result.stderr : JSON.parse(result.stdout);
  };
  expect(run("init", 0).shotIds).toEqual(project.shotIds);
  expect(run("init", 1)).toContain("SCENE_ALREADY_EXISTS");
  expect(run("preview", 2).shots[0].code).toBe("SCENE_SHOT_UNASSIGNED");
  expect(run("fingerprint", 0, "--file", "source.png").sourceSha256).toBe(draft.views[0]!.sourceSha256);
  const name = "inventory-draft-v1.json";
  writeFileSync(join(root, name), JSON.stringify(draft));
  expect(run("preview", 1, "--inventory", "../inventory-other.json")).toContain("SCENE_INVENTORY_NAME_INVALID");
  const report = run("preview", 0, "--inventory", name);
  const lock = run("lock", 0, "--expect", report.selectionSha256, "--inventory", name);
  expect(run("verify", 0, "--revision", "1", "--sha256", lock.sha256).shots[0].sha256).toBe(report.shots[0].sha256);
}, 30_000);

it.each(["lock", "verify"])("hands a single pinned request to G6 from %s", command => {
  const { root, draft, save } = fixture();
  save();
  const cwd = fileURLToPath(new URL("../../../", import.meta.url));
  const file = join(root, "request.json");
  const request = JSON.stringify({ ...draft.scope, shots: project.shotIds.map(shotId => ({ shotId, scene: "晨光" })) });
  writeFileSync(file, request, { mode: 0o600 });
  const run = (cmd: string, status: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/scene-archive.mts", cmd,
      "--root", root, "--project", file, ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH } });
    expect(result.status, result.stderr).toBe(status);
    return status === 1 ? result.stderr : JSON.parse(result.stdout);
  };
  run("init", 0);
  const path = join(root, "inventory.json");
  draft.requestSha256 = JSON.parse(readFileSync(path, "utf8")).requestSha256;
  writeFileSync(path, JSON.stringify(draft));
  const report = run("preview", 0);
  writeFileSync(file, request + " ");
  expect(run("lock", 1, "--expect", report.selectionSha256, "--handoff")).toContain("SCENE_REQUEST_CHANGED");
  expect(existsSync(join(root, "approved.json"))).toBe(false);
  writeFileSync(file, request);
  const lock = run("lock", 0, "--expect", report.selectionSha256, ...(command === "lock" ? ["--handoff"] : []));
  const verify = ["--revision", "1", "--sha256", lock.sha256, "--handoff"];
  if (command === "verify") {
    writeFileSync(file, request + " ");
    expect(run("verify", 1, ...verify)).toContain("SCENE_REQUEST_CHANGED");
    writeFileSync(file, request);
    run("verify", 0, ...verify);
  }
  const receipt = join(root, "approved.json");
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({
    revision: 1, sha256: lock.sha256, requestSha256: sceneHash(request),
  });
  expect(run("verify", 1, ...verify)).toContain("SCENE_REVISION_CONFLICT");
}, 30_000);
