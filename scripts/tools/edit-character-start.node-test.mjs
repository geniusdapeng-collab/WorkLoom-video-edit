import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const command = "scripts/tools/edit-character-start.mjs";
function probe(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "character-onboarding-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return (args, env = {}, expected = 0) => {
    const result = spawnSync(process.execPath, args, {
      cwd: root, encoding: "utf8", timeout: 5000,
      env: { ...process.env, CI: "", HOME: home, BUNDLES_ROOT: "", ...env },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stderr);
    return expected ? result.stderr : result.stdout;
  };
}
test("first local install and launch guide agents without taking over stdin or changing a checkout", t => {
  const run = probe(t);
  const info = JSON.parse(run([command]));
  assert.equal(info.state, "new");
  assert.equal(info.defaultId, "li-dapeng");
  for (const args of [[command, "--first-run"], ["scripts/postinstall-note.js"], ["scripts/dev-note.js"]]) {
    const text = run(args);
    assert.match(text, /李大鹏/);
    assert.match(text, /\$edit-character/);
    assert.match(text, /\/edit-character/);
    assert.doesNotMatch(run(args, { CI: "1" }), /edit-character/);
  }
  assert.match(run([command, "--guide"]), /name: edit-character/);
  assert.match(run([command, "--unknown"], {}, 1), /人物引导失败/);
  assert.match(run([command, "--skip", "extra"], {}, 1), /人物引导失败/);
  assert.equal(existsSync(resolve(info.local, "..")), false);
});
test("skip is remembered, explicit guide still works, deployment wins over local choices", t => {
  const run = probe(t);
  for (let i = 0; i < 2; i++) assert.equal(JSON.parse(run([command, "--skip"])).state, "skipped");
  assert.equal(run([command, "--first-run"]), "");
  assert.doesNotMatch(run(["scripts/dev-note.js"]), /edit-character/);
  assert.match(run([command, "--guide"]), /name: edit-character/);
  const env = { BUNDLES_ROOT: join(root, "bundles") };
  assert.equal(JSON.parse(run([command, "--status"], env)).state, "deployment");
  assert.equal(run([command, "--first-run"], env), "");
  assert.match(run([command], { BUNDLES_ROOT: join(root, "missing-bundles") }, 1), /人物引导失败/);
});
