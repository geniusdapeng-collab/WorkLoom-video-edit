import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertFilmCoverProof, filmCoverProof } from "./lib/film-cover-proof.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function fixture(t, mode = "overlay") {
  const root = mkdtempSync(join(tmpdir(), "封面 核验-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (path, bytes) => {
    writeFileSync(join(root, path), bytes);
    return { path, sha256: sha(bytes) };
  };
  const shotlistSha256 = sha("S1");
  const overlay = mode === "overlay", prepend = mode === "prepend";
  const profile = { openWithCover: overlay || prepend, coverDelivery: mode === "none" ? "none" : "standalone",
    coverIntroSeconds: overlay || prepend ? 1.5 : 0 };
  const master = { id: "master", fps: 24, ...save("成片.mp4", "current film") };
  const quality = { artifacts: [master], processing: [] };
  const record = (id, execution, inputs, outputs) => {
    const row = { stage: "cover", id, status: "completed", execution: { ...execution, exitCode: 0 }, inputs, outputs };
    quality.processing.push({ stage: "cover", id, ...save(id + ".json", JSON.stringify(row)) });
  };
  if (mode !== "none") {
    const cover = { id: "cover:master", ...save("海报.png", "poster") };
    quality.artifacts.push(cover);
    const layer = overlay ? [save("title.png", "type")] : [];
    const layerHash = overlay ? { titleLayerSha256: layer[0].sha256 } : {};
    const plan = { headline: "潮汐", background: { shotId: "S1", atSec: 0 }, typography: { fontId: "noto-serif" },
      rationale: "将标题留在礁壁阴影里", ...layerHash, copySelfCheck: { passed: true, forbiddenExamplesHit: [] },
      copyCandidates: ["潮汐", "礁岩", "大海", "航道", "海浪"].map(text => ({
        text, hookFormula: "scene", fact: "第一镜", reason: "画面可见", total: 8,
      })) };
    const design = save("设计.json", JSON.stringify(plan));
    record("cover", { designVia: "cover-designer", plan, designSha256: design.sha256,
      coverKb: { applied: true, hints: ["标题安全区"], trace: [{ kbId: "PLAT-005", section: "4" }] } },
    [design, ...layer], [cover]);
    if (overlay || prepend) {
      const intro = { ...master, id: "cover-intro" };
      quality.artifacts.push(intro);
      record("cover-intro", { mode, sourceFrames: 720, outputFrames: overlay ? 720 : 756,
        coverFrames: 36, introSeconds: overlay ? 0 : 1.5, ...layerHash }, [cover, ...layer], [intro]);
    }
  }
  const issue = () => filmCoverProof({ root, quality, profile, shotlistSha256 });
  const manifest = { sourceShotlistSha256: shotlistSha256, generationQuality: quality, deliverable: master, coverProof: issue(),
    publish: { completeVideo: true, recommended: [{ completeVideo: true, file: master.path, sha256: master.sha256 }] } };
  const edit = (id, mutate) => {
    const item = quality.processing.find(row => row.id === id);
    const row = JSON.parse(readFileSync(join(root, item.path)));
    mutate(row);
    Object.assign(item, save(item.path, JSON.stringify(row)));
  };
  return { root, profile, manifest, quality, save, issue, edit, read: () => assertFilmCoverProof({ root, manifest, profile }) };
}

for (const mode of ["overlay", "prepend", "standalone", "none"]) {
  test("cover delivery reads the current source, master and declared contract: " + mode, t => {
    const f = fixture(t, mode);
    assert.equal(f.read().mode, mode);
    assert.equal(f.read().introSeconds, mode === "prepend" ? 1.5 : 0);
    f.manifest.sourceShotlistSha256 = sha("another source");
    assert.throws(f.read, /PROOF_MISMATCH/);
  });
}

