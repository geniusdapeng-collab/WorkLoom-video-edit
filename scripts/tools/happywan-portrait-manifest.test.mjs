import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { canonicalBundleArtifactPayload, parseBundleManifest } from "../../packages/industry-contract/dist/index.js";

const repo = resolve(import.meta.dirname, "../..");
const tool = "scripts/tools/happywan-portrait-manifest.mts";
const catalog = join(repo, "bundles/ai-video");
const archive = "library/characters/model-04-li-dapeng";
const angles = ["front", "threeQuarter", "closeup", "side"];
const sourceFiles = Object.fromEntries(angles.map(angle => [angle, "portraits/v1/li-dapeng-" + angle + ".jpg"]));
const decision = {
  tenantId: "test-tenant", workspaceId: "test-workspace", taskId: "offline-test",
  characterId: "li-dapeng", version: 1, modelId: "happywan", purpose: "video-reference-only",
  ownerStatement: "离线软件测试夹具，禁止真实供应商调用及发布。",
  rawIntent: "李大鹏出镜，测试「四图复用」\n原话保持不变。",
};
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const invalid = "HAPPYWAN_PORTRAIT_MANIFEST_INVALID: ";
const conflict = invalid + "已有清单，禁止覆盖\n";

function fixture(t, changes = {}) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "happywan-manifest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, "测试 授权.json"), out = join(root, "清单.json");
  writeFileSync(input, JSON.stringify({ ...decision, ...changes }), { mode: 0o600, flag: "wx" });
  // Pass no service configuration, keys, user-selected bundles or project identifiers from the host.
  const env = { HOME: root, NODE_ENV: "test", PII_SALT: randomUUID(), BUNDLES_ROOT: join(repo, "bundles") };
  function run(args = [tool, "--decision", input, "--out", out], extraEnv = {}) {
    return new Promise((accept, reject) => {
      execFile(process.execPath, ["--import", "tsx", ...args], {
        cwd: repo, env: { ...env, ...extraEnv }, timeout: 30_000, encoding: "utf8",
      }, (error, stdout, stderr) => {
        if (error && error.code !== 1) return reject(error);
        accept({ code: error?.code ?? 0, stdout, stderr });
      });
    });
  }
  return { root, input, out, env, run };
}

function assertRejected(result, out) {
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.ok([invalid + "检查路径、权限和 JSON\n", invalid + "核对角色、版本、四张原图及授权范围\n"].includes(result.stderr),
    "失败只允许返回脱敏错误，不能泄漏路径、授权、原话、资产或堆栈");
  assert.equal(existsSync(out), false);
}

function receipt(relative) {
  const path = join(catalog, relative), bytes = readFileSync(path);
  return { path, realPath: realpathSync(path), bytes: bytes.length, sha256: hash(bytes) };
}

