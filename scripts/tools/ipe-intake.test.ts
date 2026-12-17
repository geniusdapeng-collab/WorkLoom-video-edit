import { execFile, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sceneInventoryFixture } from "../../packages/video-studio/src/scene-archive.fixture.js";
import { inspectSceneInventory, lockSceneArchive, resolveScenePlan, type SceneInventory } from "../../packages/video-studio/src/scene-archive.js";
import { sceneDimensions, sceneHash } from "../../packages/video-studio/src/scene-image.js";
import { ingestIpeCandidate, listIpeDemands, reuseIpeCandidate, type IpeIntakeInput } from "./lib/ipe-intake.mjs";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const scope = { tenantId: "T", workspaceId: "W", projectId: "P", modelId: "happywan", aspectRatio: "9:16" } as const;
  const shotIds = ["S01", "S02", "S03", "S04", "S05"];
  const f = sceneInventoryFixture(tmpdir(), { ...scope, shotIds }, shotIds.slice(0, 3));
  roots.push(f.root);
  const { root, draft } = f;
  const request = { ...scope, shots: shotIds.map(shotId => ({ shotId, spaceId: "river" })) };
  const file = (name: string) => join(root, name);
  const read = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
  const target = { spaceId: "river", stateId: "dawn", cameraId: "reverse" };
  for (const i of [1, 2]) draft.shots[i] = { ...target, shotId: shotIds[i]!, need: "required" };
  draft.shots[3] = { ...target, shotId: "S04", need: "optional" };
  function save() {
    const data = JSON.stringify(request);
    draft.requestSha256 = sceneHash(data);
    writeFileSync(file("request.json"), data);
    writeFileSync(file("inventory.json"), JSON.stringify(draft));
    f.save();
  }
  const source = readFileSync(file("source.png"));
  function candidate(inventory?: string, number = 0): IpeIntakeInput {
    const demand = listIpeDemands({ root, inventory }).demands[number]!;
    return {
      root, inventory, demandId: demand.id, source, origin: "illustration", rights: f.grant,
      evidenceId: "synthetic-test", evidence: { source: "test", author: "本机合成测试图" },
      review: { demandId: demand.id, sourceSha256: sceneHash(source),
        description: "江岸反向远景", people: "none", watermark: "none", locationVerified: false },
    };
  }
  const input = (inventory: string) => ({
    ...scope, shotIds, inventory: { path: file(inventory), sha256: sceneHash(readFileSync(file(inventory))) },
    requestSha256: draft.requestSha256,
  });
  save();
  return { ...f, file, read, request, save, candidate, target, input };
}

