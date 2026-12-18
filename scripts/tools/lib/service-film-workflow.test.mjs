import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { renderSigningReadiness, signCinematography, signServiceSources } from "../../../apps/server/src/video/render-signing.ts";
import { noMusic } from "../../../packages/video-studio/src/narrative-prd-contract.ts";
import { invokeEditWorkflow, selectEditAgentEnvironment } from "./edit-agent-workflow.mjs";
import { latestProjectRun, preproductionMetrics, readServiceProgress, requireRenderSigning, serviceFilmContinuation } from "./service-film-workflow.mjs";
import { copyServiceSources, verifyServiceSources } from "./service-film-receipt.mts";
import { productFieldProjection } from "../../../packages/video-studio/src/prompt-contract.ts";
import { continueNativeFilm, readFilmContinuation } from "./codex-video-film.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const root = resolve(import.meta.dirname, "../../..");
const projectId = "VID-film", runId = "RUN-good", attempt = 3, stageRunId = "SR-good";
const scope = { tenantId: "test-tenant", workspaceId: "test-workspace" };
const profile = { duration: 5, requirements: "全片无配乐", aspectRatio: "16:9", videoModelId: "happywan", character: "none", platform: "通用",
  productionRequirements: { resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true,
    speechPolicy: "none", openWithCover: false, coverIntroSeconds: 0, coverDelivery: "none", titleCard: false, durationToleranceFrames: 1 } };
const digest = value => Buffer.from(JSON.stringify(value) + "\n");
function fixture(t, real = false, brief = profile) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "service-film-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: folder, WORKLOOM_EDIT_STUDIO_ROOT: join(folder, "studio"),
    WORKLOOM_MEDIA_DIR: join(folder, "media"), WORKLOOM_ACCESS_TOKEN: randomBytes(20).toString("hex") };
  const signEnv = { WORKLOOM_RENDER_SIGNING_SECRET: randomBytes(32).toString("hex") };
  const signing = renderSigningReadiness(signEnv), publicKey = signing.publicKey;
  const sourceCommit = "c".repeat(40);
  const service = { sourceCommit, videoStudio: { serviceFilm: 1, renderSigning: signing, deferRender: true, workDirSha256: hash(env.WORKLOOM_EDIT_STUDIO_ROOT) } };
  const archiveRoot = join(env.WORKLOOM_EDIT_STUDIO_ROOT, "archive", scope.workspaceId, projectId);
  const path = join(folder, "service-sources.json"), clipDir = join(folder, "clips");
  mkdirSync(join(archiveRoot, "stages/preproduction"), { recursive: true, mode: 0o700 });
  const shot = { shotId: "S-1", duration: 5, prompt: "逆光勾勒帆船，次镜同向追踪。", dialogue: [], scene: "日出海面", action: "向远处航行" };
  const source = { ...scope, projectId, runId, attempt, kind: "system-preproduction", issuer: "workloom.studio-worker" };
  const shotlist = { schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId, source, aspect: "16:9", resolution: "480p",
    durationSeconds: 5, characters: [], metadata: { platform: "通用", brief, builtinCharacterSelection: {
      schemaVersion: "workloom.video-character-selection/v1", mode: "none", characters: [] } }, shots: [shot] };
  const shotlistSha256 = hash(digest(shotlist)), promptsSha256 = hash(shot.prompt);
  const stem = "stages/preproduction/attempt-" + attempt;
  const output = { success: true, promptsSha256, cliShotlistRef: stem + ".shotlist.json", cliShotlistSha256: shotlistSha256,
    productionEvidence: { ...source, schemaVersion: "workloom.preproduction-authority/v1", pipelineKind: "narrative" } };
  const outputSha256 = hash(digest(output));
  const stage = { stageId: "preproduction", runId, attempt, outputSha256, outputRef: stem + ".output.json", status: "done" };
  writeFileSync(join(archiveRoot, stage.outputRef), digest(output));
  writeFileSync(join(archiveRoot, output.cliShotlistRef), digest(shotlist));
  const archive = { archiveExists: true, archiveRoot, projectId, stages: [
    { stageId: "preproduction", runId: "RUN-first", attempt: 1, status: "failed" },
    { stageId: "preproduction", runId: "RUN-retry", attempt: 2, status: "failed" }, stage] };
  const production = { projectId, sourceStageRunId: stageRunId, sourceAttempt: attempt, promptsSha256,
    shots: [{ ...shot, promptSha256: promptsSha256, durationSec: shot.duration }] };
  const original = join(folder, "original.mp4");
  if (real) execFileSync(process.env.WL_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", "testsrc2=s=854x480:r=24:d=5", "-f", "lavfi", "-i", "sine=frequency=330:duration=5:sample_rate=48000",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", original]);
  const media = real ? readFileSync(original) : Buffer.from("original media");
  const file = join(env.WORKLOOM_MEDIA_DIR, "video", scope.workspaceId, hash(media) + ".mp4");
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, media);
  const fields = { projectId, runId, attempt, stageRunId, outputSha256, promptsSha256 };
  const payload = { schemaVersion: "workloom.service-film-sources/v1", ...scope, ...fields, shotlistSha256, shots: [{
    shotId: shot.shotId, durationSec: shot.duration, promptSha256: promptsSha256, sha256: hash(media), bytes: media.length,
    taskId: "Wan-1", jobId: "RJ-1", scriptId: "RS-1", assetId: "VA-1", qualificationId: "PQ-1", requestHash: hash("request"),
    payloadHash: hash("payload"), modelId: "happywan", provider: "happywan" }] };
  const proof = signServiceSources(signEnv, payload);
  writeFileSync(path, digest(proof));
  const projected = { ...fields, postAllowed: true, progress: [{ shotId: shot.shotId, state: "ingested" }], receipt: proof,
    mediaRootSha256: hash(env.WORKLOOM_MEDIA_DIR) };
  const serviceProof = { bytes: digest(proof), publicKey, mediaRootSha256: projected.mediaRootSha256 };
  const receipt = { runId, projectId, pipeline: "narrative", videoModelId: "happywan", durationSeconds: 5, requestSha256: hash("job") };
  const input = { root, receipt, env, service, serviceProof, archive, archiveReceipt: stage, production, sourceCommit,
    receiptPath: join(folder, "studio-start.json"), refreshSource: async () => ({ archive, production, serviceProof, postAllowed: true }) };
  return { folder, input, stage, shotlist, signEnv, publicKey, media, file, projected, proof,
    check: { path, clipDir, publicKey, projectId, shotlist, shotlistSha256, postOnly: true } };
}

