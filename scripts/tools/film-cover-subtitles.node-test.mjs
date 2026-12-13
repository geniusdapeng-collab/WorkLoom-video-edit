import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportSidecars, parseAssEvents, softMux, STABLE_JSON } from "../../bundles/ai-video/connectors/subtitle-bridge/core.mjs";
import { createGenerationQuality } from "./generation-quality.mjs";
import { offsetFilmSubtitles } from "./lib/film-cover-subtitles.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const text = file => readFileSync(file, "utf8");
const json = file => JSON.parse(text(file));
const bins = { ffmpeg: process.env.WL_FFMPEG || process.env.FFMPEG_PATH || "ffmpeg", ffprobe: process.env.WL_FFPROBE || process.env.FFPROBE_PATH || "ffprobe" };
const ff = args => execFileSync(bins.ffmpeg, ["-nostdin", "-v", "error", ...args], { encoding: "utf8", timeout: 30000 });
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "film cover 字幕-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const name = "OFFLINE";
function input(root, dir, only = false) {
  const sidecar = { dir, ass: join(dir, name + ".zh.ass"), srt: only ? null : join(dir, name + ".zh.srt"),
    timelineOk: true, manifest: join(dir, name + ".subtitle-manifest.json") };
  return { sidecar, master: join(root, "with-cover.mp4"), quality: createGenerationQuality({ root: join(root, "delivery"), bins }) };
}

test("FilmCoverSubtitle actual softmux decodes both languages after an inserted card and preserves source receipts", async t => {
  const root = temp(t), dir = join(root, "source"), original = join(root, "program.mp4"), args = input(root, dir);
  ff(["-f", "lavfi", "-i", "color=c=black:s=360x640:r=25:d=1.4", "-f", "lavfi", "-i", "sine=frequency=417:sample_rate=48000:duration=1.4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", original]);
  ff(["-i", original, "-vf", "tpad=start=15:color=blue", "-af", "adelay=600:all=1", "-c:v", "libx264", "-c:a", "aac", args.master]);
  const cues = [{ start: "0:00:00.00", end: "0:00:00.50", text: "第一行\\N第二行" }, { start: "0:00:00.90", end: "0:00:01.30", text: "正片" }];
  const result = await exportSidecars({ input: original, outputDir: dir, name, bins, cues,
    cuesEn: cues.map((cue, index) => ({ ...cue, text: index ? "End." : "First." })), persistentText: "持续标识" });
  assert.equal(result.passed, true);
  const before = result.files.map(row => sha(readFileSync(row.path)));
  const { sidecar, persistentText } = offsetFilmSubtitles({ ...args, introSeconds: .6 });
  assert.notEqual(sidecar.dir, dir);
  assert.deepEqual(before, result.files.map(row => sha(readFileSync(row.path))));
  assert.deepEqual(json(args.sidecar.manifest), result.manifest);
  const doc = json(sidecar.manifest);
  assert.equal(doc.timeline.introSeconds, .6);
  assert.deepEqual(doc.timeline.first, { start: "0:00:00.60", end: "0:00:01.10" });
  assert.deepEqual(doc.timeline.last, { start: "0:00:01.50", end: "0:00:01.90" });
  assert.equal(doc.checks.find(row => row.kind === "cue_count").detail.last, "0:00:01.90");
  assert.equal(readdirSync(sidecar.dir).length, doc.files.length + 1);
  for (const row of doc.files) {
    const bytes = readFileSync(join(sidecar.dir, row.path));
    assert.equal(sha(bytes), row.sha256);
    assert.equal(bytes.length, row.bytes);
  }
  assert.deepEqual(doc.persistentText, persistentText);
  const title = parseAssEvents(text(sidecar.ass)).find(row => row.style === "Title");
  assert.equal(title.start, "0:00:00.60"); assert.equal(title.end, "0:00:02.00");
  assert.equal(persistentText.assSha256, sha(readFileSync(sidecar.ass)));
  const { name: _titleStyleName, ...style } = persistentText.style;
  assert.equal(persistentText.compositionSha256, sha(STABLE_JSON({ event: title, style })));
  assert.match(text(join(sidecar.dir, name + ".vtt")), /00:00:00\.600 --> 00:00:01\.100\n第一行\n第二行\nFirst\./u);
  const output = join(root, "softsub.mp4");
  const mux = await softMux({ input: args.master, output, bins, subtitles: [sidecar.srt, join(sidecar.dir, name + ".en.srt")] });
  assert.ok(mux.checks.every(row => row.ok));
  for (let i = 0; i < 2; i++) {
    const track = ff(["-i", output, "-map", "0:s:" + i, "-f", "srt", "-"]);
    assert.match(track, /00:00:00,600 --> 00:00:01,100/u);
    assert.match(track, /00:00:01,500 --> 00:00:01,900/u);
    assert.ok(track.includes(i ? "First." : "第一行"));
  }
  const proofs = await args.quality.flush();
  assert.equal(proofs.length, 1);
  const proof = json(join(root, "delivery", proofs[0].path));
  assert.equal(proof.execution.introSeconds, .6);
  assert.equal(proof.execution.cueCount, 3);
  assert.ok(proof.inputs.some(row => row.sha256 === sha(readFileSync(args.master))));
  assert.ok(proof.outputs.some(row => row.sha256 === sha(readFileSync(sidecar.srt))));
  assert.throws(() => offsetFilmSubtitles({ ...args, sidecar, introSeconds: .6 }), /MANIFEST_INVALID/u);
});

