import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sceneInventoryFixture } from "../../packages/video-studio/src/scene-archive.fixture.js";
import { inspectSceneInventory, lockSceneArchive } from "../../packages/video-studio/src/scene-archive.js";
import { inspectIpeInventory, listIpeDemands, ingestIpeCandidate, reuseIpeCandidate } from "../../packages/video-studio/src/index.js";
import * as legacy from "./lib/ipe-intake.mjs";
import { sceneHash } from "../../packages/video-studio/src/scene-image.js";

const file = fileURLToPath(new URL("./scene-supply.mts", import.meta.url));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});
function fixture() {
  const scope = { tenantId: "T", workspaceId: "W", projectId: "P", modelId: "happywan", aspectRatio: "9:16" };
  const shotIds = ["S01", "S02", "S03", "S04", "S05"];
  const f = sceneInventoryFixture(tmpdir(), { ...scope, shotIds }, shotIds.slice(0, 2));
  roots.push(f.root);
  const request = { ...scope, shots: shotIds.map(shotId => ({ shotId, spaceId: "river" })) };
  const save = () => {
    const raw = JSON.stringify(request);
    writeFileSync(join(f.root, "request.json"), raw, { mode: 0o600 });
    f.draft.requestSha256 = sceneHash(raw);
    writeFileSync(join(f.root, "inventory.json"), JSON.stringify(f.draft), { mode: 0o600 });
    return { ...f.save(), requestSha256: f.draft.requestSha256 };
  };
  function run(expected: number, ...args: string[]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", file, "--root", f.root, ...args], {
      encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, WL_FFMPEG: process.env.WL_FFMPEG },
    });
    expect(result.status, result.stderr).toBe(expected);
    for (const value of [f.root, "source.png", "rights.json", "data:image", "synthetic-test-only"]) {
      expect(result.stdout + result.stderr).not.toContain(value);
    }
    return expected === 1 ? result.stderr.trim() : JSON.parse(result.stdout);
  }
  return { ...f, request, save, run, target: { spaceId: "river", stateId: "dawn", cameraId: "reverse" } };
}

