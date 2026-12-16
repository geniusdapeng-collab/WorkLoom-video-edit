import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { resolveBuiltinCharacters } from "../../apps/server/src/video/builtin-character-selection.js";
import { loadCharacterEntry, REQUIRED_PORTRAIT_ANGLES } from "../../packages/video-studio/src/character-archive.js";
import { activeCharacterRoot, characterBundles, characterHome } from "./edit-character-root.mjs";
import { runCharacter } from "./edit-character.mjs";
import { hash, json } from "./lib/edit-character-profile.mjs";
import { LIBRARY, REGISTRY, transaction } from "./lib/edit-character-store.mjs";

const source = resolve(import.meta.dirname, "../..");
const jpg = (angle: string) => join(source, LIBRARY, "model-02-lin-yu-an/portraits/v1/林予安-" + angle + ".jpg");
const real = (angle: string) => join(source, LIBRARY, "model-04-li-dapeng/portraits/v2/li-dapeng-" + angle + ".jpg");
const portraits = Object.fromEntries(REQUIRED_PORTRAIT_ANGLES.map(angle => [angle, jpg(angle)]));
const fixture = {
  id: "fixture-artist", name: "离线测试角色", kind: "generated", aliases: ["临时角色"],
  identity: { occupation: "画师" }, appearance: { hair: "黑发" }, persona: { tone: "安静", interests: ["写生"] },
  biography: ["隔离测试样例"], wardrobe: { name: "测试服装" }, portraits,
  source: "pure-t2i", rights: "内置测试图，只在隔离的临时目录验收，不生产或上传", reviewed: true,
};