test("readiness reports invalid key material without echoing credentials, and creates no new paid authority", t => {
  const f = fixture(t);
  for (const bad of [{}, { WORKLOOM_RENDER_SIGNING_SECRET: "   ".repeat(64) },
    { ...f.signEnv, WORKLOOM_RENDER_SIGNING_KEY_ID: "bad/key" }]) {
    const renderSigning = renderSigningReadiness(bad);
    assert.deepEqual(renderSigning, { ready: false, code: "QUALIFICATION_SIGNING_UNAVAILABLE" });
    assert.throws(() => requireRenderSigning({ videoStudio: { serviceFilm: 1, renderSigning } }), /SIGNING_UNAVAILABLE/u);
  }
  requireRenderSigning(f.input.service);
  assert.ok(!JSON.stringify(f.input.service).includes(f.signEnv.WORKLOOM_RENDER_SIGNING_SECRET));
  assert.throws(() => signServiceSources(f.signEnv, { schemaVersion: "workloom.render-qualification/v1" }), /SOURCE_INVALID/u);
});

test("original job follows only a newer scoped archive attempt with a real current status", async t => {
  const { input } = fixture(t);
  const receipt = { ...input.receipt, runId: "RUN-first" };
  const read = (archive, status = { projectId, runId, status: "finished" }) =>
    latestProjectRun(receipt, { status: "failed" }, async name => name.endsWith(".archive") ? archive : status);
  const hit = await read(input.archive);
  assert.deepEqual(hit.link, { originalRunId: "RUN-first", originalStudioStatus: "failed", originalAttempt: 1, runId, currentAttempt: 3 });
  for (const changes of [{ projectId: "foreign" }, { stages: input.archive.stages.slice(1) },
    { stages: [...input.archive.stages, input.archive.stages[2]] }, { archiveExists: false }]) {
    await assert.rejects(read({ ...input.archive, ...changes }), /STUDIO_(ARCHIVE_MISMATCH|RETRY_UNVERIFIED)/u);
  }
  await assert.rejects(read(input.archive, { projectId: "foreign", runId }), /RETRY_UNVERIFIED/u);
});

test("attempts separate failed runs, interruptions, revisions and absent records", t => {
  const { archive } = fixture(t).input;
  const view = (a, first = "RUN-first") => preproductionMetrics(a, first, runId);
  assert.deepEqual(view(archive), { attempts: 3, failed: 2, interrupted: 0, retriesAfterFailure: 2,
    revisionsAfterSuccess: 0, gateRejections: "unknown", firstPass: false });
  assert.equal(view({ ...archive, stages: [archive.stages[0], archive.stages[2]] }), "unknown");
  assert.equal(view({ ...archive, stages: [...archive.stages, archive.stages[1]] }), "unknown");
  assert.equal(view(archive, "absent"), "unknown");
  archive.stages[0].errorClass = "GATE_REJECTED"; archive.stages[1].status = "interrupted";
  assert.deepEqual(view(archive), { attempts: 3, failed: 1, interrupted: 1, retriesAfterFailure: 2,
    revisionsAfterSuccess: 0, gateRejections: 1, firstPass: false });
  archive.stages[1].status = "done";
  assert.deepEqual(view(archive, "RUN-retry"), { attempts: 2, failed: 0, interrupted: 0, retriesAfterFailure: 0,
    revisionsAfterSuccess: 1, gateRejections: 0, firstPass: true });
});

test("producer retries sharing a run count as distinct attempts only after a contiguous failed predecessor", async t => {
  const { archive, receipt } = fixture(t).input;
  const original = { ...receipt, runId: "RUN-first" };
  const call = async name => name.endsWith(".archive") ? archive : { projectId, runId, status: "finished" };
  const link = () => latestProjectRun(original, { status: "failed" }, call);
  const count = () => preproductionMetrics(archive, original.runId, runId);
  const [first, middle, last] = archive.stages;
  middle.runId = runId;
  assert.equal((await link()).link.currentAttempt, last.attempt);
  assert.equal(count().retriesAfterFailure, 2);
  middle.runId = original.runId;
  assert.equal((await link()).link.originalAttempt, first.attempt);
  assert.equal(count().attempts, 3);
  last.runId = original.runId;
  assert.deepEqual((await latestProjectRun(original, { status: "finished" }, call)).link,
    { originalAttempt: 1, currentAttempt: 3 });
  last.runId = runId;
  first.status = "done";
  await assert.rejects(link(), /STUDIO_RETRY_UNVERIFIED/u);
  assert.equal(count(), "unknown");
  first.status = "failed"; middle.runId = "RUN-other"; last.runId = original.runId;
  await assert.rejects(link(), /STUDIO_RETRY_UNVERIFIED/u);
  last.runId = runId; middle.attempt = 1;
  await assert.rejects(link(), /STUDIO_RETRY_UNVERIFIED/u);
  assert.equal(count(), "unknown");
});

