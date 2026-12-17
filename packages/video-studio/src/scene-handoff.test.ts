import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvedSceneManifest, awaitSceneManifest, sceneInbox } from "./scene-handoff.js";
import { handoffSceneArchive, lockSceneArchive, resolveScenePlan, sceneBibleInventory } from "./scene-archive.js";
import { sceneInventoryFixture } from "./scene-archive.fixture.js";
import { sceneHash } from "./scene-image.js";
import { listIpeDemands } from "./scene-ipe.js";

vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const dirs: string[] = [];
const temp = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "scene-handoff-")));
  dirs.push(dir);
  return dir;
};
const project = { tenantId: "T", workspaceId: "W", projectId: "P", modelId: "happywan", aspectRatio: "16:9" };
const request = { ...project, shots: [
  { shotId: "S1", scene_id: "script1", spaceId: "river", fields: { scene: "江岸", camera_movement: "平移",
    composition: "远景", action: "水波荡漾", portraits: ["sensitive"] } },
  { shotId: "S2", fields: { scene: "data:image/png;base64,PRIVATE", action: "https://images.invalid/private" } },
] };
const control = { timeoutMs: 5000, aborted: () => false, heartbeat: async () => Promise.resolve() };
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("G6 scene selection handoff", () => {
  it("waits for the original shot set, pins the approved archive and rejects changed requests", async () => {
    const fixture = sceneInventoryFixture(temp(), { ...project, shotIds: ["S1", "S2"] });
    const { root } = fixture;
    const file = join(root, "request.json");
    const beat = vi.fn(async () => {
      const data = readFileSync(file);
      expect(JSON.parse(data.toString())).toEqual({ ...project, shots: [
        { shotId: "S1", sceneId: "script1", spaceId: "river", scene: "江岸", camera: "平移", composition: "远景", action: "水波荡漾" },
        { shotId: "S2" },
      ] });
      expect(statSync(file).mode & 0o077).toBe(0);
      const input = { ...fixture.save(), requestSha256: sceneHash(data) };
      handoffSceneArchive({ ...input, manifest: lockSceneArchive(input) }, input.requestSha256);
    });
    const manifest = await awaitSceneManifest(root, request, { ...control, heartbeat: beat });
    expect(beat).toHaveBeenCalledOnce();
    expect(approvedSceneManifest(root)).toEqual(manifest);
    const plan = resolveScenePlan({ ...project, manifest, shotIds: ["S1", "S2"] });
    expect(plan.shots[0]!.scene?.spaceId).toBe("river");
    expect(plan.shots[1]!.scene).toBeUndefined();
    await expect(awaitSceneManifest(root, request, control)).rejects.toThrow("SCENE_INBOX_OCCUPIED");
    writeFileSync(file, "{}");
    expect(() => approvedSceneManifest(root)).toThrow("SCENE_APPROVAL_MISMATCH");
  }, 15000);
  it("never accepts competing configurations or a public directory", () => {
    const dir = temp();
    expect(sceneInbox({})).toBeUndefined();
    expect(sceneInbox({ HR_SCENE_ARCHIVE_INBOX: dir })).toBe(dir);
    expect(() => sceneInbox({ HR_SCENE_ARCHIVE_INBOX: dir, HR_SCENE_ARCHIVE_SHA256: "0".repeat(64) }))
      .toThrow("SCENE_INBOX_CONFIG_INVALID");
    expect(() => sceneInbox({ HR_SCENE_ARCHIVE_INBOX: "relative" })).toThrow("SCENE_INBOX_CONFIG_INVALID");
    if (process.platform !== "win32") {
      chmodSync(dir, 0o755);
      expect(() => sceneInbox({ HR_SCENE_ARCHIVE_INBOX: dir })).toThrow("SCENE_INBOX_INVALID");
    }
  });
  it("rejects cancellation, duplicate writers, missing or malformed approval and timeout", async () => {
    const dir = temp();
    await expect(awaitSceneManifest(dir, request, { ...control, aborted: () => true })).rejects.toThrow("SCENE_HANDOFF_ABORTED");
    await expect(awaitSceneManifest(dir, request, control)).rejects.toThrow("SCENE_INBOX_WRITE_FAILED");
    expect(() => approvedSceneManifest(dir)).toThrow("SCENE_APPROVAL_INVALID");
    writeFileSync(join(dir, "approved.json"), "{");
    expect(() => approvedSceneManifest(dir)).toThrow("SCENE_APPROVAL_INVALID");
    await expect(awaitSceneManifest(temp(), request, { ...control, timeoutMs: 2 })).rejects.toThrow("SCENE_HANDOFF_TIMEOUT");
    await expect(awaitSceneManifest(temp(), { ...project, shots: [] }, control)).rejects.toThrow("SCENE_REQUEST_INVALID");
  });
  it("preserves secondary spaces without borrowing the primary light, furniture or screenplay id", () => {
    const bible = Buffer.from(JSON.stringify({ spaceId: "lobby", space: { building: "前厅" }, traces: [],
      materials: [{ item: "前台", material: "木" }], practicalLights: [{ type: "吊灯" }],
      otherSpaces: [{ spaceId: "room", building: "客房", practicalLights: [{ type: "窗光" }] }] }));
    const states = sceneBibleInventory(bible);
    expect(states[0]!.description).toContain("前台");
    expect(states[1]).toEqual({ spaceId: "room", stateId: "initial", revision: 1, truth: "verified-location",
      description: "客房；窗光", sceneBibleSha256: sceneHash(bible) });
    expect(() => sceneBibleInventory(Buffer.from("{}"))).toThrow("SCENE_BIBLE_INVALID");
  });
});

