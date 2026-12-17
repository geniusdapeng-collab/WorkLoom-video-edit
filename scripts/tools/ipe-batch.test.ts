/** Real private inbox, admission, decoding and imagegen instructions. Public transport
 * is stubbed and the paid adapter is guarded even if routing regresses. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sceneInventoryFixture } from "../../packages/video-studio/src/scene-archive.fixture.js";
import { SceneArchiveError, sceneHash } from "../../packages/video-studio/src/scene-image.js";
import { batchStatus, runBatch } from "./lib/ipe-batch.mjs";
import { generateFor, generationLedger } from "./lib/ipe-generate.mjs";
import { ingestIpeCandidate, listIpeDemands } from "./lib/ipe-intake.mjs";
import type { IpeCandidate } from "./lib/ipe-search.mjs";
import { openCandidate, sha } from "./lib/ipe-store.mjs";

const net = vi.hoisted(() => ({ search: vi.fn(), download: vi.fn(), quote: vi.fn(), paid: vi.fn() }));
vi.mock("./lib/ipe-search.mjs", async original => ({
  ...await original<typeof import("./lib/ipe-search.mjs")>(),
  searchImages: net.search, downloadCandidate: net.download,
}));
vi.mock("./lib/ipe-aliyun.mjs", async original => ({
  ...await original<typeof import("./lib/ipe-aliyun.mjs")>(),
  aliyunQuote: net.quote, generateAliyun: net.paid,
}));
const roots: string[] = [];
const empty = { candidates: [], reports: [{ source: "commons", count: 0, status: "empty" }] };
const batchFile = "ipe-batch.json";
const resultFile = "ipe-batch-result.json";
const claim = "ipe-batch-claim.json";
const start = "ipe-service-start.json";
const stop = "ipe-service-failed.json";
const zero = "0".repeat(64);
beforeEach(() => {
  vi.resetAllMocks();
  net.search.mockResolvedValue(empty);
  net.download.mockRejectedValue(new Error("unexpected fixture download"));
  net.paid.mockRejectedValue(new Error("paid provider forbidden"));
});
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
  expect(net.quote).not.toHaveBeenCalled();
  expect(net.paid).not.toHaveBeenCalled();
});

function fixture(count = 2, firstReal = false) {
  const scope = { tenantId: "T", workspaceId: "W", projectId: "P", modelId: "happywan", aspectRatio: "9:16" };
  const shotIds = Array.from({ length: count }, (_, i) => "S" + (i + 1));
  const { root, draft, grant } = sceneInventoryFixture(tmpdir(), { ...scope, shotIds }, shotIds);
  roots.push(root);
  const file = (name: string) => join(root, name);
  const write = (name: string, value: unknown) => {
    const data = JSON.stringify(value);
    writeFileSync(file(name), data, { mode: 0o600 });
    return sceneHash(data);
  };
  const read = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
  const exists = (name: string) => existsSync(file(name));
  const requestSha256 = write("request.json", { ...scope,
    shots: shotIds.map(shotId => ({ shotId, spaceId: "river", scene: "私有剧本" })) });
  draft.requestSha256 = requestSha256;
  draft.views = [];
  draft.spaces = shotIds.map((stateId, i) => ({ spaceId: "river", stateId, revision: 1,
    description: "江畔清晨" + i, truth: firstReal && !i ? "verified-location" : "fictional" }));
  draft.shots = shotIds.map(shotId => ({ need: "required", shotId, spaceId: "river", stateId: shotId, cameraId: "front" }));
  write("inventory.json", draft);
  const plan = listIpeDemands({ root });
  const id = (index: number) => plan.demands[index]!.id;
  const batch = (items: unknown[], extra = {}) => write(batchFile, {
    schemaVersion: "workloom.scene-ipe-batch/v1", requestSha256, inventorySha256: plan.inventorySha256, items, ...extra,
  });
  const generate = (i: number) => ({ demandId: id(i), mode: "generate" });
  const item = (i: number) => read("ipe-item-" + id(i) + ".json");
  const image = readFileSync(file("source.png"));
  const ref = (i: number, expiresAt: string) => {
    const name = "ipe-ref-base-" + i + ".json";
    write(name, { requestSha256, demandId: id(i), provider: "imagegen", file: "source.png",
      sha256: sceneHash(image), permission: "derive-and-send", evidenceId: "test-only", expiresAt });
    return name;
  };
  return { root, draft, grant, file, write, read, exists, requestSha256, plan, id, batch, generate, item, image, ref };
}

describe("IPE 批量指令和逐项结果", () => {
  it("同一批内保留实景命中、只搜无果和两种虚构生成指令，重复读取不触发网络", async () => {
    const f = fixture(4, true);
    const imageUrl = "https://example.invalid/scene.png";
    const hit: IpeCandidate = { id: sceneHash(imageUrl), imageUrl, pageUrl: "https://example.invalid/scene",
      title: "江岸拱桥", author: "合成测试", source: "commons", license: "test-only", licenseUrl: null,
      width: null, height: null, rightsStatus: "unverified", score: 99 };
    net.search.mockResolvedValueOnce({ candidates: [hit], reports: [{ count: 1, source: "commons", status: "ok" }] });
    net.download.mockResolvedValueOnce(f.image);
    const proxy = "http://127.0.0.1:7890";
    const references = [f.ref(3, new Date(Date.now() + 60_000).toISOString())];
    const instruction = "保留木桥，改成落日";
    const batchSha256 = f.batch([
      { demandId: f.id(0), query: "桥", sources: ["commons"], limit: 1 },
      { demandId: f.id(1), query: "山", mode: "search-only" },
      { demandId: f.id(2), query: "塔", mode: "auto" },
      { ...f.generate(3), references, instruction },
    ], { proxy });
    const result = await runBatch(f.root);
    expect(result).toMatchObject({ batchSha256, requestSha256: f.requestSha256, inventory: "inventory.json" });
    expect(result.results.map(row => row.status)).toEqual(["review-required", "no-results", "invoke-imagegen", "invoke-imagegen"]);
    result.results.forEach((row, i) => {
      expect(row.demandId).toBe(f.id(i));
      expect(row.sha256).toBe(sha(f.item(i)));
    });
    const candidate = f.item(0).candidates[0];
    expect(openCandidate({ root: f.root, demandId: f.id(0) }, candidate.id).source.equals(f.image)).toBe(true);
    expect(f.item(2)).toMatchObject({ invoke: true, mode: "text-to-image", skill: "imagegen", tool: "image_gen", references: [] });
    const edit = f.item(3);
    expect(edit).toMatchObject({ invoke: true, mode: "image-to-image", skill: "imagegen", tool: "image_gen",
      references: [{ file: "source.png", sha256: sceneHash(f.image) }], prompt: expect.stringContaining(instruction) });
    expect(sha(f.read("ipe-imagegen-" + edit.jobId + ".json"))).toBe(edit.jobId);
    expect(edit.output).toBe("ipe-return-" + edit.jobId + ".png");
    expect(await generateFor({ root: f.root, demandId: f.id(3), references, instruction }))
      .toEqual({ status: "awaiting-original-output", invoke: false, jobId: edit.jobId });
    expect(batchStatus(f.root)).toEqual(result);
    expect(await runBatch(f.root)).toEqual(result);
    expect(net.search.mock.calls.map(call => call[0])).toEqual(["桥", "山", "塔"]);
    expect(net.search).toHaveBeenNthCalledWith(1, "桥", { limit: 4, proxy, sources: ["commons"] });
    expect(net.download).toHaveBeenCalledTimes(1);
    expect(generationLedger(f.root).totalFen).toBe(0);
    expect(f.read("inventory.json")).toEqual(f.draft);
    expect(f.exists("approved.json")).toBe(false);
  }, 20_000);

  it("过期底图、检索中断和非公开错误逐项隔离，后续指令仍可执行", async () => {
    const f = fixture(4);
    net.search.mockRejectedValueOnce(new SceneArchiveError("IPE_SEARCH_ABORTED"))
      .mockRejectedValueOnce(new Error("private " + f.root));
    f.batch([{ ...f.generate(0), references: [f.ref(0, "2000-01-01T00:00:00Z")] },
      { demandId: f.id(1), query: "雨" }, { demandId: f.id(2), query: "雪" }, f.generate(3)]);
    const result = await runBatch(f.root);
    expect(result.results.map(row => row.status)).toEqual(["failed", "failed", "failed", "invoke-imagegen"]);
    expect(f.item(0)).toEqual({ status: "failed", code: "IPE_REFERENCE_DENIED" });
    expect(f.item(1)).toEqual({ status: "failed", code: "IPE_SEARCH_ABORTED" });
    expect(f.item(2)).toEqual({ status: "failed", code: "IPE_IO_OR_ARGUMENT_INVALID" });
    expect(readdirSync(f.root).filter(name => name.startsWith("ipe-imagegen-"))).toHaveLength(1);
    expect(batchStatus(f.root)).toEqual(result);
  });

  it("复用同项目已核视图后自动切换草稿，后续虚构组使用新库存", async () => {
    const f = fixture(3);
    f.draft.shots[1] = { ...f.draft.shots[0]!, shotId: "S2" };
    f.write("inventory.json", f.draft);
    const demandId = listIpeDemands({ root: f.root }).demands[0]!.id;
    const previous = ingestIpeCandidate({ root: f.root, demandId, source: f.image, shotIds: ["S1"], origin: "illustration",
      evidenceId: "fixture-source", evidence: { source: "fixture" }, rights: f.grant,
      review: { demandId, description: "江畔清晨", sourceSha256: sceneHash(f.image), locationVerified: false,
        people: "none", watermark: "none" } });
    const { inventory, inventorySha256 } = previous;
    const next = listIpeDemands({ root: f.root, inventory });
    const items = next.demands.map(({ id }, i) => i ? { demandId: id, mode: "generate" } : { demandId: id });
    f.batch(items, { inventory, inventorySha256 });
    const result = await runBatch(f.root);
    expect(result.results.map(row => row.status)).toEqual(["reused", "invoke-imagegen"]);
    expect(result.inventory).toBe("inventory-ipe-v3.json");
    expect(f.read(result.results[0]!.file)).toMatchObject({ shotIds: ["S2"], viewId: previous.viewId, inventory: result.inventory });
    expect(listIpeDemands({ root: f.root, inventory: result.inventory }).demands.map(d => d.shotIds)).toEqual([["S3"]]);
    expect(batchStatus(f.root)).toEqual(result);
    expect(net.search).not.toHaveBeenCalled();
    f.write(result.inventory, { ...f.read(result.inventory), revision: 4 });
    expect(() => batchStatus(f.root)).toThrow("IPE_BATCH_CHANGED");
  }, 15_000);
});

describe("整批校验和失败保护", () => {
  it("数量上限可执行，空批或超额批在任何一项开始前拒绝", async () => {
    const f = fixture(21);
    const items = f.plan.demands.map((_, i) => f.generate(i));
    for (const rows of [[], items]) {
      f.batch(rows);
      await expect(runBatch(f.root)).rejects.toThrow("IPE_BATCH_INVALID");
      expect(f.exists(claim)).toBe(false);
    }
    f.batch(items.slice(0, 20));
    const summary = await runBatch(f.root);
    expect(summary.results).toHaveLength(20);
    expect(summary.results.every(row => row.status === "invoke-imagegen")).toBe(true);
    expect(batchStatus(f.root)).toEqual(summary);
    expect(net.search).not.toHaveBeenCalled();
  });

  it("拒绝顶层收费或跨域参数、过期摘要和重复需求，没有局部发单", async () => {
    const f = fixture();
    for (const extra of [{ provider: "aliyun" }, { confirm: zero }, { model: "qwen-image" },
      { proxy: "http://example.invalid" }, { proxy: "http://127.0.0.1:65536" }, { schemaVersion: "old" }]) {
      f.batch([f.generate(0)], extra);
      await expect(runBatch(f.root)).rejects.toThrow("IPE_BATCH_INVALID");
    }
    for (const extra of [{ requestSha256: zero }, { inventorySha256: zero }]) {
      f.batch([f.generate(0)], extra);
      await expect(runBatch(f.root)).rejects.toThrow("IPE_BATCH_CHANGED");
    }
    const item = { demandId: f.id(0), query: "江" };
    for (const bad of [item, null, ...[{ provider: "aliyun" }, { confirm: zero }, { model: "qwen-image" },
      { limit: 0 }, { limit: 11 }, { limit: 1.5 }, { mode: "unsupported" }, { sources: [] }, { sources: ["other"] },
      { references: ["../ipe-ref-base.json"] }, { references: Array(11).fill("ipe-ref-base.json") }]
      .map(extra => ({ ...f.generate(1), ...extra }))]) {
      f.batch([item, bad]);
      await expect(runBatch(f.root)).rejects.toThrow("IPE_BATCH_ITEM_INVALID");
    }
    f.batch([item, { demandId: zero, mode: "generate" }]);
    await expect(runBatch(f.root)).rejects.toThrow("IPE_DEMAND_CHANGED");
    expect(f.exists(claim)).toBe(false);
    expect(net.search).not.toHaveBeenCalled();
    expect(generationLedger(f.root).totalFen).toBe(0);
  });

  it("禁止实景生成、只搜时附生成指令、缺词或疑似私密外发信息", async () => {
    const f = fixture(2, true);
    for (const item of [f.generate(0), { demandId: f.id(0), query: "实景", references: [] },
      { demandId: f.id(1), query: "山", mode: "search-only", instruction: "雪山" }]) {
      f.batch([item]);
      await expect(runBatch(f.root)).rejects.toThrow("IPE_REAL_REQUIRES_PHOTO");
    }
    f.batch([{ demandId: f.id(0) }]);
    await expect(runBatch(f.root)).rejects.toThrow("IPE_PUBLIC_QUERY_REQUIRED");
    for (const item of [{ demandId: f.id(0), query: "a@b" }, { ...f.generate(1), instruction: "https://example.invalid" }]) {
      f.batch([item]);
      await expect(runBatch(f.root)).rejects.toThrow("IPE_PRIVATE_OR_INVALID_TEXT");
    }
    expect(f.exists(claim)).toBe(false);
    expect(net.search).not.toHaveBeenCalled();
  });

  it("同批并发只有一次认领，完成后使用原回执", async () => {
    const f = fixture();
    f.batch([{ demandId: f.id(0), query: "江", mode: "search-only" }]);
    const [a, b] = await Promise.allSettled([runBatch(f.root), runBatch(f.root)]);
    expect(a.status).toBe("fulfilled");
    expect(b).toMatchObject({ status: "rejected", reason: { code: "IPE_CONFLICT" } });
    expect(await runBatch(f.root)).toEqual(batchStatus(f.root));
    expect(net.search).toHaveBeenCalledTimes(1);
  });

  it.each(["inventory", "batch", "approved", "service"])("进行中 %s 变化时停止后续处理并保留认领", async change => {
    const f = fixture();
    const batchSha256 = f.batch([{ demandId: f.id(0), query: "海", mode: "search-only" }, f.generate(1)]);
    f.write(start, { requestSha256: f.requestSha256, batchSha256 });
    net.search.mockImplementationOnce(async () => {
      if (change === "inventory") f.write("inventory.json", { ...f.draft, revision: 2 });
      if (change === "batch") f.batch([f.generate(1)]);
      if (change === "approved") f.write("approved.json", { requestSha256: f.requestSha256 });
      if (change === "service") f.write(stop, { code: "IPE_SERVICE_STOPPED" });
      return empty;
    });
    await expect(runBatch(f.root, true)).rejects.toThrow(change === "service" ? "IPE_SERVICE_CHANGED" : "IPE_BATCH_CHANGED");
    expect(f.exists(resultFile)).toBe(false);
    expect(f.exists(claim)).toBe(true);
    expect(f.exists("ipe-item-" + f.id(1) + ".json")).toBe(false);
    expect(net.search).toHaveBeenCalledTimes(1);
  });
});

describe("服务回执与入口", () => {
  it("逐项校验顺序、状态、内容、首末库存及失败标记，损坏后不再触发执行", async () => {
    const f = fixture();
    const items = [f.generate(0), f.generate(1)];
    f.batch(items);
    const good = await runBatch(f.root);
    const [first, second] = good.results;
    for (const bad of [
      { results: [second, first] }, { results: [{ ...first, status: "failed" }, second] },
      { results: [{ ...first, file: "request.json" }, second] }, { inventorySha256: zero },
      { inventory: "inventory-other.json" },
    ]) {
      f.write(resultFile, { ...good, ...bad });
      expect(() => batchStatus(f.root)).toThrow("IPE_BATCH_CHANGED");
      await expect(runBatch(f.root)).rejects.toThrow("IPE_BATCH_CHANGED");
    }
    f.write(resultFile, good);
    f.write("inventory.json", { ...f.draft, revision: 2 });
    expect(() => batchStatus(f.root)).toThrow("IPE_BATCH_CHANGED");
    f.write("inventory.json", f.draft);
    f.batch(items.slice(0, 1));
    expect(() => batchStatus(f.root)).toThrow("IPE_BATCH_CHANGED");
    f.batch(items);
    const original = f.item(0);
    f.write(first!.file, { ...original, prompt: "已修改" });
    expect(() => batchStatus(f.root)).toThrow("IPE_BATCH_CHANGED");
    f.write(first!.file, original);
    expect(batchStatus(f.root)).toEqual(good);
    f.write(stop, { code: "IPE_SERVICE_STOPPED" });
    expect(() => batchStatus(f.root)).toThrow("IPE_SERVICE_CHANGED");
    expect(net.search).not.toHaveBeenCalled();
  });

  it("真实 CLI 不准附加付费参数，服务模式只返回数量，status 可核对原结果", () => {
    const f = fixture();
    const batchSha256 = f.batch([f.generate(0)]);
    const cli = (args: string[], error?: string) => {
      const script = fileURLToPath(new URL("./scene-ipe.mts", import.meta.url));
      const r = spawnSync(process.execPath, ["--import", "tsx", script, "--root", f.root, ...args], {
        env: { PATH: process.env.PATH, WL_FFMPEG: process.env.WL_FFMPEG }, encoding: "utf8", timeout: 20_000,
      });
      expect(r.status, r.stderr).toBe(error ? 1 : 0);
      if (error) {
        expect(r.stdout).toBe("");
        expect(r.stderr.trim()).toBe(error);
        return;
      }
      return JSON.parse(r.stdout);
    };
    cli(["batch", "--provider", "aliyun"], "IPE_ARGUMENT_INVALID");
    cli(["batch", "--confirm", zero], "IPE_ARGUMENT_INVALID");
    cli(["status", "--service"], "IPE_ARGUMENT_INVALID");
    f.write(start, { requestSha256: f.requestSha256, batchSha256: zero });
    cli(["batch", "--service"], "IPE_SERVICE_CHANGED");
    expect(f.exists(claim)).toBe(false);
    f.write(start, { requestSha256: f.requestSha256, batchSha256 });
    expect(cli(["batch", "--service"])).toEqual({ processed: 1 });
    expect(cli(["status"])).toEqual(batchStatus(f.root));
    expect(f.item(0)).toMatchObject({ status: "invoke-imagegen", skill: "imagegen", invoke: true });
    expect(generationLedger(f.root)).toMatchObject({ totalFen: 0, entries: [] });
    expect(f.exists("approved.json")).toBe(false);
  }, 45_000);
});