describe("场景补采、查询和修订", () => {
  it("公共场景档案与旧入口复用相同实现，计划只读且绑定同一组需求和原始选择摘要", () => {
    const f = fixture();
    expect(legacy.listIpeDemands).toBe(listIpeDemands);
    expect(legacy.ingestIpeCandidate).toBe(ingestIpeCandidate);
    expect(legacy.reuseIpeCandidate).toBe(reuseIpeCandidate);
    const input = f.save();
    const name = "inventory-next.json";
    const next = { ...f.draft, revision: 2, shots: [...f.draft.shots] };
    next.shots[2] = { ...f.target, shotId: "S03", need: "required" };
    next.shots[3] = { shotId: "S04", need: "unassigned" };
    writeFileSync(join(f.root, name), JSON.stringify(next));
    const before = readdirSync(f.root);
    const current = f.run(0, "plan");
    expect(current.ipe.ready).toBe(true);
    expect(current.ipe.demands).toEqual([]);
    expect(current.ipe.selectionSha256).toBe(inspectSceneInventory(input).selectionSha256);
    const plan = f.run(2, "plan", "--inventory", name);
    const pinned = inspectIpeInventory({ root: f.root, inventory: name });
    expect(plan.ipe).toEqual({ ...pinned.ipe, entrypoint: "scripts/tools/scene-ipe.mts",
      command: "needs", inventory: name, description: expect.stringContaining("不联网") });
    expect(plan.ipe.selectionSha256).toBe(plan.selectionSha256);
    expect(plan.ipe.inventorySha256).toBe(plan.inventorySha256);
    expect(plan.ipe.requestSha256).toBe(plan.requestSha256);
    expect(plan.ipe.demands[0].shotIds).toEqual(["S03"]);
    expect(plan.ipe.unassigned).toEqual(["S04"]);
    expect(plan.providerSubmissions).toBe(0);
    expect(readdirSync(f.root)).toEqual(before);
  });

  it("按机位列出缺口，只给必需视图安排补采，结果与锁版预检一致", () => {
    const f = fixture();
    f.draft.views[0]!.viewId = "__proto__";
    f.draft.shots[2] = { ...f.target, shotId: "S03", need: "required", safeRect: [12, 20, 50, 100] };
    f.draft.shots[3] = { ...f.target, shotId: "S04", need: "optional", cameraId: "side" };
    const input = f.save();
    const before = readdirSync(f.root);
    const result = f.run(2, "plan");
    expect(result.selectionSha256).toBe(inspectSceneInventory(input).selectionSha256);
    expect(result.groups[0].selected["__proto__"]).toEqual(["S01", "S02"]);
    expect(result.groups[1]).toMatchObject({ action: "obtain-fictional-view", missing: ["S03"],
      generationRequiresSeparateAuthorization: true, requirements: [f.draft.shots[2]] });
    for (const fragment of ["禁止用作实景", "虚构江岸", "机位 reverse", "画幅 9:16", "[12,20,50,100]"]) {
      expect(result.groups[1].fictionalPrompt).toContain(fragment);
    }
    expect(result.groups[2].fictionalPrompt).toBeUndefined();
    expect(result.groups[2]).toMatchObject({ action: "stop", optionalSkipped: ["S04"] });
    expect(result.noReference).toEqual(["S05"]);
    expect(readdirSync(f.root)).toEqual(before);
  });
  it("实景缺口拒绝生成替代。缺少状态或尚未分配的镜号单列", () => {
    const f = fixture();
    f.draft.spaces[0]!.truth = "verified-location";
    f.draft.shots[2] = { ...f.target, shotId: "S03", need: "required", stateId: "night" };
    f.draft.shots[3] = { shotId: "S04", need: "unassigned" };
    f.save();
    const report = f.run(2, "plan");
    expect(report.groups[0]).toMatchObject({ missing: ["S01", "S02"], action: "obtain-verified-photo",
      generationRequiresSeparateAuthorization: false });
    expect(report.groups[0].fictionalPrompt).toBeUndefined();
    expect(report.groups[1].fictionalPrompt).toBeUndefined();
    expect(report.groups[1].action).toBe("define-state");
    expect(report.unassigned).toEqual(["S04"]);
    expect(report.providerSubmissions).toBe(0);
  });
  it("虚构静态空景草稿限定当前机位，保留同机位保护区，不复用受限图像", () => {
    const f = fixture();
    f.draft.views[0]!.protectedAreas = [[125, 50, 60, 90]];
    f.grant.status = "pending";
    f.save();
    const report = f.run(2, "plan");
    expect(report.groups[0].fictionalPrompt).toContain("保护区 [125,50,60,90]");
    expect(report.groups[0].selected).toEqual({});
    expect(report.providerSubmissions).toBe(0);
  });
  it("精确搜索不跨机位。核查包含未选中和已撤销的图", () => {
    const f = fixture();
    f.draft.views.push({ ...f.draft.views[0]!, viewId: "blocked", people: "unknown" });
    f.save();
    const find = ["search", "--space", "river", "--state", "dawn", "--camera"];
    expect(f.run(2, ...find, "reverse").matched).toBe(0);
    expect(f.run(0, ...find, "front").candidates).toHaveLength(1);
    expect(f.run(2, "check").rejected).toEqual([{ viewId: "blocked", code: "SCENE_NOT_CLEAN" }]);
    f.grant.status = "revoked";
    f.save();
    const result = f.run(2, ...find, "front");
    expect(result.candidates).toEqual([]);
    expect(result.rejected[0].code).toBe("SCENE_RIGHTS_DENIED");
  });
  it("相同照片修订机位说明时精确列出两镜，拒绝伪造旧摘要和失效许可", () => {
    const f = fixture();
    const first = lockSceneArchive(f.save());
    f.draft.revision = 2;
    f.draft.views[0]!.revision++;
    f.draft.views[0]!.description = "平视正向远景";
    const second = lockSceneArchive(f.save());
    const args = ["diff", "--revision", "1", "--next-revision", "2", "--next-sha256", second.sha256, "--sha256"];
    const report = f.run(0, ...args, first.sha256);
    expect(report.affected.map((row: { shotId: string }) => row.shotId)).toEqual(["S01", "S02"]);
    expect(report.affected[0].imageChanged).toBe(false);
    expect(report.unchangedCount).toBe(3);
    expect(f.run(1, ...args, second.sha256)).toBe("SCENE_MANIFEST_CHANGED");
    f.grant.status = "revoked";
    f.save();
    expect(f.run(1, ...args, first.sha256)).toBe("SCENE_RIGHTS_DENIED");
  });
  it("拒绝跨空间、过期请求、非法路径和不私密目录", () => {
    const f = fixture();
    f.request.shots[0]!.spaceId = "other";
    f.save();
    expect(f.run(1, "plan")).toBe("SCENE_SPACE_MISMATCH");
    f.request.shots[0]!.spaceId = "river";
    writeFileSync(join(f.root, "request.json"), JSON.stringify(f.request));
    expect(f.run(1, "check")).toBe("SCENE_REQUEST_CHANGED");
    expect(f.run(1, "check", "--inventory", "../inventory.json")).toBe("SCENE_INVENTORY_NAME_INVALID");
    if (process.platform !== "win32") {
      chmodSync(f.root, 0o755);
      expect(f.run(1, "plan")).toBe("SCENE_INBOX_INVALID");
    }
  });
});
