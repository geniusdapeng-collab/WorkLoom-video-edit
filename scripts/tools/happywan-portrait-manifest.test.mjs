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
const core = ["front", "threeQuarter", "closeup", "side"];
const angles = [...core, "threeQuarterLeft", "sideLeft", "sideRight", "smile", "speaking", "laughing"];
const stored = [...angles, "thinking", "seated", "presenting", "laptop"];
const sourceFiles = Object.fromEntries(stored.map(angle => [angle, "portraits/v2/li-dapeng-" + angle + ".jpg"]));
const decision = {
  tenantId: "test-tenant", workspaceId: "test-workspace", taskId: "offline-test",
  characterId: "li-dapeng", version: 2, modelId: "happywan", purpose: "video-reference-only",
  ownerStatement: "离线软件测试夹具，禁止真实供应商调用及发布。",
  rawIntent: "李大鹏出镜，测试「多图复用」\n原话保持不变。",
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
  assert.ok([invalid + "检查路径、权限和 JSON\n", invalid + "核对角色、版本、原图及授权范围\n"].includes(result.stderr),
    "失败只允许返回脱敏错误，不能泄漏路径、授权、原话、资产或堆栈");
  assert.equal(existsSync(out), false);
}

function receipt(relative) {
  const path = join(catalog, relative), bytes = readFileSync(path);
  return { path, realPath: realpathSync(path), bytes: bytes.length, sha256: hash(bytes) };
}