test("unverified, pending and partial batches have distinct read-only states", async t => {
  const f = fixture(t);
  for (const [state, expected] of Object.entries({ unsubmitted: "preproduction_archived", qualified: "render_partial",
    approval_pending: "awaiting_approval", approval_expired: "render_failed", reserved: "render_unverified", rendering: "rendering", failed: "render_failed",
    ingested: "render_partial", ingesting: "rendering", reconciliation_required: "render_unverified" })) {
    const result = await readServiceProgress({ ...f.input, source: f.stage,
      call: async () => ({ ...f.projected, receipt: null, progress: [{ shotId: "S-1", state }] }) });
    assert.equal(result.state, expected); assert.equal(result.serviceProof, undefined); assert.equal(result.metrics, "unknown");
  }
});

function cameraTrace(f) {
  return [{ shotId: "S-1", status: "retained", visualReview: "unverified", payloadHash: f.proof.payload.shots[0].payloadHash,
    skills: [{ skillId: "test_move", instructionHash: hash("move"), techniqueHash: hash("source") }] }];
}

test("camera status only exposes reviewed fields with a signed shot and matching payload and never infers pixel quality", async t => {
  const f = fixture(t);
  const [item] = cameraTrace(f);
  const read = async (cinematography, receipt = f.proof) => readServiceProgress({ ...f.input, source: f.stage,
    call: async () => ({ ...f.projected, cinematography, receipt, cinematographySignature:
      cinematography && receipt ? signCinematography(f.signEnv, receipt, cinematography) : undefined }) });
  assert.equal(Object.hasOwn(await read(undefined), "cinematography"), false);
  assert.equal(Object.hasOwn(await read([item], null), "cinematography"), false);
  const forged = structuredClone(f.proof);
  forged.payload.shots[0].taskId = "other";
  await assert.rejects(read([item], forged), /SERVICE_SOURCE_SIGNATURE_INVALID/u);
  const extra = [{ ...item, prompt: "private", skills: [{ ...item.skills[0], field: "private" }] }];
  assert.deepEqual((await read(extra)).cinematography, [item]);
  const none = { ...item, status: "not_applicable", skills: [] };
  assert.deepEqual((await read([none])).cinematography, [none]);
  for (const changes of [{ status: "not_applicable" }, { shotId: "other" }, { payloadHash: hash("other") },
    { visualReview: "passed" }, { skills: [] }, { skills: [item.skills[0], item.skills[0]] },
    { skills: [{ ...item.skills[0], techniqueHash: "missing" }] }]) {
    assert.deepEqual((await read([{ ...item, ...changes }])).cinematography, [{ ...none, status: "unverified" }]);
  }
});

test("a detached trace cannot change without detection or be transplanted to another signed job", async t => {
  const f = fixture(t);
  const [item] = cameraTrace(f);
  const sign = proof => signCinematography(f.signEnv, proof, [item]);
  const signature = sign(f.proof);
  const view = (cinematographySignature, row = item) => readServiceProgress({ ...f.input, source: f.stage,
    call: async () => ({ ...f.projected, cinematography: [row], cinematographySignature }) });
  const other = signServiceSources(f.signEnv, { ...f.proof.payload, runId: "RUN-else" });
  const unchanged = await view(signature);
  assert.deepEqual(unchanged.cinematography, [item]);
  const skill = item.skills[0];
  for (const [signed, row] of [[undefined], ["broken"], [f.proof.signature], [sign(other)],
    [signature, { ...item, skills: [{ ...skill, skillId: "other" }] }],
    [signature, { ...item, skills: [{ ...skill, instructionHash: hash("other") }] }],
    [signature, { ...item, skills: [{ ...skill, techniqueHash: hash("other") }] }],
    [signature, { ...item, status: "not_applicable", skills: [] }]]) {
    const result = await view(signed, row);
    assert.deepEqual(result.cinematography, [{ ...item, status: "unverified", skills: [] }]);
    assert.deepEqual(result.serviceProof, unchanged.serviceProof);
    assert.equal(result.state, "service_post_ready");
  }
  assert.deepEqual(unchanged.serviceProof.bytes, digest(f.proof));
});

test("read-only scope can inspect but cannot create a post directory, and changes are rechecked before Film", async t => {
  const f = fixture(t);
  const call = async name => name.endsWith("serviceFilm") ? f.projected : f.input.production;
  const shared = join(f.input.env.WORKLOOM_EDIT_STUDIO_ROOT, "workspaces");
  for (const postAllowed of [false, undefined]) {
    f.projected.postAllowed = postAllowed;
    const progress = await readServiceProgress({ ...f.input, call, source: f.stage });
    const opts = { ...f.input, call, progress, source: f.stage, recheck: f.input.refreshSource };
    assert.equal(await serviceFilmContinuation({ ...opts, execute: false }), null);
    await assert.rejects(serviceFilmContinuation({ ...opts, execute: true }), /SERVICE_POST_WRITE_DENIED/u);
  }
  assert.equal(existsSync(shared), false);
  f.projected.postAllowed = true;
  const progress = await readServiceProgress({ ...f.input, call, source: f.stage });
  const recheck = async () => ({ ...await f.input.refreshSource(), postAllowed: false });
  await assert.rejects(serviceFilmContinuation({ ...f.input, call, progress, source: f.stage, recheck, execute: true }),
    /SERVICE_POST_WRITE_DENIED/u);
  const job = join(shared, scope.workspaceId, "service-film", projectId, "attempt-3");
  assert.equal(existsSync(join(job, "film-continuation.json")), false);
  assert.equal(existsSync(join(job, "film-work")), false);
});

