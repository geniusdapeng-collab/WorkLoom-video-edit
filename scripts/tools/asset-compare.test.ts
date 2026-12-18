import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AssetWorkshop } from "../../packages/video-studio/src/asset-workshop.js";
import { compareAssets } from "./asset-compare.mts";

const scope = { tenantId: "tenant", workspaceId: "studio" };
const local = { projectId: "film", purpose: "edit.reference", kind: "product", truth: "creative",
  fields: { skuId: "K35", packId: "蓝盒" }, view: "front" } as const;
const both = { ...local, includeTeam: true };
const identity = { role: "consumer", tenant: scope.tenantId, workspace: scope.workspaceId,
  actor: "artist", consumer: "edit", publicKey: "1".repeat(64) };
let root: string;
let picture: Buffer;
let workshop: AssetWorkshop;
type Result = Awaited<ReturnType<typeof compareAssets>>;
const fixture = () => {
  const { view, ...attrs } = local;
  const draft = workshop.draft({ ...attrs, fields: { ...attrs.fields, privateNote: "only-in-workshop" },
    name: "手冲壶", assetId: "kettle", requiredViews: [view],
    views: [{ view, data: picture, origin: "generated", evidence: "private-source" }] });
  return workshop.publish({ draftId: draft.draftId, reviewer: "operator", note: "private-review" });
};

beforeAll(() => {
  picture = execFileSync(process.env.WL_FFMPEG ?? "ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=360x320",
    "-threads", "1", "-frames:v", "1", "-vcodec", "png", "-f", "image2pipe", "pipe:1"]);
});
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "edit-asset-compare-"));
  workshop = new AssetWorkshop({ ...scope, root });
  vi.stubEnv("EDIT_ASSET_TENANT_ID", scope.tenantId).stubEnv("EDIT_ASSET_WORKSPACE_ID", scope.workspaceId)
    .stubEnv("EDIT_ASSET_WORKSHOP_ROOT", root).stubEnv("EDIT_ASSET_PROJECT_ID", local.projectId)
    .stubEnv("ASSETS_URL", "https://fixture.invalid").stubEnv("ASSETS_ACTOR", identity.actor)
    .stubEnv("ASSETS_TOKEN", "fixture-only").stubEnv("ASSETS_CONSUMER", identity.consumer)
    .stubEnv("ASSETS_PUBLIC_KEY", identity.publicKey);
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

it("defaults to one local result, without contacting even a configured service", async () => {
  const row = fixture();
  const emit = vi.fn();
  const expected = { event: "complete", local: [{ source: "local", name: row.name, assetId: row.assetId,
    revisionId: row.revisionId, view: local.view, sha256: row.views[0]!.sha256 }], team: { status: "disabled" } };
  expect(await compareAssets(local, emit)).toEqual(expected);
  expect(await compareAssets({ ...both, includeTeam: false }, emit)).toEqual(expected);
  vi.stubEnv("ASSETS_TOKEN", undefined);
  expect(await compareAssets(both, emit)).toEqual({ ...expected, team: { status: "unconfigured" } });
  expect(emit).toHaveBeenCalledTimes(3);
  expect(fetch).not.toHaveBeenCalled();
});