test("FilmCoverSubtitle persistent-only ASS carries the program interval, never stale dialogue or measurement files", async t => {
  const root = temp(t), dir = join(root, "source"), original = join(root, "program.mp4"), args = input(root, dir, true);
  ff(["-f", "lavfi", "-i", "color=c=black:s=360x640:r=24:d=1.5", "-c:v", "libx264", original]);
  ff(["-i", original, "-vf", "tpad=start=14:color=blue", "-c:v", "libx264", args.master]);
  await exportSidecars({ input: original, outputDir: dir, name, bins, persistentText: "持续标识" });
  writeFileSync(join(dir, name + ".en.srt"), "stale subtitle");
  const { sidecar, persistentText } = offsetFilmSubtitles({ ...args, introSeconds: 14 / 24 });
  assert.equal(sidecar.srt, null);
  assert.equal(persistentText.startSeconds, .58); assert.equal(persistentText.endSeconds, 2.09);
  assert.ok(persistentText.startSeconds <= 14 / 24 && persistentText.endSeconds >= 50 / 24);
  assert.deepEqual(readdirSync(sidecar.dir).sort(), [name + ".subtitle-manifest.json", name + ".zh.ass"]);
  const timeline = json(sidecar.manifest).timeline;
  assert.deepEqual([timeline.first, timeline.last, timeline.cues], [null, null, 0]);
  assert.equal((await args.quality.flush()).length, 1);
});

function fixture(t) {
  const root = temp(t), dir = mkdtempSync(join(root, "sidecar-")), args = input(root, dir);
  writeFileSync(args.master, "master before mux");
  const files = [[".zh.srt", "\uFEFF1\r\n00:59:59,750 --> 01:00:00,500\r\nLiteral 00:00:00,000 --> 00:00:00,123\r\n"],
    [".zh.ass", "[Events]\nDialogue: 0,0:59:59.75,1:00:00.50,Sub,n,0,0,0,,sample, with comma\n"],
    [".vtt", "WEBVTT\nNOTE Header\n\n1\n00:59:59.750 --> 01:00:00.500\nTime\n"]].map(([suffix, content]) => {
    writeFileSync(join(dir, name + suffix), content);
    return { path: name + suffix, bytes: Buffer.byteLength(content), sha256: sha(content), format: suffix.split(".").at(-1) };
  });
  const doc = { name, files, schemaVersion: "workloom.subtitle-sidecar/v1", timeline: { cues: 1, secondaryCues: 0, readback: { ass: true } },
    checks: [{ kind: "timeline_readback", ok: true }] };
  writeFileSync(args.sidecar.manifest, JSON.stringify(doc));
  return { ...args, introSeconds: 14 / 24 };
}

test("FilmCoverSubtitle uses frame-quantized insertion, with millisecond SRT/VTT and centisecond ASS across hours", async t => {
  const args = fixture(t);
  const { sidecar } = offsetFilmSubtitles(args);
  assert.equal(text(sidecar.srt), "\uFEFF1\r\n01:00:00,333 --> 01:00:01,083\r\nLiteral 00:00:00,000 --> 00:00:00,123\r\n");
  assert.match(text(join(sidecar.dir, name + ".vtt")), /01:00:00\.333 --> 01:00:01\.083/u);
  assert.match(text(sidecar.ass), /1:00:00\.33,1:00:01\.08,Sub,n,0,0,0,,sample, with comma/u);
  assert.equal((await args.quality.flush()).length, 1);
});

test("FilmCoverSubtitle zero-duration overlay never reads, writes or retimes any files", () => {
  const sidecar = { dir: "/not-read" };
  assert.equal(offsetFilmSubtitles({ sidecar, introSeconds: 0 }).sidecar, sidecar);
  for (const introSeconds of [-1, NaN, Infinity, "0.6", undefined]) {
    assert.throws(() => offsetFilmSubtitles({ sidecar, introSeconds }), /BAD_OFFSET/u);
  }
});

for (const reason of ["changed", "untrusted-name", "symlink", "bad-clock", "missing-ass", "missing-manifest"]) {
  test("FilmCoverSubtitle rejects " + reason + " without a completed receipt", async t => {
    const args = fixture(t), src = args.sidecar, doc = json(src.manifest);
    if (reason === "changed") writeFileSync(src.srt, "not the original file");
    if (reason === "untrusted-name") doc.files[0].path = "../private.srt";
    if (reason === "symlink") { rmSync(src.srt); symlinkSync(args.master, src.srt); }
    if (reason === "missing-ass") doc.files.splice(1, 1);
    if (reason === "bad-clock") {
      const broken = text(src.srt).replace("00:59", "00:65");
      writeFileSync(src.srt, broken); doc.files[0].sha256 = sha(broken);
    }
    writeFileSync(src.manifest, JSON.stringify(doc));
    if (reason === "missing-manifest") src.manifest = null;
    assert.throws(() => offsetFilmSubtitles(args), /FILM_COVER_SUBTITLE_/u);
    assert.deepEqual(await args.quality.flush(), []);
  });
}
