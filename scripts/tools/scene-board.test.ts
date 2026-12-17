/** Private offline board regression tests. The browser export remains a draft. */
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { sceneInventoryFixture } from "../../packages/video-studio/src/scene-archive.fixture.js";
import { sceneHash } from "../../packages/video-studio/src/scene-image.js";

const file = fileURLToPath(new URL("./scene-board.mts", import.meta.url));
const roots: string[] = [];
const args = (root: string, ...rest: string[]) => ["--import", "tsx", file, "--root", root, ...rest];
const launch = (root: string, ...rest: string[]) => spawnSync(process.execPath, args(root, ...rest), {
  encoding: "utf8", timeout: 30_000,
});
function fixture() {
  const scope = { tenantId: "T", workspaceId: "W", projectId: "P", modelId: "happywan", aspectRatio: "9:16" };
  const f = sceneInventoryFixture(tmpdir(), { ...scope, shotIds: ["S01", "S02", "S03"] });
  roots.push(f.root);
  const injection = '</script><script src="elsewhere"></script><img onerror="alert(1)">';
  const project = { ...scope, shots: [
    { shotId: "S01", scene: injection, spaceId: "river", camera_movement: "缓推", composition: "右上留白", action: "流水" },
    { shotId: "S02", scene: "https://example.invalid/private.jpg" }, { shotId: "S03" },
  ] };
  const request = join(f.root, "request.json"), inventory = join(f.root, "inventory.json");
  const board = join(f.root, "scene-board.html");
  const save = () => {
    const json = JSON.stringify(project);
    writeFileSync(request, json, { mode: 0o600 });
    f.draft.requestSha256 = sceneHash(json);
    const pin = f.save();
    writeFileSync(inventory, readFileSync(pin.inventory.path), { mode: 0o600 });
  };
  const row = f.draft.shots[0]!;
  if (row.need !== "required") throw new Error("test view must be required");
  row.safeRect = [10, 10, 60, 60];
  f.draft.views[0]!.clearAreas = [[110, 10, 70, 70]];
  f.draft.shots[1] = { shotId: "S02", need: "unassigned" };
  function inspect() {
    const result = launch(f.root);
    expect(result.status, result.stderr).toBe(0);
    const html = readFileSync(board, "utf8");
    const packed = /<script type="application\/json" id="data">([^<]+)<\/script>/.exec(html)![1]!;
    return { html, data: JSON.parse(packed), result };
  }
  return { ...f, project, injection, request, inventory, board, save, inspect };
}
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("场景分镜表", () => {
  it("嵌入已核许可的最终裁切图，隔离输入文本，不写入交接和原库存", () => {
    const f = fixture();
    f.save();
    const original = readFileSync(f.inventory);
    const { html, data, result } = f.inspect();
    expect(JSON.parse(result.stdout)).toMatchObject({ shots: 3, available: 1, gaps: 1, inventorySha256: sceneHash(original) });
    expect(result.stdout).not.toContain(f.root);
    expect(data.shots[0]).toMatchObject({ scene: f.injection, camera: "缓推", spaceId: "river" });
    expect(data.selection.map((row: { status: string }) => row.status)).toEqual(["selected", "gap", "none"]);
    expect(data.previews[0]).toMatchObject({ permissions: f.grant.permissions, crop: f.draft.views[0]!.crop });
    const jpeg = Buffer.from(data.images[data.previews[0].sha256], "base64");
    expect(sceneHash(jpeg)).toBe(data.previews[0].sha256);
    expect(jpeg.readUInt16BE(0)).toBe(0xffd8);
    expect(html).not.toContain(readFileSync(join(f.root, "source.png")).toString("base64"));
    for (const raw of [f.root, f.injection, "https://example.invalid", "innerHTML", "unsafe-inline", "unsafe-eval", "fetch("]) {
      expect(html).not.toContain(raw);
    }
    const script = /<script>([\s\S]+?)<\/script>/.exec(html)![1]!;
    expect(html).toContain("script-src 'sha256-" + createHash("sha256").update(script).digest("base64") + "'");
    expect(html).toContain("default-src 'none'; img-src data:; connect-src 'none'");
    if (process.platform !== "win32") expect(statSync(f.board).mode & 0o777).toBe(0o600);
    expect(readFileSync(f.inventory)).toEqual(original);
    expect(existsSync(join(f.root, "approved.json"))).toBe(false);
    expect(existsSync(join(f.root, "scene-v1.json"))).toBe(false);
  });
  it.each(["pending", "revoked", "expired", "foreign", "incomplete", "tampered", "symlink"] as const)(
    "%s 视图没有任何图片字节，精确标记缺口", reason => {
      const f = fixture();
      if (reason === "expired") f.grant.expiresAt = new Date(0).toISOString();
      if (reason === "revoked" || reason === "pending") f.grant.status = reason;
      if (reason === "incomplete") f.grant.permissions = ["derive", "model-input"];
      if (reason === "tampered") writeFileSync(join(f.root, "source.png"), "changed");
      if (reason === "foreign") f.grant.scope = { ...f.grant.scope, workspaceId: "OTHER" };
      if (reason === "symlink") {
        symlinkSync(join(f.root, "source.png"), join(f.root, "link.png"));
        f.draft.views[0]!.sourceRef = "link.png";
      }
      f.save();
      const { data } = f.inspect();
      expect(data.previews[0].code).toMatch(/^SCENE_/);
      expect(data.selection[0]).toMatchObject({ status: "gap", code: data.previews[0].code });
      expect(data.images).toEqual({});
    });
  it("拒绝请求变化、跨空间替换、路径越界和非私有根目录，失败时不打印私有路径", () => {
    const f = fixture();
    const deny = (code: string, ...rest: string[]) => {
      const result = launch(f.root, ...rest);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(code);
      expect(existsSync(f.board)).toBe(false);
    };
    f.save();
    deny("SCENE_ARGUMENT_INVALID", "--name", "../other.html");
    deny("SCENE_INVENTORY_NAME_INVALID", "--inventory", "../inventory-draft-v1.json");
    writeFileSync(f.request, JSON.stringify(f.project) + "\n");
    deny("SCENE_REQUEST_CHANGED");
    f.project.shots[0]!.spaceId = "square";
    f.save();
    deny("SCENE_SPACE_MISMATCH");
    f.project.shots[0]!.spaceId = "river";
    f.draft.views[0]!.rightsRef = "../rights.json";
    f.save();
    deny("SCENE_PATH_INVALID");
    if (process.platform !== "win32") {
      chmodSync(f.root, 0o755);
      deny("SCENE_INBOX_INVALID");
    }
  }, 30_000);
  it("并发生成只有一个成功，重复写入不覆盖原页，可显式另存新版", async () => {
    const f = fixture();
    f.save();
    const outcomes = await Promise.allSettled([1, 2].map(() => promisify(execFile)(process.execPath, args(f.root))));
    expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
    const before = readFileSync(f.board);
    expect(launch(f.root).stderr.trim()).toBe("SCENE_BOARD_EXISTS");
    expect(readFileSync(f.board)).toEqual(before);
    writeFileSync(join(f.root, "inventory-draft-v1.json"), readFileSync(f.inventory), { mode: 0o600 });
    expect(launch(f.root, "--name", "scene-board-v2.html", "--inventory", "inventory-draft-v1.json").status).toBe(0);
    expect(existsSync(join(f.root, "scene-board-v2.html"))).toBe(true);
  }, 30_000);
});
