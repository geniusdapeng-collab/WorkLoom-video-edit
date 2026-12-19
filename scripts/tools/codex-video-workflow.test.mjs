import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { buildStudioInput } from "./codex-video-workflow.mjs";
import { checkpointDiagnosis } from "./lib/preproduction-checkpoint.mjs";

const execute = promisify(execFile);
const token = randomUUID();
const script = "scripts/tools/codex-video-workflow.mjs";
const intent = '  用 Codex 调用 Edit 做１７秒《产品演示》  ';
const normalStart = { kind: "routed", projectId: "VID-001", runId: "RUN-001", pipeline: "marketing" };
const editProduct = { schemaVersion: "workloom.service-product/v1", productId: "workloom-ai-video-edit", repository: "workloom-ai/WorkLoom-video-edit" };
const state = (status, extra = {}) => ({ ...normalStart, status, currentGate: null, pendingApprovalId: null, ...extra });
const stage = (overrides = {}) => ({ stageId: "preproduction", attempt: 1, status: "done", runId: "RUN-001",
  outputRef: "stages/preproduction/attempt-1.output.json", outputSha256: "d".repeat(64), ...overrides });
const archive = (stages) => ({ projectId: "VID-001", archiveExists: true, pendingApprovalId: null, stages });
const wanProfile = { resolution: "480p", frameRate: 24, subtitleMode: "none", nativeAudio: true,
  openWithCover: false, titleCard: false, durationToleranceFrames: 1 };
const wanBrief = { videoModelId: "happywan", duration: 17, character: "none", aspectRatio: "16:9", productionRequirements: wanProfile };

async function cli(args, bearer = token, extraEnv = {}) {
  // The local mock owns its Studio identity. Never forward an operator's shared archive root or login.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("WORKLOOM_")));
  delete env.HR_WORK_DIR;
  Object.assign(env, extraEnv);
  if (bearer === null) delete env.WORKLOOM_ACCESS_TOKEN;
  else env.WORKLOOM_ACCESS_TOKEN = bearer;
  let out;
  try { out = { ...await execute(process.execPath, ["--import", "tsx", script, ...args], { env, timeout: 45_000 }), code: 0 }; }
  catch (error) { out = { stdout: error.stdout, stderr: error.stderr, code: error.code }; }
  assert.equal((out.stdout + out.stderr).includes(token), false, "bearer must never be printed");
  assert.ok(out.stdout || out.stderr, `CLI produced no receipt (exit ${out.code})`);
  return { code: out.code, body: JSON.parse(out.stdout || out.stderr) };
}

async function fixture(t, handlers = {}) {
  const root = mkdtempSync(join(tmpdir(), "edit-workflow-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const requests = [];
  const productRequests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health/product") {
      productRequests.push({ method: req.method, hasAuthorization: req.headers.authorization !== undefined });
      const identity = handlers.product ? handlers.product(req, res) : editProduct;
      if (!res.writableEnded) res.end(JSON.stringify(identity));
      return;
    }
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const input = req.method === "POST" ? JSON.parse(Buffer.concat(body).toString("utf8")) : JSON.parse(url.searchParams.get("input") ?? "null");
    requests.push({ path: url.pathname, method: req.method, input, auth: req.headers.authorization === `Bearer ${token}` });
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const procedure = url.pathname.split(".").at(-1);
    const handler = handlers[procedure];
    if (!handler) { res.writeHead(404).end(); return; }
    const data = handler(req, res);
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: { data } }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise((done) => { server.close(done); server.closeAllConnections(); }));
  const api = `http://127.0.0.1:${server.address().port}`, receipt = join(root, "studio.json");
  return { root, api, receipt, requests, productRequests, start: ["--intent", intent, "--execute", "--api", api, "--receipt", receipt],
    status: ["--status", "--receipt", receipt] };
}

test("one-line plan preserves raw text and uses the canonical duration and brief contract without HTTP", async (t) => {
  const f = await fixture(t);
  const briefPath = join(f.root, "brief.json");
  writeFileSync(briefPath, JSON.stringify({ duration: "17", product: "合成商品", brand: { name: "合成品牌" }, platform: "douyin" }));
  const result = await cli(["--intent", intent, "--brief", briefPath, "--api", f.api], null);
  assert.equal(result.code, 0);
  assert.equal(result.body.state, "plan");
  assert.deepEqual(result.body.input, { intent, route: "auto", metadata: { brief: { duration: 17, product: "合成商品", brand: { name: "合成品牌" }, platform: "douyin" } } });
  assert.equal(result.body.delivered, false);
  assert.equal((await cli(["--intent", "用 Codex 调用 Edit 做十七秒叙事短片"], null)).body.durationSeconds, 17);
  assert.equal((await cli(["--intent", "做半分钟短片"], null)).body.durationSeconds, 30);
  assert.deepEqual(f.requests, []);
  assert.equal(existsSync(f.receipt), false);
});

test("visual brief fields keep original text, legacy style objects and portrait constraints intact", () => {
  const visual = { visualStyle: "  自然侧光，３５ｍｍ 镜头  ", scene: "展馆内景\n沿展台缓推", location: "品牌展馆 A 区" };
  const style = { primary: "自然侧光，35mm 镜头", palette: ["灰", "蓝"] };
  const actor = { ...wanBrief, character: "actor-1", constraints: { portraitReuseSha256: "a".repeat(64) } };
  for (const legacy of [style, "自然侧光,35mm 镜头"]) {
    const brief = { ...actor, ...visual, style: legacy };
    assert.deepEqual(buildStudioInput(intent, brief), { intent, route: "auto", metadata: { brief: { ...brief, audio: true } } });
  }
  assert.deepEqual(buildStudioInput(intent, { style }).metadata.brief, { style, duration: 17 });
  assert.throws(() => buildStudioInput(intent, { ...actor, ...visual, constraints: {} }), { code: "HAPPYWAN_TEXT_ONLY_REQUIRED" });
});

test("visual brief fields share description limits and cannot introduce HappyWan media", () => {
  const limit = "景".repeat(16_384);
  for (const key of ["visualStyle", "scene", "location"]) {
    assert.equal(buildStudioInput(intent, { [key]: limit }).metadata.brief[key], limit);
    for (const value of ["", " \n　", "室\0内", limit + "景", 123, false, null, ["室内"], { text: "室内" }]) {
      assert.throws(() => buildStudioInput(intent, { [key]: value }), { code: "BRIEF_INVALID" });
    }
    assert.throws(() => buildStudioInput(intent, { ...wanBrief, [key]: "image://portrait" }), { code: "HAPPYWAN_TEXT_ONLY_REQUIRED" });
  }
  assert.throws(() => buildStudioInput(intent, { visual_style: "室内" }), { code: "BRIEF_INVALID" });
});

test("visual brief conflicts stop before dispatch and corrected marketing input matches the frozen request hash", async t => {
  const f = await fixture(t, { start: () => normalStart });
  const briefPath = join(f.root, "brief.json");
  const args = ["--brief", briefPath, "--route", "marketing"];
  const brief = { visualStyle: "保留自然光", scene: "窗边展示", location: "企业展厅" };
  writeFileSync(briefPath, JSON.stringify({ ...brief, style: "仅用棚灯" }));
  assert.deepEqual(await cli([...f.start, ...args]), { code: 2, body: { code: "VISUAL_STYLE_CONFLICT", delivered: false } });
  assert.deepEqual(f.productRequests, []);
  assert.equal(existsSync(f.receipt), false);
  writeFileSync(briefPath, JSON.stringify(brief));
  const plan = await cli(["--intent", intent, ...args], null);
  const started = await cli([...f.start, ...args]);
  const input = { intent, route: "marketing", metadata: { brief: { ...brief, duration: 17 } } };
  assert.deepEqual(plan.body.input, input);
  assert.deepEqual(f.requests.map(req => req.input), [input]);
  assert.equal(started.body.state, "studio_started");
  assert.equal(started.body.requestSha256, hash(JSON.stringify(input)));
  assert.equal(JSON.parse(readFileSync(f.receipt)).requestSha256, plan.body.requestSha256);
});

test("a route selection changes only the routing field and its request digest", async (t) => {
  const f = await fixture(t, { start: () => ({ ...normalStart, pipeline: "narrative" }) });
  const plan = async route => (await cli(["--intent", intent, "--route", route])).body;
  const auto = await plan("auto");
  const narrative = await plan("narrative");
  assert.deepEqual(narrative.input, { ...auto.input, route: "narrative" });
  assert.notEqual(narrative.requestSha256, auto.requestSha256);
  assert.equal((await plan("marketing")).input.route, "marketing");
  for (const args of [[...f.start, "--route", "invalid"], [...f.status, "--route", "auto"],
    [...f.start, "--route", "auto", "--route", "marketing"], ["--continue", "--receipt", f.receipt, "--route", "narrative"]]) {
    assert.equal((await cli(args)).body.code, "ARGUMENTS_INVALID");
  }
  assert.equal(f.requests.length, 0);
  const result = await cli([...f.start, "--route", "narrative"]);
  assert.equal(result.body.state, "studio_started");
  assert.equal(result.body.requestSha256, narrative.requestSha256);
  assert.deepEqual(f.requests.map(request => request.input), [narrative.input]);
});

test("HappyWan plans bind the exact video model and propagate the approved audio switch to Studio", () => {
  for (const nativeAudio of [true, false]) {
    const brief = { ...wanBrief, productionRequirements: { ...wanProfile, nativeAudio }, characters: [], references: [], assets: [] };
    const request = buildStudioInput(intent, brief);
    assert.deepEqual(request, { intent, route: "auto", metadata: { brief: { ...brief, audio: nativeAudio } } });
    assert.equal(Object.hasOwn(brief, "audio"), false);
  }
});

test("HappyWan never inherits the normal Studio default from an ambiguous or incomplete selector", () => {
  for (const videoModelId of ["HappyWan", "happywan ", "seedance", null]) {
    assert.throws(() => buildStudioInput(intent, { ...wanBrief, videoModelId }), { code: "BRIEF_INVALID" });
  }
  assert.throws(() => buildStudioInput("用 HappyWan 做17秒视频"), { code: "HAPPYWAN_EXPLICIT_MODEL_REQUIRED" });
  assert.throws(() => buildStudioInput(intent, { productionRequirements: wanProfile }), { code: "HAPPYWAN_EXPLICIT_MODEL_REQUIRED" });
  for (const productionRequirements of [undefined, { ...wanProfile, frameRate: 30 }, { ...wanProfile, resolution: "1080p" }]) {
    const brief = { ...wanBrief };
    if (productionRequirements) brief.productionRequirements = productionRequirements;
    else delete brief.productionRequirements;
    assert.throws(() => buildStudioInput(intent, brief), { code: "HAPPYWAN_PROFILE_INVALID" });
  }
  assert.throws(() => buildStudioInput(intent, { ...wanBrief, audio: false }), { code: "HAPPYWAN_PROFILE_INVALID" });
});

