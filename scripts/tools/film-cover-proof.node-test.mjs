import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { filmClock } from "../../bundles/ai-video/connectors/post-bridge/film-clock.mjs";
import { assertFilmCoverProof, filmCoverProof, verifyLabelPlan } from "./lib/film-cover-proof.mjs";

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

function labelled(t, mode = "overlay") {
  const f = fixture(t, mode);
  const label = { shotId: "S1", text: "潮汐 P2", bindingSha256: sha("first shot product binding") };
  const burned = { ...label, startFrame: 36, endFrame: 192 };
  const clock = filmClock([8, 22], 24);
  Object.assign(f.quality, { scope: "master", variantIds: [], frameContract: clock,
    sources: ["S1", "S2"].map(id => ({ id, ...f.save(id + ".mp4", id) })) });
  Object.assign(f.manifest, { masterOnly: true, scope: "master", deliveryPolicy: "single-master", variants: [] });
  for (const row of f.quality.artifacts.filter(a => ["master", "cover-intro"].includes(a.id))) {
    Object.assign(row, { expectedFrames: clock.programmeFrames, durationSeconds: clock.programmeSeconds });
    if (row.id === "cover-intro") Object.assign(row, f.save("有封面.mp4", "current film"));
  }
  const plan = change => f.edit("cover", row => {
    const source = JSON.parse(readFileSync(join(f.root, row.inputs[0].path)));
    change(row.execution.plan, source);
    row.inputs[0] = f.save(row.inputs[0].path, JSON.stringify(source));
    row.execution.designSha256 = row.inputs[0].sha256;
  });
  plan((executed, source) => {
    for (const item of [executed, source]) {
      item.headline = item.copyCandidates[0].text = "看潮汐\nＰ２";
      item.productLabel = { ...label };
    }
  });
  const burn = change => f.edit("cover-intro", row => change(row.execution));
  if (mode !== "standalone") burn(execution => { execution.productLabel = { ...burned }; execution.fadeFrames = 0; });
  f.manifest.coverProof = JSON.parse(JSON.stringify(f.issue()));
  return { ...f, label, burned, clock, plan, burn };
}

function rejectsLabel(f) {
  assert.equal(f.issue().mode, "draft");
  assert.throws(f.read, /FILM_COVER_/);
}

test("preflight returns only a validated copy of the optional label", t => {
  const f = labelled(t);
  const plan = JSON.parse(readFileSync(join(f.root, "设计.json")));
  const label = verifyLabelPlan(plan);
  assert.deepEqual(label, f.label);
  label.text = "later edit";
  assert.deepEqual(verifyLabelPlan(plan), f.label);
  assert.equal(verifyLabelPlan({}), undefined);
  for (const input of [null, [], { ...plan, productLabel: undefined }, { ...plan, titleLayerSha256: null },
    { ...plan, person: { enabled: true } }, { ...plan, productLabel: { ...f.label, text: "P-2 ".repeat(7) } }]) {
    assert.throws(() => verifyLabelPlan(input), /PRODUCT_LABEL_PLAN/);
  }
});

test("only labelled masters add the exact half-open interval to the round-tripped proof", t => {
  const f = labelled(t);
  assert.deepEqual(f.read().productLabel, f.burned);
  assert.deepEqual(f.read(), f.manifest.coverProof);
  assert.equal(f.read().introSeconds, 0);
  const legacy = fixture(t);
  assert.equal(Object.hasOwn(legacy.read(), "productLabel"), false);
  legacy.manifest.coverProof.productLabel = f.burned;
  assert.throws(legacy.read, /PROOF_MISMATCH/);
});

