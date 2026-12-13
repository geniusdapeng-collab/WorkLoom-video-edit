import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { burnFilmCover, type FilmCoverOptions } from "./lib/film-cover-burn.mts";

const ffmpeg = process.env.WL_FFMPEG || process.env.FFMPEG_PATH || "ffmpeg";
const ffprobe = process.env.WL_FFPROBE || process.env.FFPROBE_PATH || "ffprobe";

function run(tool: string, args: string[]) {
  return execFileSync(tool, ["-v", "error", ...args], {
    env: { PATH: process.env.PATH, LANG: "C" }, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function digest(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function setup(t: TestContext, rate = "24", audio = "48000", sar = "1/1") {
  const dir = mkdtempSync(join(tmpdir(), "film-cover-测 '试-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "main.mp4"), cover = join(dir, "poster.png"), path = join(dir, "layer.png");
  const card = join(dir, "card.mp4"), output = join(dir, "out.mp4");
  const lavfi = (filter: string) => ["-f", "lavfi", "-i", filter];
  run(ffmpeg, [...lavfi("color=navy:s=854x480:d=3:r=" + rate + ",setsar=" + sar + ":max=65535"),
    ...(audio ? [...lavfi("sine=frequency=580:duration=3:sample_rate=" + audio), "-c:a", "aac"] : ["-an"]),
    "-c:v", "libx264", "-preset", "ultrafast", "-video_track_timescale", "90000", source]);
  run(ffmpeg, [...lavfi("color=green:s=1920x1080:d=0.1"), "-frames:v", "1", cover]);
  run(ffmpeg, [...lavfi("color=white@0:s=854x480:d=0.1,format=rgba,drawbox=x=80:y=80:w=120:h=120:color=red@1:t=fill:replace=1"),
    "-frames:v", "1", path]);
  const base: FilmCoverOptions = { ffmpeg, ffprobe, width: 854, height: 480, fps: rate === "24" ? 24 : 30000 / 1001,
    seconds: 1.5, source, cover, card, output };
  const titleLayer = { path, sha256: digest(path) };
  const overlay: FilmCoverOptions = { ...base, mode: "overlay", titleLayer, seconds: 2.5 };
  return { dir, base, overlay, titleLayer };
}
function streams(path: string) {
  return (JSON.parse(run(ffprobe, ["-count_frames", "-show_streams", "-of", "json", path]).toString()) as {
    streams: { nb_read_frames: string; sample_aspect_ratio: string; duration: string; r_frame_rate: string; codec_name: string }[];
  }).streams;
}
function rgb(path: string, x = 120) {
  const pixels = run(ffmpeg, ["-i", path, "-vf", "crop=10:10:" + x + ":120,scale=1:1,format=rgb24", "-f", "rawvideo", "-"]);
  return Array.from({ length: pixels.length / 3 }, (_, i) => ({
    red: pixels[3 * i]!, green: pixels[3 * i + 1]!, blue: pixels[3 * i + 2]!,
  }));
}
function audioPackets(path: string) {
  return run(ffprobe, ["-select_streams", "a", "-show_packets", "-show_data_hash", "sha256",
    "-show_entries", "packet=pts,dts,duration,data_hash", "-of", "csv", path]);
}

test("854×480 非方形像素与异时基片源接 36 帧封面，前导音静音且正文音轨与画面同步", t => {
  const { base } = setup(t, "24", "44100", "28235/28229");
  assert.notEqual(streams(base.source)[0]?.sample_aspect_ratio, "1:1");
  const before = [base.cover, base.source].map(digest);
  const receipt = burnFilmCover({ ...base, zoom: true });
  assert.deepEqual(receipt, { mode: "prepend", sourceFrames: 72, outputFrames: 108, coverFrames: 36, fadeFrames: 0,
    introSeconds: 1.5, durationSec: 4.5, hasAudio: true });
  for (const [file, frames] of [[base.card, 36], [base.output, 108]] as const) {
    const [video, audio] = streams(file);
    assert.equal(video?.nb_read_frames, String(frames));
    assert.equal(video?.sample_aspect_ratio, "1:1");
    assert.equal(video?.r_frame_rate, "24/1");
    assert.equal(Number(video?.duration), frames / 24);
    assert.ok(Math.abs(Number(audio?.duration) - frames / 24) < 0.025);
  }
  const color = rgb(base.output);
  assert.equal(color.length, 108);
  assert.ok(color.slice(0, 36).every(c => c.green > 100 && c.blue < 15));
  assert.ok(color.slice(36).every(c => c.blue > 100 && c.green < 15));
  const audio = run(ffmpeg, ["-i", base.output, "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]);
  const peak = (start: number, end: number) => {
    let max = 0;
    for (let i = Math.round(start * 48000); i < Math.round(end * 48000); i++) max = Math.max(max, Math.abs(audio.readInt16LE(i * 2)));
    return max;
  };
  assert.ok(peak(0, 1.48) < 12);
  assert.ok(peak(1.51, 1.55) > 500 && peak(4.4, 4.48) > 500);
  assert.deepEqual([base.cover, base.source].map(digest), before);
});

test("45 帧完整标题，15 帧只淡出标题，第 61 帧恢复画面，72 帧和原 AAC 时间戳及包摘要均不变", t => {
  const { overlay, titleLayer } = setup(t);
  const result = burnFilmCover(overlay);
  assert.deepEqual(result, { mode: "overlay", sourceFrames: 72, outputFrames: 72, coverFrames: 60, fadeFrames: 15,
    introSeconds: 0, durationSec: 3, hasAudio: true });
  assert.equal(existsSync(overlay.card), false);
  const colors = rgb(overlay.output);
  assert.equal(colors.length, 72);
  assert.ok(colors.slice(0, 45).every(c => c.red >= 245));
  for (let i = 45; i < 60; i++) assert.ok(colors[i]!.red > 8 && colors[i]!.red < colors[i - 1]!.red - 5);
  assert.ok(colors.slice(60).every(c => c.red < 6 && c.blue > 100));
  assert.ok(rgb(overlay.output, 320).every(c => c.red < 6 && c.blue > 100));
  assert.deepEqual(audioPackets(overlay.output), audioPackets(overlay.source));
  assert.equal(digest(titleLayer.path), titleLayer.sha256);
});

test("无音轨变体不合成假音轨，默认 0.6 秒片头量化为 14 帧，叠层复用原帧数", t => {
  const { base, overlay } = setup(t, "24", "");
  const prepend = burnFilmCover({ ...base, seconds: 0.6 });
  assert.equal(prepend.coverFrames, 14);
  assert.equal(prepend.introSeconds, 14 / 24);
  assert.equal(streams(base.output).length, 1);
  assert.equal(streams(base.output)[0]?.nb_read_frames, "86");
  const second = burnFilmCover({ ...overlay, seconds: 1 / 24 });
  assert.equal(second.fadeFrames, 0);
  assert.equal(streams(base.output).length, 1);
  assert.equal(rgb(overlay.output).filter(c => c.red > 230).length, 1);
});

test("有理帧率按原时基交付，五秒上界不丢帧", t => {
  const { base } = setup(t, "30000/1001", "");
  const receipt = burnFilmCover({ ...base, seconds: 5 });
  assert.equal(receipt.coverFrames, 150);
  assert.equal(receipt.outputFrames, 240);
  const [video] = streams(base.output);
  assert.equal(video?.r_frame_rate, "30000/1001");
  assert.equal(video?.nb_read_frames, "240");
});

test("拒绝隐式叠字、错摘要、全不透明及空透明图、非同画幅和超长叠层，旧输出不被覆盖", t => {
  const { base, overlay, titleLayer } = setup(t);
  writeFileSync(base.output, "prior");
  const rejected = (input: FilmCoverOptions, expected: RegExp) => assert.throws(() => burnFilmCover(input), expected);
  rejected({ ...base, titleLayer }, /LAYER_REQUIRED/);
  rejected({ ...base, mode: "overlay" }, /LAYER_REQUIRED/);
  rejected({ ...overlay, titleLayer: { ...titleLayer, sha256: "0".repeat(64) } }, /LAYER_DIGEST/);
  rejected({ ...overlay, titleLayer: { path: base.cover, sha256: digest(base.cover) } }, /LAYER_ALPHA/);
  rejected({ ...overlay, seconds: 3.5 }, /OVERLAY_DURATION/);
  for (const size of ["854x480", "480x854"]) {
    run(ffmpeg, ["-y", "-f", "lavfi", "-i", "color=white@0:s=" + size + ",format=rgba", "-frames:v", "1", titleLayer.path]);
    rejected({ ...overlay, titleLayer: { ...titleLayer, sha256: digest(titleLayer.path) } }, size === "854x480" ? /LAYER_ALPHA/ : /LAYER_GEOMETRY/);
  }
  // A one-pixel mark or a nominally present but imperceptible title must not
  // earn a cover receipt merely because the PNG contains an alpha channel.
  for (const [box, color] of [["1", "white@1"], ["120", "white@0.004"]] as const) {
    run(ffmpeg, ["-y", "-f", "lavfi", "-i", "color=white@0:s=854x480,format=rgba,"
      + "drawbox=x=80:y=80:w=" + box + ":h=" + box + ":color=" + color + ":t=fill:replace=1",
    "-frames:v", "1", titleLayer.path]);
    rejected({ ...overlay, titleLayer: { ...titleLayer, sha256: digest(titleLayer.path) } }, /LAYER_INVISIBLE/);
  }
  assert.equal(readFileSync(base.output, "utf8"), "prior");
});

test("禁止将已添加片头或叠字的派生件重作输入，改名后也能检测", t => {
  const { base, overlay, dir } = setup(t);
  for (const options of [base, overlay]) {
    burnFilmCover(options);
    const renamed = join(dir, "renamed.mp4");
    copyFileSync(options.output, renamed);
    assert.throws(() => burnFilmCover({ ...base, source: renamed }), /ALREADY_APPLIED/);
    assert.throws(() => burnFilmCover({ ...overlay, source: renamed }), /ALREADY_APPLIED/);
  }
  assert.throws(() => burnFilmCover({ ...base, alreadyApplied: true }), /ALREADY_APPLIED/);
});

test("无效时长、错尺寸、错帧率、路径冲突、工具缺失时不留下中间片或破坏源片", t => {
  const { base, dir } = setup(t);
  const before = digest(base.source);
  for (const seconds of [NaN, -1, 0, 5.1, Infinity]) assert.throws(() => burnFilmCover({ ...base, seconds }), /DURATION/);
  assert.throws(() => burnFilmCover({ ...base, width: 855 }), /SIZE/);
  assert.throws(() => burnFilmCover({ ...base, width: 856 }), /SOURCE_SIZE/);
  assert.throws(() => burnFilmCover({ ...base, fps: 25 }), /SOURCE_CADENCE/);
  assert.throws(() => burnFilmCover({ ...base, output: base.source }), /PATH_COLLISION/);
  assert.throws(() => burnFilmCover({ ...base, card: base.output }), /PATH_COLLISION/);
  assert.throws(() => burnFilmCover({ ...base, ffprobe: join(dir, "missing-ffprobe") }), /ENOENT/);
  assert.throws(() => burnFilmCover({ ...base, ffmpeg: join(dir, "missing-ffmpeg") }), /ENOENT/);
  const alias = join(dir, "alias");
  symlinkSync(dir, alias, "dir");
  assert.throws(() => burnFilmCover({ ...base, output: join(alias, "main.mp4") }), /PATH_COLLISION/);
  symlinkSync(base.source, base.output);
  assert.throws(() => burnFilmCover(base), /OUTPUT_INVALID/);
  assert.equal(digest(base.source), before);
  assert.equal(existsSync(base.card), false);
  assert.ok(readdirSync(dir).every(name => !name.startsWith(".cover-")));
});