test("HappyWan rejects a missing aspect ratio instead of inheriting the Studio default", () => {
  const { aspectRatio, ...withoutAspect } = wanBrief;
  assert.throws(() => buildStudioInput(intent, withoutAspect), { code: "HAPPYWAN_PROFILE_INVALID" });
});

test("HappyWan hints in user requirements veto implicit Ark, but unrelated product names keep normal routing", () => {
  const ad = "做17秒 Happy Wanderer 产品广告";
  assert.deepEqual(buildStudioInput(ad), { intent: ad, route: "auto", metadata: { brief: { duration: 17 } } });
  assert.throws(() => buildStudioInput(intent, { requirements: "只允许用 HappyWan" }), { code: "HAPPYWAN_EXPLICIT_MODEL_REQUIRED" });
  assert.throws(() => buildStudioInput(intent, { specialRequirements: "用 ＨａｐｐｙＷａｎ 生成" }), { code: "HAPPYWAN_EXPLICIT_MODEL_REQUIRED" });
});

test("HappyWan rejects unpinned default or explicit casting and attached media before text admission", () => {
  const { character, ...implicitCast } = wanBrief;
  assert.throws(() => buildStudioInput(intent, implicitCast), { code: "HAPPYWAN_TEXT_ONLY_REQUIRED" });
  for (const fields of [{ character: "actor-1" }, { characters: [{ id: "actor" }] }, { references: ["image.jpg"] },
    { assets: { footage: ["sample.mp4"] } }, { requirements: { referenceImageUrls: ["image.jpg"] } },
    { sound: { reference_audio_urls: ["song.wav"] } }, { description: "image://portrait" }]) {
    assert.throws(() => buildStudioInput(intent, { ...wanBrief, ...fields }), { code: "HAPPYWAN_TEXT_ONLY_REQUIRED" });
  }
});

test("HappyWan preserves omitted casting for Studio only with a single manifest digest", () => {
  const { character, ...implicitCast } = wanBrief;
  const constraints = { portraitReuseSha256: "b".repeat(64) };
  const brief = { ...implicitCast, constraints };
  const rawIntent = "拍一条17秒的烘焙短片。";
  assert.deepEqual(buildStudioInput(rawIntent, brief), {
    intent: rawIntent, route: "auto", metadata: { brief: { ...brief, audio: true } },
  });
  for (const fields of [{ character: null }, { character: " " }, { characters: ["actor-2"] },
    { constraints: { portraitReuseSha256: "b".repeat(63) } }, { constraints: { portraitReuseSha256: [constraints.portraitReuseSha256] } },
    { references: ["extra.jpg"] }, { assets: ["data:image/jpeg;base64,Zm9v"] }]) {
    assert.throws(() => buildStudioInput(rawIntent, { ...brief, ...fields }), { code: "HAPPYWAN_TEXT_ONLY_REQUIRED" });
  }
  assert.throws(() => buildStudioInput("全片无人。", { ...brief, character }), { code: "HAPPYWAN_PORTRAIT_CONFLICT" });
});

test("HappyWan accepts one manifest pin, never inline or contradictory sources", () => {
  const constraints = { portraitReuseSha256: "a".repeat(64) };
  const brief = { ...wanBrief, character: "actor-1", constraints };
  assert.deepEqual(buildStudioInput(intent, brief).metadata.brief, { ...brief, audio: true });
  for (const fields of [{ character: "../actor" }, { character: undefined }, { character: "actor-1,actor-2" },
    { constraints: { portraitReuseSha256: "a".repeat(63) } }, { constraints: { portraitReuseSha256: ["a".repeat(64)] } },
    { characters: ["actor-2"] }, { references: ["image.jpg"] }, { constraints: { ...constraints, media: [{ type: "reference_image" }] } },
    { requirements: "data:image/jpeg;base64,Zm9v" }, { assets: ["https://example.org/ref.jpg"] }]) {
    assert.throws(() => buildStudioInput(intent, { ...brief, ...fields }));
  }
  assert.throws(() => buildStudioInput(intent, { ...wanBrief, constraints }), { code: "HAPPYWAN_PORTRAIT_CONFLICT" });
});

test("HappyWan start verifies deferred rendering, retains the model on disk, preserves approval and routes to the service", async t => {
  let current = state("awaiting_approval", { pendingApprovalId: "APP-001" });
  let deferred = false;
  const f = await fixture(t, { product: () => ({ ...editProduct, videoStudio: { deferRender: deferred } }),
    start: () => normalStart, status: () => current, archive: () => archive([stage()]) });
  const briefPath = join(f.root, "brief.json");
  writeFileSync(briefPath, JSON.stringify(wanBrief));
  const args = [...f.start, "--brief", briefPath], resume = ["--continue", "--receipt", f.receipt];
  assert.equal((await cli(args)).body.code, "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
  assert.deepEqual(f.requests, []);
  assert.equal(existsSync(f.receipt), false);
  deferred = true;
  assert.equal((await cli(args)).body.state, "studio_started");
  assert.deepEqual(f.requests[0].input.metadata.brief, { ...wanBrief, audio: true });
  assert.equal(JSON.parse(readFileSync(f.receipt)).videoModelId, "happywan");
  assert.equal((await cli(resume)).body.state, "awaiting_approval");
  current = state("finished");
  const ready = (await cli(f.status)).body;
  assert.equal(ready.state, "preproduction_archived");
  assert.match(ready.next.join(" "), /render-project\.mts --model happywan/);
  assert.doesNotMatch(ready.next.join(" "), /--continue/);
  const blocked = await cli(resume);
  assert.equal(blocked.code, 2);
  assert.equal(blocked.body.code, "RENDER_PROJECT_MODEL_HAPPYWAN_REQUIRED");
  assert.equal(blocked.body.delivered, false);
  assert.match(blocked.body.next.join(" "), /render-project\.mts --model happywan/);
  assert.equal(f.requests.filter(r => r.method === "POST").length, 1);
  assert.equal(existsSync(join(f.root, "film-continuation.json")), false);
});

test("unsupported, out-of-range, ambiguous and conflicting duration or brief fail before dispatch", async (t) => {
  const f = await fixture(t), briefPath = join(f.root, "brief.json");
  writeFileSync(briefPath, JSON.stringify({ duration: 30 }));
  const cases = [
    [["--intent", "用 Codex 调用 Edit 做一个视频"], "DURATION_REQUIRED"],
    [["--intent", "做 17 秒或 30 秒"], "DURATION_AMBIGUOUS"],
    [["--intent", "做 17-30 秒"], "DURATION_AMBIGUOUS"],
    [["--intent", "做 1 分 30 秒"], "DURATION_AMBIGUOUS"],
    [["--intent", "做约十七秒短片"], "DURATION_AMBIGUOUS"],
    [["--intent", "做 3 秒"], "DURATION_INVALID"],
    [["--intent", "做 200 秒"], "DURATION_INVALID"],
    [["--intent", intent, "--brief", briefPath], "DURATION_CONFLICT"],
  ];
  await Promise.all(cases.map(async ([args, code]) => {
    const result = await cli([...args, "--execute", "--api", f.api, "--receipt", f.receipt]);
    assert.equal(result.code, 2); assert.equal(result.body.code, code);
  }));
  for (const brief of [{ duration: [] }, { product: 123 }, { approval: "yes" }, { brand: {} }, { productionRequirements: {} }]) {
    writeFileSync(briefPath, JSON.stringify(brief));
    const result = await cli([...f.start, "--brief", briefPath]);
    assert.equal(result.code, 2); assert.equal(result.body.code, "BRIEF_INVALID");
  }
  assert.deepEqual(f.requests, []);
  assert.equal(existsSync(f.receipt), false);
});

test("authorized start persists one private marker before POST and duplicates cannot dispatch", async (t) => {
  let f;
  f = await fixture(t, { start: () => {
    assert.equal(JSON.parse(readFileSync(f.receipt, "utf8")).state, "start_unknown");
    return normalStart;
  } });
  const results = await Promise.all([cli(f.start), cli(f.start)]);
  assert.equal(results.filter(x => x.body.state === "studio_started").length, 1);
  assert.equal(results.filter(x => x.body.code === "RECEIPT_EXISTS").length, 1);
  assert.deepEqual(f.requests, [{ path: "/trpc/video.studio.start", method: "POST", auth: true, input: { intent, route: "auto", metadata: { brief: { duration: 17 } } } }]);
  assert.equal(statSync(f.receipt).mode & 0o777, 0o600);
  const raw = readFileSync(f.receipt, "utf8"), receipt = JSON.parse(raw);
  assert.equal(receipt.runId, "RUN-001"); assert.equal(receipt.delivered, false);
  assert.equal(raw.includes(token) || raw.includes(intent), false);
});

test("explicit bearer, literal loopback, private directory and no receipt symlink are required", async (t) => {
  const f = await fixture(t, { start: () => normalStart });
  assert.equal((await cli(f.start, null)).body.code, "MEMBER_TOKEN_REQUIRED");
  assert.equal((await cli(["--intent", `做17秒视频 ${token}`])).body.code, "CREDENTIAL_IN_INPUT");
  for (const api of ["http://localhost:55555", "http://2130706433:55555", "https://127.0.0.1:55555", `${f.api}/other`]) {
    const args = f.start.map(arg => arg === f.api ? api : arg);
    assert.equal((await cli(args)).body.code, "API_NOT_LOOPBACK");
  }
  const shared = join(f.root, "shared");
  // The host may set umask 077. Only the empty child of our private test
  // root needs group read permission to exercise the rejection path.
  mkdirSync(shared, { mode: 0o700 });
  chmodSync(shared, 0o740);
  assert.equal(statSync(shared).mode & 0o077, 0o040);
  assert.equal((await cli(f.start.map(arg => arg === f.receipt ? join(shared, "studio.json") : arg))).body.code, "RECEIPT_DIRECTORY_NOT_PRIVATE");
  const unrelated = join(f.root, "untouched"); writeFileSync(unrelated, "unrelated", { mode: 0o600 });
  symlinkSync(unrelated, f.receipt);
  assert.equal((await cli(f.start)).body.code, "RECEIPT_EXISTS");
  assert.equal((await cli(f.status)).body.code, "RECEIPT_INVALID");
  assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
  assert.deepEqual(f.requests, []);
});

test("disconnect and HTTP redirects preserve an unknown marker and do not retry or follow", async (t) => {
  const uncertain = await fixture(t, { start: (req) => { req.socket.destroy(); } });
  const result = await cli(uncertain.start);
  assert.equal(result.code, 1); assert.equal(result.body.state, "start_unknown");
  assert.equal((await cli(uncertain.status)).body.state, "start_unknown");
  assert.equal(JSON.parse(readFileSync(uncertain.receipt, "utf8")).errorCode, "STUDIO_RESPONSE_UNKNOWN");
  assert.equal((await cli(uncertain.start)).body.code, "RECEIPT_EXISTS");
  assert.equal(uncertain.requests.length, 1);
  const target = await fixture(t, { start: () => normalStart });
  const redirect = await fixture(t, { start: (_req, res) => res.writeHead(307, { location: target.api + "/trpc/video.studio.start" }).end() });
  assert.equal((await cli(redirect.start)).body.state, "start_unknown");
  assert.deepEqual(target.requests, []);
});

test("the member bearer goes directly to the chosen loopback Studio, independent of proxy environment", async (t) => {
  const proxy = await fixture(t), f = await fixture(t, { start: () => normalStart });
  const result = await cli(f.start, token, { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxy.api, http_proxy: proxy.api, NO_PROXY: "", no_proxy: "" });
  assert.equal(result.body.state, "studio_started");
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].auth, true);
  assert.deepEqual(proxy.requests, []);
  assert.deepEqual(proxy.productRequests, []);
  assert.deepEqual(f.productRequests, [{ method: "GET", hasAuthorization: false }]);
});