describe("IPE 场景档案入库", () => {
  it("逐组指出必需缺口和未分配镜，真实或未知地点不提供生成提示，已有命中不重复申请", () => {
    const f = fixture();
    f.draft.shots[0] = { shotId: "S01", need: "unassigned" };
    f.draft.shots[2] = { ...f.target, shotId: "S03", stateId: "night", need: "required" };
    f.save();
    const report = listIpeDemands(f);
    expect(report.actions).toEqual([{ action: "assign-space-state-camera-and-truth", shotId: "S01", spaceId: "river" }]);
    expect(report.demands.map(d => d.shotIds)).toEqual([["S02"], ["S03"]]);
    expect(report.demands[0]!.prompt).toContain("禁止用作实景");
    expect(report.demands[1]!.truth).toBe("unknown");
    expect(report.demands[1]!.prompt).toBeUndefined();
    expect(() => ingestIpeCandidate(f.candidate(undefined, 1))).toThrow("SCENE_STATE_MISSING");
    f.draft.spaces[0]!.truth = "verified-location";
    f.save();
    expect(listIpeDemands(f).demands[0]!.prompt).toBeUndefined();
    expect(() => ingestIpeCandidate(f.candidate())).toThrow("SCENE_LOCATION_UNVERIFIED");
    const photo = f.candidate();
    photo.origin = "photo";
    photo.review.locationVerified = true;
    photo.evidence.kind = "generated";
    expect(() => ingestIpeCandidate(photo)).toThrow("IPE_ORIGIN_MISMATCH");
  });

  it("新草稿保留旧选图、可选空缺和无需图，归并两镜并真实裁切、锁版、重读", () => {
    const f = fixture();
    const before = readFileSync(f.file("inventory.json"));
    const prior = inspectSceneInventory(f.input("inventory.json"));
    const receipt = ingestIpeCandidate(f.candidate());
    expect(receipt).toMatchObject({ inventory: "inventory-ipe-v2.json", revision: 2, ready: true,
      shotIds: ["S02", "S03"], crop: [100, 0, 306, 544] });
    const result: SceneInventory = f.read(receipt.inventory);
    expect(result.shots[0]).toEqual(f.draft.shots[0]);
    expect(result.shots.slice(3)).toEqual(f.draft.shots.slice(3));
    expect(readFileSync(f.file("inventory.json"))).toEqual(before);
    expect(existsSync(f.file("approved.json"))).toBe(false);
    expect(listIpeDemands({ root: f.root, inventory: receipt.inventory }).demands).toEqual([]);
    const view = result.views[1]!;
    expect(view.ipeEvidenceSha256).toBe(receipt.evidenceSha256);
    const proof = "ipe-evidence-" + receipt.evidenceSha256 + ".json";
    expect(f.read(proof).evidence.author).toBe("本机合成测试图");
    expect(f.read(view.rightsRef)).toEqual({ ...f.grant, permissions: [...f.grant.permissions].sort() });
    expect(readFileSync(f.file(view.sourceRef))).toEqual(readFileSync(f.file("source.png")));
    if (process.platform !== "win32") for (const name of [receipt.inventory, proof, view.sourceRef, view.rightsRef]) {
      expect(statSync(f.file(name)).mode & 0o777).toBe(0o600);
    }
    const input = f.input(receipt.inventory);
    expect(inspectSceneInventory(input).shots[0]).toEqual(prior.shots[0]);
    const manifest = lockSceneArchive(input, receipt.selectionSha256);
    const plan = resolveScenePlan({ ...input, manifest });
    const [, a, b, c, d] = plan.shots;
    expect(a!.scene!.viewId).toBe(receipt.viewId);
    expect(a!.scene!.bindingSha256).not.toBe(b!.scene!.bindingSha256);
    expect(c!.scene).toBeUndefined();
    expect(d!.scene).toBeUndefined();
    expect(sceneDimensions(readFileSync(f.file(a!.scene!.sourceRef)))).toEqual({ width: 306, height: 544, codec: "mjpeg" });
    writeFileSync(f.file(proof), "{}");
    expect(() => resolveScenePlan({ ...input, manifest })).toThrow("SCENE_IPE_EVIDENCE_CHANGED");
  });

  it("保留受保护区域，按多个镜头的不同留白求交集，拒绝无法核验的显式裁切", () => {
    const f = fixture();
    Object.assign(f.draft.shots[1]!, { safeRect: [30, 5, 20, 10] });
    Object.assign(f.draft.shots[2]!, { safeRect: [15, 50, 20, 10] });
    f.save();
    const input = f.candidate();
    expect(() => ingestIpeCandidate(input)).toThrow("SCENE_SAFE_AREA_MISSING");
    input.review.protectedAreas = [[470, 320, 25, 40]];
    input.review.clearAreas = [[220, 5, 20, 10], [205, 50, 21, 10]];
    input.review.crop = [100, 0, 306, 544];
    expect(() => ingestIpeCandidate(input)).toThrow("SCENE_LANDMARK_CUT");
    delete input.review.crop;
    expect(ingestIpeCandidate(input).crop).toEqual([190, 0, 306, 544]);
  });

  it("实景照片必须已有地点确认，支持按授权裁切。已登记的生成图不能改称实拍", () => {
    const f = fixture();
    f.draft.spaces[0]!.truth = "verified-location";
    const previous = f.draft.views[0]!;
    previous.origin = "generated";
    f.save();
    const generated = f.candidate();
    generated.origin = "photo";
    generated.review.locationVerified = true;
    expect(() => ingestIpeCandidate(generated)).toThrow("IPE_ORIGIN_MISMATCH");
    previous.origin = "photo";
    previous.locationVerified = true;
    f.save();
    const photo = f.candidate();
    photo.origin = "photo";
    photo.evidence = { source: "synthetic-test", locationRecord: "fixture-manual-check" };
    expect(() => ingestIpeCandidate(photo)).toThrow("SCENE_LOCATION_UNVERIFIED");
    photo.review.locationVerified = true;
    photo.review.crop = [130, 0, 306, 544];
    expect(ingestIpeCandidate(photo)).toMatchObject({ ready: true, crop: photo.review.crop });
  });

  it("原图右侧的留白要求可缩小实际裁切范围，不放大补像素", () => {
    const f = fixture();
    Object.assign(f.draft.shots[1]!, { safeRect: [20, 20, 48, 32] });
    f.save();
    const input = f.candidate();
    input.review.clearAreas = [[249, 20, 48, 32]];
    expect(ingestIpeCandidate(input).crop).toEqual([229, 0, 270, 480]);
  });

  it("支持互不相关的并行缺口，指派子集后可显式复用，不能复用失效授权", () => {
    const f = fixture();
    f.draft.shots[4] = { ...f.target, cameraId: "east", shotId: "S05", need: "required" };
    f.save();
    const west = f.candidate(), east = f.candidate(undefined, 1);
    const first = ingestIpeCandidate({ ...west, shotIds: ["S02"] });
    expect(first.ready).toBe(false);
    const second = ingestIpeCandidate({ ...east, inventory: first.inventory });
    const base = { root: f.root, inventory: second.inventory };
    const demand = listIpeDemands(base).demands[0]!;
    expect(demand.shotIds).toEqual(["S03"]);
    expect(demand.reusableViewIds).toEqual([first.viewId]);
    expect(() => ingestIpeCandidate({ ...west, inventory: second.inventory })).toThrow("IPE_DEMAND_CHANGED");
    const total = reuseIpeCandidate({ ...base, demandId: demand.id });
    expect(total.ready).toBe(true);
    expect(f.read(total.inventory).views).toHaveLength(3);
    const view = f.read(first.inventory).views[1];
    writeFileSync(f.file(view.rightsRef), JSON.stringify({ ...f.grant, status: "revoked" }));
    const revoked = listIpeDemands(base);
    expect(revoked.demands.every(row => !row.reusableViewIds.length)).toBe(true);
    expect(revoked.demands[0]!.reuseRejected).toEqual([{ viewId: first.viewId, code: "SCENE_RIGHTS_DENIED" }]);
    expect(() => reuseIpeCandidate({ ...base, demandId: demand.id })).toThrow();
  });

  it("生成的 JPEG 只进入虚构场景，换来源或删除回执不能重新预检通过", () => {
    const f = fixture();
    const input = f.candidate();
    const jpg = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", ["-v", "error", "-nostdin", "-i", "pipe:0",
      "-threads", "1", "-frames:v", "1", "-f", "mjpeg", "pipe:1"], { input: input.source, env: { PATH: process.env.PATH } });
    expect(jpg.status).toBe(0);
    input.source = jpg.stdout;
    input.review.sourceSha256 = sceneHash(input.source);
    input.rights = { ...f.grant, sourceSha256: input.review.sourceSha256 };
    input.origin = "generated";
    input.evidence = { source: "generated", requestId: "synthetic" };
    const multi = Buffer.concat([input.source, input.source]);
    const hash = sceneHash(multi);
    expect(() => ingestIpeCandidate({ ...input, source: multi, rights: { ...input.rights, sourceSha256: hash },
      review: { ...input.review, sourceSha256: hash } })).toThrow("IPE_STILL_REQUIRED");
    const result = ingestIpeCandidate(input);
    const draft = f.read(result.inventory);
    const view = draft.views[1];
    expect(view.sourceRef).toMatch(/\.jpg$/);
    view.origin = "photo";
    writeFileSync(f.file(result.inventory), JSON.stringify(draft));
    expect(inspectSceneInventory(f.input(result.inventory)).shots[1]!.code).toBe("SCENE_IPE_EVIDENCE_CHANGED");
    delete view.ipeEvidenceSha256;
    writeFileSync(f.file(result.inventory), JSON.stringify(draft));
    expect(inspectSceneInventory(f.input(result.inventory)).shots[1]!.code).toBe("SCENE_IPE_EVIDENCE_INVALID");
  });

  it.each(["review", "location", "people", "pending", "expired", "workspace", "source", "empty", "shot", "rect",
    "secret", "scope", "stale", "request", "size", "bad-image", "unrelated-order"] as const)(
    "%s 校验不通过时不生成库存、授权或原件", reason => {
      const f = fixture(), input = f.candidate();
      const before = readdirSync(f.root);
      if (reason === "review") input.review.demandId = "0".repeat(64);
      if (reason === "location") input.review.locationVerified = true;
      if (reason === "people") Object.assign(input.review, { people: "unknown" });
      if (reason === "pending") input.rights.status = "pending";
      if (reason === "expired") input.rights.expiresAt = new Date(0).toISOString();
      if (reason === "workspace") input.rights.scope.workspaceId = "other";
      if (reason === "source") input.source = Buffer.from("changed");
      if (reason === "empty") input.shotIds = [];
      if (reason === "shot") input.shotIds = ["S04"];
      if (reason === "rect") input.review.crop = [-1, 0, 300, 400];
      if (reason === "secret") input.evidence = { nested: { imageUrl: "https://example.invalid/a?token=placeholder" } };
      if (reason === "scope") { f.request.shots[1]!.spaceId = "other"; f.save(); }
      if (reason === "stale") { f.draft.spaces[0]!.description = "全新描述"; f.save(); }
      if (reason === "request") writeFileSync(f.file("request.json"), JSON.stringify(f.request) + "\n");
      if (reason === "size") input.source = Buffer.alloc(25 * 1024 * 1024 + 1);
      if (reason === "bad-image") {
        input.source = Buffer.from("no");
        input.rights = { ...input.rights, sourceSha256: sceneHash(input.source) };
        input.review.sourceSha256 = input.rights.sourceSha256;
      }
      if (reason === "unrelated-order") { f.request.shots.reverse(); f.save(); }
      expect(() => ingestIpeCandidate(input)).toThrow();
      expect(readdirSync(f.root)).toEqual(before);
    });

  it("拒绝重复 PNG 和未经审校的 IPE 原始输出，不能用旧图的许可直接绕过候选审核", () => {
    const f = fixture(), input = f.candidate();
    const multi = Buffer.concat([input.source, input.source]);
    const hash = sceneHash(multi);
    expect(() => ingestIpeCandidate({ ...input, source: multi, rights: { ...input.rights, sourceSha256: hash },
      review: { ...input.review, sourceSha256: hash } })).toThrow("IPE_STILL_REQUIRED");
    for (const type of ["candidate", "return", "source"]) {
      const view = f.draft.views[0]!;
      view.sourceRef = "ipe-" + type + "-" + view.sourceSha256 + ".png";
      writeFileSync(f.file(view.sourceRef), input.source);
      f.save();
      expect(inspectSceneInventory(f.input("inventory.json")).shots[0]!.code).toBe("SCENE_IPE_EVIDENCE_INVALID");
    }
  });

  it("撤销后改变字段、期限和权限顺序不能复活同一许可记录", () => {
    const f = fixture();
    const first = ingestIpeCandidate({ ...f.candidate(), shotIds: ["S02"] });
    const { rightsRef } = f.read(first.inventory).views[1];
    writeFileSync(f.file(rightsRef), JSON.stringify({ ...f.grant, status: "revoked" }));
    const input = f.candidate(first.inventory);
    input.rights = { ...Object.fromEntries(Object.entries(input.rights).reverse()), ...input.rights,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), permissions: [...f.grant.permissions].reverse() };
    expect(() => ingestIpeCandidate(input)).toThrow("SCENE_RIGHTS_DENIED");
    expect(f.read(rightsRef).status).toBe("revoked");
    expect(existsSync(f.file("inventory-ipe-v3.json"))).toBe(false);
  });

  it("两个独立进程竞争同一修订时只发布一份完整库存，保留初始文件", async () => {
    const f = fixture();
    const before = readFileSync(f.file("inventory.json"));
    const { source, ...candidate } = f.candidate();
    const cli = [
      'import { ingestIpeCandidate } from ' + JSON.stringify(new URL("./lib/ipe-intake.mts", import.meta.url).href),
      'import { readFileSync } from "node:fs"',
      'const input = JSON.parse(process.argv[1])',
      'input.source = readFileSync(input.root + "/source.png")',
      'try { console.log(JSON.stringify(ingestIpeCandidate(input))) }',
      'catch (error) { console.log(JSON.stringify({code:error.code})) }',
    ].join("\n");
    const outcomes = await Promise.all([1, 2].map(async n => {
      const data = JSON.stringify({ ...candidate, evidenceId: "proof-" + n });
      const { stdout } = await promisify(execFile)(process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", cli, data],
        { timeout: 20_000, env: { PATH: process.env.PATH, WL_FFMPEG: process.env.WL_FFMPEG } });
      return JSON.parse(stdout);
    }));
    const successful = outcomes.filter(row => row.ready);
    expect(successful).toHaveLength(1);
    expect(outcomes.some(row => row.code === "IPE_INVENTORY_CONFLICT")).toBe(true);
    expect(inspectSceneInventory(f.input(successful[0].inventory)).selectionSha256).toBe(successful[0].selectionSha256);
    expect(readFileSync(f.file("inventory.json"))).toEqual(before);
    expect(sceneHash(source)).toBe(successful[0].sourceSha256);
    expect(readdirSync(f.root).filter(name => name.startsWith("ipe-stage-"))).toEqual([]);
  }, 30_000);

  it("拒绝目录越权，不覆盖旧草稿，已有交接时禁止继续入库", () => {
    const f = fixture();
    const input = f.candidate();
    expect(() => listIpeDemands({ root: f.root, inventory: "../inventory.json" })).toThrow("SCENE_INVENTORY_NAME_INVALID");
    if (process.platform !== "win32") {
      chmodSync(f.root, 0o755);
      expect(() => listIpeDemands(f)).toThrow("SCENE_INBOX_INVALID");
      chmodSync(f.root, 0o700);
    }
    symlinkSync(f.file("inventory.json"), f.file("inventory-symlink.json"));
    expect(() => listIpeDemands({ root: f.root, inventory: "inventory-symlink.json" })).toThrow("SCENE_PATH_INVALID");
    const first = ingestIpeCandidate(input);
    const previous = readFileSync(f.file(first.inventory));
    expect(() => ingestIpeCandidate(input)).toThrow("IPE_INVENTORY_CONFLICT");
    expect(readFileSync(f.file(first.inventory))).toEqual(previous);
    writeFileSync(f.file("approved.json"), "{}");
    expect(() => ingestIpeCandidate(input)).toThrow("IPE_ALREADY_APPROVED");
    expect(readdirSync(f.root).some(name => name.startsWith("ipe-stage-"))).toBe(false);
  });
});
