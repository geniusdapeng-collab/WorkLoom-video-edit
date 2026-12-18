import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { filmClock } from "../../../bundles/ai-video/connectors/post-bridge/film-clock.mjs";
import { productFieldProjection } from "../../../packages/video-studio/src/prompt-contract.ts";
import { assertFilmCoverProof } from "./film-cover-proof.mjs";
import { resolveFilmProductLabel, verifyProductLabelSource } from "./film-product-label.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const bytes = data => Buffer.from(JSON.stringify(data) + "\n");
const name = "样品 X-10";
const product = { shotId: "S-1", assetId: "sample", name, view: "front", bindingId: hash("binding"),
  revisionId: hash("revision"), skuId: "SKU-10", packId: "pack", origin: "catalog", sha256: hash("fixture"), bytes: 2048 };
const projected = productFieldProjection(product);
const label = { shotId: "S-1", text: name, bindingSha256: projected.bindingSha256 };
const expected = { ...label, startFrame: 43, endFrame: 240 };

function fixture() {
  const source = { projectId: "VID-sample", workspaceId: "ws-test", tenantId: "test", attempt: 1, runId: "run-test",
    issuer: "workloom.studio-worker", kind: "system-preproduction" };
  const brief = { duration: 30, aspectRatio: "9:16", platform: "通用", product: name, requirements: "全片无配乐",
    productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none", titleCard: false,
      openWithCover: true, coverIntroSeconds: 1.8, nativeAudio: true } };
  const shots = [1, 2, 3].map(i => ({ shotId: "S-" + i, duration: 10,
    prompt: i === 1 ? "样品展示\n【商品参考】" + projected.description : "空镜 " + i,
    fields: i === 1 ? { productReferences: { ...projected } } : { scene: "空镜" } }));
  const shotlist = { schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId: source.projectId, source,
    aspect: brief.aspectRatio, resolution: "480p", durationSeconds: 30, title: name, metadata: { brief }, shots };
  const clips = shots.map(({ shotId, duration, prompt }, i) => ({
    shotId, durationSec: duration, promptSha256: hash(prompt), provider: "happywan", modelId: "happywan",
    ...(i === 0 && { productReference: { ...product, bindingSha256: projected.bindingSha256, ordinal: 1, visualReview: "unverified" } }),
  }));
  const plan = { headline: name, background: { shotId: "S-1", atSec: 0, treatment: "scrim" }, person: { enabled: false, widthRatio: 0.4 },
    titleLayerSha256: hash("layer"), productLabel: { ...label }, layout: "person-right", rationale: "保留第一镜原画，标题后沿用同款标注",
    typography: { fontId: "source-han-heavy", headlineSizeRatio: 0.07, sublineSizeRatio: 0.035,
      color: "#FFFFFF", accentColor: "#FF3B30", align: "left" },
    copyCandidates: [name, "样品展示", "包装细节", "看清实物", "实物特写"].map(text => ({
      text, hookFormula: "展示", fact: "样品外观", reason: "对应首镜", total: 8,
    })), copySelfCheck: { passed: true, forbiddenExamplesHit: [] } };
  return { shotlist, plan, serviceSources: { shots: new Map(clips.map(clip => [clip.shotId, clip])) },
    shotIds: shots.map(s => s.shotId), stages: new Set(["compose", "color", "cover", "master"]),
    overlay: true, orderPolicy: "storyboard", composeOrder: "", cutTransition: "", xfade: 0,
    clock: filmClock([10, 10, 10], 24), fps: 24, seconds: 1.8 };
}

test("legacy plans remain optional and a label uses the exact signed product and first cut", () => {
  assert.equal(resolveFilmProductLabel({ plan: {} }), undefined);
  const input = fixture(), original = structuredClone(input);
  assert.deepEqual(resolveFilmProductLabel(input), expected);
  verifyProductLabelSource({ ...input, label: expected });
  assert.deepEqual(input, original);
});

test("a free-form title, a mutable field or a different product cannot supply the label", () => {
  for (const change of [
    x => { x.serviceSources = null; },
    x => { x.serviceSources.shots.delete("S-1"); },
    x => { x.shotlist.shots.reverse(); },
    x => { x.shotlist.shots[0].fields = {}; },
    x => { x.shotlist.shots[0].fields.productReferences.description = name + "（side）"; },
    x => { x.shotlist.shots[0].fields.productReferences.bindingSha256 = hash("other"); },
    x => { x.plan.productLabel.text = "样品"; },
    x => { x.plan.productLabel.bindingSha256 = hash("wrong"); },
    x => { x.plan.productLabel.shotId = x.plan.background.shotId = "S-2"; },
    ...[{ shotId: "S-2" }, { view: "side" }, { name: "样品 X-11" }, { bindingSha256: hash("other") },
      { revisionId: hash("replacement") }, { visualReview: "passed" }, { ordinal: 0 }].map(
      patch => x => Object.assign(x.serviceSources.shots.get("S-1").productReference, patch)),
  ]) {
    const input = fixture();
    change(input);
    assert.throws(() => resolveFilmProductLabel(input), /FILM_COVER_PRODUCT_LABEL_SOURCE/);
  }
});