describe.skipIf(process.platform === "win32")("private G6 image batch service", () => {
  const read = (root: string, name: string) => JSON.parse(readFileSync(join(root, name), "utf8"));
  const setup = (enabled = "1") => {
    const { root, draft } = sceneInventoryFixture(temp(), { ...project, shotIds: ["S1", "S2"] });
    vi.stubEnv("HR_SCENE_ARCHIVE_INBOX", root);
    vi.stubEnv("HR_SCENE_IPE_AUTO", enabled);
    vi.stubEnv("HR_SCENE_ARCHIVE_MANIFEST", undefined);
    vi.stubEnv("HR_SCENE_ARCHIVE_SHA256", undefined);
    vi.stubEnv("PRIVATE_TEST_VALUE", "must-stay-in-parent");
    const has = (name: string) => existsSync(join(root, name));
    const create = () => {
      draft.requestSha256 = sceneHash(readFileSync(join(root, "request.json")));
      draft.views = [];
      writeFileSync(join(root, "inventory.json"), JSON.stringify(draft), { mode: 0o600 });
      const { requestSha256, inventorySha256, demands } = listIpeDemands({ root });
      const batch = { schemaVersion: "workloom.scene-ipe-batch/v1", requestSha256, inventorySha256,
        items: [{ demandId: demands[0]!.id, mode: "generate" }] };
      writeFileSync(join(root, "ipe-batch.json"), JSON.stringify(batch), { mode: 0o600 });
      return batch;
    };
    return { root, has, create };
  };
  const failed = "ipe-service-failed.json", start = "ipe-service-start.json", result = "ipe-batch-result.json";
  it("runs the real CLI once from the checkout, isolates its environment and keeps waiting for human review", async () => {
    const { root, has, create } = setup();
    const heartbeat = vi.fn(async () => { create(); });
    await expect(awaitSceneManifest(root, request, { timeoutMs: 12000, heartbeat, aborted: () => has(result) || has(failed) }))
      .rejects.toThrow("SCENE_HANDOFF_ABORTED");
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledWith(process.execPath,
      ["--import", "tsx", expect.stringMatching(/\/scripts\/tools\/scene-ipe\.mts$/), "batch", "--root", root, "--service"],
      expect.objectContaining({ stdio: "ignore", detached: true,
        env: { PATH: process.env.PATH, WL_FFMPEG: process.env.WL_FFMPEG } }));
    expect(Object.keys(vi.mocked(spawn).mock.calls[0]![2]!.env!).sort()).toEqual(["PATH", "WL_FFMPEG"]);
    expect(heartbeat).toHaveBeenCalledOnce();
    expect(statSync(join(root, start)).mode & 0o077).toBe(0);
    expect(read(root, start)).toEqual({ requestSha256: sceneHash(readFileSync(join(root, "request.json"))),
      batchSha256: sceneHash(readFileSync(join(root, "ipe-batch.json"))) });
    expect(has(failed) ? read(root, failed) : null).toBeNull();
    const summary = read(root, result);
    expect(summary).toMatchObject(read(root, start));
    expect(summary.results).toHaveLength(1);
    expect(read(root, summary.results[0].file)).toMatchObject({ status: "invoke-imagegen", invoke: true, tool: "image_gen" });
    expect(readdirSync(root).some(f => /^(approved|ipe-hold-|ipe-complete-|ipe-rights-|scene-v)/.test(f))).toBe(false);
  }, 16000);
  it.each(["complete", "tampered"] as const)(
    "verifies a %s batch on cancellation after publication but before CLI close", async state => {
      const { root, has, create } = setup();
      const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
      // Run the actual CLI, holding its event loop open after the final result has been linked.
      // This forces the race without relying on a slow runner or a particular timer ordering.
      let closed: Promise<NodeJS.Signals | null> | undefined;
      vi.mocked(spawn).mockImplementationOnce((command, args, options) => {
        const hold = "data:text/javascript," + encodeURIComponent("setTimeout(() => process.exit(2), 20000)");
        const runner = real.spawn(command, ["--import", hold, ...args], options);
        closed = new Promise(resolve => runner.once("close", (_, signal) => resolve(signal)));
        return runner;
      });
      let cancelled = false;
      const aborted = () => {
        if (!cancelled && has(result)) {
          if (state === "tampered") {
            const item = read(root, result).results[0].file;
            writeFileSync(join(root, item), JSON.stringify({ ...read(root, item), prompt: "changed" }));
          }
          cancelled = true;
        }
        return cancelled || has(failed);
      };
      await expect(awaitSceneManifest(root, request, {
        timeoutMs: 12000, heartbeat: async () => { create(); }, aborted,
      })).rejects.toThrow("SCENE_HANDOFF_ABORTED");
      expect(cancelled).toBe(true);
      expect(await closed).toBe("SIGKILL");
      expect(has(failed) ? read(root, failed) : null)
        .toEqual(state === "complete" ? null : { code: "IPE_SERVICE_RESULT_INVALID" });
      expect(spawn).toHaveBeenCalledOnce();
      expect(has("approved.json")).toBe(false);
    }, 16000);
  it.each(["disabled", "claimed", "drift", "aborted", "approved", "untrusted"] as const)(
    "never dispatches when %s", async condition => {
      const { root, has, create } = setup(condition === "disabled" ? "0" : "1");
      let aborted = false;
      const heartbeat = async () => {
        create();
        if (condition === "claimed") writeFileSync(join(root, "ipe-batch-claim.json"), "{}");
        if (condition === "drift") writeFileSync(join(root, "request.json"), "{}");
        if (condition === "aborted") aborted = true;
        if (condition === "approved") writeFileSync(join(root, "approved.json"), "{}");
        if (condition === "untrusted") vi.stubEnv("HR_SCENE_ARCHIVE_INBOX", temp());
      };
      const code = condition === "aborted" ? "SCENE_HANDOFF_ABORTED" :
        condition === "approved" ? "SCENE_APPROVAL_MISMATCH" : "SCENE_HANDOFF_TIMEOUT";
      await expect(awaitSceneManifest(root, request, { timeoutMs: 200, heartbeat, aborted: () => aborted })).rejects.toThrow(code);
      expect(spawn).not.toHaveBeenCalled();
      expect(has(start)).toBe(false);
      expect(has(failed)).toBe(["drift", "untrusted"].includes(condition));
    });
  it("stops the active process group at deadline without granting approval", async () => {
    const { root, has, create } = setup();
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const runner = real.spawn(process.execPath, ["-e", "setTimeout(() => process.exit(2), 5000)"],
      { detached: true, stdio: "ignore", env: { PATH: process.env.PATH } });
    const closed = new Promise(resolve => runner.once("close", (_, signal) => resolve(signal)));
    vi.mocked(spawn).mockReturnValueOnce(runner);
    await expect(awaitSceneManifest(root, request, { ...control, timeoutMs: 200, heartbeat: async () => { create(); } }))
      .rejects.toThrow("SCENE_HANDOFF_TIMEOUT");
    expect(await closed).toBe("SIGKILL");
    expect(read(root, failed)).toEqual({ code: "IPE_SERVICE_STOPPED" });
    expect(has("approved.json")).toBe(false);
  });
  it.each([0, 2])("records no result or a child error when the exit code is %s", async status => {
    const { root, has, create } = setup();
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementationOnce(() => real.spawn(process.execPath, ["-e", "process.exit(" + status + ")"],
      { detached: true, stdio: "ignore", env: { PATH: process.env.PATH } }));
    await expect(awaitSceneManifest(root, request, {
      ...control, heartbeat: async () => { create(); }, aborted: () => has(failed),
    })).rejects.toThrow("SCENE_HANDOFF_ABORTED");
    expect(read(root, failed)).toEqual({ code: status ? "IPE_SERVICE_BATCH_FAILED" : "IPE_SERVICE_RESULT_INVALID" });
    expect(has("approved.json")).toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
  });
});