test("CLI binds the public catalog's exact four JPEGs and returns only the character and manifest hash", async t => {
  const { input, out, run } = fixture(t);
  const original = readFileSync(input);
  // Trailing JSON whitespace exercises the byte limit independently of UTF-8 character count.
  writeFileSync(input, Buffer.concat([original, Buffer.alloc(65536 - original.length, 0x20)]));
  const before = Date.now();
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  const bytes = readFileSync(out), sha256 = hash(bytes);
  assert.equal(result.stdout, JSON.stringify({ character: decision.characterId, constraints: { portraitReuseSha256: sha256 } }) + "\n");
  const stat = lstatSync(out);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid());
  assert.equal(stat.mode & 0o777, 0o600);
  const manifest = JSON.parse(bytes), selectedAt = manifest.approvedSelection.selectedAt;
  assert.ok(Date.parse(selectedAt) >= before && Date.parse(selectedAt) <= Date.now());
  const profile = receipt(join(archive, "profile.json"));
  const set = readJson(profile.path).portraitSets.find(item => item.version === decision.version);
  const files = Object.fromEntries(angles.map(angle => [angle, receipt(join(archive, sourceFiles[angle]))]));
  assert.deepEqual(Object.keys(manifest.characters[0].files), angles);
  assert.equal(new Set(Object.values(files).map(file => file.sha256)).size, 4);
  const { characterId, version, rawIntent, ...consent } = decision;
  assert.deepEqual(manifest, {
    schemaVersion: "workloom.portrait-reuse-manifest/v1",
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", ...consent },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent, selectedVersion: version, expectedPortraits: 4, selectedAt },
    characters: [{ id: characterId, name: "李大鹏", version, authorization: { status: "real-authorized" }, profile, files, wardrobe: set.wardrobe }],
  });

  // Exercise the server consumer in an isolated process. A changed task or digest must fail.
  const check = await run(["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { loadPortraitReuseManifest } from "./apps/server/src/video/portrait-reuse-acceptance.ts";
    const { HR_PORTRAIT_REUSE_MANIFEST: path, HR_REAL_PORTRAIT_MANIFEST_SHA256: digest } = process.env;
    assert.equal(loadPortraitReuseManifest(path, digest).manifestSha256, digest);
    assert.throws(() => loadPortraitReuseManifest(path, "0".repeat(64)), /PORTRAIT_REUSE_UNVERIFIED/);
    process.env.HR_REAL_PORTRAIT_TASK_ID = "another-task";
    assert.throws(() => loadPortraitReuseManifest(path, digest), /REAL_PORTRAIT_UNVERIFIED/);
  `], { HR_PORTRAIT_REUSE_MANIFEST: out, HR_REAL_PORTRAIT_MANIFEST_SHA256: sha256, HR_REAL_PORTRAIT_TASK_ID: decision.taskId });
  assert.deepEqual(check, { code: 0, stdout: "", stderr: "" });
});

for (const [label, changes] of [
  ["missing tenant", { tenantId: undefined }], ["blank workspace", { workspaceId: " " }],
  ["non-text task", { taskId: 1 }], ["omitted statement", { ownerStatement: undefined }],
  ["blank statement", { ownerStatement: " \n" }], ["blank intent", { rawIntent: " " }],
  ["wrong model", { modelId: "other" }], ["publishing", { purpose: "publish" }],
  ["supplied files", { files: ["private.jpg"] }], ["fractional version", { version: 1.25 }],
  ["zero version", { version: 0 }], ["nonexistent version", { version: 99999 }],
  ["name instead of ID", { characterId: "李大鹏" }], ["unknown ID", { characterId: "sensitive-test-selector" }],
  ["conflicting actor", { rawIntent: "李英子出镜。" }], ["no actor", { rawIntent: "全片无人。" }],
  ["synthetic profile", { characterId: "young-rider-01", version: 2, rawIntent: "李英子出镜。" }],
]) {
  test("rejects " + label + " without producing a manifest or disclosing inputs", async t => {
    const { run, out } = fixture(t, changes);
    assertRejected(await run(), out);
  });
}

test("rejects malformed, oversized, linked and non-private decisions", async t => {
  const { root, input, out, run } = fixture(t);
  const original = readFileSync(input);
  for (const bytes of ["", '{"private-canary":', Buffer.concat([original, Buffer.alloc(65537 - original.length, 0x20)])]) {
    writeFileSync(input, bytes);
    assertRejected(await run(), out);
  }
  writeFileSync(input, original);
  chmodSync(input, 0o640);
  assertRejected(await run(), out);
  chmodSync(input, 0o600);
  const alias = join(root, "alias.json");
  symlinkSync(input, alias);
  assertRejected(await run([tool, "--decision", alias, "--out", out]), out);
  linkSync(input, join(root, "second.json"));
  assertRejected(await run(), out);
  assert.deepEqual(readFileSync(input), original);
});

test("rejects non-canonical paths, exposed directories and unknown CLI arguments", async t => {
  const { root, input, out, run } = fixture(t);
  const dir = join(root, "exposed"), alias = join(root, "linked");
  mkdirSync(dir);
  chmodSync(dir, 0o750);
  copyFileSync(input, join(dir, "input.json"));
  symlinkSync(root, alias);
  for (const [from, to] of [
    [join(dir, "input.json"), out], [input, join(dir, "out.json")],
    [input, join(alias, "out.json")], [root + "/./测试 授权.json", out],
  ]) assertRejected(await run([tool, "--decision", from, "--out", to]), to);
  assertRejected(await run([tool, "--out", out]), out);
  assertRejected(await run([tool, "--decision", input, "--out", out, "--files", "private-canary"]), out);
});

test("concurrent writers cannot replace an existing manifest or write through an output symlink", async t => {
  const { root, input, out, run } = fixture(t);
  const results = await Promise.all([run(), run()]);
  const bytes = readFileSync(out);
  const success = JSON.stringify({ character: decision.characterId, constraints: { portraitReuseSha256: hash(bytes) } }) + "\n";
  assert.deepEqual(results.sort((a, b) => a.code - b.code), [
    { code: 0, stdout: success, stderr: "" }, { code: 1, stdout: "", stderr: conflict },
  ]);
  const linked = join(root, "linked-output");
  symlinkSync(out, linked);
  assert.deepEqual(await run([tool, "--decision", input, "--out", linked]), { code: 1, stdout: "", stderr: conflict });
  assert.ok(lstatSync(linked).isSymbolicLink());
  assert.deepEqual(readFileSync(out), bytes);
});

// Use detached copies in a private candidate bundle for destructive cases. Re-seal metadata
// changes so a rejection cannot just be a stale bundle digest. No production files are edited.
function detachedCatalog(root) {
  const dir = join(root, "ai-video"), source = join(catalog, archive), target = join(dir, archive);
  mkdirSync(join(target, "portraits/v1"), { recursive: true });
  const registry = readJson(join(catalog, "library/characters/registry.json"));
  const model = registry.models.find(item => item.id === decision.characterId);
  const actor = readJson(join(source, "profile.json"));
  actor.ordinal = 1;
  const set = actor.portraitSets.find(item => item.version === decision.version);
  set.angles = angles;
  set.files = sourceFiles;
  actor.portraitSets = [set];
  for (const file of Object.values(set.files)) copyFileSync(join(source, file), join(target, file));
  const registryPath = "library/characters/registry.json";
  writeFileSync(join(dir, registryPath), JSON.stringify({ schemaVersion: registry.schemaVersion,
    defaultModel: actor.id, models: [{ ...model, ordinal: 1 }] }));
  const template = readJson(join(catalog, "bundle.json"));
  const seal = (profile, omit) => {
    writeFileSync(join(target, "profile.json"), JSON.stringify(profile));
    const library = [registryPath, archive + "/profile.json", ...angles.filter(key => key !== omit).map(key => archive + "/" + set.files[key])];
    const assets = Object.fromEntries(library.map(path => [path, hash(readFileSync(join(dir, path)))]));
    const manifest = parseBundleManifest({ ...template, workloom: { ...template.workloom, status: "candidate", provides: { library } },
      integrity: { algorithm: "sha256", digest: "0".repeat(64), assets } });
    manifest.integrity.digest = hash(canonicalBundleArtifactPayload(manifest));
    writeFileSync(join(dir, "bundle.json"), JSON.stringify(manifest));
  };
  return { actor, seal, front: join(target, set.files.front), side: join(target, set.files.side), ledger: join(target, "gates.jsonl") };
}

for (const [label, patch] of [
  ["non-boolean activation", { active: "false" }],
  ["missing wardrobe hash", { wardrobeHash: undefined }],
  ["changed wardrobe", { wardrobe: { id: "w1", name: "未封存的造型" } }],
  ["legacy filename fallback", { files: undefined }],
  ["missing angle record", { files: { ...sourceFiles, side: undefined } }],
]) {
  test("rejects a re-sealed candidate with " + label, async t => {
    const { root, out, run, env } = fixture(t);
    env.BUNDLES_ROOT = join(root, "isolated");
    const { actor, seal } = detachedCatalog(env.BUNDLES_ROOT);
    seal({ ...actor, portraitSets: [{ ...actor.portraitSets[0], ...patch }] });
    assertRejected(await run(), out);
  });
}

test("a human veto applies only to its version and later machine evidence cannot override it", async t => {
  const { root, input, out, run, env } = fixture(t);
  env.BUNDLES_ROOT = join(root, "isolated");
  const { actor, seal, ledger } = detachedCatalog(env.BUNDLES_ROOT);
  seal(actor);
  const gate = { stepKey: "g5-portrait-confirm", projectId: "portrait:li-dapeng:v1" };
  const veto = { ...gate, via: "human", evidence: { basis: "human-review" }, approved: false };
  const writeRows = rows => writeFileSync(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  writeRows([{ ...veto, projectId: "portrait:li-dapeng:v2" }, { ...gate, via: "machine", approved: false }]);
  const baseline = await run([tool, "--decision", input, "--out", join(root, "baseline.json")]);
  assert.equal(baseline.code, 0, baseline.stderr);
  writeRows([veto, { ...gate, via: "machine", approved: true }]);
  assertRejected(await run(), out);
  writeRows([{ ...gate, via: "owner-acceptance", evidence: { basis: "explicit-owner-authorization" } }]);
  assertRejected(await run(), out);
});

test("rejects malformed, oversized and redirected decision ledgers even when not indexed by the bundle", async t => {
  const { root, out, run, env } = fixture(t);
  env.BUNDLES_ROOT = join(root, "isolated");
  const { actor, seal, ledger } = detachedCatalog(env.BUNDLES_ROOT);
  seal(actor);
  writeFileSync(ledger, '{"private-ledger-canary":');
  assertRejected(await run(), out);
  writeFileSync(ledger, " ".repeat(2_000_001));
  assertRejected(await run(), out);
  rmSync(ledger);
  const other = join(root, "other.jsonl");
  writeFileSync(other, "{}\n");
  symlinkSync(other, ledger);
  assertRejected(await run(), out);
});

test("rejects withdrawn, incomplete or expired authorization, inactive versions and substituted assets", async t => {
  const { root, input, out, run, env } = fixture(t);
  env.BUNDLES_ROOT = join(root, "isolated");
  const { actor, seal, front, side } = detachedCatalog(env.BUNDLES_ROOT);
  seal(actor);
  const baseline = await run([tool, "--decision", input, "--out", join(root, "baseline.json")]);
  assert.equal(baseline.code, 0, baseline.stderr);
  for (const patch of [{ status: "withdrawn" }, { evidence: " " }, { expiresAt: "2000-01-01T00:00:00Z" }, { expiresAt: "invalid" }]) {
    seal({ ...actor, authorization: { ...actor.authorization, ...patch } });
    assertRejected(await run(), out);
  }
  for (const patch of [{ active: false }, { status: "candidate" }, { source: "pure-t2i" }, { wardrobe: undefined }]) {
    seal({ ...actor, portraitSets: [{ ...actor.portraitSets[0], ...patch }] });
    assertRejected(await run(), out);
  }
  seal(actor, "side"); // Still exists on disk but not registered in the verified bundle.
  assertRejected(await run(), out);
  seal(actor);
  copyFileSync(front, side);
  assertRejected(await run(), out); // Stale hash.
  seal(actor);
  assertRejected(await run(), out); // Valid hash but duplicate image bytes.
  writeFileSync(side, Buffer.alloc(2048, 0x61));
  seal(actor);
  assertRejected(await run(), out); // Registered bytes but not a JPEG.
});