test("reject transitions, reordering, variant deliveries, other text layers and inconsistent clocks", () => {
  for (const patch of [{ overlay: false }, { xfade: 0.5 }, { cutTransition: "fade" }, { orderPolicy: "reuse-assembly" },
    { composeOrder: "S-3,S-2,S-1" }, { shotIds: ["S-1", "S-3", "S-2"] },
    ...["deliver", "revise", "danmaku", "subtitle", "mux"].map(stage => ({ stages: new Set(["cover", "master", stage]) })),
    { stages: new Set(["cover"]) }, { stages: new Set(["master"]) }]) {
    assert.throws(() => resolveFilmProductLabel({ ...fixture(), ...patch }), /FILM_COVER_PRODUCT_LABEL_MODE/);
  }
  const edited = fixture();
  edited.shotlist.rhythmPlan = {};
  assert.throws(() => resolveFilmProductLabel(edited), /FILM_COVER_PRODUCT_LABEL_MODE/);
  for (const patch of [{ clock: null }, { seconds: 0 }, { seconds: NaN }, { seconds: 10 }, { fps: 30 },
    { clock: filmClock([9, 11, 10], 24) }, { clock: filmClock([10, 10, 10], 24, { overlapSeconds: 0.5 }) }]) {
    assert.throws(() => resolveFilmProductLabel({ ...fixture(), ...patch }), /FILM_COVER_PRODUCT_LABEL_CLOCK/);
  }
});

test("native Film verifies signed synthetic originals, burns once and publishes a bound 720-frame master",
  { timeout: 120_000 }, t => {
  const root = resolve(import.meta.dirname, "../../.."), dir = realpathSync(mkdtempSync(join(tmpdir(), "product-film-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { plan, shotlist, serviceSources } = fixture();
  const { projectId, source, metadata } = shotlist;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const ffmpeg = process.env.WL_FFMPEG || process.env.FFMPEG_PATH || "ffmpeg";
  const ffprobe = process.env.WL_FFPROBE || process.env.FFPROBE_PATH || "ffprobe";
  const env = { PATH: process.env.PATH, HOME: dir, WORKLOOM_FILM_BUDGET_RELAY: "1", WL_FFMPEG: ffmpeg, WL_FFPROBE: ffprobe,
    WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
  const run = (bin, args) => execFileSync(bin, args, { cwd: root, env, timeout: 90_000, maxBuffer: 8 * 1024 * 1024 });
  const save = (file, data) => { const path = join(dir, file); writeFileSync(path, bytes(data)); return path; };
  const work = join(dir, "work"), out = join(dir, "delivery"), clips = join(work, "clips", projectId);
  mkdirSync(clips, { recursive: true });
  const payload = { schemaVersion: "workloom.service-film-sources/v1", projectId, workspaceId: source.workspaceId,
    tenantId: source.tenantId, runId: source.runId, attempt: 1, stageRunId: "stage", outputSha256: hash("output"),
    promptsSha256: hash("prompts"), shotlistSha256: hash(bytes(shotlist)), shots: [...serviceSources.shots.values()].map((clip, i) => {
      const path = join(clips, clip.shotId + ".mp4");
      run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=480x854:r=24:d=10,hue=h=" + (80 * i),
        "-f", "lavfi", "-i", "sine=frequency=" + (330 + 110 * i) + ":duration=10:sample_rate=48000",
        "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-ac", "2", path]);
      const file = readFileSync(path);
      return { ...clip, bytes: file.length, sha256: hash(file), jobId: "J-" + i, taskId: "T-" + i, scriptId: "S-" + i,
        assetId: "A-" + i, qualificationId: "Q-" + i, requestHash: hash("request" + i), payloadHash: hash("payload" + i) };
    }) };
  const receipt = { payload, signature: sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString("base64url") };
  const layer = join(dir, "title.png");
  run(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
    "color=black@0:s=480x854,format=rgba,drawbox=x=72:y=72:w=336:h=80:color=black@0.85:t=fill:replace=1,"
    + "drawtext=fontfile=bundles/ai-video/library/fonts/cn/SourceHanSansCN-Heavy.otf:fontcolor=white:fontsize=44:x=104:y=86:text=" + name,
    "-frames:v", "1", layer]);
  plan.titleLayerSha256 = hash(readFileSync(layer));
  run(process.execPath, ["--import", "tsx", "scripts/tools/full-chain-film.mts", "--work-dir", work, "--out", out,
    "--shots", save("shots.json", shotlist), "--brief", save("brief.json", metadata.brief), "--route-kind", "marketing",
    "--project", projectId, "--strict-source-cast", "--assembly-mode", "post-only", "--assembly-reason", "已签名离线合成片回归验证",
    "--service-receipt", save("receipt.json", receipt), "--stages", "compose,color,cover,master",
    "--aspect", "9:16", "--resolution", "480p", "--fps", "24", "--native-audio", "1", "--no-title-card",
    "--cover-hero", "subject", "--cover-intro-seconds", "1.8", "--xfade", "0",
    "--cover-plan", save("plan.json", plan), "--cover-title-layer", layer]);
  const pointer = JSON.parse(readFileSync(join(out, "current.json")));
  const file = readFileSync(pointer.manifest), manifest = JSON.parse(file);
  assert.equal(pointer.manifestSha256, hash(file));
  assert.equal(manifest.assembly.serviceReceiptSha256, hash(bytes(receipt)));
  const proof = assertFilmCoverProof({ manifest, profile: metadata.brief.productionRequirements, root: dirname(pointer.manifest) });
  assert.deepEqual(proof.productLabel, expected);
  assert.equal(proof.coverFrames, 43);
  assert.equal(proof.outputFrames, 720);
  assert.equal(proof.mode, "overlay");
  assert.equal(proof.introSeconds, 0);
  const burn = manifest.generationQuality.processing.filter(row => row.id === "cover-intro");
  assert.equal(burn.length, 1);
  const { execution } = JSON.parse(readFileSync(join(dirname(pointer.manifest), burn[0].path)));
  assert.deepEqual(execution.productLabel, expected);
  assert.equal(execution.fadeFrames, 0);
  assert.equal(execution.introAudio, "original");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "shots.json"))), shotlist);
  for (const clip of payload.shots) assert.equal(hash(readFileSync(join(clips, clip.shotId + ".mp4"))), clip.sha256);
});