it("applies project, variant, truth, view and current suspension independently", async () => {
  const { revisionId } = fixture();
  const emit = vi.fn();
  for (const change of [{ truth: "factual" }, { view: "back" }, { fields: { ...local.fields, packId: "红盒" } }]) {
    expect((await compareAssets({ ...local, ...change }, emit)).local).toEqual([]);
  }
  vi.stubEnv("EDIT_ASSET_PROJECT_ID", undefined);
  expect((await compareAssets({ ...local, projectId: "other" }, emit)).local).toEqual([]);
  workshop.suspend({ revisionId, view: local.view, reason: "错版", reviewer: "operator" });
  expect((await compareAssets(local, emit)).local).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps two same-name and byte-identical records separate and only sends explicit metadata", async () => {
  const row = fixture();
  const snapshots: Result[] = [];
  const asset = { assetId: row.assetId, name: row.name, revisionId: "team_v2", kind: "product", truth: "fiction" };
  const image = { role: "front", renditionId: "approved", sha256: row.views[0]!.sha256 };
  const team = { ...asset, gaps: [], candidates: [image], grantIds: ["G"] };
  const send = vi.fn(async (url: string, init: RequestInit) => {
    expect(snapshots[0]?.event).toBe("local");
    expect(init.redirect).toBe("error");
    if (url.endsWith("/me")) return Response.json(identity);
    if (url.endsWith("/search")) return Response.json({ eligible: [{ ...asset, ...image }], bounded: true });
    if (url.endsWith("/resolve")) return Response.json({ status: "ready", items: [team] });
    throw new Error("Unexpected delivery request");
  });
  vi.stubGlobal("fetch", send);
  const result = await compareAssets(both, row => snapshots.push(row));
  expect(snapshots).toEqual([{ event: "local", local: result.local, team: { status: "pending" } }, result]);
  expect(result.local).toMatchObject([{ source: "local", revisionId: row.revisionId }]);
  expect(result.team).toEqual({ status: "ready", bounded: true, items: [{ source: "assets", assetId: row.assetId,
    name: row.name, revisionId: asset.revisionId, view: "front", sha256: image.sha256 }] });
  expect(send.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/v1/me", "/v1/search", "/v1/resolve", "/v1/resolve"]);
  const bodies = send.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init.body)));
  const context = { contextRef: "film", purpose: local.purpose, channel: "local-layered", provider: "internal", region: "internal" };
  expect(bodies[0]).toEqual({ ...context, text: "", must: { kind: "product", role: "front" }, limit: 20 });
  const filter = { key: "edit", kind: "product", assetId: asset.assetId, revisionId: asset.revisionId,
    ...local.fields, truth: "fiction", media: [{ role: "front" }] };
  expect(bodies[1]).toMatchObject({ ...context, items: [{ ...filter, fields: ["packId", "skuId"] }] });
  expect(bodies[2]).toMatchObject({ ...context, items: [filter] });
  expect(JSON.stringify(bodies)).not.toContain(row.revisionId);
  expect(JSON.stringify([bodies, result])).not.toMatch(/private-|only-in-workshop|fixture-only|thumbnail/);
  expect(workshop.impacts({ revisionId: row.revisionId })).toEqual([]);
});

it("rejects unsafe, undeclared and cross-kind criteria before lookup", async () => {
  const emit = vi.fn();
  for (const change of [{ text: "script" }, { includeTeam: "true" }, { includeTeam: 1 }, { projectId: "other" },
    { actor: "someone" }, { endpoint: "https://other.invalid" }, { tenantId: "someone" }, { revisionId: "r" },
    { purpose: "advertise" }, { truth: "unknown" }, { view: "file.jpg/../secret" }, { kind: "scene" },
    { fields: {} }, { fields: { packId: "bad\nvalue" } }, { fields: { packId: "x".repeat(251) } },
    { fields: { skuId: "K35", freeText: "skip" } }, { fields: { lookId: "one" } }, { fields: { skuId: "/path" } }]) {
    await expect(compareAssets({ ...both, ...change }, emit)).rejects.toThrow(/COMPARE_|WORKSHOP_PROJECT_MISMATCH/);
  }
  vi.stubEnv("EDIT_ASSET_PROJECT_ID", " ");
  await expect(compareAssets(both, emit)).rejects.toThrow("MISSING_EDIT_ASSET_PROJECT_ID");
  expect(emit).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { kind: "character", fields: { roleId: "artist", lookId: "navy", setId: "v1" }, view: "three-quarter", role: "threeQuarter" },
  { kind: "scene", fields: { spaceId: "park", stateId: "day", viewId: "high" }, view: "wide", role: "wide" },
])("accepts only explicit $kind metadata and supports empty results", async ({ role, ...change }) => {
  const send = vi.fn().mockResolvedValueOnce(Response.json(identity)).mockResolvedValueOnce(Response.json({ eligible: [] }));
  vi.stubGlobal("fetch", send);
  const result = await compareAssets({ ...both, ...change }, vi.fn());
  expect(result).toEqual({ event: "complete", local: [], team: { status: "ready", items: [], bounded: false } });
  expect(JSON.parse(send.mock.calls[1]![1].body).must).toEqual({ kind: change.kind, role });
});

