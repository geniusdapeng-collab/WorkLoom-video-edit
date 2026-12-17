import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let dir: string;
const card = (shotId: string, extra: Record<string, unknown> = {}) =>
  ({ shotId, duration: 10, scene: "夜色中无人的办公室空镜", depth_of_field: "原定深景深", ...extra });
type Shot = ReturnType<typeof card>;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "edit 场景-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(tool: "render-project" | "full-chain-film", shots: Shot[], args: string[], env: Record<string, string> = {}) {
  const source = join(dir, "shots.json");
  writeFileSync(source, JSON.stringify({ title: "分镜选图", shots }));
  const common = ["--shots", source, "--project", "scene", "--dry-run"];
  const mode = tool === "render-project" ? ["--total-seconds", String(shots.length * 10), "--allow-spec-fail"]
    : ["--keys-file", join(dir, "no-keys"), "--work-dir", dir, "--out", join(dir, "out"),
      "--library", join(dir, "no-cast"), "--route-kind", "narrative", "--platform", "youtube", "--accept-env-defects"];
  const result = spawnSync(process.execPath, ["--import", "tsx", `scripts/tools/${tool}.mts`, ...common, ...mode, ...args], {
    encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, HOME: dir, HR_WORK_DIR: dir,
      HR_CHARACTER_LIBRARY: join(dir, "no-cast"), ...env },
  });
  expect(result.error).toBeUndefined();
  return { status: result.status, message: result.stdout + result.stderr };
}

function image(name: string, color: string) {
  const file = join(dir, name);
  const result = spawnSync(process.env.WL_FFMPEG ?? "ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi",
    "-i", `color=c=${color}:s=32x32`, "-frames:v", "1", "-threads", "1", file], { encoding: "utf8", timeout: 10_000 });
  expect(result.status, String(result.error ?? result.stderr)).toBe(0);
  return { file, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") };
}

describe("场景图不能跨镜自动继承或绕过服务端核验", () => {
  it("旧构图稿只取本镜点名的图，中间未选图的空镜不借首图", () => {
    const first = image("桥上.jpg", "red"), last = image("桥下.png", "blue");
    const shots = [card("A", { venueRefs: [first.file] }), card("B"), card("C", { venueRefs: [last.file] })];
    const result = run("full-chain-film", shots, ["--stages", "plates"]);
    expect(result.status, result.message).toBe(0);
    const rows = JSON.parse(readFileSync(join(dir, "logs", "scene", "stage-summary.json"), "utf8")).records;
    expect(rows.filter((row: { stage: string }) => row.stage === "keyframe")).toMatchObject([
      { shotId: "A", evidence: { venueSha256: first.sha256 } }, { shotId: "B", evidence: { venueSha256: null } },
      { shotId: "C", evidence: { venueSha256: last.sha256 } },
    ]);
  }, 30_000);

  it("本镜明示的第一张图不可用时不再静默换图", () => {
    const result = run("full-chain-film", [card("A", { venueRefs: [join(dir, "missing.jpg"), image("other.png", "blue").file] })],
      ["--stages", "plates"]);
    expect(result.status).not.toBe(0);
    expect(result.message).toContain("KEYFRAME_VENUE_INVALID: A");
  }, 30_000);

  it.each([
    ["plates", { HR_SCENE_ARCHIVE_INBOX: "private" }, card("A")],
    ["videos", { HR_SCENE_ARCHIVE_MANIFEST: "private" }, card("A")],
    ["material-gen", {}, card("A", { fields: { sceneReferences: {} } })],
    ["videos", {}, card("A", { sceneArchiveSha256: "a".repeat(64) })],
    ["revise", {}, card("A", { prompt: "【场景参考】庭院" })],
  ] as const)("禁止档案项目从旧流程 %s 下单", (stage, env, shot) => {
    const result = run("full-chain-film", [shot], ["--stages", stage], env);
    expect(result.status).not.toBe(0);
    expect(result.message).toContain("SCENE_ARCHIVE_SERVICE_REQUIRED");
    expect(existsSync(join(dir, "logs", "scene", "stages.jsonl"))).toBe(false);
  }, 30_000);

  it("保留服务成片的纯后期通道", () => {
    const result = run("full-chain-film", [card("A", { fields: { sceneReferences: {} } })],
      ["--assembly-mode", "post-only", "--assembly-reason", "在此只进行原片后期组装", "--stages", "compose"],
      { HR_SCENE_ARCHIVE_SHA256: "a".repeat(64) });
    expect(result.status, result.message).toBe(0);
    expect(result.message).toContain("跳过合成");
  }, 30_000);

  it("预览只选本镜点名图，不按夜色关键词命中，也不补满图池", () => {
    image("ref-01.jpg", "red");
    image("深山.png", "blue");
    // A project may contain cast members even though these shots are empty.
    const archive = join(dir, "characters", "scene");
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, "portrait-index.json"), JSON.stringify({ characters: { actor: {
      id: "actor", name: "他镜演员", files: { front: image("actor.png", "yellow").file },
    } } }));
    const result = run("render-project", [card("A", { referenceHint: ["深山.png"] }), card("B"),
      card("C", { venueRefs: ["ref-01.jpg"] })], ["--refs", dir]);
    expect(result.status, result.message).toBe(0);
    expect(result.message).toContain("[dry-run] A 10s refs=深山.png prompt=");
    expect(result.message).toContain("[dry-run] B 10s refs=无 prompt=");
    expect(result.message).toContain("[dry-run] C 10s refs=ref-01.jpg prompt=");
    expect(JSON.parse(readFileSync(join(dir, "render-summary.json"), "utf8"))).toMatchObject({
      productionQualified: false, shots: [{ references: 1 }, { references: 0 }, { references: 1 }],
    });
  }, 30_000);

  it("预览拒绝重名文件、池外路径和档案覆盖", () => {
    mkdirSync(join(dir, "duplicate"));
    image("test.jpg", "red");
    image("duplicate/test.jpg", "blue");
    const refs = ["--refs", `${dir},${join(dir, "duplicate")}`];
    for (const name of ["test.jpg", "../test.jpg"]) {
      const result = run("render-project", [card("A", { venueRefs: [name] })], refs);
      expect(result.status).not.toBe(0);
      expect(result.message).toContain("PREVIEW_VENUE_UNRESOLVED");
    }
    const result = run("render-project", [card("A")], refs, { HR_SCENE_ARCHIVE_INBOX: "private" });
    expect(result.status).not.toBe(0);
    expect(result.message).toContain("SCENE_ARCHIVE_SERVICE_REQUIRED");
  }, 65_000);
});