test("unverified or mismatched product cannot receive a member credential or Studio request", async (t) => {
  for (const [identity, code] of [
    [{ ...editProduct, productId: "workloom-ai-growth" }, "STUDIO_PRODUCT_MISMATCH"],
    [{ ...editProduct, repository: "geniusdapeng-collab/workloom-growthtest" }, "STUDIO_PRODUCT_MISMATCH"],
    [{ schemaVersion: editProduct.schemaVersion, productId: editProduct.productId }, "STUDIO_PRODUCT_UNVERIFIED"],
    [{ ok: true, service: "workloom-im-server" }, "STUDIO_PRODUCT_UNVERIFIED"],
  ]) {
    const f = await fixture(t, { product: () => identity, start: () => normalStart });
    assert.deepEqual((await cli(f.start)).body, { code, delivered: false });
    assert.deepEqual(f.productRequests, [{ method: "GET", hasAuthorization: false }]);
    assert.deepEqual(f.requests, []);
    assert.equal(existsSync(f.receipt), false);
  }
});

test("closing the verified socket cannot send the credential on a new connection to the same port", async (t) => {
  const f = await fixture(t, { product: (_req, res) => {
    res.setHeader("connection", "close");
    return editProduct;
  }, start: () => normalStart });
  const result = await cli(f.start);
  assert.equal(result.body.errorCode, "STUDIO_CONNECTION_CHANGED");
  assert.deepEqual(f.productRequests, [{ method: "GET", hasAuthorization: false }]);
  assert.deepEqual(f.requests, []);
});

test("official status and latest same-run archive distinguish approval, stale, failed and preproduction archived", async (t) => {
  let current = state("running"), currentArchive = archive([stage()]);
  const f = await fixture(t, { start: () => normalStart, status: () => current, archive: () => currentArchive });
  assert.equal((await cli(f.start)).body.state, "studio_started");
  assert.equal((await cli(f.status)).body.state, "preproduction_running");
  current = state("awaiting_approval", { currentGate: "G7_FINAL", pendingApprovalId: "APP-001" });
  const awaiting = (await cli(f.status)).body;
  assert.equal(awaiting.state, "awaiting_approval"); assert.equal(awaiting.pendingApprovalId, "APP-001");
  current = state("failed", { error: `private failure ${token}` });
  const reflected = (await cli(f.status)).body;
  assert.equal(reflected.state, "status_unavailable"); assert.equal(reflected.errorCode, "STUDIO_RESPONSE_INVALID");
  current = state("failed", { error: "private failure without credentials" });
  const failed = (await cli(f.status)).body;
  assert.equal(failed.studioStatus, "failed"); assert.equal(failed.errorPresent, true);
  current = state("finished"); currentArchive = archive([stage(), stage({ attempt: 2, runId: "RUN-OTHER" })]);
  assert.equal((await cli(f.status)).body.state, "preproduction_source_unverified");
  currentArchive = archive([stage({ outputRef: "stages/preproduction/attempt-2.output.json" })]);
  assert.equal((await cli(f.status)).body.state, "preproduction_source_unverified");
  currentArchive = archive([stage()]);
  const finished = (await cli(f.status)).body;
  assert.equal(finished.state, "preproduction_archived"); assert.equal(finished.delivered, false);
  assert.deepEqual(finished.source, { attempt: 1, outputRef: "stages/preproduction/attempt-1.output.json", outputSha256: "d".repeat(64) });
  assert.equal(finished.next[0], "video.production.shots");
  current = state("finished", { runId: "DIFFERENT-RUN" });
  const mismatch = (await cli(f.status)).body;
  assert.equal(mismatch.state, "status_unavailable");
  assert.equal(mismatch.errorCode, "STUDIO_STATUS_MISMATCH");
  assert.equal(mismatch.next[0], "video.studio.archive");
  assert.equal((await cli([...f.status, "--api", "http://127.0.0.1:50000"])).body.code, "RECEIPT_API_MISMATCH");
  assert.deepEqual(f.requests.map(({ path, method }) => [path, method]), [
    ["/trpc/video.studio.start", "POST"], ["/trpc/video.studio.status", "GET"], ["/trpc/video.studio.status", "GET"],
    ["/trpc/video.studio.status", "GET"], ["/trpc/video.studio.status", "GET"], ["/trpc/video.studio.status", "GET"], ["/trpc/video.studio.archive", "GET"],
    ["/trpc/video.studio.status", "GET"], ["/trpc/video.studio.archive", "GET"],
    ["/trpc/video.studio.status", "GET"], ["/trpc/video.studio.archive", "GET"],
    ["/trpc/video.studio.status", "GET"],
  ]);
});

test("official clarify and explainer results keep their own next actions and stay incomplete", async (t) => {
  for (const start of [{ kind: "clarify", missing: ["product"] }, { kind: "routed", projectId: "VID-E1", runId: null, pipeline: "explainer", shotbookId: "SB-1" }]) {
    const f = await fixture(t, { start: () => start });
    const expected = start.kind === "clarify" ? "clarify" : "explainer_handoff";
    const launch = (await cli(f.start)).body;
    assert.equal(launch.state, expected); assert.equal(launch.delivered, false);
    assert.equal((await cli(f.status, null)).body.state, expected);
    assert.equal(f.requests.length, 1);
  }
});

test("a provider-shaped identifier cannot persist or echo the configured bearer", async (t) => {
  const f = await fixture(t, { start: () => ({ ...normalStart, runId: token }) });
  const result = await cli(f.start);
  assert.equal(result.body.state, "start_unknown");
  assert.equal(result.body.errorCode, "STUDIO_RESPONSE_INVALID");
  assert.equal(readFileSync(f.receipt, "utf8").includes(token), false);
  assert.equal(f.requests.length, 1);
});

test("the existing CLI continues only from the original receipt and preserves pending approval", async (t) => {
  const f = await fixture(t, { start: () => normalStart,
    status: () => state("awaiting_approval", { currentGate: "G7_FINAL", pendingApprovalId: "APR-1" }) });
  assert.equal((await cli(f.start)).body.state, "studio_started");
  const args = ["--continue", "--receipt", f.receipt];
  const invalid = await cli([...args, "--shots", join(f.root, "manual.json")]);
  assert.equal(invalid.body.code, "ARGUMENTS_INVALID");
  const pending = await cli(args);
  assert.equal(pending.body.state, "awaiting_approval");
  assert.equal(pending.body.delivered, false);
  assert.equal(pending.body.pendingApprovalId, "APR-1");
  assert.deepEqual(f.requests.map(({ path, method }) => [path, method]), [
    ["/trpc/video.studio.start", "POST"], ["/trpc/video.studio.status", "GET"],
  ]);
  assert.equal(existsSync(join(f.root, "film-continuation.json")), false);
});

async function checkpointFixture(t, handlers = {}) {
  const f = await fixture(t, {
    product: () => ({ ...editProduct, videoStudio: { serviceFilm: 1, preproductionCheckpoint: 1, deferRender: true } }),
    start: () => ({ ...normalStart, pipeline: "narrative" }), status: () => state("failed"), archive: () => archive([stage({ status: "failed" })]),
    ...handlers,
  });
  assert.equal((await cli(f.start)).body.state, "studio_started");
  const original = readFileSync(f.receipt);
  const continueArgs = ["--continue", "--receipt", f.receipt];
  return { ...f, continueArgs, original, resume: [...continueArgs, "--resume-preproduction"],
    restart: [...continueArgs, "--restart-preproduction"], sidecar: f.receipt + ".preproduction-1.json",
    mutations: () => f.requests.filter(req => req.method === "POST").slice(1) };
}

const sameAttemptAck = { kind: "resumed", stage: "preproduction", runId: "RUN-001", attempt: 1 };
const restartAck = { kind: "resumed", stage: "preproduction", mode: "restart", runId: "RUN-002",
  sourceRunId: "RUN-001", sourceAttempt: 1 };

function marketingArchive(sha, overrides = {}) {
  return { ...archive([stage({ status: "failed", errorClass: "BUG", outputSha256: sha, ...overrides })]),
    manifest: { schemaVersion: "production-archive/v1", projectId: normalStart.projectId, pipelineKind: "marketing",
      projectIdentity: { kind: "marketing" }, ledger: { preproduction: { attempt: 1, status: "failed" } } } };
}