test("tampering, reordering, a different project or attempt, missing key and substituted clips cannot confer provenance", t => {
  const f = fixture(t);
  copyServiceSources({ ...f.check, bytes: digest(f.proof), mediaRoot: f.input.env.WORKLOOM_MEDIA_DIR });
  assert.equal(verifyServiceSources(f.check).shots.get("S-1").taskId, "Wan-1");
  for (const changes of [{ postOnly: false }, { publicKey: "" }, { projectId: "VID-other" },
    { shotlist: { ...f.shotlist, source: { ...f.shotlist.source, attempt: 9 } } }, { shotlistSha256: hash("wrong") },
    { shotlist: { ...f.shotlist, shots: [] } }, { shotlist: { ...f.shotlist, shots: [{ ...f.shotlist.shots[0], prompt: "changed" }] } }]) {
    assert.throws(() => verifyServiceSources({ ...f.check, ...changes }));
  }
  const forged = structuredClone(f.proof); forged.payload.shots[0].taskId = "foreign";
  for (const bytes of [digest(forged), Buffer.concat([digest(f.proof), Buffer.from(" ")])]) {
    writeFileSync(f.check.path, bytes); assert.throws(() => verifyServiceSources(f.check), /SIGNATURE_INVALID/u);
  }
  writeFileSync(f.check.path, digest(f.proof));
  const clip = join(f.check.clipDir, "S-1.mp4");
  writeFileSync(clip, "x" + f.media.toString().slice(1));
  assert.throws(() => verifyServiceSources(f.check), /DIGEST_MISMATCH/u);
  rmSync(clip); symlinkSync(f.file, clip);
  assert.throws(() => verifyServiceSources(f.check), /UNSAFE_PATH/u);
});

test("music opt-out is scoped to the whole film, not to scene or raw sound only", () => {
  for (const brief of ["全片无配乐", "无对白、无音乐", "全程不添加旁白或背景音乐"]) assert.equal(noMusic(brief), true);
  for (const brief of ["镜头1无配乐", "原声无配乐、后期有配乐", "原片无配乐，后期加音乐", "全片无配乐限制", undefined]) {
    assert.equal(noMusic(brief), false);
  }
});

test("local-only continuation rechecks original evidence and passes no credential or generation stage to Film", async t => {
  const f = fixture(t);
  Object.assign(f.input.env, { WORKLOOM_BGM_LIBRARY_DIR: join(f.folder, "no-music"), WORKLOOM_BGM_DISCOVER: "0" });
  const input = { ...f.input, admission: () => assert.fail("must not perform budget admission"),
    film: async ({ args, env }) => {
      assert.equal(env.WORKLOOM_ACCESS_TOKEN, undefined);
      assert.equal(env.WORKLOOM_RENDER_SIGNING_SECRET, undefined);
      assert.equal(env.WORKLOOM_RENDER_RECEIPT_PUBLIC_KEY, f.publicKey);
      assert.equal(args[args.indexOf("--assembly-mode") + 1], "post-only");
      assert.ok(args.includes("--no-bgm"));
      assert.ok(!args.some(arg => arg === "--bgm" || arg.startsWith("--bgm-")));
      assert.equal(env.WORKLOOM_BGM_LIBRARY_DIR, undefined);
      assert.equal(env.WORKLOOM_BGM_DISCOVER, undefined);
      assert.equal(env.WORKLOOM_BGM_KEEP_COMPOSITION, undefined);
      assert.doesNotMatch(args[args.indexOf("--stages") + 1], /videos|material-gen|plates|bgm/u);
      return { code: 1 };
    } };
  const stale = { ...input, refreshSource: async () => ({ ...await input.refreshSource(), serviceProof: undefined }) };
  await assert.rejects(continueNativeFilm(stale), /SERVICE_SOURCE_CHANGED_BEFORE_FILM/u);
  assert.equal(existsSync(join(f.folder, "film-continuation.json")), false);
  const result = await continueNativeFilm(input);
  assert.equal(result.state, "film_interrupted"); assert.equal(result.delivered, false);
  assert.equal(result.serviceReceiptSha256, hash(digest(f.proof)));
});

test("signed post asks Film to score the brief and passes only local library settings through both worker filters", async t => {
  const f = fixture(t, false, { ...profile, requirements: "原片无配乐，后期加音乐" });
  const library = join(f.folder, "曲库 A");
  const settings = { WORKLOOM_BGM_LIBRARY_DIR: library, WORKLOOM_BGM_DISCOVER: "0" };
  const ambient = { ...f.input.env, ...settings, WORKLOOM_BGM_KEEP_COMPOSITION: "1", WORKLOOM_BGM_ALLOWED_ROOTS: "/",
    WORKLOOM_BGM_ONLINE_ENDPOINT: "https://example.invalid", WORKLOOM_BGM_API_KEY: "fixture-only" };
  for (const phase of ["plan", "start", "native", "repair"]) {
    const filtered = selectEditAgentEnvironment(ambient, phase);
    for (const key of Object.keys(settings)) assert.equal(filtered[key], undefined);
  }
  const worker = selectEditAgentEnvironment(ambient, "cover");
  const env = selectEditAgentEnvironment(worker, "continue");
  const librarySettings = values => Object.fromEntries(Object.entries(values).filter(([key]) => key.startsWith("WORKLOOM_BGM_")));
  for (const source of [worker, env]) assert.deepEqual(librarySettings(source), settings);
  const result = await continueNativeFilm({ ...f.input, env, admission: () => assert.fail("local post only"),
    film: async ({ args, env: childEnv }) => {
      assert.equal(childEnv.WORKLOOM_ACCESS_TOKEN, undefined);
      assert.deepEqual(librarySettings(childEnv), settings);
      assert.deepEqual(args.filter(arg => arg.startsWith("--bgm") || arg === "--no-bgm"), ["--bgm"]);
      assert.equal(args[args.indexOf("--bgm") + 1], "agent");
      assert.ok(args[args.indexOf("--stages") + 1].split(",").includes("bgm"));
      return { code: 1 };
    } });
  assert.equal(result.delivered, false);
  assert.equal(result.state, "film_interrupted");
});

