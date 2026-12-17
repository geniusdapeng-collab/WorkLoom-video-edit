/** Offline routing and end-to-end local CLI probes. Only search/download and generation are mocked.
 * The checker, media files, ledger-free candidate store, G6 intake and archive CLI are real.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sceneInventoryFixture } from "../../packages/video-studio/src/scene-archive.fixture.js";
import { prepareSceneImage, sceneGeometry, sceneHash, SceneArchiveError } from "../../packages/video-studio/src/scene-image.js";
import { acquire } from "./lib/ipe-acquire.mjs";
import { ingestIpeCandidate, listIpeDemands } from "./lib/ipe-intake.mjs";
import type { IpeCandidate, IpeSearchReport } from "./lib/ipe-search.mjs";
import { openCandidate } from "./lib/ipe-store.mjs";

const calls = vi.hoisted(() => ({ search: vi.fn(), download: vi.fn(), generate: vi.fn() }));
vi.mock("./lib/ipe-search.mjs", async original => ({
  ...await original<typeof import("./lib/ipe-search.mjs")>(),
  searchImages: calls.search, downloadCandidate: calls.download,
}));
vi.mock("./lib/ipe-generate.mjs", () => ({ generateFor: calls.generate }));
const roots: string[] = [];
const query = "江岸日出";
const options = { query, limit: 3 };
const empty: IpeSearchReport = { source: "commons", status: "empty", count: 0 };
const failed: IpeSearchReport = { source: "nasa", status: "failed", count: 0, error: "IPE_SEARCH_TIMEOUT" };
const hit = (index: number, title = "江岸晨光"): IpeCandidate => {
  const imageUrl = "https://images.invalid/fiction/" + index + ".png";
  return { id: sceneHash(imageUrl), source: "commons", title, imageUrl, pageUrl: "https://example.invalid/" + index,
    author: "合成测试图", license: "test-only", licenseUrl: null, width: null, height: null,
    score: 100 - index, rightsStatus: "unverified" };
};
function pool(candidates: IpeCandidate[], reports?: IpeSearchReport[]) {
  calls.search.mockResolvedValue({ query, candidates, reports: reports ??
    [{ source: "commons", count: candidates.length, status: candidates.length ? "ok" : "empty" }] });
}
beforeEach(() => {
  for (const fn of Object.values(calls)) fn.mockReset();
  calls.search.mockRejectedValue(new Error("unexpected search"));
  calls.download.mockRejectedValue(new Error("unexpected download"));
  calls.generate.mockResolvedValue({ status: "invoke-imagegen", invoke: true, jobId: "synthetic-only" });
});
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function fixture(truth: "verified-location" | "fictional" = "fictional") {
  const scope = { tenantId: "T", workspaceId: "W", projectId: "P", modelId: "happywan", aspectRatio: "9:16" };
  const shotIds = ["S01", "S02", "S03"];
  const f = sceneInventoryFixture(tmpdir(), { ...scope, shotIds }, ["S01", "S02"]);
  const { root, draft } = f;
  roots.push(root);
  const file = (name: string) => join(root, name);
  const read = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
  const request = JSON.stringify({ ...scope, shots: shotIds.map(shotId => ({ shotId, spaceId: "river", scene: "私有剧本" })) });
  writeFileSync(file("request.json"), request);
  draft.requestSha256 = sceneHash(request);
  draft.views = [];
  draft.spaces[0]!.truth = truth;
  draft.spaces[0]!.description = "私有场景，东侧木栈桥";
  const save = () => writeFileSync(file("inventory.json"), JSON.stringify(draft));
  save();
  const demandId = listIpeDemands({ root }).demands[0]!.id;
  return { ...f, target: { root, demandId }, save, file, read, image: readFileSync(file("source.png")) };
}

// Only launch local commands that cannot reach search or generation with the supplied arguments.
function cli(root: string, args: string[], status = 0, archive = false) {
  const path = fileURLToPath(new URL(archive ? "./scene-archive.mts" : "./scene-ipe.mts", import.meta.url));
  const result = spawnSync(process.execPath, ["--import", "tsx", path, "--root", root, ...args], {
    env: { PATH: process.env.PATH, WL_FFMPEG: process.env.WL_FFMPEG }, encoding: "utf8", timeout: 30_000,
  });
  expect(result.status, result.stderr).toBe(status);
  expect(result.stdout + result.stderr).not.toContain(root);
  if (status) {
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).toMatch(/^(?:IPE|SCENE)_[A-Z0-9_]+$/);
    return result.stderr.trim();
  }
  return JSON.parse(result.stdout);
}

describe("IPE 补图分流", () => {
  it("同项目获准视图能覆盖剩余镜头时直接新建指派，不搜图也不生图", async () => {
    const f = fixture();
    const first = ingestIpeCandidate({ ...f.target, source: f.image, shotIds: ["S01"], origin: "illustration",
      evidenceId: "fixture-source", evidence: { source: "test" }, rights: f.grant,
      review: { demandId: f.target.demandId, sourceSha256: sceneHash(f.image), description: "反向远景",
        locationVerified: false, people: "none", watermark: "none" } });
    const draft = { root: f.root, inventory: first.inventory };
    const next = listIpeDemands(draft).demands[0]!;
    const result = await acquire({ ...draft, demandId: next.id }, { limit: 1 });
    expect(result).toMatchObject({ status: "reused", viewId: first.viewId, shotIds: ["S02"], ready: true, revision: 3 });
    expect(calls.search).not.toHaveBeenCalled();
    expect(calls.download).not.toHaveBeenCalled();
    expect(calls.generate).not.toHaveBeenCalled();
    expect(existsSync(f.file("approved.json"))).toBe(false);
  });

  it.each([
    ["verified-location", false, "real-photo-required"],
    ["verified-location", true, "real-photo-required"],
    ["fictional", true, "no-results"],
    ["fictional", false, "invoke-imagegen"],
  ] as const)("无命中时按 %s 与 searchOnly=%s 处理", async (truth, searchOnly, expected) => {
    const f = fixture(truth);
    pool([], [empty]);
    const result = await acquire(f.target, { ...options, searchOnly });
    expect(result).toMatchObject({ status: expected, reports: [empty], candidates: [], rejected: [] });
    expect(calls.download).not.toHaveBeenCalled();
    expect(calls.generate).toHaveBeenCalledTimes(expected === "invoke-imagegen" ? 1 : 0);
    if (expected === "invoke-imagegen") expect(calls.generate).toHaveBeenCalledWith(f.target);
  });

  it.each([
    [[{ ...empty, filteredOnly: true }], "no-usable-image"],
    [[failed], "search-unavailable"],
    [[empty, failed], "search-unavailable"],
    [[{ ...empty, filteredOnly: true }, failed], "search-unavailable"],
  ] as const)("已过滤的来源或失败源不会触发生图 %j", async (reports, expected) => {
    const f = fixture();
    pool([], [...reports]);
    expect(await acquire(f.target, options)).toMatchObject({ status: expected, reports });
    expect(calls.download).not.toHaveBeenCalled();
    expect(calls.generate).not.toHaveBeenCalled();
  });

  it("一处来源故障时保留另一处的合格命中，发送查询不含剧本、项目或镜头", async () => {
    const f = fixture();
    const candidate = hit(1);
    const reports: IpeSearchReport[] = [{ source: "commons", status: "ok", count: 1 }, failed];
    pool([candidate], reports);
    calls.download.mockResolvedValue(f.image);
    const proxy = "http://127.0.0.1:7890";
    const result = await acquire(f.target, { query: "  " + query + "  ", limit: 1, proxy, sources: ["commons", "nasa"] });
    expect(result).toMatchObject({ status: "review-required", reports, candidates: [{ provider: "search" }] });
    expect(calls.search).toHaveBeenCalledWith(query, { limit: 4, sources: ["commons", "nasa"], proxy });
    expect(calls.download).toHaveBeenCalledWith(candidate, { proxy });
    expect(JSON.stringify(calls.search.mock.calls)).not.toContain("私有");
    expect(calls.generate).not.toHaveBeenCalled();
  });

  it("在实景项目中拒绝绘画、地图和元数据标明的非照片，禁止生成补位", async () => {
    const f = fixture("verified-location");
    const rows = [hit(1, "沿江绘画"), hit(2, "河道地图"), { ...hit(3), nonPhotoHint: true }];
    pool(rows);
    expect(await acquire(f.target, options)).toMatchObject({ status: "no-usable-image",
      rejected: rows.map(item => ({ id: item.id, code: "IPE_UNSUITABLE_FOR_LOCATION" })) });
    expect(calls.download).not.toHaveBeenCalled();
    expect(calls.generate).not.toHaveBeenCalled();
  });

  it("虚构环境可保留插画线索，仍须审校和独立授权", async () => {
    const f = fixture();
    pool([hit(1, "江岸水墨画")]);
    calls.download.mockResolvedValue(f.image);
    expect(await acquire(f.target, options)).toMatchObject({ status: "review-required",
      candidates: [{ evidence: { hit: { title: "江岸水墨画", rightsStatus: "unverified" } } }] });
    expect(calls.generate).not.toHaveBeenCalled();
    expect(f.read("inventory.json").views).toEqual([]);
  });

  it("下载超时、伪图、重复帧和过小图片分别记录原因，无可用图时不发单", async () => {
    const f = fixture();
    const rows = [hit(1), hit(2), hit(3), hit(4)];
    pool(rows);
    const tiny = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAABAAAAAQBPJcTWAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
    calls.download.mockRejectedValueOnce(new SceneArchiveError("IPE_SEARCH_TIMEOUT"))
      .mockResolvedValueOnce(Buffer.from("html"))
      .mockResolvedValueOnce(Buffer.concat([f.image, f.image]))
      .mockResolvedValueOnce(tiny);
    const result = await acquire(f.target, options);
    expect(result).toMatchObject({ status: "no-usable-image", candidates: [], rejected: [
      { code: "IPE_SEARCH_TIMEOUT" }, { code: "SCENE_IMAGE_INVALID" }, { code: "IPE_STILL_REQUIRED" },
      { code: "IPE_IMAGE_TOO_SMALL" },
    ] });
    expect(calls.generate).not.toHaveBeenCalled();
    expect(readdirSync(f.root).filter(name => name.startsWith("ipe-"))).toEqual([]);
  });

  it("先跳过下载失败与同内容别名，凑足两份不同字节后停止下载", async () => {
    const f = fixture();
    const rows = [hit(1), hit(2), hit(3), hit(4), hit(5)];
    pool(rows);
    const other = prepareSceneImage(f.image, sceneGeometry(f.image, "9:16", { crop: [10, 0, 306, 544] }));
    calls.download.mockRejectedValueOnce(new SceneArchiveError("IPE_SEARCH_MIME_INVALID"))
      .mockResolvedValueOnce(f.image).mockResolvedValueOnce(f.image).mockResolvedValueOnce(other);
    const result = await acquire(f.target, { query, limit: 2 });
    expect(result).toMatchObject({ status: "review-required", rejected: [
      { id: rows[0]!.id, code: "IPE_SEARCH_MIME_INVALID" }, { id: rows[2]!.id, code: "IPE_DUPLICATE_IMAGE" },
    ], candidates: [{ sha256: sceneHash(f.image) }, { sha256: sceneHash(other) }] });
    expect(calls.download).toHaveBeenCalledTimes(4);
    expect(calls.generate).not.toHaveBeenCalled();
    expect(readdirSync(f.root).filter(name => name.startsWith("ipe-result-"))).toHaveLength(2);
  });

  it("最大候选数可检索，超限回退量受控，搜索限制不得触发供应商", async () => {
    const f = fixture();
    pool([], [empty]);
    const result = await acquire(f.target, { query, limit: 10, searchOnly: true });
    expect(result.status).toBe("no-results");
    expect(calls.search).toHaveBeenCalledWith(query, { limit: 13, sources: undefined, proxy: undefined });
    expect(calls.generate).not.toHaveBeenCalled();
  });

  it("虚构组缺图允许请求生图时，授权拒绝原样返回且绝不自动重试", async () => {
    const f = fixture();
    pool([], [empty]);
    calls.generate.mockRejectedValueOnce(new SceneArchiveError("IPE_BUDGET_DENIED"));
    await expect(acquire({ ...f.target, provider: "aliyun" }, options)).rejects.toThrow("IPE_BUDGET_DENIED");
    expect(calls.generate).toHaveBeenCalledTimes(1);
    expect(calls.generate).toHaveBeenCalledWith({ ...f.target, provider: "aliyun" });
    expect(readdirSync(f.root).some(name => name.startsWith("ipe-"))).toBe(false);
  });

  it("中途需求改变、存储出错或查询中断不归为无结果", async () => {
    const f = fixture();
    calls.search.mockRejectedValueOnce(new SceneArchiveError("IPE_SEARCH_ABORTED"));
    await expect(acquire(f.target, options)).rejects.toThrow("IPE_SEARCH_ABORTED");
    pool([hit(1)]);
    calls.download.mockRejectedValueOnce(new SceneArchiveError("IPE_STORAGE_FAILED"));
    await expect(acquire(f.target, options)).rejects.toThrow("IPE_STORAGE_FAILED");
    calls.download.mockImplementationOnce(async () => {
      f.draft.spaces[0]!.description = "需求已变化";
      f.save();
      return f.image;
    });
    await expect(acquire(f.target, options)).rejects.toThrow("IPE_DEMAND_CHANGED");
    expect(calls.generate).not.toHaveBeenCalled();
  });

  it("拦截无查询、敏感文本、无效数量、夹带确认或缺失真实性的需求", async () => {
    const f = fixture();
    for (const limit of [0, 11, 1.5, NaN]) {
      await expect(acquire(f.target, { query, limit })).rejects.toThrow("IPE_SEARCH_LIMIT_INVALID");
    }
    for (const value of ["", "  ", "https://example.invalid", "a@b", "河岸\n新行", "界".repeat(201)]) {
      await expect(acquire(f.target, { query: value, limit: 1 })).rejects.toThrow("IPE_");
    }
    await expect(acquire({ ...f.target, confirm: "invalid" }, options)).rejects.toThrow("IPE_USE_GENERATE_TO_CONFIRM");
    f.draft.spaces = [];
    f.save();
    const demandId = listIpeDemands(f).demands[0]!.id;
    await expect(acquire({ root: f.root, demandId }, options)).rejects.toThrow("IPE_TRUTH_REQUIRED");
    expect(calls.search).not.toHaveBeenCalled();
    expect(calls.generate).not.toHaveBeenCalled();
  });
});

describe("IPE 搜图到正式锁版", () => {
  it("模拟公网命中后走真实命令，待核稿不得入库，核实的本地测试授权可逐镜交接", async () => {
    const f = fixture();
    const before = readFileSync(f.file("inventory.json"));
    const source = hit(7, "岸边木栈桥");
    pool([source]);
    calls.download.mockResolvedValue(f.image);
    const result = await acquire(f.target, options);
    if (!("candidates" in result)) throw new Error("expected search candidates");
    const item = result.candidates[0]!;
    expect(item).toMatchObject({ provider: "search", sha256: f.grant.sourceSha256, status: "review-required",
      evidence: { query, hit: { author: source.author, rightsStatus: "unverified" } } });
    const opened = openCandidate(f.target, item.id);
    expect(opened.source).toEqual(f.image);
    const plan = cli(f.root, ["needs"]);
    expect(plan.demands[0].id).toBe(f.target.demandId);
    const selection = ["--demand", f.target.demandId, "--candidate", item.id];
    const pending = cli(f.root, ["review", ...selection]);
    expect(pending).toMatchObject({ status: "pending", file: item.file, form: "ipe-review-" + item.id + ".json" });
    const form = f.read(pending.form);
    expect(form).toMatchObject({ candidateId: item.id, origin: "unknown",
      review: { people: "unknown", watermark: "unknown", locationVerified: false, sourceSha256: item.sha256 },
      rights: { status: "pending", permissions: [] } });
    const admit = ["admit", ...selection, "--review", pending.form];
    cli(f.root, admit, 1);
    expect(readdirSync(f.root).some(name => name.startsWith("inventory-ipe-"))).toBe(false);
    expect(cli(f.root, ["admit", ...selection, "--review", "../" + pending.form], 1)).toBe("IPE_REVIEW_FILE");
    form.evidenceId = "synthetic-source-only";
    form.origin = "illustration";
    form.rights = f.grant;
    Object.assign(form.review, { description: "合成测试图", people: "none", watermark: "none" });
    writeFileSync(f.file(pending.form), JSON.stringify({ ...form, candidateId: "0".repeat(64) }));
    expect(cli(f.root, admit, 1)).toBe("IPE_ORIGIN_MISMATCH");
    writeFileSync(f.file(pending.form), JSON.stringify(form));
    const admitted = cli(f.root, admit);
    expect(admitted).toMatchObject({ ready: true, shotIds: ["S01", "S02"], revision: 2, sourceSha256: item.sha256 });
    expect(readFileSync(f.file("inventory.json"))).toEqual(before);
    const proof = f.read("ipe-evidence-" + admitted.evidenceSha256 + ".json");
    expect(proof.evidence).toMatchObject({ candidateId: item.id, provider: "search", query,
      hit: { id: source.id, pageUrl: source.pageUrl, author: source.author, rightsStatus: "unverified" } });
    expect(proof.view.origin).toBe("illustration");
    const project = ["--project", f.file("request.json")];
    const draft = [...project, "--inventory", admitted.inventory];
    const preview = cli(f.root, ["preview", ...draft], 0, true);
    expect(preview.selectionSha256).toBe(admitted.selectionSha256);
    expect(preview.shots).toMatchObject([{ status: "selected" }, { status: "selected" }, { status: "none" }]);
    const locked = cli(f.root, ["lock", ...draft, "--expect", preview.selectionSha256, "--handoff"], 0, true);
    expect(locked).toMatchObject({ locked: true, handoff: true, revision: 2 });
    const verified = cli(f.root, ["verify", ...project, "--sha256", locked.sha256,
      "--revision", String(locked.revision)], 0, true);
    expect(verified.verified).toBe(true);
    expect(verified.shots[0].sha256).toBe(preview.shots[0].sha256);
    expect(verified.shots[1].sha256).toBe(verified.shots[0].sha256);
    expect(verified.shots[0].bindingSha256).not.toBe(verified.shots[1].bindingSha256);
    expect(verified.shots[2]).toEqual({ shotId: "S03" });
    expect(f.read("approved.json").sha256).toBe(locked.sha256);
    expect(cli(f.root, admit, 1)).toBe("IPE_ALREADY_APPROVED");
    expect(calls.generate).not.toHaveBeenCalled();
  }, 45_000);

  it("候选记录或原图漂移时阻断，不读取另一需求的结果", async () => {
    const f = fixture();
    pool([hit(12)]);
    calls.download.mockResolvedValue(f.image);
    const result = await acquire(f.target, options);
    if (!("candidates" in result)) throw new Error("expected search candidates");
    const item = result.candidates[0]!;
    const path = f.file("ipe-result-" + item.id + ".json");
    const original = readFileSync(path);
    writeFileSync(path, JSON.stringify({ ...f.read("ipe-result-" + item.id + ".json"), provider: "imagegen" }));
    expect(() => openCandidate(f.target, item.id)).toThrow("IPE_CANDIDATE_CHANGED");
    writeFileSync(path, original);
    writeFileSync(f.file(item.file), "changed");
    expect(() => openCandidate(f.target, item.id)).toThrow("IPE_CANDIDATE_CHANGED");
    const another = fixture();
    another.draft.spaces[0]!.description = "夜景";
    another.save();
    const next = { root: another.root, demandId: listIpeDemands(another).demands[0]!.id };
    writeFileSync(another.file("ipe-result-" + item.id + ".json"), original);
    writeFileSync(another.file(item.file), f.image);
    expect(() => openCandidate(next, item.id)).toThrow("IPE_CANDIDATE_CHANGED");
    expect(calls.generate).not.toHaveBeenCalled();
  });

  it("CLI 拒绝未知操作、无效选项、缺失组和候选、实景生成，失败不留订单", () => {
    const f = fixture("verified-location");
    const demand = ["--demand", f.target.demandId];
    expect(cli(f.root, ["unknown"], 1)).toBe("IPE_ARGUMENT_INVALID");
    expect(cli(f.root, ["needs", "--query", "unused"], 1)).toBe("IPE_ARGUMENT_INVALID");
    expect(cli(f.root, ["review"], 1)).toBe("IPE_DEMAND_REQUIRED");
    expect(cli(f.root, ["review", ...demand], 1)).toBe("IPE_CANDIDATE_REQUIRED");
    expect(cli(f.root, ["review", ...demand, "--candidate", "../bad"], 1)).toBe("IPE_INVALID_CANDIDATE");
    expect(cli(f.root, ["generate", ...demand, "--provider", "unknown"], 1)).toBe("IPE_PROVIDER_INVALID");
    expect(cli(f.root, ["generate", ...demand], 1)).toBe("IPE_REAL_REQUIRES_PHOTO");
    expect(cli(f.root, ["run", ...demand, "--limit", "0"], 1)).toBe("IPE_SEARCH_LIMIT_INVALID");
    expect(cli(f.root, ["run", ...demand, "--confirm", "unrelated"], 1)).toBe("IPE_ARGUMENT_INVALID");
    expect(cli(f.root, ["recover", ...demand, "--confirm", "unrelated"], 1)).toBe("IPE_ARGUMENT_INVALID");
    expect(cli(f.root, ["recover", ...demand], 1)).toBe("IPE_RECOVERY_INVALID");
    expect(readdirSync(f.root).some(name => name.startsWith("ipe-"))).toBe(false);
    expect(cli(f.root, ["ledger"])).toMatchObject({ entries: [], reservedFen: 0, settledFen: 0, totalFen: 0 });
  }, 45_000);
});
