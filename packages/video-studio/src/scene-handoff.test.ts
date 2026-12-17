import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvedSceneManifest, awaitSceneManifest, sceneInbox } from "./scene-handoff.js";
import { handoffSceneArchive, lockSceneArchive, resolveScenePlan, sceneBibleInventory } from "./scene-archive.js";
import { sceneInventoryFixture } from "./scene-archive.fixture.js";
import { sceneHash } from "./scene-image.js";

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
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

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