test("the real Agent job follows run 3 and missing signing stops a new paid Studio request", async t => {
  const f = fixture(t, true), calls = [];
  const { env, archive, service } = f.input;
  f.projected.cinematography = cameraTrace(f);
  f.projected.cinematographySignature = signCinematography(f.signEnv, f.proof, f.projected.cinematography);
  f.projected.renderMetrics = { approvalPending: 0, approvalConsumed: 1, approvalExpired: 1, dispatchStarts: 1,
    additionalDispatches: 0, uncertainSubmissions: 0, acceptedTasks: 1, ingestedShots: 1, firstPass: true };
  const jobs = join(f.folder, "jobs"); mkdirSync(jobs, { mode: 0o700 });
  let ready = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health/product") return res.end(JSON.stringify({ ...service,
      schemaVersion: "workloom.service-product/v1", productId: "workloom-ai-video-edit", repository: "workloom-ai/WorkLoom-video-edit",
      videoStudio: { ...service.videoStudio, renderSigning: ready ? service.videoStudio.renderSigning : { ready: false } } }));
    if (req.headers.authorization !== "Bearer " + env.WORKLOOM_ACCESS_TOKEN) { res.writeHead(401).end(); return; }
    const query = JSON.parse(url.searchParams.get("input") ?? "{}");
    let body;
    switch (url.pathname) {
      case "/trpc/video.gen.catalog": body = { models: [] }; break;
      case "/trpc/video.studio.start": for await (const _ of req) { calls.push("start"); }
        body = { kind: "routed", projectId, runId: "RUN-first", pipeline: "narrative" }; break;
      case "/trpc/video.studio.status": body = { ...query, projectId, status: query.runId === runId ? "finished" : "failed" }; break;
      case "/trpc/video.studio.archive": body = archive; break;
      case "/trpc/video.production.serviceFilm": body = f.projected; break;
      case "/trpc/video.production.shots": body = f.input.production; break;
      default: res.writeHead(404).end(); return;
    }
    res.end(JSON.stringify({ result: { data: body } }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  Object.assign(env, { WORKLOOM_BASE_URL: "http://127.0.0.1:" + server.address().port, WORKLOOM_EDIT_JOBS_ROOT: jobs });
  const run = (id, input) => invokeEditWorkflow(id, input, { root, env });
  const submit = () => run("edit.video.workflow.start", { idempotencyKey: "fixture-rerun", authorization: { textGeneration: true },
    intent: "制作5秒海景短片", brief: profile });
  const doctor = await run("edit.agent.doctor", {});
  assert.equal(doctor.production.renderSigning.ready, false);
  await assert.rejects(submit(), /QUALIFICATION_SIGNING_UNAVAILABLE/u); assert.equal(calls.length, 0);
  ready = true;
  const { jobId } = await submit();
  let current;
  for (let n = 0; n < 100; n++) {
    current = await run("edit.video.workflow.status", { jobId });
    // launch() fsyncs a start_unknown marker before contacting Studio. Under
    // load we can observe it while the one worker is still making its request.
    // Only read the same job again, never re-submit or accept an unknown result.
    if (current.state === "start_unknown" && !current.errorCode) {
      assert.ok(calls.length <= 1);
    } else if (current.state !== "pending" && current.state !== "dispatch_unknown") break;
    await new Promise(done => setTimeout(done, 50));
  }
  assert.equal(current.state, "service_post_ready");
  assert.deepEqual(current.cinematography, f.projected.cinematography);
  assert.equal(current.delivered, false); assert.equal(current.originalRunId, "RUN-first");
  assert.equal(current.runId, runId); assert.equal(current.currentAttempt, 3);
  assert.equal(current.originalStudioStatus, "failed"); assert.equal(calls.length, 1);
  f.projected.postAllowed = false;
  await assert.rejects(run("edit.video.workflow.continue", { jobId, authorization: { mediaGeneration: true } }),
    /SERVICE_POST_WRITE_DENIED/u);
  assert.equal(existsSync(join(jobs, jobId, "continue-dispatch.json")), false);
  f.projected.postAllowed = true;
  const call = async name => name.endsWith("serviceFilm") ? f.projected : f.input.production;
  const progress = await readServiceProgress({ ...f.input, call, source: f.stage });
  const post = await serviceFilmContinuation({ ...f.input, call, progress, source: f.stage,
    recheck: f.input.refreshSource, execute: true });
  f.projected.postAllowed = false;
  const done = await run("edit.video.workflow.status", { jobId });
  assert.equal(done.postAllowed, false);
  assert.equal(done.state, "finished");
  assert.equal(done.originalRunId, "RUN-first"); assert.equal(done.originalStudioStatus, "failed");
  assert.equal(done.delivered, true); assert.equal(done.currentAttempt, 3);
  assert.equal(done.delivery.manifestSha256, post.delivery.manifestSha256);
  assert.equal(done.preproductionMetrics.attempts, 3);
  assert.equal(done.preproductionMetrics.firstPass, false);
  assert.deepEqual(done.renderMetrics, f.projected.renderMetrics);
  assert.deepEqual(done.cinematography, f.projected.cinematography);
  assert.equal(calls.length, 1);
});

