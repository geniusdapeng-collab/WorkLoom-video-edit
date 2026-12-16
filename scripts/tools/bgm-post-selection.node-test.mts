/** Offline production selector with actual licensed library files, measurements and local test roots. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { postMusicTiming, selectBgmForPost } from "./lib/bgm-post-selection.mts";

const curated = fileURLToPath(new URL("../../bundles/ai-video/library/bgm-library-curated/", import.meta.url));
const stock = JSON.parse(readFileSync(join(curated, "tracks.json"), "utf8")).tracks;
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "post-bgm-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, PATH: process.env.PATH, WORKLOOM_BGM_HOME: join(home, "workbench"),
    WL_FFMPEG: process.env.WL_FFMPEG, WL_FFPROBE: process.env.WL_FFPROBE,
  };
  const pack = join(home, "Downloads", "1200可商用纯音乐");
  const libraryDir = join(home, "客户索引");
  const request = { env, promptText: "A narration-led documentary 保留现场声", durationSec: 8, cutTimes: [5, 2, 5] };
  const copy = (index: number, dir: string) => {
    mkdirSync(dir, { recursive: true });
    const row = stock[index];
    const file = join(dir, "曲目 " + index + ".m4a");
    copyFileSync(join(curated, row.file), file);
    return { ...row, file, id: "local-" + index, sha256: digest(file) };
  };
  const index = (tracks: unknown[]) => {
    mkdirSync(libraryDir, { recursive: true });
    const file = join(libraryDir, "tracks.json");
    writeFileSync(file, JSON.stringify({ tracks }), { flag: "wx" });
    return file;
  };
  return { env, home, request, pack, libraryDir, copy, index };
}

test("a read-only external index wins over bundled tracks, with verifiable provenance and a cut-aware ranking", async t => {
  const { env, request, pack, libraryDir, copy, index } = fixture(t);
  const nested = join(pack, "卡点", "节奏", "第二组");
  const first = copy(0, nested), second = copy(1, nested);
  const file = index([first, second]);
  const before = digest(file);
  const selection = await selectBgmForPost({ ...request, libraryDir, style: first.style });
  assert.equal(selection.trackId, first.id);
  assert.equal(selection.path, first.file);
  assert.equal(selection.sha256, first.sha256);
  assert.equal(selection.libraryTrack.file, first.file);
  assert.equal(selection.receipt.role, "bgm-composer");
  assert.equal(selection.receipt.selectedBy, "bgm-agent-scored");
  assert.equal(selection.receipt.libraryKind, "local-custom");
  assert.equal(selection.receipt.scanned, 0);
  assert.deepEqual(selection.receipt.cutTimes, [2, 5]);
  assert.ok(Number(selection.receipt.targetBpm) > 0);
  assert.ok(Number.isFinite(selection.receipt.score));
  assert.ok(Array.isArray(selection.receipt.energyCurve) || typeof selection.receipt.energyCurve === "object");
  assert.equal(selection.policy, "keep-all");
  assert.ok(selection.sectionStartSec >= 0 && selection.sectionEndSec <= first.durationSec + 0.1);
  assert.ok(selection.sectionEndSec > selection.sectionStartSec);
  assert.equal(selection.trackLicense, first.license);
  assert.ok(selection.trackSource);
  assert.ok(Number.isFinite(selection.musicLevelDb) && Number.isFinite(selection.duckingDb));
  const next = await selectBgmForPost({ ...request, libraryDir, style: first.style, excludeIds: [first.id], section: "full" });
  assert.equal(next.trackId, second.id);
  assert.equal(next.sectionStartSec, 0);
  assert.ok(next.sectionEndSec >= second.durationSec - 0.1);
  assert.equal(digest(file), before);
  assert.equal(digest(first.file), first.sha256);
  assert.equal(existsSync(env.WORKLOOM_BGM_HOME), false);
  assert.deepEqual(readdirSync(libraryDir), ["tracks.json"]);
});

test("a previously unindexed owner pack is measured recursively without writing a cache or following symlinks", async t => {
  const { request, home, pack, copy } = fixture(t);
  const nested = join(pack, "卡点", "节奏", "二级目录");
  const track = copy(0, nested);
  const outside = copy(1, home);
  symlinkSync(outside.file, join(pack, "linked.m4a"));
  const result = await selectBgmForPost({ ...request, section: "calm" });
  assert.equal(result.path, track.file);
  assert.equal(result.receipt.libraryKind, "owner-pack");
  assert.equal(result.receipt.measured, 1);
  assert.match(String(result.receipt.licenseNote), /机主声明/);
  assert.equal(digest(track.file), track.sha256);
  assert.equal(existsSync(join(pack, "tracks.json")), false);
});

test("blocked licenses, stale hashes, unreadable audio and paths outside the supplied roots never become raw candidates", async t => {
  const { request, home, pack, libraryDir, copy, index } = fixture(t);
  const item = copy(0, pack);
  const outside = copy(1, home);
  const broken = join(pack, "broken.wav");
  writeFileSync(broken, "invalid");
  const entries = [
    { ...item, id: "nc", license: "cc-by-nc-4.0" },
    { ...item, id: "unknown", license: "" },
    { ...item, id: "unreviewed", licenseReviewed: false },
    { ...item, id: "stale", sha256: "0".repeat(64) },
    { ...outside, id: "outside" },
    { ...item, id: "broken", file: broken, sha256: digest(broken) },
  ];
  index(entries);
  for (const item of entries) {
    await assert.rejects(selectBgmForPost({ ...request, libraryDir, trackId: item.id }), /BGM_NO_AUTHORIZED_TRACK/);
  }
  const fallback = await selectBgmForPost({ ...request, libraryDir });
  assert.equal(fallback.receipt.libraryKind, "local-curated");
  assert.equal(fallback.receipt.scanned, 0);
  assert.match(String(fallback.receipt.notes), /随仓授权精选库/);
  assert.equal(fallback.sha256, digest(fallback.path));
  assert.equal(fallback.receipt.qualityReviewed, false);
});

test("malformed inputs, explicit silence, and unavailable pinned tracks fail closed without composition", async t => {
  const { request, home } = fixture(t);
  await assert.rejects(selectBgmForPost({ ...request, durationSec: 0 }), /BGM_DURATION_INVALID/);
  await assert.rejects(selectBgmForPost({ ...request, promptText: " " }), /BGM_BRIEF_REQUIRED/);
  await assert.rejects(selectBgmForPost({ ...request, cutTimes: [8] }), /BGM_CUT_OUT_OF_RANGE/);
  await assert.rejects(selectBgmForPost({ ...request, promptText: "no music" }), /BGM_DISABLED_BY_BRIEF/);
  await assert.rejects(selectBgmForPost({ ...request, trackId: "unavailable" }), /BGM_NO_AUTHORIZED_TRACK/);
  assert.deepEqual(readdirSync(home), []);
});

test("edit-post default routes a licensed selection into real mix and leaves natural-clean silent of added music", async t => {
  const { env, home, libraryDir, copy, index } = fixture(t);
  const track = copy(0, libraryDir);
  const file = index([track]);
  const before = digest(file);
  const media = join(home, "input.mp4");
  const timeline = join(home, "timeline.json");
  const out = join(home, "delivery");
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  execFileSync(env.WL_FFMPEG || "ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=5",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=5", "-c:v", "libx264", "-preset", "ultrafast",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", media,
  ]);
  writeFileSync(timeline, JSON.stringify({
    schemaVersion: "workloom.video-edit/edit-timeline/v2", timelineId: "music-proof", pacing: { profile: "documentary" },
    target: { durationSeconds: 5, aspectRatio: "16:9", fps: 30, platform: "微信视频号" },
    sources: [{ sourceId: "clip", sha256: digest(media), path: media, fps: 30, durationSeconds: 5, hasAudio: true }],
    segments: [{ seq: 0, segmentId: "scene", sourceId: "clip", sourceIn: 0, sourceOut: 5, durationSeconds: 5,
      motive: "连续动作", transitionIn: { type: "cut", durationSeconds: 0 } }],
    audioDesign: { originalAudioPolicy: "keep" },
  }));
  execFileSync(process.execPath, [
    "--import", "tsx", "scripts/tools/edit-post.mts", "--timeline", timeline, "--out-dir", out,
    "--variants", "warm-story,natural-clean", "--bgm-section", "full", "--title", "测试剪辑", "--json",
  ], {
    cwd: repo, env: { ...env, TMPDIR: process.env.TMPDIR, WORKLOOM_BGM_LIBRARY_DIR: libraryDir,
      WORKLOOM_POST_WORK_DIR: join(home, "scratch"), WORKLOOM_BGM_DISCOVER: "0" },
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024,
  });
  const doc = (name: string) => JSON.parse(readFileSync(join(out, name), "utf8"));
  const manifest = doc("delivery-manifest.json");
  const audio = doc("variants/warm-story/audio.json");
  assert.equal(manifest.postQuality.passed, true);
  assert.equal(manifest.bgmAgent.picks.length, 1);
  const pick = manifest.bgmAgent.picks[0];
  assert.equal(pick.role, "bgm-composer");
  assert.equal(pick.variantId, "warm-story");
  assert.equal(pick.picked, track.id);
  assert.equal(pick.actualMix.sourceSha256, track.sha256);
  assert.equal(audio.track.id, pick.picked);
  assert.equal(audio.track.sourceSha256, track.sha256);
  assert.equal(audio.section.mode, "full");
  assert.equal(doc("variants/natural-clean/audio.json").track, null);
  assert.deepEqual(doc("film-project.json").bgmAgent, manifest.bgmAgent);
  assert.equal(doc("work/bgm-selection/tracks.json").tracks[0].file, track.file);
  assert.equal(digest(file), before);
  assert.equal(digest(track.file), track.sha256);
  assert.equal(existsSync(env.WORKLOOM_BGM_HOME), false);
});

test("a job-scoped user file is analyzed without claiming commercial rights, and cannot fall back on digest mismatch", async t => {
  const { request, home, libraryDir, copy } = fixture(t);
  const item = copy(0, home);
  const pinnedFile = { path: item.file, sha256: item.sha256 };
  mkdirSync(libraryDir);
  writeFileSync(join(libraryDir, "tracks.json"), "invalid library should not be consulted");
  const selected = await selectBgmForPost({ ...request, pinnedFile, libraryDir });
  assert.equal(selected.trackId, "user-" + item.sha256.slice(0, 24));
  assert.equal(selected.path, item.file);
  assert.equal(selected.trackLicense, "user-provided-unverified");
  assert.equal(selected.trackSource, item.file);
  assert.equal(selected.receipt.libraryKind, "user-provided");
  assert.equal(selected.receipt.selectedBy, "user-pinned-file");
  assert.equal((selected.receipt.licenseInfo as { commercial: unknown }).commercial, null);
  assert.equal(selected.libraryTrack.licenseReviewed, false);
  assert.equal(selected.receipt.libraryTotal, 0);
  assert.equal(selected.receipt.score, null);
  assert.deepEqual(selected.receipt.candidates, []);
  assert.ok((selected.receipt.analysis as { analyzedSec: number }).analyzedSec > 0);
  assert.ok(selected.sectionEndSec > selected.sectionStartSec);
  await assert.rejects(selectBgmForPost({ ...request, pinnedFile, trackId: "second" }), /BGM_PIN_CONFLICT/);
  await assert.rejects(selectBgmForPost({ ...request, pinnedFile: { ...pinnedFile, sha256: "0".repeat(64) } }), /BGM_TRACK_CHANGED/);
  await assert.rejects(selectBgmForPost({ ...request, pinnedFile: { ...pinnedFile, path: "../untrusted" } }), /BGM_PIN_INVALID/);
});

test("a configured customer library does not scan an unrelated owner pack", async t => {
  const { request, pack, libraryDir, copy, index } = fixture(t);
  const item = copy(0, libraryDir);
  const other = copy(1, join(pack, "二级", "曲目"));
  index([item]);
  const selected = await selectBgmForPost({
    ...request, env: { ...request.env, WORKLOOM_BGM_LIBRARY_DIR: libraryDir }, style: other.style,
  });
  assert.equal(selected.receipt.scanned, 0);
  assert.equal(selected.trackId, item.id);
  assert.equal(selected.receipt.libraryKind, "local-custom");
  assert.equal(digest(other.file), other.sha256);
});

test("post music timing includes each overlap once and respects a previously compiled rhythm clock", () => {
  const segments = [3, 4, 5].map(durationSeconds => ({ durationSeconds }));
  const overlaps = [{ cutIndex: 1, durationSeconds: 0.4 }, { cutIndex: 2, durationSeconds: 0.2 }];
  assert.deepEqual(postMusicTiming(segments), { durationSec: 12, cutTimes: [3, 7] });
  assert.deepEqual(postMusicTiming(segments, overlaps), { durationSec: 11.4, cutTimes: [2.6, 6.4] });
  const direction = { clock: [0, 2.5, 6.25].map(startSeconds => ({ startSeconds })), expectedOutputSeconds: 11.25 };
  assert.deepEqual(postMusicTiming(segments, overlaps, direction), { durationSec: 11.25, cutTimes: [2.5, 6.25] });
});