test("marketing checkpoint pins every new rejection once, leaves earlier receipts intact and blocks restart and rollback", async t => {
  let source = "a".repeat(64);
  const f = await checkpointFixture(t, { start: () => normalStart, archive: () => marketingArchive(source),
    continuePrompts: () => ({ ...sameAttemptAck, sourceOutputSha256: source }) });
  const history = [];
  let sidecar = f.sidecar;
  for (const letter of ["a", "b", "c"]) {
    source = letter.repeat(64);
    const status = await cli(f.status);
    assert.match(status.body.next.join(" "), /--resume-preproduction/u);
    if (history.length) assert.doesNotMatch(status.body.next.join(" "), /--restart-preproduction/u);
    const pair = await Promise.all([cli(f.resume), cli(f.resume)]);
    assert.deepEqual(pair.map(item => item.body.state).sort(), ["preproduction_dispatch_exists", "preproduction_resumed"]);
    const accepted = JSON.parse(readFileSync(sidecar));
    assert.equal(accepted.sourceOutputSha256, source);
    assert.equal(accepted.state, "preproduction_resumed");
    assert.equal(statSync(sidecar).mode & 0o777, 0o600);
    assert.deepEqual(f.mutations().at(-1).input, { projectId: normalStart.projectId,
      expectedRunId: normalStart.runId, expectedAttempt: 1, expectedOutputSha256: source });
    history.push([sidecar, accepted]);
    sidecar = f.sidecar + ".after-" + source + ".json";
    assert.doesNotMatch((await cli(f.status)).body.next.join(" "), /--(?:resume|restart)-preproduction/u);
  }
  source = "d".repeat(64);
  assert.equal((await cli(f.restart)).body.state, "preproduction_dispatch_exists");
  source = "a".repeat(64);
  assert.equal((await cli(f.resume)).body.state, "preproduction_dispatch_exists");
  assert.equal(f.mutations().length, 3);
  for (const [file, expected] of history) assert.deepEqual(JSON.parse(readFileSync(file)), expected);
  assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("marketing checkpoint blocks replay across unknown, rejected, legacy or foreign receipt even when the archive changes", async t => {
  let source = "a".repeat(64), ack;
  const f = await checkpointFixture(t, { start: () => normalStart, archive: () => marketingArchive(source),
    continuePrompts: () => ack });
  ack = { ...sameAttemptAck, sourceOutputSha256: source };
  const first = (await cli(f.resume)).body;
  assert.equal(first.state, "preproduction_resumed");
  source = "b".repeat(64);
  for (const fault of [{ sourceOutputSha256: undefined }, { requestSha256: "a".repeat(64) }, { sourceRunId: "RUN-OTHER" },
    { projectId: "VID-OTHER" }, { attempt: 2 }, { mode: "restart" }, { state: "preproduction_not_started" }]) {
    writeFileSync(f.sidecar, JSON.stringify({ ...first, ...fault }));
    assert.equal((await cli(f.resume)).body.state, "preproduction_dispatch_exists");
  }
  writeFileSync(f.sidecar, JSON.stringify(first));
  // Service replies with a digest for the wrong source. Even a third digest cannot clear this uncertain write.
  assert.equal((await cli(f.resume)).body.state, "preproduction_dispatch_unknown");
  source = "c".repeat(64);
  assert.equal((await cli(f.resume)).body.state, "preproduction_dispatch_exists");
  assert.equal((await cli(f.restart)).body.state, "preproduction_dispatch_exists");
  assert.equal(f.mutations().length, 2);
});

test("marketing checkpoint requires a matching frozen project, ledger, reference and service digest before writing", async t => {
  let current;
  const digest = "d".repeat(64);
  const f = await checkpointFixture(t, { start: () => normalStart, archive: () => current });
  const manifest = marketingArchive(digest).manifest;
  for (current of [
    ...[null, digest.slice(1), digest.toUpperCase(), [digest]].map(value => marketingArchive(value)),
    marketingArchive(digest, { outputRef: "stages/preproduction/attempt-2.output.json" }),
    ...[undefined, { ...manifest, projectId: "VID-other" }, { ...manifest, pipelineKind: "narrative" },
      { ...manifest, projectIdentity: { kind: "narrative" } }, { ...manifest, ledger: { preproduction: { attempt: 2, status: "failed" } } }]
      .map(value => ({ ...marketingArchive(digest), manifest: value })),
  ]) assert.equal((await cli(f.resume)).body.code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  assert.equal(existsSync(f.sidecar), false);
  assert.deepEqual(f.mutations(), []);
});

test("marketing reconciliation can only commit an acknowledged matching receipt and never dispatch another worker", async t => {
  const first = "a".repeat(64), second = "b".repeat(64);
  let source = first, badReply = true;
  const f = await checkpointFixture(t, { start: () => normalStart, archive: () => marketingArchive(source),
    continuePrompts: () => ({ ...sameAttemptAck, sourceOutputSha256: source }),
    reconcilePrompts: () => ({ ...sameAttemptAck, kind: "reconciled", projectId: normalStart.projectId,
      sourceOutputSha256: badReply ? second : source, outputSha256: second, success: false }),
  });
  const args = [...f.continueArgs, "--reconcile-preproduction"];
  assert.equal((await cli(args)).body.code, "PREPRODUCTION_RECONCILE_UNBOUND");
  assert.equal((await cli(f.resume)).body.state, "preproduction_resumed");
  const marker = readFileSync(f.sidecar);
  assert.match((await cli(f.status)).body.next.join(" "), /--reconcile-preproduction/u);
  assert.equal((await cli(args)).body.code, "STUDIO_RESPONSE_INVALID");
  badReply = false;
  const resolved = (await cli(args)).body;
  assert.equal(resolved.state, "preproduction_reconciled");
  assert.equal(resolved.delivered, false);
  assert.equal(resolved.success, false);
  assert.equal(resolved.outputSha256, second);
  assert.deepEqual(readFileSync(f.sidecar), marker);
  source = second;
  assert.equal((await cli(args)).body.code, "PREPRODUCTION_RECONCILE_UNBOUND");
  assert.deepEqual(f.mutations().map(m => m.path), ["/trpc/video.studio.continuePrompts",
    "/trpc/video.studio.reconcilePrompts", "/trpc/video.studio.reconcilePrompts"]);
  for (const m of f.mutations()) assert.deepEqual(m.input, { projectId: normalStart.projectId,
    expectedRunId: normalStart.runId, expectedAttempt: 1, expectedOutputSha256: first });
  assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("reconciliation refuses a lost acknowledgment, a restart and a non-marketing checkpoint", async t => {
  const digest = "e".repeat(64);
  for (const mode of ["unknown", "restart", "narrative"]) {
    const f = await checkpointFixture(t, { start: () => mode === "narrative" ? { ...normalStart, pipeline: "narrative" } : normalStart,
      archive: () => marketingArchive(digest), continuePrompts: req => {
        if (mode === "unknown") { req.socket.destroy(); return; }
        return sameAttemptAck;
      },
      resume: () => restartAck });
    await cli(mode === "restart" ? f.restart : f.resume);
    assert.equal((await cli([...f.continueArgs, "--reconcile-preproduction"])).body.code, "PREPRODUCTION_RECONCILE_UNBOUND");
    assert.equal(f.mutations().length, 1);
  }
});

test("checkpoint flags require --continue and cannot mix authorization scopes or take caller bindings", async t => {
  const f = await fixture(t);
  const flag = "--resume-preproduction", resume = ["--continue", "--receipt", f.receipt, flag];
  for (const args of [[...f.start, flag], [...f.status, "--restart-preproduction"], ["--continue", flag],
    [...resume, flag], [...resume, "--restart-preproduction"], [...resume, "--service-post"],
    [...resume, "--cover-plan", join(f.root, "plan.json")], [...resume, "--expected-attempt", "2"],
    [...resume, "--expected-output-sha256", "a".repeat(64)], [...resume, "--reconcile-preproduction"],
    [...f.status, "--reconcile-preproduction"], [...f.start, "--reconcile-preproduction"]]) {
    assert.equal((await cli(args)).body.code, "ARGUMENTS_INVALID");
  }
  assert.deepEqual(f.productRequests, []);
});

test("checkpoint ordinary continue is read-only, concurrent explicit G6 requests persist a single same-attempt POST", async t => {
  let f;
  f = await checkpointFixture(t, { continuePrompts: () => {
    assert.equal(JSON.parse(readFileSync(f.sidecar)).state, "preproduction_dispatch_unknown");
    return { ...sameAttemptAck, message: "not a public receipt" };
  } });
  for (const args of [f.status, f.continueArgs]) {
    const { body } = await cli(args);
    assert.equal(body.state, "preproduction_failed");
    assert.match(body.next.join(" "), /--resume-preproduction/u);
    assert.doesNotMatch(body.next.join(" "), /--restart-preproduction/u);
  }
  assert.equal(existsSync(f.sidecar), false);
  assert.deepEqual(f.mutations(), []);
  const results = await Promise.all([cli(f.resume), cli(f.resume)]);
  assert.deepEqual(results.map(x => x.code).sort(), [0, 1]);
  const accepted = results.find(x => x.code === 0).body;
  assert.equal(accepted.state, "preproduction_resumed"); assert.equal(accepted.delivered, false);
  assert.equal(accepted.runId, "RUN-001"); assert.equal(accepted.attempt, 1);
  assert.deepEqual(JSON.parse(readFileSync(f.sidecar)), accepted);
  assert.equal(statSync(f.sidecar).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(accepted).includes("not a public receipt"), false);
  assert.equal((await cli(f.restart)).body.state, "preproduction_dispatch_exists");
  assert.doesNotMatch((await cli(f.continueArgs)).body.next.join(" "), /--(?:resume|restart)-preproduction/u);
  assert.deepEqual(f.mutations(), [{ path: "/trpc/video.studio.continuePrompts", method: "POST", auth: true,
    input: { projectId: "VID-001", expectedRunId: "RUN-001", expectedAttempt: 1 } }]);
  assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("checkpoint explicit restart uses the linked current attempt and preserves the first work order", async t => {
  const f = await checkpointFixture(t, {
    status: req => state("failed", JSON.parse(new URL(req.url, "http://127.0.0.1").searchParams.get("input"))),
    archive: () => archive([stage({ runId: "RUN-002", attempt: 2, status: "failed" }), stage({ status: "failed" })]),
    resume: () => ({ ...restartAck, sourceRunId: "RUN-002", sourceAttempt: 2, runId: "RUN-003" }),
  });
  const { body } = await cli(f.restart);
  assert.equal(body.state, "preproduction_restarted"); assert.equal(body.runId, "RUN-003");
  assert.equal(body.sourceAttempt, 2); assert.equal(body.sourceRunId, "RUN-002"); assert.equal(body.delivered, false);
  assert.deepEqual(f.mutations(), [{ path: "/trpc/video.studio.resume", method: "POST", auth: true,
    input: { projectId: "VID-001", expectedRunId: "RUN-002", expectedAttempt: 2, restartPreproduction: true } }]);
  assert.deepEqual(readFileSync(f.receipt), f.original);
  assert.deepEqual(JSON.parse(readFileSync(f.receipt + ".preproduction-2.json")), body);
});

test("checkpoint uncertain, rejected, busy or mismatched results persist and neither action can replay", async t => {
  for (const [mode, handle, expected] of [
    ["resume", req => { req.socket.destroy(); }, "preproduction_dispatch_unknown"],
    ["restart", (_req, res) => res.writeHead(403).end(), "preproduction_dispatch_unknown"],
    ["resume", () => ({ ...sameAttemptAck, attempt: 2 }), "preproduction_dispatch_unknown"],
    ["resume", () => ({ ...sameAttemptAck, runId: token }), "preproduction_dispatch_unknown"],
    ["restart", () => ({ ...restartAck, sourceAttempt: 2 }), "preproduction_dispatch_unknown"],
    ["restart", () => ({ kind: "busy", message: "internal-only" }), "preproduction_not_started"],
    ["resume", () => ({ kind: "noaction" }), "preproduction_not_started"],
  ]) {
    const f = await checkpointFixture(t, { continuePrompts: handle, resume: handle });
    const result = await cli(f[mode]);
    assert.equal(result.code, 1); assert.equal(result.body.state, expected); assert.equal(result.body.delivered, false);
    assert.deepEqual(JSON.parse(readFileSync(f.sidecar)), result.body);
    assert.doesNotMatch(JSON.stringify(result.body), /internal-only/u);
    assert.equal((await cli(f[mode])).body.state, "preproduction_dispatch_exists");
    assert.equal(f.mutations().length, 1);
    assert.deepEqual(readFileSync(f.receipt), f.original);
  }
});

test("checkpoint older services, pending approvals, stale attempts, unverified results and unsafe sidecars cannot dispatch", async t => {
  const old = await checkpointFixture(t, { product: () => ({ ...editProduct, videoStudio: { serviceFilm: 1, deferRender: true } }) });
  for (const args of [old.resume, old.restart]) assert.equal((await cli(args)).body.code, "PREPRODUCTION_CHECKPOINT_UNSUPPORTED");
  assert.deepEqual(old.mutations(), []); assert.equal(existsSync(old.sidecar), false);
  let actual, current;
  const f = await checkpointFixture(t, { status: () => actual, archive: () => current });
  const failed = stage({ status: "failed" }), rows = archive([failed]);
  for (const pair of [[state("running"), rows], [state("failed", { pendingApprovalId: "A" }), rows],
    [state("failed"), { ...rows, pendingApprovalId: "A" }], [state("failed"), archive([failed, failed])],
    [state("failed"), archive([])], [state("failed"), archive([stage()])], [state("failed"), archive([stage({ status: "running" })])],
    [state("failed", { resultSummary: { attempt: 2 } }), rows], [state("failed"), archive([{ ...failed, attempt: 2147483648 }])],
    [state("failed"), archive([{ ...failed, errorClass: "RECEIPT_UNVERIFIED" }])],
    [state("failed"), archive([failed, stage({ stageId: "render", status: "running" })])]]) {
    [actual, current] = pair;
    for (const args of [f.resume, f.restart]) assert.equal((await cli(args)).body.delivered, false);
  }
  assert.equal(existsSync(f.sidecar), false);
  actual = state("failed"); current = rows;
  symlinkSync(f.receipt, f.sidecar);
  assert.equal((await cli(f.resume)).body.state, "preproduction_dispatch_exists");
  assert.deepEqual(f.mutations(), []); assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("checkpoint flags never fall through to Film and restart of a completed stage requires zero render activity", async t => {
  const metrics = { approvalPending: 0, approvalConsumed: 0, approvalExpired: 0, dispatchStarts: 0,
    additionalDispatches: 0, acceptedTasks: 0, uncertainSubmissions: 0, ingestedShots: 0, firstPass: "unknown" };
  let shotState = "unsubmitted", renderMetrics;
  const f = await checkpointFixture(t, { status: () => state("finished"), archive: () => archive([stage()]),
    serviceFilm: () => ({ projectId: "VID-001", runId: "RUN-001", attempt: 1, stageRunId: "SR-1",
      outputSha256: stage().outputSha256, progress: [{ shotId: "S-1", state: shotState }], renderMetrics, receipt: null }),
    resume: () => restartAck });
  assert.equal((await cli(f.resume)).body.code, "PREPRODUCTION_FAILED_REQUIRED");
  for (const value of [undefined, { ...metrics, acceptedTasks: 1 }, { ...metrics, uncertainSubmissions: 1 }, { ...metrics, dispatchStarts: 1 }]) {
    renderMetrics = value;
    assert.equal((await cli(f.restart)).body.code, "PREPRODUCTION_RENDER_ACTIVITY_UNVERIFIED");
  }
  renderMetrics = metrics;
  for (shotState of ["qualified", "rendering", "ingested", "approval_pending", "reconciliation_required"]) {
    assert.equal((await cli(f.restart)).body.code, "PREPRODUCTION_RENDER_ACTIVITY_UNVERIFIED");
  }
  assert.deepEqual(f.mutations(), []);
  shotState = "unsubmitted";
  assert.equal((await cli(f.restart)).body.state, "preproduction_restarted");
  assert.equal(f.mutations().length, 1);
  assert.ok(f.requests.every(req => !req.path.endsWith(".shots")));
  assert.equal(existsSync(join(f.root, "film-continuation.json")), false);
  assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("cover files are accepted only on the same authorized continuation and cannot bypass approval", async t => {
  const f = await fixture(t, { start: () => normalStart, status: () => state("awaiting_approval", { pendingApprovalId: "APR-1" }) });
  const plan = ["--cover-plan", join(f.root, "cover-plan.json")];
  const title = ["--cover-title-layer", join(f.root, "cover-title-layer.png")];
  const resume = ["--continue", "--receipt", f.receipt];
  for (const args of [[...f.start, ...plan], [...f.status, ...plan], [...resume, ...title], [...resume, ...plan, ...plan]]) {
    assert.equal((await cli(args)).body.code, "ARGUMENTS_INVALID");
  }
  assert.deepEqual(f.requests, []);
  assert.equal((await cli(f.start)).body.state, "studio_started");
  const current = (await cli([...resume, ...plan, ...title])).body;
  assert.equal(current.state, "awaiting_approval");
  assert.equal(current.delivered, false);
  assert.deepEqual(f.requests.map(r => r.method), ["POST", "GET"]);
  assert.equal(existsSync(join(f.root, "film-continuation.json")), false);
});

test("an existing unknown Film receipt is read by the same CLI without a service token or another dispatch", async (t) => {
  const f = await fixture(t, { start: () => normalStart });
  assert.equal((await cli(f.start)).body.state, "studio_started");
  const original = JSON.parse(readFileSync(f.receipt, "utf8"));
  writeFileSync(join(f.root, "film-continuation.json"), JSON.stringify({ schemaVersion: "workloom.codex-video-film-continuation/v1",
    projectId: original.projectId, runId: original.runId, requestSha256: original.requestSha256,
    shotlistSha256: "a".repeat(64), sourceCommit: "b".repeat(40), outDir: "delivery",
    targetDuration: 17, frameRate: 30, durationToleranceFrames: null }), { mode: 0o600 });
  for (const mode of ["--status", "--continue"]) {
    const readback = await cli([mode, "--receipt", f.receipt], null);
    assert.equal(readback.code, 1);
    assert.equal(readback.body.state, "film_dispatch_unknown");
    assert.equal(readback.body.delivered, false);
    assert.equal(readback.body.shotlistSha256, "a".repeat(64));
  }
  assert.equal(f.requests.length, 1);
  assert.equal(f.productRequests.length, 1);
});

// The production script test entry already imports this file; exercise the reviewed async bridge there too.
import "./edit-agent-workflow.test.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
async function boundFixture(t, pipeline = "narrative") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "edit-bound-gate-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archiveRoot = join(root, "archive", "ws", normalStart.projectId);
  const file = join(archiveRoot, stage().outputRef);
  mkdirSync(join(archiveRoot, "stages/preproduction"), { recursive: true });
  const product = { ...editProduct, videoStudio: { serviceFilm: 1, preproductionCheckpoint: 1, narrativeCheckpoint: 1,
    deferRender: true, workDirSha256: hash(root) } };
  let current, currentStatus = state("failed"), response;
  const f = await checkpointFixture(t, { start: () => ({ ...normalStart, pipeline }), product: () => product,
    status: () => currentStatus, archive: () => current,
    continuePrompts: () => ({ ...sameAttemptAck, sourceOutputSha256: response }) });
  const point = (gate, extra = {}, local = false, interrupted = false) => {
    const order = [...(pipeline === "marketing" ? ["G1_DOSSIER"] : []), "G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"];
    const gates = interrupted
      ? ["G2_THEME", "G3_INSIGHT", "G4_PRD"].map(name => ({ gate: name, approved: true, status: "passed",
        degraded: false, via: "llm", reason: "private-review-never-echo" }))
      : order.slice(0, order.indexOf(gate) + (local ? 0 : 1)).map(name => ({ gate: name, approved: gate !== name,
        reason: "private-review-never-echo" }));
    const proof = { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker",
      tenantId: "tenant", workspaceId: "ws", projectId: normalStart.projectId, runId: normalStart.runId, attempt: 1, pipelineKind: pipeline, gates };
    const contents = JSON.stringify({ success: false, productionEvidence: proof,
      ...(local && !interrupted ? { insightInterruption: { gate, dispatchOutcome: "not-dispatched" } } : {}),
      ...(interrupted ? { failureMessage: "PHASE3_FUSION_UNVERIFIED: local", narrativeInterruption: {
        schemaVersion: "workloom.narrative-interruption/v1", gate: "G6_PROMPT", dispatchOutcome: "not-dispatched",
        errorName: "CinematicSkillError", errorCode: "PHASE3_FUSION_UNVERIFIED",
        errorMessage: "PHASE3_FUSION_UNVERIFIED: local", dispatchState: { pending: 0, unverified: 0, verified: 3,
          receiptsSha256: "c".repeat(64) } } } : {}), ...extra });
    writeFileSync(file, contents, { mode: 0o600 });
    response = hash(contents);
    current = { ...marketingArchive(response, { errorClass: interrupted || local ? "LOCAL_PREPARATION_FAILED" : "GATE_REJECTED" }), archiveRoot };
    Object.assign(current.manifest, { workspaceId: "ws", projectIdentity: { kind: pipeline }, pipelineKind: pipeline });
    return { source: response, proof, archive: current };
  };
  const run = async (args, env = { WORKLOOM_EDIT_STUDIO_ROOT: root }) => {
    const { body } = await cli(args, token, env);
    assert.ok(!JSON.stringify(body).includes(root));
    assert.doesNotMatch(JSON.stringify(body), /private-review-never-echo/u);
    return body;
  };
  return { ...f, root, file, product, point, run, ack: sha => { response = sha; }, statusValue: obj => { currentStatus = obj; } };
}

test("narrative G6 can recover successive same-attempt rejections but cannot reuse a digest, rollback or restart", async t => {
  const f = await boundFixture(t);
  const snapshots = [];
  for (const revision of [1, 2, 3]) {
    const { source } = f.point("G6_PROMPT", { revision });
    const status = await f.run(f.status);
    assert.deepEqual(status.checkpoint, { evidence: "archive", action: "verify-on-service", gate: "G6_PROMPT",
      label: "逐镜提示词", outputSha256: source, cause: "rejected", passed: ["G2_THEME", "G3_INSIGHT", "G4_PRD"] });
    assert.match(status.next.join(" "), /--resume-preproduction/u);
    assert.doesNotMatch(status.next.join(" "), /--restart-preproduction/u);
    const pair = await Promise.all([f.run(f.resume), f.run(f.resume)]);
    assert.deepEqual(pair.map(entry => entry.state).sort(), ["preproduction_dispatch_exists", "preproduction_resumed"]);
    const file = revision === 1 ? f.sidecar : f.sidecar + ".after-" + snapshots.at(-1).source + ".json";
    const bytes = readFileSync(file);
    snapshots.push({ source, file, bytes });
    assert.equal(JSON.parse(bytes).sourceOutputSha256, source);
    assert.equal(f.mutations().at(-1).input.expectedOutputSha256, source);
    assert.equal(f.mutations().at(-1).path, "/trpc/video.studio.continuePrompts");
    assert.equal((await f.run(f.status)).checkpoint.action, "inspect");
  }
  f.point("G6_PROMPT", { revision: 1 });
  assert.equal((await f.run(f.resume)).state, "preproduction_dispatch_exists");
  assert.equal((await f.run(f.restart)).state, "preproduction_dispatch_exists");
  assert.equal(f.mutations().length, 3);
  for (const { file, bytes } of snapshots) assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("narrative G2-G4 rejection is offered as a same-attempt resume only with the early capability", async t => {
  const f = await boundFixture(t);
  const { source } = f.point("G4_PRD", { revision: 1 });
  assert.equal((await f.run(f.status)).checkpoint.action, "inspect");
  f.product.videoStudio.narrativeEarlyCheckpoint = 1;
  const status = await f.run(f.status);
  assert.deepEqual(status.checkpoint, { evidence: "archive", action: "verify-on-service", gate: "G4_PRD",
    label: "制作规格", outputSha256: source, cause: "rejected", passed: ["G2_THEME", "G3_INSIGHT"] });
  assert.match(status.next.join(" "), /--resume-preproduction/u);
  assert.equal((await f.run(f.resume)).state, "preproduction_resumed");
  assert.equal(f.mutations().at(-1).path, "/trpc/video.studio.continuePrompts");
  assert.equal(f.mutations().at(-1).input.expectedOutputSha256, source);
});

test("narrative G4-passed phase3 interruption is offered as a same-attempt resume with its capability", async t => {
  const f = await boundFixture(t);
  const { source } = f.point("G6_PROMPT", {}, true, true);
  assert.equal((await f.run(f.status)).checkpoint.action, "inspect");
  f.product.videoStudio.narrativeEarlyCheckpoint = 1;
  const status = await f.run(f.status);
  assert.equal(status.checkpoint.action, "verify-on-service");
  assert.equal(status.checkpoint.gate, "G6_PROMPT");
  assert.equal(status.checkpoint.cause, "local-preparation");
  assert.equal(status.checkpoint.outputSha256, source);
  assert.deepEqual(status.checkpoint.passed, ["G2_THEME", "G3_INSIGHT", "G4_PRD"]);
  assert.match(status.next.join(" "), /--resume-preproduction/u);
  assert.equal((await f.run(f.resume)).state, "preproduction_resumed");
  assert.equal(f.mutations().at(-1).input.expectedOutputSha256, source);
});

test("narrative G6 cannot claim a second source after a mismatched acceptance or a legacy receipt", async t => {
  for (const legacy of [true, false]) {
    const f = await boundFixture(t);
    f.point("G6_PROMPT");
    if (legacy) delete f.product.videoStudio.narrativeCheckpoint;
    f.ack(undefined);
    assert.equal((await f.run(f.resume)).state, legacy ? "preproduction_resumed" : "preproduction_dispatch_unknown");
    assert.equal(Object.hasOwn(f.mutations()[0].input, "expectedOutputSha256"), !legacy);
    f.product.videoStudio.narrativeCheckpoint = 1;
    f.point("G6_PROMPT", { next: true });
    assert.equal((await f.run(f.resume)).state, "preproduction_dispatch_exists");
    assert.equal((await f.run(f.status)).checkpoint.action, "inspect");
    assert.equal(f.mutations().length, 1);
  }
});

async function interruptedReport(t) {
  const f = await boundFixture(t, "marketing");
  const { proof } = f.point("G7_FINAL");
  const { runId, attempt, projectId } = proof;
  const sourceOutputSha256 = hash("prior G6 rejection");
  const base = join(f.root, "workspaces", "ws", "gates", projectId, "attempt-1", "g3-continuation");
  const prior = join(base, sourceOutputSha256), quality = join(prior, "prompt-quality");
  mkdirSync(quality, { recursive: true, mode: 0o700 });
  mkdirSync(join(prior, "native"), { mode: 0o700 });
  const save = (path, value) => {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    writeFileSync(path, text, { mode: 0o600 });
    return { path, sha256: hash(text), bytes: Buffer.byteLength(text) };
  };
  const report = "# 原件𠮷\n\nprivate-review-never-echo\n";
  for (const gate of proof.gates) {
    const ref = save(join(prior, gate.gate + ".md"), gate.gate === "G7_FINAL" ? report : gate.gate);
    Object.assign(gate, { approved: true, status: "passed", degraded: false,
      autoApproval: { outcome: "passed", artifactSha256: ref.sha256, factHash: ref.sha256, expectedFactHash: ref.sha256 } });
  }
  proof.gates.splice(4, 0, { gate: "G5_PORTRAIT", approved: true, degraded: false, status: "not_applicable",
    basis: "no-characters-or-products", via: "deterministic", evidence: [] });
  const [g6, g7] = proof.gates.slice(5);
  const shotId = "S1", prompt = "private-review-never-echo", decisionId = "PQ-1";
  const reviewed = save(join(prior, "native/g6-reviewed-1.json"), [{ shotId, duration: 5, prompt, fields: { scene: prompt } }]);
  save(reviewed.path + ".sha256", reviewed.sha256 + "\n");
  const body = { shotId, prompt, promptSha256: hash(prompt) };
  const contract = save(join(quality, "prompt-contract-S1.json"), body);
  const decision = save(join(quality, "prompt-quality-decision.json"), {
    id: decisionId, runId, stageRunId: runId + ":g6", status: "passed", gateId: g6.gate });
  const semantic = save(join(quality, "semantic-quality-report.json"), {
    shotOutcomes: [{ shotId, status: "accepted", nextAction: "continue" }] });
  const promptContract = [{ shotId, promptSha256: body.promptSha256 }];
  Object.assign(g6, { via: "llm", decisionId, promptContract, evidence: [contract, decision, semantic],
    promptQuality: { mode: "enforce", status: "passed", g6Eligible: true, decisionId, evidence: {
      mode: "enforce", status: "passed", contracts: [{ ...contract, shotId, contract: body }],
      decisionPath: decision.path, semanticReportPath: semantic.path,
      sha256: { decision: decision.sha256, semanticReport: semantic.sha256 } } } });
  const eligibility = { schemaVersion: "workloom.video-render-eligibility/v2", current: true, eligible: true,
    projectId, runId, attempt, g6DecisionId: decisionId, promptContracts: promptContract };
  const ref = save(join(prior, "render-eligibility.json"), eligibility);
  Object.assign(g7, { via: "deterministic", promptContract, evidence: [ref], renderEligibility: { ...ref, eligible: true } });
  const message = "Cannot read properties of undefined (reading 'title')";
  const stack = "TypeError: " + message + "\n    at HyperrealitySystem._generateFinalReport ("
    + f.root + "/vendor/supermickey/hyperreality-system/index.js:3730:41)";
  const output = { resumed: true, degraded: false, productionEvidence: proof, failureMessage: message,
    failures: [{ stage: "HYPERREALITY_SYSTEM", message, stack }], insightArtifacts: [reviewed],
    modelCallOutcomes: [{ dispatchOutcome: "verified-complete" }],
    vendorConfirmations: { preproduction: { approved: true, report } },
    insightContinuation: { runId, attempt, stageRunId: "SR-1", sourceOutputSha256, sourceDecisionId: "previous-G6" } };
  const issue = (data = output, errorClass = "BUG") => {
    const point = f.point("G7_FINAL", data);
    point.archive.stages[0].errorClass = errorClass;
    return point;
  };
  return { ...f, issue, output, prior, base, eligibility, save, reviewed, contract, decision, semantic, ref };
}

test("marketing report interruption needs the exact crash, complete approvals, same attempt and current G7 eligibility", async t => {
  const f = await interruptedReport(t);
  const diagnosis = ({ archive }) => checkpointDiagnosis({ service: f.product, archive,
    result: { ...normalStart, currentAttempt: 1 }, env: { WORKLOOM_EDIT_STUDIO_ROOT: f.root } });
  assert.equal(diagnosis(f.issue()).action, "verify-on-service");
  assert.equal(diagnosis(f.issue(f.output, "OTHER")).action, "inspect");
  for (const mutate of [
    o => { o.failures[0].stack = o.failures[0].stack.replace("index.js", "other.js"); },
    o => { o.failures[0].stack = o.failures[0].stack.replace("TypeError", "Error"); },
    o => { o.insightContinuation.attempt++; },
    o => { o.insightContinuation.sourceOutputSha256 = hash("foreign"); },
    o => { o.productionEvidence.gates[4].basis = "portrait"; },
    o => { o.productionEvidence.gates[5].promptQuality.g6Eligible = false; },
    o => { o.productionEvidence.gates[6].autoApproval.factHash = hash("changed"); },
    o => { o.vendorConfirmations.preproduction.report += "changed"; },
    o => { o.vendorConfirmations.preproduction.fatal = true; },
    o => { o.modelCallOutcomes = undefined; },
    o => { o.modelCallOutcomes[0].dispatchOutcome = "unknown"; },
    o => { o.marketingFactsRef = "already-handed-off.json"; },
  ]) {
    const output = structuredClone(f.output);
    mutate(output);
    assert.equal(diagnosis(f.issue(output)).action, "inspect", mutate.toString());
  }
  for (const change of [{ current: false }, { attempt: 2 }, { g6DecisionId: "other" }, { promptContracts: [] }]) {
    const output = structuredClone(f.output), g7 = output.productionEvidence.gates.at(-1);
    const ref = f.save(f.ref.path, { ...f.eligibility, ...change });
    g7.evidence = [ref];
    Object.assign(g7.renderEligibility, ref);
    assert.equal(diagnosis(f.issue(output)).action, "inspect", JSON.stringify(change));
  }
  assert.deepEqual(f.mutations(), []);
});

test("marketing report interruption rejects changed originals before POST and permits one bound G7 continuation", async t => {
  const f = await interruptedReport(t);
  const { source } = f.issue();
  for (const file of [f.file, f.contract.path, f.decision.path, f.semantic.path, f.reviewed.path, f.ref.path,
    join(f.prior, "G6_PROMPT.md"), join(f.prior, "G7_FINAL.md")]) {
    const original = readFileSync(file);
    writeFileSync(file, Buffer.concat([original, Buffer.from(" ")]));
    const status = await f.run(f.status);
    assert.equal(status.checkpoint.action, "inspect", file);
    assert.doesNotMatch(status.next.join(" "), /--(?:resume|restart|reconcile)-preproduction/u);
    assert.equal((await f.run(f.resume)).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
    writeFileSync(file, original);
  }
  assert.deepEqual(f.mutations(), []);
  assert.equal(existsSync(f.sidecar), false);
  const status = await f.run(f.status);
  assert.equal(status.checkpoint.gate, "G7_FINAL");
  assert.equal(status.checkpoint.cause, "report");
  assert.equal(status.checkpoint.outputSha256, source);
  assert.match(status.next.join(" "), /G7 已通过.*生成报告.*--resume-preproduction/u);
  assert.doesNotMatch(status.next.join(" "), /退修|--restart-preproduction/u);
  const results = await Promise.all([f.run(f.resume), f.run(f.resume)]);
  assert.deepEqual(results.map(row => row.state).sort(), ["preproduction_dispatch_exists", "preproduction_resumed"]);
  assert.deepEqual(f.mutations(), [{ path: "/trpc/video.studio.continuePrompts", method: "POST", auth: true,
    input: { projectId: normalStart.projectId, expectedRunId: normalStart.runId, expectedAttempt: 1, expectedOutputSha256: source } }]);
  assert.equal(hash(readFileSync(f.file)), source);
  assert.deepEqual(readFileSync(f.receipt), f.original);
});

test("marketing report interruption can only reconcile a result from the same report claim", async t => {
  const f = await interruptedReport(t);
  const { source, archive } = f.issue();
  const proof = f.output.productionEvidence;
  const { tenantId, workspaceId, projectId, runId, attempt } = proof;
  const scope = { tenantId, workspaceId, projectId, runId };
  const input = f.save(join(archive.archiveRoot, "stages/preproduction/attempt-1.input.json"), {
    stageId: "preproduction", attempt, input: { isMarketing: true, pipelineKind: "marketing", resumeSnapshot: { scope } } });
  assert.equal((await f.run(f.resume)).state, "preproduction_resumed");
  const dir = join(f.base, source);
  mkdirSync(dir, { mode: 0o700 });
  const stageRunId = f.output.insightContinuation.stageRunId;
  const decisionId = "report-" + source;
  const claim = { ...scope, stageRunId, stageId: "preproduction", operatorId: "operator", attempt, continued: true,
    resumeGate: "G7_FINAL", inputSha256: input.sha256, previousFailure: { outputSha256: source, errorClass: "BUG", decisionId } };
  const result = { output: { success: true, productionEvidence: proof, insightContinuation: {
    runId, attempt, stageRunId, sourceOutputSha256: source, sourceDecisionId: decisionId } } };
  const claimFile = join(dir, "claim.json");
  f.save(claimFile, { ...claim, previousFailure: { ...claim.previousFailure, decisionId: hash("other") } });
  f.save(join(dir, "result.json"), result);
  assert.equal((await f.run(f.status)).checkpoint.action, "inspect");
  assert.equal((await f.run([...f.continueArgs, "--reconcile-preproduction"])).code, "PREPRODUCTION_RESULT_UNVERIFIED");
  f.save(claimFile, claim);
  const status = await f.run(f.status);
  assert.equal(status.checkpoint.action, "reconcile");
  assert.equal(status.checkpoint.sourceGate, "G7_FINAL");
  assert.match(status.next.join(" "), /--reconcile-preproduction/u);
  assert.doesNotMatch(status.next.join(" "), /--(?:resume|restart)-preproduction/u);
  assert.equal((await f.run(f.resume)).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  assert.equal(f.mutations().length, 1);
});

test("a settled fusion failure requires renewed G4 review, never an automatic render", async t => {
  const f = await boundFixture(t, "marketing");
  for (const settlements of [0, 3]) {
    const { archive } = f.point("G4_PRD", {
      insightContinuation: { sourceOutputSha256: hash("source") },
      insightInterruption: { gate: "G4_PRD", dispatchOutcome: "fusion-invalid",
        reportSha256: hash("report"), exceptionSha256: hash("exception") },
      fusionRecovery: { settlements, exceptionSha256: hash("exception"), journalSha256: hash("journal"), diagnosticSha256: hash("log") },
    }, true);
    archive.stages[0].errorClass = "PRODUCTION_FUSION_INVALID";
    const status = await f.run(f.status);
    assert.equal(status.checkpoint.action, settlements ? "verify-on-service" : "inspect");
    if (settlements) assert.match(status.next.join(" "), /提示词融合校验未通过.*独立审核/u);
  }
  assert.deepEqual(f.mutations(), []);
});

test("signed G4 recovery links its report and prevents resuming uncertain calls", async t => {
  const f = await boundFixture(t, "marketing");
  const reportSha256 = hash("G4"), g4ApprovalSha256 = hash("worker");
  const { proof } = f.point("G6_PROMPT", {}, true);
  proof.gates.at(-1).autoApproval = { artifactSha256: reportSha256 };
  for (const mismatch of [false, true]) {
    const { archive } = f.point("G6_PROMPT", { productionEvidence: proof, g4ApprovalSha256,
      insightContinuation: { sourceOutputSha256: hash("original") },
      fusionRecovery: { settlements: 1, claimSha256: hash("claim"), journalSha256: hash("journal"),
        exceptionSha256: hash("exception"), diagnosticSha256: hash("diagnostic"),
        reportSha256: mismatch ? hash("other report") : reportSha256 } }, true);
    archive.stages[0].errorClass = "PRODUCTION_FUSION_INVALID";
    const status = await f.run(f.status);
    assert.equal(status.checkpoint.action, mismatch ? "inspect" : "verify-on-service");
    if (!mismatch) assert.match(status.next.join(" "), /G4 签收.*接续 G6/u);
  }
  for (const [pending, unverified] of [[1, 0], [0, 1], [0, 0]]) {
    f.point("G6_PROMPT", { g4ApprovalSha256, marketingDispatches: {
      pending, unverified, verified: 2, receiptsSha256: hash("measured") } }, true);
    const status = await f.run(f.status);
    assert.equal(status.checkpoint.action, pending || unverified ? "inspect" : "verify-on-service");
  }
  assert.deepEqual(f.mutations(), []);
});

test("accounted 402 requires independent G4 review and never presents a creative rejection", async t => {
  const f = await boundFixture(t, "marketing");
  for (const hold of [true, false]) {
    const { archive } = f.point("G4_PRD", {
      insightContinuation: { sourceOutputSha256: hash("source") },
      insightInterruption: { gate: "G4_PRD", dispatchOutcome: "provider-refused",
        reportSha256: hash("report"), refusalSha256: hash("refusal") },
      providerRecovery: { requestHash: hash("refusal"), status: 402, taskHoldPreserved: hold, journalSha256: hash("journal") },
    }, true);
    archive.stages[0].errorClass = "PRODUCTION_PROVIDER_REFUSED";
    const status = await f.run(f.status);
    assert.equal(status.checkpoint.action, hold ? "verify-on-service" : "inspect");
    if (hold) {
      assert.equal(status.checkpoint.cause, "provider-refused");
      assert.match(status.next.join(" "), /上游拒绝.*原 G4 制作规格须重新独立审核/u);
      assert.doesNotMatch(status.next.join(" "), /退修|--restart-preproduction/u);
    } else assert.doesNotMatch(status.next.join(" "), /上游拒绝已核对|--resume-preproduction/u);
  }
  assert.deepEqual(f.mutations(), []);
});

test("read-only marketing status derives G2/G3/G4/G6/G7 and local interruptions from pinned bytes after restart", async t => {
  const f = await boundFixture(t, "marketing");
  f.statusValue(state("failed", { currentGate: null, resultSummary: { persisted: true, attempt: 1 } }));
  for (const gate of ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G6_PROMPT", "G7_FINAL"]) {
    for (const local of [true, false]) {
      const { source } = f.point(gate, {}, local);
      const status = await f.run(f.status, { HR_WORK_DIR: f.root });
      assert.equal(status.checkpoint.gate, gate);
      assert.equal(status.checkpoint.outputSha256, source);
      assert.equal(status.checkpoint.action, "verify-on-service");
      assert.equal(status.checkpoint.cause, local ? "local-preparation" : "rejected");
      assert.equal(status.checkpoint.dispatchOutcome, local ? "not-dispatched" : undefined);
      assert.match(status.next.join(" "), /--resume-preproduction/u);
      assert.doesNotMatch(status.next.join(" "), /--restart-preproduction/u);
    }
  }
  assert.deepEqual(f.mutations(), []);
  assert.equal(existsSync(f.sidecar), false);
});

test("mismatched scope, digest or semantic receipt, unknown dispatch and inconsistent interruption stay read-only", async t => {
  const f = await boundFixture(t, "marketing");
  const checkBlocked = async () => {
    const status = await f.run(f.status);
    assert.equal(status.checkpoint.action, "inspect");
    assert.doesNotMatch(status.next.join(" "), /--(?:resume|restart)-preproduction/u);
    assert.equal((await f.run(f.resume)).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
    assert.equal((await f.run(f.restart)).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  };
  const { proof } = f.point("G6_PROMPT");
  for (const patch of [{ productionEvidence: { ...proof, workspaceId: "other" } }, { receiptUnverified: true },
    { modelCallOutcomes: [{ dispatchOutcome: "unknown" }] }, { insightInterruption: { gate: "G7_FINAL", dispatchOutcome: "not-dispatched" } }]) {
    f.point("G6_PROMPT", patch);
    await checkBlocked();
  }
  const qualityDir = join(f.root, "workspaces", "ws", "gates", normalStart.projectId, "attempt-1", "prompt-quality");
  mkdirSync(qualityDir, { recursive: true });
  const path = join(qualityDir, "semantic-quality-report.json");
  const report = JSON.stringify({ shotOutcomes: [{ status: "unknown_receipt", nextAction: "reconcile" }] });
  writeFileSync(path, report);
  Object.assign(proof.gates.at(-1), { promptQuality: { evidence: { semanticReportPath: path, sha256: { semanticReport: hash(report) } } },
    evidence: [{ path, sha256: hash(report) }] });
  f.point("G6_PROMPT", { productionEvidence: proof });
  await checkBlocked();
  writeFileSync(f.file, "{}");
  await checkBlocked();
  f.point("G4_PRD");
  assert.equal((await f.run(f.status, { HR_WORK_DIR: join(f.root, "other") })).checkpoint.action, "inspect");
  assert.equal((await f.run(f.resume, { HR_WORK_DIR: join(f.root, "other") })).code, "EDIT_STUDIO_HANDOFF_CONFIGURATION_MISMATCH");
  assert.equal(existsSync(f.sidecar), false);
  assert.deepEqual(f.mutations(), []);
});

test("HappyWan gives distinct read-only G8, poll, ingest and reconciliation instructions on the original receipt", async t => {
  let shotState = "unsubmitted";
  const f = await fixture(t, { product: () => ({ ...editProduct, videoStudio: { serviceFilm: 1, deferRender: true,
    renderSigning: { ready: true, publicKey: "MCowBQYDK2VwAyEA" + "a".repeat(43) + "=" } } }),
    start: () => normalStart, status: () => state("finished"), archive: () => archive([stage()]),
    serviceFilm: () => ({ projectId: normalStart.projectId, runId: normalStart.runId, attempt: 1, stageRunId: "SR-1",
      outputSha256: stage().outputSha256, progress: [{ shotId: "S01", state: shotState }], receipt: null }) });
  const briefPath = join(f.root, "brief.json");
  writeFileSync(briefPath, JSON.stringify(wanBrief));
  assert.equal((await cli([...f.start, "--brief", briefPath])).body.state, "studio_started");
  for (const [status, pattern] of [["unsubmitted", /--summary-out/u], ["approval_pending", /--resume-g8-from/u],
    ["approval_expired", /过期/u], ["rendering", /轮询/u], ["ingesting", /下载与入库/u],
    ["reserved", /停止新增派单/u], ["reconciliation_required", /停止新增派单/u], ["ingested", /完整签名/u]]) {
    shotState = status;
    const result = (await cli(f.status)).body;
    assert.equal(result.delivered, false);
    assert.match(result.next.join(" "), pattern);
    if (["reserved", "reconciliation_required"].includes(status)) assert.doesNotMatch(result.next.join(" "), /--only|--resume-g8-from/u);
  }
  assert.deepEqual(f.requests.filter(r => r.method === "POST").map(r => r.path), ["/trpc/video.studio.start"]);
});

async function continuedMarketing(t) {
  const f = await boundFixture(t, "marketing");
  const { proof } = f.point("G4_PRD");
  const decisionId = hash("private-review-never-echo");
  proof.gates.at(-1).autoApproval = { evidenceDigest: decisionId };
  const { source, archive } = f.point("G4_PRD", { productionEvidence: proof });
  const { tenantId, workspaceId, projectId, runId, attempt } = proof;
  const identity = { tenantId, workspaceId, projectId, runId };
  const scope = { ...identity, attempt };
  const input = JSON.stringify({ stageId: "preproduction", attempt, input: { pipelineKind: "marketing",
    isMarketing: true, resumeSnapshot: { scope: identity } } });
  const inputFile = join(archive.archiveRoot, "stages/preproduction/attempt-1.input.json");
  writeFileSync(inputFile, input, { mode: 0o600 });
  const directory = join(f.root, "workspaces", workspaceId, "gates", projectId, "attempt-1", "g3-continuation", source);
  const native = join(directory, "native");
  assert.equal((await f.run(f.resume)).state, "preproduction_resumed");
  mkdirSync(native, { mode: 0o700, recursive: true });
  const write = (name, data) => {
    const path = join(directory, name), text = JSON.stringify(data);
    writeFileSync(path, text, { mode: 0o600 });
    if (name.startsWith("native/")) writeFileSync(path + ".sha256", hash(text) + "\n", { mode: 0o600 });
    return path;
  };
  const execution = { stageId: "preproduction", projectId, attempt, runId, operatorId: "member", stageRunId: "SR-1", continued: true };
  const claim = { ...scope, ...execution, resumeGate: "G4_PRD", inputSha256: hash(input), claimedAt: "2026-11-01T12:30:00Z",
    previousFailure: { outputSha256: source, decisionId, errorClass: "GATE_REJECTED", errorMsg: token } };
  const exception = { ...execution, failedAt: "2026-11-01T12:31:00Z", errorClass: "BUG", message: "private-review-never-echo " + token };
  const prd = { _workloomPrdAuthority: { scope } };
  const g4 = { approved: true, prd };
  const script = { degraded: false, adapted: { scenes: [{ description: token }] }, userIntent: { metadata: { _prd: prd } },
    report: { scenes_count: 1, adaptation_status: "success" } };
  const result = { output: { success: false, productionEvidence: proof, insightContinuation: {
    runId, attempt, stageRunId: execution.stageRunId, sourceOutputSha256: source, sourceDecisionId: decisionId } } };
  const fusion = (position, shotId) => {
    const result = { degraded: false, prompt: token, shotId };
    return { key: { schemaVersion: "workloom.marketing-fusion/v1", position, shotId, blueprintHash: hash("blueprint"),
      order: hash("order"), shotSha256: hash(shotId) }, result, receipts: [hash("receipt")], resultSha256: hash(JSON.stringify(result)) };
  };
  write("claim.json", claim);
  write("exception.json", exception);
  write("native/G4-1.json", g4);
  write("native/script-1.json", script);
  const inspectOnly = async (args = f.status) => {
    const status = await f.run(args);
    assert.equal(status.checkpoint.action, "inspect");
    assert.doesNotMatch(status.next.join(" "), /--(?:restart|resume|reconcile)-preproduction|退修/u);
    assert.equal(status.delivered, false);
    return status;
  };
  return { ...f, write, claim, exception, g4, script, result, fusion, directory, native, inspectOnly, source, inputFile,
    reconcile: [...f.continueArgs, "--reconcile-preproduction"] };
}

test("v2 snapshots are inspectable only when binding, scope and draft match", async t => {
  const f = await continuedMarketing(t);
  const canonical = value => hash(JSON.stringify(value, (_, x) => x && typeof x === "object" && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x));
  const { tenantId, workspaceId, projectId, runId, attempt } = f.claim;
  const input = { schemaVersion: "workloom.marketing-fusion-input/v1", agent: "SceneDesignAgent",
    scopeSha256: canonical({ tenantId, workspaceId, projectId, runId, attempt }),
    modelSha256: hash("route"), requestSha256: hash("request") };
  const data = { scenes: [] }, receiptSha256 = hash("native response");
  f.write("native/fusion-input-" + canonical(input) + ".json", { key: input, data, receiptSha256,
    bindingSha256: canonical([input, data, receiptSha256]) });
  assert.equal((await f.inspectOnly()).checkpoint.continuation.visibleFusionShots, 0);
  const result = { shotId: "S01", degraded: false }, resultSha256 = canonical(result);
  const proof = { primary: hash("receipt"), receipts: [hash("receipt")] };
  const key = { schemaVersion: "workloom.marketing-fusion/v2", shotId: "S01", position: 1,
    scopeSha256: canonical({ tenantId, workspaceId, projectId, runId, attempt }), modelSha256: hash("route"),
    policySha256: hash("policy"), blueprintSha256: hash("local"), neighborSha256: hash("neighbors"), shotSha256: hash("shot") };
  const snapshot = { key, result, proof, resultSha256, bindingSha256: canonical([key, resultSha256, proof]) };
  f.write("native/fusion-1.json", snapshot);
  assert.equal((await f.inspectOnly()).checkpoint.continuation.visibleFusionShots, 1);
  for (const change of [{ bindingSha256: hash("different") }, { result: { ...result, changed: true } },
    { key: { ...key, scopeSha256: hash("other workspace") } }]) {
    f.write("native/fusion-1.json", { ...snapshot, ...change });
    assert.equal((await f.inspectOnly()).checkpoint.continuation, undefined);
  }
});

test("a later native interruption supersedes G4 rejection in status without inventing an approval or a new dispatch", async t => {
  const f = await continuedMarketing(t);
  const receipt = readFileSync(f.sidecar);
  for (const args of [f.status, f.continueArgs]) {
    const status = await f.inspectOnly(args);
    assert.equal(status.checkpoint.sourceGate, "G4_PRD");
    assert.equal(status.checkpoint.gate, undefined);
    assert.deepEqual(status.checkpoint.passed, ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT"]);
    assert.deepEqual(status.checkpoint.continuation, { status: "exception", resultMissing: true, beforeGate: "G6_PROMPT",
      nativeG4Observed: true, scriptObserved: true, visibleFusionShots: 0 });
    assert.match(status.next.join(" "), /G4.*剧本.*G6.*缺少 result\.json.*不会自动启动/u);
  }
  f.write("native/fusion-1.json", f.fusion(1, "S01"));
  f.write("native/fusion-3.json", f.fusion(3, "S03"));
  const visible = await f.inspectOnly();
  assert.equal(visible.checkpoint.continuation.visibleFusionShots, 2);
  assert.match(visible.next.join(" "), /2 份镜头融合快照/u);
  assert.deepEqual(visible.checkpoint.passed, ["G1_DOSSIER", "G2_THEME", "G3_INSIGHT"]);
  assert.equal((await f.run(f.reconcile)).code, "PREPRODUCTION_RESULT_UNVERIFIED");
  for (const args of [f.resume, f.restart]) assert.equal((await f.run(args)).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  assert.deepEqual(receipt, readFileSync(f.sidecar));
  assert.deepEqual(f.original, readFileSync(f.receipt));
  rmSync(f.sidecar);
  await f.inspectOnly();
  assert.equal((await f.run(f.resume)).code, "PREPRODUCTION_CHECKPOINT_UNVERIFIED");
  assert.equal((await f.run(f.reconcile)).code, "PREPRODUCTION_RECONCILE_UNBOUND");
  assert.equal(existsSync(f.sidecar), false);
  assert.equal(f.mutations().length, 1);
});

test("a result must be present and tied to the same claim before proposing service-only reconciliation", async t => {
  const f = await continuedMarketing(t);
  rmSync(join(f.directory, "exception.json"));
  assert.equal((await f.inspectOnly()).checkpoint.continuation.status, "result-missing");
  f.write("result.json", { output: { ...f.result.output, insightContinuation: { ...f.result.output.insightContinuation, attempt: 2 } } });
  await f.inspectOnly();
  assert.equal((await f.run(f.reconcile)).code, "PREPRODUCTION_RESULT_UNVERIFIED");
  f.write("result.json", f.result);
  const status = await f.run(f.status);
  assert.equal(status.checkpoint.action, "reconcile");
  assert.equal(status.checkpoint.continuation.status, "result-present");
  assert.match(status.next.join(" "), /--reconcile-preproduction/u);
  assert.doesNotMatch(status.next.join(" "), /--(?:resume|restart)-preproduction/u);
  assert.equal(f.mutations().length, 1);
});

test("foreign, incomplete or unsafe local evidence never suggests reconciliation or advances an approval", async t => {
  const f = await continuedMarketing(t);
  const blocked = async () => {
    const { checkpoint } = await f.inspectOnly();
    assert.equal(checkpoint.evidence, "unverified");
    assert.equal(checkpoint.continuation, undefined);
  };
  for (const patch of [{ attempt: 2 }, { runId: "foreign" }, { workspaceId: "other" }, { tenantId: "another" },
    { previousFailure: { ...f.claim.previousFailure, outputSha256: hash("other") } }, { inputSha256: hash("stale") }]) {
    f.write("claim.json", { ...f.claim, ...patch });
    await blocked();
  }
  f.write("claim.json", f.claim);
  f.write("exception.json", { ...f.exception, stageRunId: "another" });
  await blocked();
  f.write("exception.json", f.exception);
  f.write("native/G4-1.json", { ...f.g4, approved: false });
  await blocked();
  f.write("native/G4-1.json", f.g4);
  const shot = f.write("native/fusion-2.json", f.fusion(3, "S02"));
  await blocked();
  f.write("native/fusion-2.json", f.fusion(2, "S02"));
  writeFileSync(shot + ".sha256", hash("bad") + "\n");
  await blocked();
  rmSync(shot + ".sha256");
  await blocked();
  rmSync(shot);
  const script = join(f.native, "script-1.json");
  chmodSync(script, 0o644);
  await blocked();
  rmSync(script);
  symlinkSync(f.inputFile, script);
  await blocked();
  rmSync(script);
  f.write("native/script-1.json", f.script);
  symlinkSync(join(f.directory, "missing"), join(f.directory, "result.json"));
  await blocked();
  assert.equal((await f.run(f.reconcile)).code, "PREPRODUCTION_RESULT_UNVERIFIED");
  rmSync(f.directory, { recursive: true });
  await blocked();
  symlinkSync(f.root, f.directory);
  await blocked();
  assert.equal((await f.run(f.reconcile)).code, "PREPRODUCTION_RESULT_UNVERIFIED");
  assert.equal(f.mutations().length, 1);
});
