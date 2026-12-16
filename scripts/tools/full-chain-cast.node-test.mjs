/** Exercise real, offline plate prompts and diagnostics, never a provider request. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const root = resolve(import.meta.dirname, "../..");
const person = { shotId: "S1", duration: 5, scene: "日出，主角抬眼看向山巅。", subject: { kind: "person", count: 1 } };
const landscape = { shotId: "S2", duration: 5, scene: "朝阳照亮山巅，无人空镜。" };

function preview(t, source, { strict = false, failure, profile } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "film-cast-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (profile) {
    const archive = join(dir, "library", "custom");
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, "profile.json"), JSON.stringify(profile));
  }
  const input = join(dir, "source.json");
  writeFileSync(input, JSON.stringify({ title: "山间", shots: [person], ...source }));
  const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/full-chain-film.mts",
    "--shots", input, "--project", "cast", "--work-dir", dir, "--out", join(dir, "out"),
    "--library", join(dir, "library"), "--product-library", join(dir, "products"),
    "--real-person-library", join(dir, "assets"), "--keys-file", join(dir, "no-credentials"),
    "--route-kind", "narrative", "--stages", "plates", "--dry-run", ...(strict ? ["--strict-source-cast"] : [])],
  { cwd: root, encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, LLM_PROVIDER: "mock", WORKLOOM_FILM_BUDGET_RELAY: "1" } });
  if (run.error) throw run.error;
  if (failure) {
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, failure);
    return;
  }
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const { records } = JSON.parse(readFileSync(join(dir, "logs/cast/stage-summary.json"), "utf8"));
  const frames = records.filter(row => row.stage === "keyframe");
  assert.ok(frames.length > 0 && frames.every(row => row.invoked === false && row.evidence.dryRun));
  return { log: run.stdout, prompts: frames.map(row => row.evidence.prompt) };
}

test("未点名单人镜使用 1 号李大鹏，空镜不写入人物或服装", t => {
  const { log, prompts } = preview(t, { shots: [person, landscape] });
  assert.match(log, /使用系统默认模特：李大鹏（li-dapeng，1 号）/);
  assert.match(prompts[0], /角色：李大鹏/);
  assert.match(prompts[0], /一位男性/);
  assert.match(prompts[0], /深炭灰圆领针织衫/);
  assert.doesNotMatch(prompts[0], /一位male|女性|。发型/);
  assert.doesNotMatch(prompts[1], /李大鹏|深炭灰圆领针织衫/);
});
for (const [ordinal, alias, name] of [[1, "Genius", "李大鹏"], [2, "二号模特", "陈卓"], [3, "3号模特", "林予安"], [4, "四号模特", "李英子"]]) {
  test(`明确选用 ${ordinal} 号 ${alias}，保留点名记录`, t => {
    const { log, prompts } = preview(t, { character: { name: alias } });
    assert.ok(log.includes(`角色档案：${name}（`));
    assert.ok(log.includes(`，${ordinal} 号）`));
    assert.doesNotMatch(log, /未显式指定模特/);
    assert.ok(prompts[0].includes(`角色：${name}`));
    if (ordinal !== 1) assert.match(prompts[0], /女性/);
  });
}
test("仅在镜头卡点名英子，不混用默认人物外貌", t => {
  const { log, prompts } = preview(t, { shots: [{ ...person, character: "英子" }] });
  assert.match(log, /角色档案：李英子/);
  assert.match(prompts[0], /机车夹克/);
  assert.doesNotMatch(prompts[0], /男性|女性（虚构设定）女性/);
});
test("项目和镜头卡指定不同人物时不混用两人外貌", t => {
  preview(t, { character: { id: "li-dapeng" }, shots: [{ ...person, character: "李英子" }] },
    { failure: /PORTRAIT_CAST_UNSUPPORTED/ });
});
test("无人片不加载默认人物，旁白不触发出镜", t => {
  const { log } = preview(t, { shots: [{ ...landscape, dialogue: [{ speaker: "李大鹏", text: "早上好" }] }] });
  assert.doesNotMatch(log, /使用系统默认模特|角色档案：李大鹏/);
});
test("自定义档案不凭空推测性别", t => {
  const profile = { id: "guest", name: "来客", appearance: { face: "自然眉形" } };
  const { prompts } = preview(t, { character: { id: profile.id } }, { profile });
  assert.match(prompts[0], /自然眉形/);
  assert.doesNotMatch(prompts[0], /男性|女性/);
});
test("未建档身份与不在清单内的编号均不能换成默认人物", t => {
  for (const character of [{ id: "missing" }, { name: "11号模特" }]) {
    preview(t, { character }, { failure: /SOURCE_CAST_LIBRARY_MISMATCH/ });
  }
});
test("严格选角沿用冻结 ID，即使原角色现已调至 4 号", t => {
  const characters = [{ id: "young-rider-01" }];
  const metadata = { builtinCharacterSelection: { mode: "builtin", characters } };
  const { log } = preview(t, { characters, metadata }, { strict: true });
  assert.match(log, /角色档案：李英子/);
  preview(t, { character: { id: "li-dapeng" }, metadata }, { strict: true, failure: /SOURCE_CAST_LIBRARY_MISMATCH/ });
});