test("label is mandatory in all three records once requested and bound to the first shot", t => {
  for (const change of [
    f => f.plan(plan => { delete plan.productLabel; }),
    f => f.plan((_, source) => { delete source.productLabel; }),
    f => f.burn(x => { delete x.productLabel; }),
    f => f.plan((plan, source) => { delete plan.productLabel; delete source.productLabel; }),
    f => f.plan(plan => { plan.productLabel.text = "潮汐"; }),
    f => f.plan((_, source) => { source.productLabel.bindingSha256 = sha("other"); }),
    f => f.plan((_, source) => { source.background.shotId = "S2"; }),
    f => f.plan(plan => { plan.background.atSec = 0.1; }),
    f => f.edit("cover", row => { row.execution.background = { shotId: "S2", atSec: 0 }; }),
    f => f.burn(x => { x.productLabel.bindingSha256 = sha("different"); }),
    f => f.burn(x => { x.productLabel.text = "潮汐"; }),
    f => f.burn(x => { x.productLabel.shotId = "S2"; }),
    f => f.burn(x => { x.productLabel.extra = true; }),
    f => f.burn(x => { x.fadeFrames = 1; }),
    f => { f.quality.sources.reverse(); },
    f => { f.quality.sources.pop(); },
  ]) {
    const f = labelled(t);
    change(f);
    rejectsLabel(f);
  }
});

test("rejects bad labels even if plan, execution and burned records were changed together", t => {
  for (const patch of [null, [], { shotId: "" }, { text: 42 }, { text: "潮汐 P3" }, { text: " " },
    { text: "潮汐\nP2" }, { text: "潮汐\u200bP2" }, { bindingSha256: "unknown" }, { path: "extra" }]) {
    const f = labelled(t);
    const change = item => { item.productLabel = !patch || Array.isArray(patch) ? patch : { ...item.productLabel, ...patch }; };
    f.plan((plan, source) => { change(plan); change(source); });
    f.burn(change);
    rejectsLabel(f);
  }
});

test("a product label cannot enter a prepend, poster-only or variant release", t => {
  for (const mode of ["prepend", "standalone"]) rejectsLabel(labelled(t, mode));
  for (const change of [
    f => { f.quality.scope = "delivery"; },
    f => { f.quality.variantIds = ["cut"]; },
    f => { f.quality.artifacts.push({ id: "variant:cut" }); },
  ]) {
    const f = labelled(t);
    change(f);
    rejectsLabel(f);
  }
  const f = labelled(t);
  f.manifest.variants.push({ id: "cut" });
  assert.throws(f.read, /PRODUCT_LABEL/);
});

test("label interval follows the authored cut and both master and intro clocks", t => {
  for (const patch of [{ startFrame: 35 }, { startFrame: 37 }, { startFrame: "36" },
    { endFrame: 36 }, { endFrame: 191 }, { endFrame: 192.1 }, { endFrame: 193 }, { endFrame: 721 }]) {
    const f = labelled(t);
    f.burn(x => Object.assign(x.productLabel, patch));
    rejectsLabel(f);
  }
  for (const change of [
    f => { delete f.quality.frameContract; },
    f => { f.clock.fps = 30; },
    f => { f.clock.programmeFrames--; },
    f => { f.clock.shots[0].startFrame = 1; },
    f => { f.clock.shots[0].endFrame++; },
    f => { f.clock.shots[0].frames--; },
    f => { f.clock.shots[0].duration = 7; },
    f => { f.quality.artifacts.find(row => row.id === "master").expectedFrames--; },
    f => { f.quality.artifacts.find(row => row.id === "cover-intro").fps = 25; },
    f => { f.quality.artifacts.find(row => row.id === "cover-intro").durationSeconds++; },
    f => { f.save("有封面.mp4", "old film"); },
  ]) {
    const f = labelled(t);
    change(f);
    rejectsLabel(f);
  }
});

test("a copied or edited top-level label cannot replace processing evidence", t => {
  for (const change of [
    x => { delete x.productLabel; },
    x => { x.productLabel.endFrame++; },
    x => { x.productLabel.text = "潮汐"; },
    x => { x.productLabel.bindingSha256 = sha("other"); },
    x => { x.productLabel.path = "/other"; },
  ]) {
    const f = labelled(t);
    change(f.manifest.coverProof);
    assert.throws(f.read, /PROOF_MISMATCH/);
  }
});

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