test("signed service post scores a local library, mixes the selected bytes once and rechecks the frozen audio", { timeout: 120_000 }, async t => {
  const brief = structuredClone(profile);
  delete brief.requirements;
  const f = fixture(t, true, brief);
  const library = join(f.folder, "Music", "配乐 测试");
  mkdirSync(library, { recursive: true });
  const track = join(library, "帆船.wav");
  execFileSync(process.env.WL_FFMPEG || "ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi",
    "-i", "sine=frequency=520:duration=12:sample_rate=48000", "-ac", "2", "-c:a", "pcm_s16le", track]);
  const trackSha256 = hash(readFileSync(track));
  writeFileSync(join(library, "tracks.json"), digest({ tracks: [
    { id: "sailing", file: "帆船.wav", title: "日出海面", genre: "风景", mood: "宁静", bpm: 96,
      durationSec: 12, sha256: trackSha256, license: "workloom-self-generated" },
  ] }));
  Object.assign(f.input.env, { WORKLOOM_BGM_LIBRARY_DIR: library, WORKLOOM_BGM_DISCOVER: "0", WORKLOOM_BGM_HOME: join(f.folder, "bgm") });
  const call = async name => name.endsWith("serviceFilm") ? f.projected : f.input.production;
  const progress = await readServiceProgress({ ...f.input, call, source: f.stage });
  const job = join(f.input.env.WORKLOOM_EDIT_STUDIO_ROOT, "workspaces", scope.workspaceId, "service-film", projectId, "attempt-3");
  const post = await serviceFilmContinuation({ ...f.input, call, progress, source: f.stage, recheck: f.input.refreshSource, execute: true });
  assert.equal(post.state, "finished", post.errorCode + " " + readFileSync(join(job, "film.log"), "utf8").slice(-1600));
  assert.equal(post.delivered, true);
  assert.equal(post.delivery.technicalQuality, "passed");
  assert.equal(post.delivery.durationSeconds, 5);
  assert.equal(post.delivery.coverMode, "none");
  assert.deepEqual(post.budget, { localPostOnly: true, paidCalls: 0 });
  assert.deepEqual(JSON.parse(readFileSync(join(job, "film-brief.json"))), brief);
  const manifestFile = join(job, post.delivery.manifestPath);
  const manifest = JSON.parse(readFileSync(manifestFile));
  assert.equal(manifest.bgm.layer, "on");
  const mixes = manifest.generationQuality.processing.filter(row => row.stage === "bgm");
  assert.equal(mixes.length, 1);
  const { execution, inputs } = JSON.parse(readFileSync(join(dirname(manifestFile), mixes[0].path)));
  const report = execution.processorReport;
  const selection = manifest.bgm.postSelection;
  assert.equal(selection.role, "bgm-composer");
  assert.equal(selection.selectedBy, "bgm-agent-scored");
  assert.equal(selection.libraryKind, "local-custom");
  assert.equal(selection.licenseInfo.commercial, true);
  assert.equal(selection.track.id, "sailing");
  assert.equal(selection.track.sha256, trackSha256);
  assert.equal(selection.scoring.pinned, false);
  assert.equal(execution.argv[0], "mix");
  assert.equal(execution.trackSha256, trackSha256);
  assert.equal(report.bgm.sha256, trackSha256);
  assert.ok(report.beforeInputs.some(row => row.path === report.bgm.path && row.sha256 === trackSha256));
  assert.equal(hash(readFileSync(track)), trackSha256);
  const audio = inputs.find(row => row.sha256 === trackSha256);
  const snapshot = join(dirname(manifestFile), audio.path);
  assert.equal(hash(readFileSync(snapshot)), trackSha256);
  writeFileSync(snapshot, "tampered input");
  const readback = await serviceFilmContinuation({ ...f.input, call, progress, source: f.stage, recheck: f.input.refreshSource, execute: false });
  assert.equal(readback.delivered, false);
  assert.equal(readback.state, "delivery_unverified");
});

function coverFixture(t, real) {
  const brief = structuredClone(profile);
  Object.assign(brief.productionRequirements, { coverDelivery: "standalone", openWithCover: true, coverIntroSeconds: 1.5 });
  const f = fixture(t, real, brief);
  const coverPlan = join(f.folder, "cover-plan.json"), coverTitleLayer = join(f.folder, "cover-title-layer.png");
  const headline = "海上日出";
  execFileSync(process.env.WL_FFMPEG || "ffmpeg", ["-v", "error", "-f", "lavfi", "-i",
    "color=black@0:s=854x480,format=rgba,drawbox=x=72:y=56:w=240:h=80:color=black@0.85:t=fill:replace=1,"
    + "drawtext=fontfile=bundles/ai-video/library/fonts/cn/SourceHanSansCN-Heavy.otf:fontcolor=white:fontsize=44:x=104:y=72:text=" + headline,
    "-frames:v", "1", coverTitleLayer], { cwd: root, timeout: 30_000 });
  const titleLayerSha256 = hash(readFileSync(coverTitleLayer));
  const plan = { headline, titleLayerSha256, layout: "person-right", person: { enabled: false, widthRatio: .42 },
    background: { shotId: "S-1", atSec: 0, treatment: "scrim" }, rationale: "首帧叠加片名，保留原片时间轴",
    typography: { fontId: "source-han-heavy", headlineSizeRatio: .09, sublineSizeRatio: .035,
      color: "#FFFFFF", accentColor: "#FF3B30", align: "left" },
    copyCandidates: [headline, "日出扬帆", "破晓出海", "晨帆", "迎着朝阳"].map(text => ({
      text, hookFormula: "场景", fact: "日出海面", reason: "对应首镜", total: 8,
    })), copySelfCheck: { passed: true, forbiddenExamplesHit: [] } };
  return { f, plan, coverPlan, coverTitleLayer };
}