test("isolated editable catalog, no account, provider or remote required", async t => {
  const original = { home: process.env.HOME, bundles: process.env.BUNDLES_ROOT };
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), "edit-character-"));
  t.after(() => {
    if (original.home) process.env.HOME = original.home; else delete process.env.HOME;
    if (original.bundles) process.env.BUNDLES_ROOT = original.bundles; else delete process.env.BUNDLES_ROOT;
    rmSync(sandbox, { recursive: true, force: true });
  });
  process.env.HOME = join(sandbox, "home");
  delete process.env.BUNDLES_ROOT;
  mkdirSync(process.env.HOME);
  const repo = join(sandbox, "checkout");
  mkdirSync(repo);
  cpSync(join(source, "bundles"), join(repo, "bundles"), { recursive: true, mode: constants.COPYFILE_FICLONE });
  for (const name of ["README.md", "docs/character-registry.md", "docs/capability-map.md"]) cpSync(join(source, name), join(repo, name));
  const home = characterHome(repo), local = characterBundles(repo);
  const manifest = "bundles/ai-video/bundle.json";
  const fingerprint = (base: string) => hash(readFileSync(join(base, manifest)));
  const before = fingerprint(repo);
  const call = (...args: string[]) => {
    const result = runCharacter(args, repo);
    if (!("models" in result)) throw new Error("unexpected usage");
    return result;
  };
  const input = (data: object) => {
    const path = join(sandbox, "character.json");
    writeFileSync(path, json(data));
    return ["--input", path];
  };
  const id = fixture.id;
  await t.test("read and invalid calls do not initialize a shadow copy", () => {
    assert.equal(call("list").defaultModel, "li-dapeng");
    assert.equal(call("show", "li-dapeng").mode, "builtin");
    for (const args of [["update", id], ["list", "--repo", "--repo"], ["show", "../x"], ["create", "--repo", "--default"], ["verify", "--input", "x"]]) {
      assert.throws(() => call(...args));
    }
    assert.equal(existsSync(home), false);
  });
  for (const [label, patch, rejection] of [
    ["invalid identity", { id: "../bad" }, /id/],
    ["unsafe key", { persona: { constructor: {} } }, /数据字段/],
    ["invalid fields", { ordinal: 1 }, /输入字段/],
    ["missing person", { persona: {} }, /persona/],
    ["duplicate identity", { id: "li-dapeng" }, /已有/],
    ["number masquerading as alias", { aliases: ["2号人物"] }, /别名/],
    ["case-folded alias", { aliases: ["genius"] }, /冲突/],
    ["ambiguous legacy alias", { aliases: ["li-dapeng-front"] }, /冲突/],
    ["synthetic consent", { consent: true }, /虚构/],
    ["non-string source", { source: ["pure-t2i"] }, /来源/],
    ["missing rights", { rights: undefined }, /rights/],
    ["absent real consent", { kind: "authorized-real", source: "real-authorized" }, /consent/],
    ["unreviewed", { reviewed: false }, /reviewed/],
    ["missing side", { portraits: { ...portraits, side: undefined } }, /必需/],
    ["duplicate image", { portraits: { ...portraits, side: portraits.front } }, /相同图片/],
    ["insufficient image", { portraits: { ...portraits, front: join(repo, REGISTRY) } }, /普通文件/],
    ["wrong real format", { kind: "authorized-real", source: "real-authorized", consent: true,
      portraits: { ...portraits, front: join(repo, LIBRARY, "model-01-young-rider/portraits/v2/young-rider-01-front.png") } }, /JPEG/],
  ] as const) {
    await t.test("rejects " + label, () => {
      assert.throws(() => call("create", ...input({ ...fixture, ...patch })), rejection);
      assert.equal(existsSync(local), false);
      assert.equal(fingerprint(repo), before);
    });
  }
  await t.test("local create binds default on both runtime paths and preserves the original checkout", () => {
    cpSync(jpg("front"), join(sandbox, "正 面.jpg"));
    const result = call("create", ...input({ ...fixture, portraits: { ...portraits, front: "正 面.jpg" } }), "--default");
    assert.equal(result.mode, "local");
    assert.equal(result.defaultModel, id);
    assert.equal(result.models[0]?.id, id);
    assert.equal(result.models.find(item => item.id === "li-dapeng")?.ordinal, 5);
    assert.equal(activeCharacterRoot("other", repo), local);
    for (const intent of ["拍一部短片", "使用一号模特", "请临时角色出镜"]) {
      assert.deepEqual(resolveBuiltinCharacters(intent, {}, { bundleRoot: local }).builtinIds, [id]);
    }
    assert.deepEqual(resolveBuiltinCharacters("李大鹏出镜", {}, { bundleRoot: local }).builtinIds, ["li-dapeng"]);
    assert.deepEqual(resolveBuiltinCharacters("只拍风景", {}, { bundleRoot: local }).builtinIds, []);
    assert.equal(fingerprint(repo), before);
    assert.equal(readFileSync(join(home, result.models[0]!.archive, "profile.json"), "utf8").includes(sandbox), false);
  });
  await t.test("refuses image-shaped placeholders and accepts genuine PNG bytes in a synthetic profile", () => {
    const path = join(sandbox, "bad.jpg");
    const truncated = readFileSync(jpg("front")).subarray(0, 60_000);
    truncated.writeUInt16BE(0xffd9, truncated.length - 2);
    writeFileSync(path, truncated);
    const png = join(repo, LIBRARY, "model-01-young-rider/portraits/v2/young-rider-01-front.png");
    const patch = (front: string) => ({ ...fixture, portraits: { ...portraits, front } });
    assert.throws(() => call("update", id, ...input(patch(path))));
    const standalone = { ...patch(png), id: "test-png", aliases: [], name: "混合图片样例" };
    const result = call("create", ...input(standalone));
    const archive = result.models.find(row => row.id === standalone.id)!.archive;
    const current = loadCharacterEntry(join(home, archive));
    assert.equal(hash(readFileSync(png)), current?.verification.assets.front?.sha256);
    call("delete", standalone.id, "--confirm", standalone.id);
  });
  await t.test("patch, immutable v2 and wardrobe, prior version reactivation", () => {
    const first = call("show", id);
    const dir = join(home, first.models[0]!.archive);
    const v1 = join(dir, "portrait-sets/v1.json"), v1hash = hash(readFileSync(v1));
    const existing = fingerprint(home);
    assert.throws(() => call("update", id, ...input({ wardrobe: { name: "新衣服" } })), /新图/);
    assert.throws(() => call("update", id, ...input({ activateVersion: 8 })), /版本/);
    assert.throws(() => call("update", id, ...input({ kind: "authorized-real" })), /类型/);
    assert.equal(fingerprint(home), existing);
    call("update", id, ...input({ persona: { tone: "活泼" } }));
    assert.deepEqual(loadCharacterEntry(dir)?.persona, { tone: "活泼", interests: ["写生"] });
    const next = call("update", id, ...input({ ...fixture, wardrobe: { name: "新衣服" }, portraits: { ...portraits, back: jpg("back") } }));
    assert.equal(next.models[0]!.version, 2);
    assert.equal(loadCharacterEntry(dir, { wardrobeId: "w2" })?.activeSet?.version, 2);
    assert.equal(loadCharacterEntry(dir, { wardrobeId: "w1" })?.activeSet?.version, 1);
    assert.equal(hash(readFileSync(v1)), v1hash);
    call("update", id, ...input({ activateVersion: 1 }));
    assert.equal(loadCharacterEntry(dir)?.activeWardrobeId, "w1");
    assert.equal(call("verify").models[0]!.version, 1);
  });
  await t.test("separate publication scope, documentation and gate on an isolated checkout", () => {
    const privateDigest = fingerprint(home);
    const data = { ...fixture, id: "published-test", name: "发布测试人物", aliases: [] };
    assert.throws(() => call("create", "--repo", ...input(data)), /publishConsent/);
    const result = call("create", "--repo", ...input({ ...data, publishConsent: true }));
    assert.ok("changedFiles" in result && result.changedFiles.includes("docs/character-registry.md"));
    assert.equal(result.models.some(model => model.id === id), false);
    assert.equal(result.defaultModel, "li-dapeng");
    assert.equal(fingerprint(home), privateDigest);
    assert.equal(call("verify", "--repo").models.at(-1)?.id, data.id);
    assert.throws(() => call("update", "li-dapeng", "--repo", ...input({ publishConsent: true })), /迁移/);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const gate = () => execFileSync(process.execPath, [join(source, "scripts/verify-builtin-character-assets.mjs")], { cwd: repo, encoding: "utf8" });
    assert.match(gate(), /检查通过/);
    call("update", data.id, "--repo", ...input({ persona: { tone: "轻快" }, publishConsent: true }));
    call("delete", data.id, "--repo", "--confirm", data.id);
    assert.match(gate(), /检查通过/);
    assert.equal(readFileSync(join(repo, "docs/character-registry.md"), "utf8").includes(data.id), false);
    assert.equal(fingerprint(home), privateDigest);
  });
  await t.test("refuses dirty manifests, lock collisions, symlinks, and rolls back failed installs", () => {
    const state = fingerprint(home);
    const changed = join(home, REGISTRY), registry = readFileSync(changed);
    writeFileSync(changed, "{}");
    assert.throws(() => call("verify"), /摘要/);
    assert.throws(() => call("update", id, "--default"), /摘要/);
    writeFileSync(changed, registry);
    const lock = join(home, ".edit-character.lock");
    writeFileSync(lock, "held");
    assert.throws(() => call("update", id, "--default"), /EEXIST/);
    assert.equal(readFileSync(lock, "utf8"), "held");
    unlinkSync(lock);
    unlinkSync(changed);
    symlinkSync(join(repo, REGISTRY), changed);
    assert.throws(() => call("verify"));
    unlinkSync(changed);
    writeFileSync(changed, registry);
    assert.throws(() => transaction(repo, false, (_base, catalog, changes) => {
      const actor = catalog.registry.models[0]!;
      changes.set(actor.archive + "/profile.json", json({ ...catalog.profiles.get(actor.id), ordinal: 42 }));
    }), /档案和清单/);
    assert.equal(fingerprint(home), state);
    assert.equal(call("verify").defaultModel, id);
  });
  await t.test("confirmed deletion has recovery evidence and cannot affect default, factory IDs or input images", () => {
    assert.throws(() => call("delete", id, "--confirm", id), /默认/);
    assert.throws(() => call("delete", id, "--confirm", "typo"), /confirm/);
    assert.throws(() => call("delete", "li-dapeng", "--confirm", "li-dapeng"), /迁移/);
    call("update", "li-dapeng", "--default");
    const result = call("delete", id, "--confirm", id);
    assert.ok("backup" in result && existsSync(join(result.backup, "changes.json")));
    assert.equal(result.models.some(item => item.id === id), false);
    assert.throws(() => call("show", id), /未找到/);
    assert.equal(existsSync(join(sandbox, "正 面.jpg")), true);
  });
  await t.test("local authorized-real update round trips native HappyWan source selection without a provider", () => {
    const consent = { consent: true, rights: fixture.rights };
    call("update", "li-dapeng", ...input({ ...consent, persona: { tone: "离线测试语气" } }));
    const data = {
      ...fixture, ...consent, kind: "authorized-real", id: "portrait-fixture", name: "真人测试样本", source: "real-authorized",
      portraits: Object.fromEntries([...REQUIRED_PORTRAIT_ANGLES, "smile"].map(angle => [angle, real(angle)])),
      happyWanAngles: [...REQUIRED_PORTRAIT_ANGLES, "smile"],
    };
    assert.throws(() => call("create", ...input({ ...data, expiresAt: "2000-01-01" })), /截止/);
    assert.throws(() => call("create", ...input({ ...data, happyWanAngles: ["smile", ...REQUIRED_PORTRAIT_ANGLES] })), /HappyWan/);
    const saved = call("create", ...input(data));
    const actor = saved.models.find(model => model.id === data.id)!;
    assert.equal(actor.angles.length, 5);
    const selection = resolveBuiltinCharacters("测试片", { character: data.id }, { bundleRoot: local });
    assert.deepEqual(selection.builtinIds, [data.id]);
    assert.equal(selection.characters[0]?.wardrobeId, "w1");
    const dir = join(home, actor.archive);
    assert.equal(loadCharacterEntry(dir, { wardrobeId: "w1", pinnedVersion: 1 })?.verification.status, "passed");
    assert.throws(() => call("update", data.id, ...input({ persona: { tone: "慢" } })), /consent/);
    assert.equal(existsSync(join(dir, "gates.jsonl")), false);
    const decision = join(sandbox, "decision.json"), out = join(sandbox, "offline-manifest.json");
    writeFileSync(decision, json({
      tenantId: "test-tenant", workspaceId: "test-workspace", taskId: "offline-test", characterId: actor.id,
      version: 1, ownerStatement: "离线软件测试夹具，禁止真实供应商调用及发布。", rawIntent: "测试片",
      modelId: "happywan", purpose: "video-reference-only",
    }), { mode: 0o600 });
    const result = execFileSync(process.execPath, ["--import", "tsx", "scripts/tools/happywan-portrait-manifest.mts",
      "--decision", decision, "--out", out], {
      cwd: source, env: { HOME: process.env.HOME, BUNDLES_ROOT: local, PII_SALT: randomUUID(), NODE_ENV: "test" },
      encoding: "utf8", timeout: 60_000,
    });
    assert.equal(JSON.parse(result).constraints.portraitReuseSha256, hash(readFileSync(out)));
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(out, "utf8")).characters[0].files), data.happyWanAngles);
  });
});