it("signals a slow team lookup once at 3 seconds while keeping local records visible", async () => {
  fixture();
  vi.useFakeTimers();
  const snapshots: Result[] = [];
  const send = vi.fn().mockResolvedValueOnce(Response.json(identity))
    .mockImplementationOnce(() => new Promise(done => setTimeout(() => done(Response.json({ eligible: [] })), 3600)));
  vi.stubGlobal("fetch", send);
  const pending = compareAssets(both, row => snapshots.push(row));
  await vi.advanceTimersByTimeAsync(2999);
  expect(snapshots.map(s => s.event)).toEqual(["local"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(snapshots[1]).toEqual({ event: "waiting", local: snapshots[0]!.local, team: { status: "pending" } });
  await vi.advanceTimersByTimeAsync(600);
  expect(await pending).toEqual({ event: "complete", local: snapshots[0]!.local, team: { status: "ready", items: [], bounded: false } });
  expect(snapshots).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["HTTP_403", "TIMEOUT", "UNAVAILABLE", "AUDIENCE"])("preserves local results for %s without reselecting", async code => {
  const row = fixture();
  const snapshots: Result[] = [];
  const send = vi.fn(async () => {
    if (code === "HTTP_403") return new Response("private-note", { status: 403 });
    if (code === "AUDIENCE") return Response.json({ ...identity, workspace: "other" });
    const error = new Error("private-diagnostic");
    if (code === "TIMEOUT") error.name = "TimeoutError";
    throw error;
  });
  vi.stubGlobal("fetch", send);
  const result = await compareAssets(both, row => snapshots.push(row));
  expect(result.team).toEqual({ status: "error", code: "ASSET_SUPPLY_" + code });
  expect(result.local).toMatchObject([{ revisionId: row.revisionId }]);
  expect(snapshots.map(s => s.event)).toEqual(["local", "complete"]);
  expect(JSON.stringify(snapshots)).not.toMatch(/private-|fixture-only/);
  expect(send).toHaveBeenCalledTimes(1);
});

it("runs the CLI with a clean environment, refuses invalid files and signals partial results", () => {
  const { revisionId } = fixture();
  const input = join(root, "query.json");
  const script = fileURLToPath(new URL("./asset-compare.mts", import.meta.url));
  const run = (file = input) => spawnSync(process.execPath, ["--import", "tsx", script, "--input", file], {
    encoding: "utf8", env: { EDIT_ASSET_WORKSHOP_ROOT: root, EDIT_ASSET_TENANT_ID: scope.tenantId,
      EDIT_ASSET_WORKSPACE_ID: scope.workspaceId, EDIT_ASSET_PROJECT_ID: local.projectId },
  });
  writeFileSync(input, JSON.stringify(local));
  const ok = run();
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout)).toMatchObject({ local: [{ revisionId }], team: { status: "disabled" } });
  writeFileSync(input, JSON.stringify(both));
  const partial = run();
  expect(partial.status).toBe(2);
  expect(JSON.parse(partial.stdout)).toMatchObject({ local: [{ revisionId }], team: { status: "unconfigured" } });
  const link = join(root, "link.json");
  symlinkSync(input, link);
  expect(run(link).status).toBe(1);
  for (const invalid of ["", "{", "x".repeat(65537), Buffer.from([255])]) {
    writeFileSync(input, invalid);
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toMatch(/COMPARE_(INVALID|INPUT_SIZE)/);
    expect(bad.stderr).not.toContain(input);
  }
}, 30000);
