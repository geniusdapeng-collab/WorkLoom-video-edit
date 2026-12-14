import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { assertPngBytes, live2dInventory, stageLive2d } from "./live2d-runtime.mjs";

const root = resolve(import.meta.dirname, "..");
const input = join(root, "apps/web/public/live2d");
const shizuku = "shizuku/shizuku.model.json";
const badMotion = "shizuku/motions/idle/idle_03.mtn";
function fixture(t) {
  const output = mkdtempSync(join(tmpdir(), "model 输出-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  cpSync(input, output, { recursive: true });
  return output;
}

test("PNG covers every tracked asset, including historical files outside the bundle index", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0").filter(file => /\.png$/iu.test(file));
  assert.ok(files.length > 0);
  for (const file of files) assertPngBytes(readFileSync(join(root, file)), file);
  const jpeg = Buffer.alloc(64);
  jpeg.writeUInt32BE(0xffd8ffe0);
  assert.throws(() => assertPngBytes(jpeg, "fake.png"), /fake\.png/u);
  assert.throws(() => assertPngBytes(Buffer.alloc(0), "empty.png"), /empty\.png/u);
});

test("desktop public/dist expose only real clips, leaving the governed model snapshot intact", t => {
  const runtime = mkdtempSync(join(tmpdir(), "runtime 素材-"));
  t.after(() => rmSync(runtime, { recursive: true, force: true }));
  const before = live2dInventory(input);
  assert.deepEqual(before.models.sort(), ["mao/Mao.model3.json", shizuku]);
  assert.throws(() => stageLive2d(before, input), /LIVE2D_ASSET_INVALID/u);
  const copies = ["public", "dist"].map(type => join(runtime, "apps/web", type, "live2d"));
  for (const copy of copies) cpSync(input, copy, { recursive: true });
  // The dist side can already be sanitized by Vite.
  stageLive2d(before, copies[1]);
  execFileSync(process.execPath, [join(root, "scripts/live2d-runtime.mjs"), runtime]);
  for (const output of copies) {
    const after = live2dInventory(output);
    assert.equal(after.digest, before.digest);
    assert.equal(existsSync(join(output, badMotion)), false);
    const model = JSON.parse(readFileSync(join(output, shizuku)));
    assert.deepEqual(Object.keys(model.motions), ["idle", "tap_body"]);
    assert.equal(model.motions.idle.length, 3);
    assert.equal(model.motions.tap_body.length, 3);
    for (const clip of Object.values(model.motions).flat()) assert.equal("sound" in clip, false);
  }
  assert.deepEqual(live2dInventory(input), before);
});

test("unknown placeholder, missing motion, damaged model3 and drift in staged content stop the build", t => {
  const output = fixture(t);
  const original = live2dInventory(input);
  const failures = [
    [badMotion, "new server error"],
    ["shizuku/motions/idle_00.mtn", null],
    ["mao/motions/mtn_01.motion3.json", "{}"],
    ["mao/Mao.model3.json", JSON.stringify({ FileReferences: { Textures: [] } })],
    ["mao/Mao.cdi3.json", '{"changed":true}'],
  ];
  for (const [file, corruption] of failures) {
    const path = join(output, file);
    if (corruption === null) rmSync(path);
    else writeFileSync(path, corruption);
    assert.throws(() => stageLive2d(original, output), /LIVE2D_ASSET_INVALID|ENOENT/u, file);
    cpSync(join(input, file), path);
  }
  if (process.platform !== "win32") {
    const path = join(output, badMotion);
    rmSync(path);
    symlinkSync(join(input, badMotion), path);
    assert.throws(() => stageLive2d(original, output), /LIVE2D_ASSET_INVALID/u);
  }
});

test("an unknown model cannot silently drop a missing sound or read outside its directory", t => {
  const output = fixture(t);
  const model = JSON.parse(live2dInventory(input).model);
  for (const sound of ["sounds/unknown.mp3", "../mao/Mao.moc3"]) {
    model.motions.tap_body[0].sound = sound;
    writeFileSync(join(output, shizuku), JSON.stringify(model));
    assert.throws(() => live2dInventory(output), /LIVE2D_ASSET_INVALID|ENOENT/u);
  }
});
