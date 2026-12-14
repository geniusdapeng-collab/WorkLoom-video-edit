/** Offline CLI and measured-dimension cases. Never issue generation tasks or construct video substitutes. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript-governance";

const root = resolve(import.meta.dirname, "../..");
const cli = join(root, "scripts/tools/full-chain-film.mts");
const reason = "独立服务原片逐镜留存服务回执，未签发本地 Film 生成回执";
function run(t, { resolution = "480p", aspect = "16:9", post = true, stages = "compose,master", dry = true, extra = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "film 原生后期-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, "work"), out = join(dir, "delivery"), doc = join(dir, "shots.json");
  // Same isolated S1 card shape as the CLI regression fixture. No media, credentials or service receipts.
  const body = JSON.stringify({ aspect, resolution, durationSeconds: 30, eraProfile: { storyDate: "2026-10-07" },
    shots: [{ shotId: "S1", duration: 30, scene: "旧稿场景", dialogue: [] }] });
  writeFileSync(doc, body);
  const result = spawnSync(process.execPath, ["--import", "tsx", cli,
    "--shots", doc, "--work-dir", work, "--out", out, "--project", "OFFLINE-P1",
    "--real-person-library", dir, "--product-library", dir,
    ...(post ? ["--assembly-mode", "post-only", "--assembly-reason", reason] : []),
    "--stages", stages, "--fps", "24", "--frame-interp", "fps", "--xfade", "0", "--native-audio", "1",
    "--color-mode", "preserve", "--no-title-card", "--no-open-with-cover", "--no-bgm", "--no-danmaku",
    "--no-sfx", "--no-hook-sfx", ...(dry ? ["--dry-run"] : []), ...extra],
  { cwd: root, env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH, WORKLOOM_FILM_BUDGET_RELAY: "1",
    WL_FFMPEG: join(dir, "absent-ffmpeg"), WL_FFPROBE: join(dir, "absent-ffprobe") }, encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(readFileSync(doc, "utf8"), body);
  assert.equal(existsSync(join(out, "current.json")), false);
  assert.equal(existsSync(join(work, "video-submissions")), false);
  return { ...result, work };
}

for (const [name, options, expected] of [
  ["480p archive", {}, /480p .*480p \(854x480\)@24fps/],
  ["explicit CLI and portrait", { resolution: "720p", aspect: "9:16", extra: ["--resolution", "480p"] }, /480p .*480p \(480x854\)@24fps/],
  ["square", { aspect: "1:1" }, /480p .*480p \(480x480\)@24fps/],
  ["portrait 4:5", { aspect: "4:5" }, /480p .*480p \(480x600\)@24fps/],
  ["legacy 720p", { post: false, resolution: "720p" }, /720p .*720p \(1280x720\)@24fps/],
  ["legacy UHD", { post: false, resolution: "2160p" }, /1080p .*2160p \(3840x2160\)@24fps/],
]) test(`dry-run parses ${name} without generating`, t => {
  const result = run(t, options);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, expected);
  assert.match(result.stdout, /阶段：compose → master/);
  const ledger = readFileSync(join(result.work, "logs", "OFFLINE-P1", "stages.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(ledger.some(({ stage }) => ["shot", "voice", "material-gen", "keyframe", "compose", "master"].includes(stage)), false);
});

for (const [name, options, expected] of [
  ["implicit generation", { post: false }, /--resolution 不支持 480p/],
  ["CLI generation", { post: false, resolution: "720p", extra: ["--resolution", "480p"] }, /--resolution 不支持 480p/],
  ["missing reason", { post: false, extra: ["--assembly-mode", "post-only"] }, /--assembly-reason/],
  ["unsupported aspect", { aspect: "21:9" }, /不支持画幅/],
  ["mixed generation", { stages: "videos,compose" }, /NATIVE_480P_POST_STAGES_REQUIRED/],
  ["material generation", { stages: "material-gen,master" }, /NATIVE_480P_POST_STAGES_REQUIRED/],
  ["no source inspection", { stages: "subtitle" }, /NATIVE_480P_POST_STAGES_REQUIRED/],
  ["voice replacement", { stages: "voice,master", extra: ["--unified-narration"] }, /NATIVE_480P_POST_STAGES_REQUIRED/],
  ["narration alias", { extra: ["--narration-unified"] }, /NATIVE_480P_POST_STAGES_REQUIRED/],
  ["enhancement", { extra: ["--enhance"] }, /NATIVE_480P_QUALITY_CONFLICT/],
  ["enhancement directory", { extra: ["--enhance-engine-dir", "unused"] }, /NATIVE_480P_QUALITY_CONFLICT/],
  ["UHD", { extra: ["--quality", "uhd"] }, /NATIVE_480P_QUALITY_CONFLICT/],
  ["HD", { extra: ["--quality", "hd"] }, /NATIVE_480P_QUALITY_CONFLICT/],
  ["partial set", { extra: ["--only", "S1"] }, /SELECTED_SHOTS_POST_SCOPE/],
]) test(`rejects ${name} before creating a work directory`, t => {
  const result = run(t, options);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, expected);
  assert.equal(existsSync(result.work), false);
});
test("a real post-only invocation with no source fails before composition or publication", t => {
  const result = run(t, { dry: false });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /COMPOSE_INPUT_FAILED: current original source missing: S1/);
});

// Execute the actual pinning function with controlled probe facts. This does not assert media acceptance.
const source = ts.createSourceFile("full-chain-film.mts", readFileSync(cli, "utf8"), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
const pin = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "pinGenerationSources");
assert.ok(pin);
const code = ts.transpileModule(pin.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function dimensions(rows, { native = true, audio = "1", args = ["--resolution", "480p"] } = {}) {
  const output = { width: 854, height: 480 };
  const files = rows.map((_, i) => `S${i + 1}`), preserved = [];
  const messages = [];
  const context = { OUTPUT_SIZE: output, ASPECT: "16:9", log: message => messages.push(message),
    NATIVE_480P_ASSEMBLY: native, REQUESTED_NATIVE_AUDIO: audio,
    generationNativeResolution: null, generationQuality: { preserveSource: (file, id) => preserved.push([file, id]) },
    rhythmMediaFacts: file => rows[files.indexOf(file)], FFPROBE: "disabled", existsSync: file => files.includes(file),
    process: { argv: args }, files, flag: name => args.includes(name), arg: () => "" };
  vm.runInNewContext(`${code}\npinGenerationSources(files, files);`, context, { timeout: 1000 });
  assert.deepEqual(preserved, files.map(id => [id, id]));
  if (native) assert.ok(messages[0].includes(`${output.width}x${output.height}`));
  return output;
}
const facts = (width, height = 480, hasAudio = true) => ({ width, height, hasAudio });
test("preserves one consistent native canvas, including encoder alignment, on either input path", () => {
  for (const width of [832, 848, 854, 864]) {
    for (const args of [[], ["--resolution", "480p"]]) {
      assert.deepEqual(dimensions([facts(width), facts(width)], { args }), { width, height: 480 });
    }
  }
});
test("rejects mixed, wrong-aspect, non-480p or odd axes, even with resize overrides", () => {
  for (const rows of [[facts(832), facts(854)], [facts(640)], [facts(1280, 720)], [facts(853)], [facts(480, 854)]]) {
    assert.throws(() => dimensions(rows, { args: ["--allow-downscale", "--allow-reframe"] }), /NATIVE_480P_SOURCE_MISMATCH/);
  }
});
test("explicit native sound cannot silently fall back to generated silence", () => {
  assert.throws(() => dimensions([facts(854), facts(854, 480, false)]), /NATIVE_480P_AUDIO_MISSING: S2/);
  assert.deepEqual(dimensions([facts(854, 480, false)], { audio: "0" }), { width: 854, height: 480 });
});
test("legacy unpinned output still pads odd native axes", () => {
  assert.deepEqual(dimensions([facts(719, 1279)], { native: false, args: [] }), { width: 720, height: 1280 });
});
test("single native master discloses the external sources, reason and missing local receipts", () => {
  const candidates = [];
  function visit(node) {
    if (ts.isObjectLiteralExpression(node) && node.properties.some(prop =>
      ts.isPropertyAssignment(prop) && prop.name.getText(source) === "masterOnly" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword)) {
      candidates.push(...node.properties.filter(prop => ts.isSpreadAssignment(prop) && prop.getText(source).includes("shotReceiptsMissing")));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.equal(candidates.length, 1);
  const expression = candidates[0].expression.getText(source);
  const assembly = native => JSON.parse(vm.runInNewContext(`JSON.stringify(${expression})`, {
    NATIVE_480P_ASSEMBLY: native, serviceSources: null, POST_ONLY_REASON: reason, postOnlyMissingReceipts: ["S1", "S2"],
  }, { timeout: 1000 }));
  assert.deepEqual(assembly(true), { assembly: { mode: "post-only", reason, shotReceiptsMissing: ["S1", "S2"] } });
  assert.deepEqual(assembly(false), {});
});