test("CLI binds only the ten approved JPEGs from the fourteen-view v2 catalog in profile order", async t => {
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
  assert.deepEqual(set.angles, stored);
  assert.deepEqual(set.files, sourceFiles);
  assert.deepEqual(set.happyWanAngles, angles);
  assert.equal(set.wardrobe.id, "w2");
  const files = Object.fromEntries(angles.map(angle => [angle, receipt(join(archive, sourceFiles[angle]))]));
  assert.deepEqual(Object.keys(manifest.characters[0].files), angles);
  assert.equal(new Set(Object.values(files).map(file => file.sha256)).size, angles.length);
  const { characterId, version, rawIntent, ...consent } = decision;
  assert.deepEqual(manifest, {
    schemaVersion: "workloom.portrait-reuse-manifest/v1",
    realPersonConsent: { schemaVersion: "workloom.real-portrait-consent/v1", ...consent },
    approvedSelection: { schemaVersion: "workloom.portrait-reuse-selection/v1", rawIntent, selectedVersion: version, expectedPortraits: angles.length, selectedAt },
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

test("an unnamed lead resolves to the same verified profile as the task's explicit portrait authorization", async t => {
  const rawIntent = "拍一条17秒的烘焙短片，主角从烤箱里取出面包。";
  const { run, out } = fixture(t, { rawIntent });
  const prepared = await run();
  assert.equal(prepared.code, 0, prepared.stderr);
  const { constraints } = JSON.parse(prepared.stdout);
  const brief = { videoModelId: decision.modelId, duration: 17, aspectRatio: "16:9", constraints,
    productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true,
      openWithCover: false, titleCard: false, durationToleranceFrames: 1 } };
  const check = await run(["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { buildStudioInput } from "./scripts/tools/codex-video-workflow.mjs";
    import { resolveBuiltinCharacters } from "./apps/server/src/video/builtin-character-selection.ts";
    import { loadPortraitReuseManifest } from "./apps/server/src/video/portrait-reuse-acceptance.ts";
    const { intent, metadata } = buildStudioInput(${JSON.stringify(rawIntent)}, ${JSON.stringify(brief)});
    assert.equal(Object.hasOwn(metadata.brief, "character"), false);
    const selection = resolveBuiltinCharacters(intent, metadata);
    assert.deepEqual(selection.builtinIds, ["li-dapeng"]);
    const actor = selection.decision.characters[0];
    assert.equal(actor.ordinal, 1);
    const archive = loadPortraitReuseManifest(process.env.HR_PORTRAIT_REUSE_MANIFEST, metadata.brief.constraints.portraitReuseSha256);
    assert.equal(archive.approvedSelection.rawIntent, intent);
    const approved = archive.characters[0];
    assert.equal(approved.id, actor.id);
    assert.equal(approved.profile.path, actor.profilePath);
    assert.equal(approved.profile.sha256, actor.profileSha256);
  `], { HR_PORTRAIT_REUSE_MANIFEST: out, HR_REAL_PORTRAIT_MANIFEST_SHA256: hash(readFileSync(out)),
    HR_REAL_PORTRAIT_TASK_ID: decision.taskId });
  assert.deepEqual(check, { code: 0, stdout: "", stderr: "" });
});

for (const [label, changes] of [
  ["missing tenant", { tenantId: undefined }], ["blank workspace", { workspaceId: " " }],
  ["non-text task", { taskId: 1 }], ["omitted statement", { ownerStatement: undefined }],
  ["blank statement", { ownerStatement: " \n" }], ["blank intent", { rawIntent: " " }],
  ["wrong model", { modelId: "other" }], ["publishing", { purpose: "publish" }],
  ["supplied files", { files: ["private.jpg"] }], ["fractional version", { version: 1.25 }],
  ["zero version", { version: 0 }], ["nonexistent version", { version: 99999 }],
  ["retired v1", { version: 1 }], ["caller-selected angles", { happyWanAngles: core }],
  ["omitted actor in authorization", { characterId: undefined, rawIntent: "拍一条烘焙短片。" }],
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
  mkdirSync(join(target, "portraits/v2"), { recursive: true });
  const registry = readJson(join(catalog, "library/characters/registry.json"));
  const model = registry.models.find(item => item.id === decision.characterId);
  const actor = readJson(join(source, "profile.json"));
  actor.ordinal = 1;
  const set = actor.portraitSets.find(item => item.version === decision.version);
  actor.portraitSets = [set];
  for (const file of Object.values(set.files)) copyFileSync(join(source, file), join(target, file));
  const registryPath = "library/characters/registry.json";
  writeFileSync(join(dir, registryPath), JSON.stringify({ schemaVersion: registry.schemaVersion,
    defaultModel: actor.id, models: [{ ...model, ordinal: 1 }] }));
  const template = readJson(join(catalog, "bundle.json"));
  const registered = { ...sourceFiles };
  const seal = (profile, omit) => {
    writeFileSync(join(target, "profile.json"), JSON.stringify(profile));
    const library = [registryPath, archive + "/profile.json",
      ...Object.entries(registered).filter(([key]) => key !== omit).map(([, file]) => archive + "/" + file)];
    const assets = Object.fromEntries(library.map(path => [path, hash(readFileSync(join(dir, path)))]));
    const manifest = parseBundleManifest({ ...template, workloom: { ...template.workloom, status: "candidate", provides: { library } },
      integrity: { algorithm: "sha256", digest: "0".repeat(64), assets } });
    manifest.integrity.digest = hash(canonicalBundleArtifactPayload(manifest));
    writeFileSync(join(dir, "bundle.json"), JSON.stringify(manifest));
  };
  return { actor, registered, seal, target, front: join(target, set.files.front), side: join(target, set.files.side), ledger: join(target, "gates.jsonl") };
}

test("fifty selected JPEGs are preserved and fifty-one fail without truncation", async t => {
  const { root, out, run, env } = fixture(t);
  env.BUNDLES_ROOT = join(root, "isolated");
  const { actor, seal, target, registered } = detachedCatalog(env.BUNDLES_ROOT);
  const set = actor.portraitSets[0];
  // Vary the DC coefficient of a 512 x 512 grayscale JPEG fixture. No external codec or private image needed.
  for (let n = stored.length + 1; n <= 51; n++) {
    const key = "view" + n;
    set.angles.push(key);
    registered[key] = set.files[key] = "portraits/v2/li-dapeng-" + key + ".jpg";
    const dc = 64 + n;
    writeFileSync(join(target, registered[key]), Buffer.from([
      0xff, 0xd8, 0xff, 0xdb, 0, 67, 0, ...Array(64).fill(8),
      0xff, 0xc0, 0, 11, 8, 2, 0, 2, 0, 1, 1, 0x11, 0,
      0xff, 0xc4, 0, 21, 0, 1, 1, ...Array(14).fill(0), 0, 7,
      0xff, 0xc4, 0, 20, 0x10, 1, ...Array(15).fill(0), 0,
      0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0,
      0x80 | (dc >> 1), (dc & 1) << 7, ...Array(1023).fill(0), 0xff, 0xd9,
    ]));
  }
  set.happyWanAngles = set.angles.slice(0, 50);
  seal(actor);
  const result = await run();
  assert.equal(result.code, 0, result.stderr);
  const manifest = readJson(out);
  assert.deepEqual(Object.keys(manifest.characters[0].files), set.happyWanAngles);
  assert.equal(manifest.approvedSelection.expectedPortraits, 50);
  rmSync(out);
  set.happyWanAngles = [...set.angles];
  seal(actor);
  assertRejected(await run(), out);
});

test("omitting the selection retains four core images and optional views follow selection order only", async t => {
  const { root, out, run, env } = fixture(t);
  env.BUNDLES_ROOT = join(root, "isolated");
  const { actor, seal } = detachedCatalog(env.BUNDLES_ROOT);
  for (const selected of [undefined, [...core, "laughing", "smile", "sideLeft"]]) {
    actor.portraitSets[0].happyWanAngles = selected;
    seal(actor);
    const result = await run();
    assert.equal(result.code, 0, result.stderr);
    const manifest = readJson(out);
    assert.deepEqual(Object.keys(manifest.characters[0].files), selected ?? core);
    assert.equal(manifest.approvedSelection.expectedPortraits, (selected ?? core).length);
    rmSync(out);
  }
});

test("rejects unregistered and duplicate bytes beyond the core views, including archive-only files", async t => {
  const { root, out, run, env } = fixture(t);
  env.BUNDLES_ROOT = join(root, "isolated");
  const { actor, seal, target, front } = detachedCatalog(env.BUNDLES_ROOT);
  for (const angle of ["laughing", "laptop"]) {
    seal(actor, angle);
    assertRejected(await run(), out);
    const file = join(target, sourceFiles[angle]);
    const original = readFileSync(file);
    copyFileSync(front, file);
    seal(actor);
    assertRejected(await run(), out);
    writeFileSync(file, original);
  }
});

test("offline grant binds ten G5 copies, exact G6 ordering, hashes and byte counts, leaving an empty scene unbound", async t => {
  const { root, input, out, run, env } = fixture(t);
  const prepared = await run();
  assert.equal(prepared.code, 0, prepared.stderr);
  const projectId = "P-offline", { tenantId, workspaceId, modelId, taskId } = decision;
  const workDir = join(root, "workspaces", workspaceId);
  mkdirSync(workDir, { recursive: true });
  Object.assign(env, { HR_WORK_DIR: root, HR_PORTRAIT_REUSE_MANIFEST: out, HR_REAL_PORTRAIT_TASK_ID: taskId,
    HR_REAL_PORTRAIT_MANIFEST_SHA256: hash(readFileSync(out)), HAPPYWAN_WORKSPACE_ID: "ws-offline" });
  // Materialize the actual G5 index and project binding. No service, API keys or generation fallback.
  const copied = await run(["--input-type=module", "--eval", `
    import assert from "node:assert/strict";
    import { bindRealPortraitProject, loadPortraitReuseManifest } from "./apps/server/src/video/portrait-reuse-acceptance.ts";
    import { createPortraitRuntime } from "./packages/video-studio/src/portrait-runtime.ts";
    const { HR_PORTRAIT_REUSE_MANIFEST: file, HR_REAL_PORTRAIT_MANIFEST_SHA256: digest } = process.env;
    const archive = loadPortraitReuseManifest(file, digest);
    const project = ${JSON.stringify({ tenantId, workspaceId, projectId, workDir })};
    bindRealPortraitProject(archive, project);
    const runtime = createPortraitRuntime({ ...project, apiKey: "", model: "", archivedCharacters: archive,
      archivedCharactersOnly: true, fetchImpl: () => assert.fail("no network in archive-only CLI test") });
    const { id, name } = archive.characters[0];
    const tasks = runtime.preparePlan({ characterTasks: [{ characterId: id, characterName: name }] }).characterTasks[0].portraits;
    assert.deepEqual(tasks.map(item => item.angle), Object.keys(archive.characters[0].files));
    for (const task of tasks.reverse()) await runtime.apiRender(task);
    assert.deepEqual(Object.keys(runtime.snapshot().characters[id].files), Object.keys(archive.characters[0].files));
  `]);
  assert.deepEqual(copied, { code: 0, stdout: "", stderr: "" });
  const source = join(root, "source.json"), scope = join(root, "scope.json");
  const scopeValue = { tenantId, workspaceId, projectId, modelId, memberNo: "member-offline", capFen: 300,
    generateAudio: true, aspectRatio: "16:9", resolution: "480p", expiresAt: new Date(Date.now() + 600_000).toISOString() };
  writeFileSync(scope, JSON.stringify(scopeValue));
  const actor = readJson(out).characters[0];
  const portraits = angles.map(angle => `portrait-set://${actor.id}/v${actor.version}/${angle}`);
  const happyWanReferenceImages = angles.map(angle => {
    const { sha256, bytes } = actor.files[angle];
    return { role: "reference_image", mediaType: "image/jpeg", sha256, bytes };
  });
  const prompt = "09.【定妆照】" + portraits.join("；");
  const visible = { shotId: "S1", durationSec: 5, fields: { portraits }, happyWanReferenceImages, prompt, promptSha256: hash(prompt) };
  const empty = { shotId: "S2", durationSec: 5, fields: { portraits: "NONE" }, prompt: "09.【定妆照】NONE", promptSha256: hash("09.【定妆照】NONE") };
  const grant = async shot => {
    const shots = [shot, empty];
    writeFileSync(source, JSON.stringify({ projectId, sourceStageRunId: "SR-offline", promptsSha256: hash(JSON.stringify(shots)), shots }));
    return run(["scripts/tools/render-task-grant.mts", "--source", source, "--scope", scope, "--decision", input]);
  };
  const result = await grant(visible);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.doesNotMatch(result.stdout, /portrait-set:|data:image|li-dapeng|\.jpg/);
  const { shots } = JSON.parse(result.stdout);
  assert.deepEqual(shots.map(item => [item.shotId, item.fen]), [["S1", 150], ["S2", 150]]);
  assert.match(shots[0].payloadHash, /^[0-9a-f]{64}$/);
  writeFileSync(scope, JSON.stringify({ ...scopeValue, payloads: shots.map(({ shotId, payloadHash }) => ({ shotId, payloadHash })) }));
  assert.deepEqual(await grant(visible), result);
  for (const change of [
    shot => shot.fields.portraits.splice(-2, 2, ...portraits.slice(-2).reverse()),
    shot => {
      shot.prompt = shot.prompt.replace("/laughing", "/laptop");
      shot.promptSha256 = hash(shot.prompt);
    },
    shot => shot.happyWanReferenceImages.pop(),
    shot => shot.happyWanReferenceImages.at(-1).bytes++,
    shot => { shot.happyWanReferenceImages.at(-1).sha256 = "0".repeat(64); },
    shot => shot.happyWanReferenceImages.splice(-2, 2, ...happyWanReferenceImages.slice(-2).reverse()),
  ]) {
    const changed = structuredClone(visible);
    change(changed);
    const rejected = await grant(changed);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.stdout, "");
    assert.match(rejected.stderr, /^RENDER_TASK_INVALID: 参考图的数量、角色、顺序或字节与 G6 不匹配/);
  }
  const index = readJson(join(workDir, "characters", projectId, "portrait-index.json"));
  const copy = index.characters[actor.id].files.laughing;
  assert.ok(copy.startsWith(workDir + "/characters/"));
  const changed = readFileSync(copy);
  changed[changed.length - 3] ^= 1;
  writeFileSync(copy, changed);
  const invalidCopy = await grant(visible);
  assert.equal(invalidCopy.code, 1);
  assert.equal(invalidCopy.stdout, "");
  assert.match(invalidCopy.stderr, /^RENDER_TASK_INVALID: PORTRAIT_REUSE_UNVERIFIED/);
});

for (const [label, patch] of [
  ["non-boolean activation", { active: "false" }],
  ["missing wardrobe hash", { wardrobeHash: undefined }],
  ["changed wardrobe", { wardrobe: { id: "w1", name: "未封存的造型" } }],
  ["legacy filename fallback", { files: undefined }],
  ["missing angle record", { files: { ...sourceFiles, side: undefined } }],
  ["missing selected extra file", { files: { ...sourceFiles, laughing: undefined } }],
  ["missing archive-only record", { files: { ...sourceFiles, laptop: undefined } }],
  ["unexpected file entry", { files: { ...sourceFiles, extra: sourceFiles.laptop } }],
  ["noncanonical path", { files: { ...sourceFiles, smile: "portraits/v2/./li-dapeng-smile.jpg" } }],
  ["swapped filenames", { files: { ...sourceFiles, smile: sourceFiles.speaking, speaking: sourceFiles.smile } }],
  ["invalid active version directory", { dir: "portraits" }],
  ["null angle selection", { happyWanAngles: null }],
  ["empty angle selection", { happyWanAngles: [] }],
  ["short angle selection", { happyWanAngles: core.slice(0, 3) }],
  ["reordered core views", { happyWanAngles: [...core].reverse() }],
  ["duplicate view", { happyWanAngles: [...angles, "smile"] }],
  ["unregistered view", { happyWanAngles: [...angles, "unknown"] }],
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
  const gate = { stepKey: "g5-portrait-confirm", projectId: "portrait:li-dapeng:v2" };
  const veto = { ...gate, via: "human", evidence: { basis: "human-review" }, approved: false };
  const writeRows = rows => writeFileSync(ledger, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  writeRows([{ ...veto, projectId: "portrait:li-dapeng:v1" }, { ...gate, via: "machine", approved: false }]);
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