test("a clean or standalone file cannot replace the required opening", t => {
  for (const mode of ["standalone", "none"]) {
    const f = fixture(t, mode);
    Object.assign(f.profile, { openWithCover: true, coverDelivery: "standalone", coverIntroSeconds: 1.5 });
    assert.equal(f.issue().mode, "draft");
    assert.throws(f.read, /STAGE_REQUIRED/);
  }
});

test("cached acceptance, forged recommendation and duplicate artifacts are rejected", t => {
  const f = fixture(t);
  f.manifest.publish.recommended[0].file = "clean.mp4";
  assert.throws(f.read, /RECOMMENDATION/);
  f.quality.artifacts.push(f.manifest.deliverable);
  assert.equal(f.issue().reason, "FILM_COVER_AMBIGUOUS_ARTIFACT");
  delete f.manifest.coverProof;
  assert.throws(f.read, /DRAFT/);
});

test("designer, KB, distinct candidates, self-check and approved plan are required together", t => {
  for (const change of [
    x => { x.designVia = "deterministic-request"; },
    x => { x.coverKb.applied = false; },
    x => { x.coverKb.trace = []; },
    x => { x.plan.copyCandidates.pop(); },
    x => { x.plan.copyCandidates[4].text = " 潮 汐 "; },
    x => { x.plan.copySelfCheck.passed = false; },
    x => { x.plan.copySelfCheck.forbiddenExamplesHit.push("禁用"); },
    x => { x.plan.headline = "大海"; },
    x => { x.exitCode = 1; },
  ]) {
    const f = fixture(t);
    f.edit("cover", row => change(row.execution));
    assert.equal(f.issue().mode, "draft"); assert.throws(f.read);
  }
});

test("mode, duration, actual frames and posted layer have to agree", t => {
  for (const patch of [{ mode: "other" }, { coverFrames: 37 }, { outputFrames: 721 }, { introSeconds: 1 },
    { titleLayerSha256: sha("other") }, { sourceFrames: -1 }, { mode: "prepend", introSeconds: 1.5, outputFrames: 756 }]) {
    const f = fixture(t);
    f.edit("cover-intro", row => Object.assign(row.execution, patch));
    assert.equal(f.issue().mode, "draft"); assert.throws(f.read);
  }
});

test("stale, missing, hardlinked and symlinked inputs cannot attest a new delivery", t => {
  for (const name of ["成片.mp4", "海报.png", "title.png", "设计.json", "cover.json", "cover-intro.json"]) {
    const f = fixture(t);
    f.save(name, "changed"); assert.throws(f.read, /ASSET_CHANGED/);
    unlinkSync(join(f.root, name)); assert.throws(f.read);
  }
  for (const link of [linkSync, symlinkSync]) {
    const f = fixture(t);
    const file = join(f.root, "海报.png");
    unlinkSync(file); f.save("alternative.png", "poster"); link(join(f.root, "alternative.png"), file);
    assert.throws(f.read, /ASSET_/);
  }
});

test("variant recommendations are bound to the actual variant, poster and complete file", t => {
  const f = fixture(t, "prepend");
  const source = f.save("source.mp4", "base"), cover = f.save("art.png", "art");
  const complete = { ...f.save("cut.cover.mp4", "complete"), coverSha256: cover.sha256, sourceSha256: source.sha256,
    mode: "prepend", sourceFrames: 720, outputFrames: 756, coverFrames: 36, introSeconds: 1.5 };
  f.manifest.variants = [{ id: "cut", ...source, cover, complete }];
  f.manifest.publish.recommended = [{ variantId: "cut", completeVideo: true, file: complete.path, sha256: complete.sha256, coverSha256: cover.sha256 }];
  assert.equal(f.read().mode, "prepend");
  complete.introSeconds = 0;
  assert.throws(f.read, /VARIANT_RECOMMENDATION/);
  complete.introSeconds = 1.5;
  f.save(source.path, "changed");
  assert.throws(f.read, /ASSET_CHANGED/);
});