test("Film forwards a frozen title layer as a full-frame subject and preserves explicit portrait plans", async t => {
  for (const mode of ["overlay", "no-inset", "portrait"]) {
    const { f, plan, coverPlan, coverTitleLayer } = coverFixture(t, false);
    if (mode !== "overlay") delete plan.titleLayerSha256;
    plan.person.enabled = mode === "portrait";
    writeFileSync(coverPlan, digest(plan));
    let calls = 0;
    const result = await continueNativeFilm({ ...f.input, coverPlan,
      ...(mode === "overlay" ? { coverTitleLayer } : {}),
      film: async ({ args }) => {
        calls++;
        const values = name => args.flatMap((arg, index) => arg === name ? [args[index + 1]] : []);
        assert.deepEqual(values("--cover-hero"), mode === "portrait" ? [] : ["subject"]);
        assert.deepEqual(values("--cover-plan"), [join(f.folder, "film-cover-plan-" + hash(digest(plan)) + ".json")]);
        assert.deepEqual(values("--cover-title-layer"), mode === "overlay"
          ? [join(f.folder, "film-cover-title-" + plan.titleLayerSha256 + ".png")] : []);
        return { code: 1 };
      } });
    assert.equal(calls, 1);
    assert.equal(result.delivered, false);
  }
});

test("signed service Film binds the reviewed title layer to the opening without extending the master", { timeout: 120_000 }, async t => {
  const { f, plan, coverPlan, coverTitleLayer } = coverFixture(t, true);
  const { headline, titleLayerSha256 } = plan;
  const call = async name => name.endsWith("serviceFilm") ? f.projected : f.input.production;
  const progress = await readServiceProgress({ ...f.input, call, source: f.stage });
  const options = { ...f.input, call, progress, source: f.stage, recheck: f.input.refreshSource, execute: true,
    coverPlan, coverTitleLayer };
  const job = join(f.input.env.WORKLOOM_EDIT_STUDIO_ROOT, "workspaces", scope.workspaceId, "service-film", projectId, "attempt-3");
  for (const [change, code] of [
    [{ headline: "未选文案" }, "FILM_COVER_PLAN_INVALID"],
    [{ copyCandidates: [...plan.copyCandidates.slice(0, 4), plan.copyCandidates[0]] }, "FILM_COVER_PLAN_INVALID"],
    [{ copySelfCheck: { passed: false, forbiddenExamplesHit: [] } }, "FILM_COVER_PLAN_INVALID"],
    [{ titleLayerSha256: hash("different layer") }, "FILM_COVER_TITLE_LAYER_INVALID"],
  ]) {
    writeFileSync(coverPlan, digest({ ...plan, ...change }));
    await assert.rejects(serviceFilmContinuation(options), { code });
    assert.equal(existsSync(join(job, "film-continuation.json")), false);
    assert.equal(existsSync(join(job, "film-work")), false);
  }
  writeFileSync(coverPlan, digest(plan));
  const post = await serviceFilmContinuation(options);
  assert.equal(post.state, "finished", post.errorCode + " " + readFileSync(join(job, "film.log"), "utf8").slice(-1600));
  assert.equal(post.delivered, true);
  assert.deepEqual(post.budget, { localPostOnly: true, paidCalls: 0 });
  assert.equal(post.delivery.coverMode, "overlay");
  assert.equal(post.delivery.durationSeconds, 5);
  const file = join(job, post.delivery.manifestPath), manifest = JSON.parse(readFileSync(file));
  const stage = id => {
    const receipts = manifest.generationQuality.processing.filter(row => row.stage === "cover" && row.id === id);
    assert.equal(receipts.length, 1);
    return JSON.parse(readFileSync(join(dirname(file), receipts[0].path)));
  };
  const design = stage("cover"), burn = stage("cover-intro");
  assert.equal(design.execution.designSha256, hash(digest(plan)));
  assert.deepEqual(design.execution.plan.copyCandidates, plan.copyCandidates);
  assert.deepEqual(design.execution.plan.copySelfCheck, plan.copySelfCheck);
  assert.equal(design.execution.plan.headline, headline);
  assert.equal(design.execution.plan.person.enabled, false);
  assert.equal(design.execution.plan.titleLayerSha256, titleLayerSha256);
  assert.equal(burn.execution.titleLayerSha256, titleLayerSha256);
  for (const receipt of [design, burn]) assert.ok(receipt.inputs.some(item => item.sha256 === titleLayerSha256));
  assert.equal(manifest.coverProof.introSeconds, 0);
  assert.equal(manifest.coverProof.coverFrames, 36);
  assert.equal(burn.execution.sourceFrames, 120);
  assert.equal(burn.execution.outputFrames, 120);
  for (const path of [f.file, manifest.deliverable.path]) {
    const video = JSON.parse(execFileSync(process.env.WL_FFPROBE || "ffprobe", ["-v", "error", "-count_frames",
      "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,r_frame_rate,duration", "-of", "json", path],
    { timeout: 30_000 })).streams[0];
    assert.equal(video.nb_read_frames, "120");
    assert.equal(video.r_frame_rate, "24/1");
    assert.equal(Number(video.duration), 5);
  }
  assert.deepEqual(readFileSync(f.file), f.media);
  const locked = design.inputs.find(item => item.sha256 === titleLayerSha256);
  writeFileSync(join(dirname(file), locked.path), "replaced overlay");
  const altered = await serviceFilmContinuation({ ...options, execute: false });
  assert.equal(altered.delivered, false);
  assert.equal(altered.state, "delivery_unverified");
});

