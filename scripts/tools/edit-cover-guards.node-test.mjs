import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");
const CLI = join(ROOT, "scripts/tools/edit-cover.mts");
const FFMPEG = process.env.WL_FFMPEG || process.env.FFMPEG_PATH || "ffmpeg";

function fixture(t, { size = "64x96", color = "0x25303a" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "edit-cover-guards-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "master.mp4"), outDir = join(root, "out");
  mkdirSync(outDir, { recursive: true });
  const media = spawnSync(FFMPEG, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=${size}:r=30:d=2`,
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
    "-map", "0:v:0", "-map", "1:a:0", "-t", "2",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", input,
  ], { encoding: "utf8", timeout: 30000 });
  assert.equal(media.status, 0, media.stderr || "fixture ffmpeg failed");
  return { root, input, outDir };
}

function run(f, extra, env = {}) {
  const hasRenderer = extra.includes("--renderer");
  const hasBurnIntro = extra.includes("--burn-intro");
  return spawnSync(process.execPath, ["--import", "tsx", CLI,
    "--input", f.input, "--out-dir", f.outDir, "--platform", "抖音",
    "--title", "测试封面", ...(hasRenderer ? [] : ["--renderer", "ffmpeg"]), ...(hasBurnIntro ? [] : ["--burn-intro", "0"]),
    ...extra,
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      PATH: `${dirname(process.execPath)}:${process.env.PATH || ""}`,
      WL_FFMPEG: FFMPEG,
      WL_FFPROBE: process.env.WL_FFPROBE || process.env.FFPROBE_PATH || "ffprobe",
      ...env,
    },
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

test("explicit missing input files fail closed instead of silently disabling cover features", t => {
  const f = fixture(t);
  for (const [args, pattern] of [
    [["--copies", join(f.root, "missing-copy-deck.json")], /--copies.*不存在/],
    [["--variant-copy", join(f.root, "missing-variant-copy.json")], /--variant-copy.*不存在/],
    [["--account", "missing-account"], /账号档案不存在/],
  ]) {
    const result = run(f, ["--variants", "warm-story", ...args]);
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, pattern);
  }
});

test("unknown variants fail closed unless explicitly style-mapped", t => {
  const f = fixture(t);
  const result = run(f, ["--variants", "campaign-cut"]);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /封面样式|未显式映射/);
});

test("explicit compositor renderer never silently falls back to ffmpeg", t => {
  const f = fixture(t);
  const result = run(f, [
    "--variants", "warm-story",
    "--renderer", "compositor",
    "--bridge-url", "http://127.0.0.1:9",
  ]);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /COMPOSITOR_UNAVAILABLE|工位不可达/);
  assert.equal(existsSync(join(f.outDir, "delivery-manifest.json")), false);
});

test("cover-burned complete video is promoted out of staging to the canonical variant path", t => {
  const f = fixture(t);
  const variantDir = join(f.outDir, "variants", "warm-story");
  mkdirSync(variantDir, { recursive: true });
  copyFileSync(f.input, join(variantDir, "warm-story.burned.mp4"));
  const result = run(f, ["--variants", "warm-story", "--burn-intro", "0.6"], { WL_FFMPEG: FFMPEG });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const complete = join(variantDir, "warm-story.burned.cover.mp4");
  assert.ok(existsSync(complete));
  const summaryLine = (result.stdout + result.stderr).split("\n").find((line) => line.includes("设计稿："));
  assert.ok(summaryLine);
  const planFile = summaryLine.split("设计稿：")[1].split("｜")[0];
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  assert.equal(plan.copyDeck, null);
  const reportFile = summaryLine.split("机检：")[1].trim();
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  assert.equal(report.introBurned[0].introSeconds, 0.6);
  assert.equal(report.introBurned[0].output, complete);
  assert.equal(report.publish[0].file, "variants/warm-story/warm-story.burned.cover.mp4");
  assert.equal(report.publish[0].completeVideo, true);
});

test("explicitly disabling the cover intro does not mislabel the base publish as complete", t => {
  const f = fixture(t);
  const variantDir = join(f.outDir, "variants", "warm-story");
  mkdirSync(variantDir, { recursive: true });
  copyFileSync(f.input, join(variantDir, "warm-story.burned.mp4"));
  const result = run(f, ["--variants", "warm-story", "--burn-intro", "0"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const summaryLine = (result.stdout + result.stderr).split("\n").find((line) => line.includes("机检："));
  assert.ok(summaryLine);
  const report = JSON.parse(readFileSync(summaryLine.split("机检：")[1].trim(), "utf8"));
  assert.equal(report.publish[0].file, "variants/warm-story/warm-story.burned.mp4");
  assert.equal(report.publish[0].completeVideo, false);
});

for (const [width, height] of [[854, 480], [360, 640]]) {
  test(`cover scrim keeps a smooth gradient without horizontal seams (${width}x${height})`, t => {
    const f = fixture(t, { size: `${width}x${height}`, color: "0xeeeeee" });
    const before = readFileSync(f.input);
    const result = run(f, ["--variants", "warm-story", "--hero-sec", "0", "--burn-intro", "0", "--json"]);
    assert.equal(result.status, 0, result.error?.message || result.stdout + result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.deepEqual(summary.introBurned, []);
    assert.deepEqual(readFileSync(f.input), before);
    const plan = JSON.parse(readFileSync(summary.planFile, "utf8"));
    const [cover] = plan.covers;
    assert.equal(cover.heroSec, 0);
    assert.equal(cover.plan.subline, undefined);
    assert.ok(cover.checks.some(check => check.id === "title-rendered" && check.pass));

    // Measure the rendered PNG away from the title. Adjacent rows on the old
    // overlapping rectangles had hard jumps, even on a flat background.
    const decode = spawnSync(FFMPEG, [
      "-v", "error", "-i", cover.file, "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { timeout: 30000 });
    assert.equal(decode.status, 0, decode.error?.message || decode.stderr?.toString());
    assert.equal(decode.stdout.length, width * height);
    const rowMean = y => {
      const x = y * width + Math.round(width * 0.72);
      return decode.stdout.subarray(x, x + 24).reduce((sum, pixel) => sum + pixel, 0) / 24;
    };
    let jump = 0;
    for (let y = Math.round(height * 0.38); y < height; y += 1) {
      jump = Math.max(jump, Math.abs(rowMean(y) - rowMean(y - 1)));
    }
    assert.ok(jump < 5, `horizontal seam, adjacent rows differ by ${jump.toFixed(2)}`);
    // Compare symmetric positions to rule out an implementation that only vignettes.
    assert.ok(rowMean(Math.round(height * 0.25)) - rowMean(Math.round(height * 0.75)) > 12);
    assert.deepEqual(plan.frameSource, { kind: "explicit", seconds: 0 });
    assert.equal(cover.scanCandidates, null);
    const masks = cover.recipe.layers.filter(layer => layer.name === "title-scrim");
    assert.equal(masks.length, 1);
    assert.equal(masks[0].type, "image");
    assert.ok(existsSync(masks[0].source));
    assert.ok(!cover.recipe.layers.some(layer => /^(scrim-|bottom-shade-)/u.test(layer.name)));
  });
}
