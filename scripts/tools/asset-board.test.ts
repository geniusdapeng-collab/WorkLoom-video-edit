import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AssetWorkshop } from "../../packages/video-studio/src/asset-workshop.js";
import { encodeRaster } from "../../packages/video-studio/src/asset-media-raster.js";
import { startAssetBoard } from "./asset-board.mts";

const scope = { projectId: "board-test", purpose: "edit.reference" };
const product = { kind: "product" as const, assetId: "tea", fields: { skuId: "100g", packId: "box" } };
const draft = { ...product, name: "茶 <样品>", requiredViews: ["front"], truth: "factual" as const };
const audit = { reviewer: "local-test", note: "synthetic test only" };

function sample(offset = 0) {
  const pixels = Buffer.alloc(240 * 240 * 4, 255);
  for (let i = 0; i < pixels.length; i += 4) pixels[i + 1] = (i / 4 + offset) % 240;
  return encodeRaster({ width: 240, height: 240, pixels });
}

describe("本机数字资产中心", () => {
  let root: string, access: string;
  let board: Awaited<ReturnType<typeof startAssetBoard>>;
  let shop: AssetWorkshop;
  const photo = { view: "front", data: sample(), origin: "photo" as const, evidence: "synthetic-test" };
  const upload = { ...photo, data: photo.data.toString("base64") };
  const env = () => ({
    EDIT_ASSET_WORKSHOP_ROOT: root, EDIT_ASSET_TENANT_ID: "T", EDIT_ASSET_WORKSPACE_ID: "W",
    EDIT_ASSET_PROJECT_ID: scope.projectId, EDIT_ASSET_BOARD_KEY: access,
  });
  const headers = () => ({ Origin: board.origin, Authorization: "Bearer " + access, "Content-Type": "application/json" });
  const api = (route: string, input: unknown = {}, override = {}) => fetch(board.origin + "/api/" + route, {
    method: "POST", headers: { ...headers(), ...override }, body: JSON.stringify(input),
  });
  async function create(payload: unknown = { ...draft, views: [upload] }) {
    const result = await api("draft", payload);
    expect(result.status).toBe(200);
    return (await result.json() as { draftId: string }).draftId;
  }
  async function publish(draftId: string) {
    const result = await api("publish", { ...audit, draftId });
    expect(result.status).toBe(200);
    return (await result.json() as { revisionId: string }).revisionId;
  }
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "asset-board-")));
    access = randomBytes(32).toString("base64url");
    board = await startAssetBoard(env());
    shop = new AssetWorkshop({ root, tenantId: "T", workspaceId: "W" });
  });
  afterEach(async () => {
    if (board) {
      board.server.closeAllConnections();
      await new Promise<void>(resolve => board.server.close(() => resolve()));
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("拒绝缺失或错误的启动范围、访问码和端口", async () => {
    await expect(startAssetBoard({})).rejects.toThrow("BOARD_SCOPE");
    await expect(startAssetBoard({ ...env(), EDIT_ASSET_BOARD_KEY: "short" })).rejects.toThrow("BOARD_KEY");
    await expect(startAssetBoard(env(), 65536)).rejects.toThrow("BOARD_PORT");
    await expect(startAssetBoard({ ...env(), EDIT_ASSET_PROJECT_ID: "a/b" })).rejects.toThrow("WORKSHOP_INVALID");
  });

  it("仅从固定回环地址提供三个静态文件，页面不包含工作区、访问码或持久凭据", async () => {
    expect(board.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    for (const path of ["/", "/asset-board.js", "/asset-board.css"]) {
      const response = await fetch(board.origin + path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      for (const raw of [scope.projectId, root, access, "innerHTML", "localStorage", "sessionStorage", "document.cookie"])
        expect(text).not.toContain(raw);
    }
    for (const path of ["/?token=bad", "/api/list", "/workshop.db", "/asset-board.mts"])
      expect((await fetch(board.origin + path)).status).toBe(404);
  });

  it("拒绝跨域、无凭据和错误 Host，禁止请求越权访问目录或代理远端", async () => {
    expect((await api("list", {}, { Origin: "https://example.invalid" })).status).toBe(403);
    expect((await api("list", {}, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await api("list", {}, { Authorization: "" })).status).toBe(401);
    expect((await api("list", {}, { Authorization: "Bearer " + "a".repeat(access.length) })).status).toBe(401);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(board.origin + "/", { headers: { Host: "example.invalid" } }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject).end();
    });
    expect(status).toBe(403);
    for (const bad of [{ root }, { projectId: "other" }, { purpose: "other" }, { tenantId: "T" }, { path: "/file" }])
      expect((await api("list", bad)).status).toBe(400);
    expect((await api("team-search", { url: "https://example.invalid" })).status).toBe(404);
    expect((await api("draft", { ...draft, views: [{ ...upload, file: "../../private" }] })).status).toBe(400);
  });

  it("拒绝非 JSON、空字段、错误图片、超过视图数量或伪造的事实来源", async () => {
    expect((await api("list", {}, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await fetch(board.origin + "/api/list", { method: "POST", headers: headers(), body: "{" })).status).toBe(400);
    expect((await api("list", { "": "" })).status).toBe(400);
    expect((await api("list", [])).status).toBe(400);
    expect((await api("draft", { ...draft, views: Array(25).fill(upload) })).status).toBe(400);
    for (const data of ["", "!", "data:image/png;base64,AA=="])
      expect((await api("draft", { ...draft, views: [{ ...upload, data }] })).status).toBe(400);
    expect(await (await api("draft", { ...draft, views: [{ ...upload, data: "AA==" }] })).json()).toEqual({ code: "BOARD_IMAGE" });
    expect((await api("draft", { ...draft, views: [{ ...upload, origin: "catalog" }] })).status).toBe(400);
    expect((await api("draft", { ...draft, views: [{ ...upload, origin: "generated" }] })).status).toBe(422);
    expect((await api("draft", { ...draft, fields: {}, views: [] })).status).toBe(422);
    expect((await api("draft", { ...draft, views: [], tenantId: "other" })).status).toBe(400);
    expect(await (await api("list")).json()).toEqual({ projectId: scope.projectId, workspaceId: "W", drafts: [], revisions: [] });
  });

  it("角色默认四视图，场景可独立建档；缺图不可发布，补图后旧候选失效", async () => {
    const actor = await create({ ...draft, kind: "character", fields: { lookId: "look" }, views: [] });
    const scene = await create({ ...draft, kind: "scene", fields: { spaceId: "river", stateId: "day" }, views: [] });
    expect(shop.candidate({ draftId: actor }).gaps).toEqual(["front", "threeQuarter", "closeup", "side"]);
    expect(shop.candidate({ draftId: scene }).gaps).toEqual(["front"]);
    expect((await api("publish", { ...audit, draftId: scene })).status).toBe(422);
    expect((await api("supplement", { draftId: scene, views: [] })).status).toBe(400);
    const updates = await Promise.all([1, 2].map(() => api("supplement", { draftId: scene, views: [upload] })));
    expect(updates.map(r => r.status).sort()).toEqual([200, 404]);
    const { draftId } = await updates.find(r => r.ok)!.json() as { draftId: string };
    expect((await api("preview", { draftId: scene, view: "front" })).status).toBe(404);
    const image = await api("preview", { draftId, view: "front" });
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(photo.data);
    expect((await api("publish", { ...audit, draftId, reviewer: "" })).status).toBe(422);
    await publish(draftId);
    expect((await api("publish", { ...audit, draftId })).status).toBe(404);
    expect(shop.candidates(scope).map(row => row.draftId)).toEqual([actor]);
  });

  it("可更换候选的单张图片，旧候选、正式版和特殊来源图不得直接覆盖", async () => {
    const draftId = await create();
    const updated = { ...upload, data: sample(52).toString("base64") };
    expect((await api("replace", { draftId, views: [upload] })).status).toBe(422);
    expect((await api("replace", { draftId, views: [updated, updated] })).status).toBe(400);
    const response = await api("replace", { draftId, views: [updated] });
    expect(response.status).toBe(200);
    const next = await response.json() as { draftId: string };
    expect((await api("replace", { draftId, views: [updated] })).status).toBe(404);
    expect((await api("publish", { draftId, ...audit })).status).toBe(404);
    const revisionId = await publish(next.draftId);
    const image = await api("preview", { revisionId, view: "front" });
    expect(Buffer.from(await image.arrayBuffer()).toString("base64")).toEqual(updated.data);
    expect((await api("replace", { ...next, views: [upload] })).status).toBe(404);
    const special = shop.draft({ ...draft, ...scope, previousRevisionId: revisionId, truth: "creative",
      views: [{ ...photo, origin: "derived", parentSha256: "a".repeat(64), recipe: "synthetic test" }] });
    expect((await api("replace", { draftId: special.draftId, views: [updated] })).status).toBe(403);
  });

  it("同号不同包装可并存，显式改版不覆盖其他包装，旧图与停用图不可预览", async () => {
    const first = await publish(await create());
    const other = await publish(await create({ ...draft, fields: { ...product.fields, packId: "bag" }, views: [upload] }));
    expect((await api("draft", { ...draft, views: [] })).status).toBe(412);
    expect((await api("draft", { ...draft, previousRevisionId: other, views: [] })).status).toBe(412);
    const next = await publish(await create({ ...draft, name: "改版", previousRevisionId: first, views: [upload] }));
    expect((await api("preview", { revisionId: first, view: "front" })).status).toBe(404);
    expect((await api("preview", { revisionId: next, view: "front" })).status).toBe(200);
    shop.suspend({ revisionId: next, view: "front", reviewer: audit.reviewer, reason: "test" });
    expect((await api("preview", { revisionId: next, view: "front" })).status).toBe(403);
    expect(await (await api("similar", { kind: "product", data: upload.data })).json()).toMatchObject([
      { revisionId: other, view: "front", exact: true },
    ]);
  });

  it("跨项目、其他用途与共享草稿不进入本项目；共享正式版引用只返回当前项目镜头", async () => {
    const local = { ...draft, views: [photo], ...scope };
    for (const variant of [{ ...local, projectId: "other" }, { ...local, purpose: "external" }]) {
      const { draftId } = shop.draft(variant);
      expect((await api("publish", { ...audit, draftId })).status).toBe(404);
      expect((await api("preview", { draftId, view: "front" })).status).toBe(404);
      const { revisionId } = shop.publish({ draftId, ...audit });
      expect((await api("impacts", { revisionId })).status).toBe(404);
      expect((await api("preview", { revisionId, view: "front" })).status).toBe(404);
    }
    const { draftId } = shop.draft({ ...local, projectId: undefined });
    expect((await api("supplement", { draftId, views: [upload] })).status).toBe(404);
    expect(await (await api("list")).json()).toMatchObject({ drafts: [], revisions: [] });
    const { revisionId } = shop.publish({ ...audit, draftId });
    for (const projectId of [scope.projectId, "other"]) {
      const request = { ...scope, projectId, shots: [{ shotId: projectId, items: [{ ...product, revisionId, views: ["front"] }] }] };
      shop.bind({ ...request, round: 1, planHash: shop.plan(request).planHash });
    }
    expect(await (await api("impacts", { revisionId })).json()).toEqual([{ shotId: scope.projectId, round: 1, view: "front" }]);
    expect((await api("draft", { ...draft, previousRevisionId: revisionId, views: [] })).status).toBe(412);
  });

  it("带有效期或事实声明的版本必须走保留对应证据的工作流", async () => {
    const { draftId } = shop.draft({ ...draft, ...scope, views: [photo], expiresAt: new Date(Date.now() + 60000).toISOString() });
    const previousRevisionId = await publish(draftId);
    expect((await api("draft", { ...draft, previousRevisionId, views: [] })).status).toBe(403);
  });
});