test("real local Film produces a current signed master, links a second job, and refuses changed originals", { timeout: 120_000 }, async t => {
  const f = fixture(t, true);
  const call = async name => name.endsWith("serviceFilm") ? f.projected : f.input.production;
  const progress = await readServiceProgress({ ...f.input, call, source: f.stage });
  const options = { ...f.input, call, progress, source: f.stage, recheck: f.input.refreshSource, execute: true };
  const job = join(f.input.env.WORKLOOM_EDIT_STUDIO_ROOT, "workspaces", scope.workspaceId, "service-film", projectId, "attempt-3");
  const first = await serviceFilmContinuation(options);
  assert.equal(first.state, "finished", first.errorCode + " " + readFileSync(join(job, "film.log"), "utf8").slice(-1600));
  assert.equal(first.delivered, true); assert.equal(first.delivery.durationSeconds, 5);
  const again = await serviceFilmContinuation({ ...options, execute: false, receiptPath: join(f.folder, "another.json"),
    receipt: { ...f.input.receipt, requestSha256: hash("second job") } });
  assert.deepEqual(again, first);
  await assert.rejects(serviceFilmContinuation({ ...options, execute: false,
    recheck: async () => ({ ...await f.input.refreshSource(), serviceProof: null }) }), /SERVICE_SOURCE_CHANGED/u);
  const clip = join(job, "film-work", "clips", projectId, "S-1.mp4");
  writeFileSync(clip, Buffer.alloc(f.media.length));
  assert.equal((await serviceFilmContinuation({ ...options, execute: false })).delivered, false);
});

function signedProductFixture(t, real) {
  const test = coverFixture(t, real);
  const { f, plan } = test;
  const { shotlist, stage, input, proof } = f;
  const product = { shotId: "S-1", assetId: "sample", name: plan.headline, view: "front", bindingId: hash("binding"),
    revisionId: hash("revision"), skuId: "SKU-10", packId: "pack", origin: "catalog", sha256: hash("fixture"), bytes: 2048 };
  const projected = productFieldProjection(product);
  plan.productLabel = { shotId: product.shotId, text: product.name, bindingSha256: projected.bindingSha256 };
  const dir = input.archive.archiveRoot, out = join(dir, stage.outputRef);
  const metadata = JSON.parse(readFileSync(out));
  metadata.productionEvidence.pipelineKind = input.receipt.pipeline = "marketing";
  shotlist.shots[0].fields = { productReferences: projected };
  writeFileSync(join(dir, metadata.cliShotlistRef), digest(shotlist));
  proof.payload.shotlistSha256 = metadata.cliShotlistSha256 = hash(digest(shotlist));
  writeFileSync(out, digest(metadata));
  proof.payload.outputSha256 = stage.outputSha256 = hash(digest(metadata));
  proof.payload.shots[0].productReference = { ...product, bindingSha256: projected.bindingSha256, ordinal: 1, visualReview: "unverified" };
  input.serviceProof.bytes = digest(signServiceSources(f.signEnv, proof.payload));
  writeFileSync(f.check.path, input.serviceProof.bytes);
  return test;
}

test("a product label requires the signed opening, exact version and derived clock before local Film", async t => {
  const { f, plan, coverPlan, coverTitleLayer } = signedProductFixture(t, false);
  const input = { ...f.input, coverPlan, coverTitleLayer, film: () => assert.fail("worker forbidden") };
  for (const change of [{ text: "日出" }, { bindingSha256: hash("replacement") }, { startFrame: 8 }, { shotId: "other" }]) {
    writeFileSync(coverPlan, digest({ ...plan, productLabel: { ...plan.productLabel, ...change } }));
    await assert.rejects(continueNativeFilm(input), { code: "FILM_COVER_PRODUCT_LABEL_INVALID" });
  }
  writeFileSync(coverPlan, digest(plan));
  const bad = { ...input.serviceProof, bytes: digest({ ...f.proof, signature: "invalid" }) };
  await assert.rejects(continueNativeFilm({ ...input, serviceProof: bad }), { code: "FILM_COVER_PRODUCT_LABEL_INVALID" });
  assert.equal(existsSync(join(f.folder, "film-continuation.json")), false);
  assert.equal(existsSync(join(f.folder, "film-work")), false);
});

test("signed product post freezes label and verifies the actual first cut on independent readback",
  { timeout: 120_000 }, async t => {
  const { f, plan, coverPlan, coverTitleLayer } = signedProductFixture(t, true);
  writeFileSync(coverPlan, digest(plan));
  const post = await continueNativeFilm({ ...f.input, coverPlan, coverTitleLayer });
  assert.equal(post.state, "finished", post.errorCode + " " + readFileSync(join(f.folder, "film.log"), "utf8").slice(-1200));
  const file = join(f.folder, post.delivery.manifestPath);
  const manifest = JSON.parse(readFileSync(file));
  assert.deepEqual(manifest.coverProof.productLabel, { ...plan.productLabel, startFrame: 36, endFrame: 120 });
  writeFileSync(coverPlan, "{}");
  assert.deepEqual(await readFilmContinuation(f.input), post);
  const journal = join(f.folder, "film-continuation.json");
  const original = readFileSync(journal);
  writeFileSync(journal, digest({ ...JSON.parse(original), productLabel: { ...plan.productLabel, text: "其他" } }));
  assert.equal((await readFilmContinuation(f.input)).delivered, false);
  writeFileSync(journal, original);
  delete manifest.coverProof.productLabel;
  writeFileSync(file, digest(manifest));
  assert.equal((await readFilmContinuation(f.input)).delivered, false);
});
