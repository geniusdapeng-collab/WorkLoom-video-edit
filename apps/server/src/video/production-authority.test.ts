/** 实际发行/验签/文件/监制代码；PG 为明确 SQL 边界替身，模型 HTTP 仅返回测试裁决。 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { realPortraitReuseFixture } from "./real-portrait-reuse.test-support.js";
import { createHmac } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { applyScenePolicy, auditScenePolicy, loadScenePolicies, compilePromptShot, promptFieldPolicy, type ScenePolicyShot } from "@hyperreality/video-studio";
import { sceneFixture } from "@hyperreality/video-studio/testing/scene-archive";
import type { PromptCompileOptions, SceneManifestPin } from "@hyperreality/video-studio";
import { attachProductBindings, productPin } from "./product-binding.js";
import { productFixture } from "./product-binding.test-support.js";
import { attachSceneBindings } from "./scene-binding.js";
import { prepareMarketingFacts, finalizeMarketingFacts } from "./marketing-authority.js";
import { promptContractSummary, verifyCurrentPromptContracts } from "./prompt-quality-gate.js";
import { getModel } from "./gen/catalog.js";
import { g8ApprovalBinding, g8ApprovalBindingHash, requireOrConsumeG8Approval } from "./g8-approval.js";
import { gatewayAppendOnClient } from "@workloom/base/workdata";
import { authorizeRenderSubmission, loadQualifiedRenderInput, listProductionShots, qualifyProductionShot, productionG8Status, recoverG8Qualification } from "./production-authority.js";
import { canonicalRenderJson, renderSha256 } from "./gen/compiled-request.js";
import { buildVideoGenPool, submitHappyWanReference } from "./gen/providers.js";
import { matchRenderTask } from "./g8-task.js";
import { submitGenJob } from "./gen/submit.js";
import { acceptPortraitArchiveReuse, portraitReuseEvidence } from "./portrait-reuse-acceptance.js";
import { portraitReuseFixture } from "./portrait-reuse.test-support.js";

vi.mock("@workloom/base/workdata", () => ({ gatewayAppendOnClient: vi.fn() }));
const env = { WORKLOOM_RENDER_SIGNING_SECRET: "unit-test-render-signing-key-with-32-bytes", VOLCENGINE_ARK_API_KEY: "unit-test-provider",
  LLM_BASE_URL: "https://api.deepseek.com", LLM_API_KEY: "unit-deepseek-flash", LLM_MODEL: "deepseek-flash" };
const scope = { tenantId: "tenant-a", workspaceId: "ws-a" };
const gates = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G5_PORTRAIT", "G6_PROMPT", "G7_FINAL"];
type Row = Record<string, any>;
class MemoryPool {
  source: Row = {}; selection: Row | null = null; qualifications: Row[] = []; scripts: Row[] = []; submissionState = "";
  approvalRows: Row[] = [];
  locked = false; busy = false; unlockFails = false; releases: boolean[] = [];
  asPool() { return this as unknown as pg.Pool; }
  async connect() { return { query: this.query.bind(this), release: (discard = false) => { this.releases.push(discard); } }; }
  async query(sql: string, values: any[] = []) {
    let rows: Row[] = [];
    if (sql.startsWith("SELECT pg_try_advisory")) { this.locked = !this.busy; rows = [{ ok: !this.busy }]; }
    else if (sql.startsWith("SELECT pg_advisory_unlock")) { this.locked = false; if (this.unlockFails) throw new Error("unlock failure"); rows = [{ ok: true }]; }
    else if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) || sql.includes("set_config")) { /* transaction shell */ }
    else if (sql.includes("SELECT r.*,p.kind")) rows = values[0] === scope.tenantId && values[1] === scope.workspaceId && values[2] === this.source.project_id ? [this.source] : [];
    else if (sql.includes("FROM biz_events") && sql.includes("video.scene_policy.selected")) rows = this.selection
      && values[0] === scope.tenantId && values[1] === scope.workspaceId && values[2] === this.source.project_id
      ? [{ after: this.selection }] : [];
    else if (sql.includes("SELECT q.*,s.state AS submission_state")) {
      if (["submitting", "unknown", "accepted", "finalized"].includes(this.submissionState)) {
        rows = this.qualifications.filter(row => values[5].includes(row.payload_hash) && row.source_stage_run_id === values[4])
          .slice(-1).map(row => ({ ...row, submission_state: this.submissionState }));
      }
    }
    else if (sql.includes("JOIN approvals a")) {
      const approvals = this.approvalRows.filter(row => row.tenant_id === values[0] && row.workspace_id === values[1]);
      const qualifications = this.qualifications.filter(row => row.tenant_id === values[0] && row.workspace_id === values[1]).reverse();
      for (const qualification of qualifications) {
        if (values.length === 4 && (qualification.project_id !== values[2] || qualification.shot_id !== values[3])) continue;
        const approval = approvals.find(row => row.snapshot.gate === "G8" && row.snapshot.action === "render.submit"
          && row.snapshot.object_type === "render_script" && row.snapshot.params.qualificationId === qualification.id
          && (values.length === 4 || row.approval_id === values[2]));
        if (!approval) continue;
        const newest = qualifications.find(row => row.project_id === qualification.project_id && row.shot_id === qualification.shot_id)!;
        rows = [{ ...qualification, duration_sec: String(qualification.params.durationSec), approval_id: approval.approval_id,
          approval_status: approval.status, approval_snapshot: approval.snapshot, consumed_at: approval.consumed_at,
          latest_qualification_id: newest.id, submission_state: this.submissionState || null,
          job_id: this.submissionState ? "RJ-original" : null }];
        break;
      }
    } else if (sql.includes("INSERT INTO approvals")) {
      this.approvalRows.push({ approval_id: values[0], tenant_id: values[1], workspace_id: values[2], status: "pending",
        snapshot: JSON.parse(values[4]), consumed_at: null });
    } else if (sql.includes("FROM approvals") && sql.includes("status='pending'")) {
      rows = this.approvalRows.filter(row => row.tenant_id === values[0] && row.workspace_id === values[1]
        && row.status === "pending" && row.snapshot.binding_sha256 === values[2]);
    } else if (sql.includes("FROM approvals") && sql.includes("FOR UPDATE")) {
      rows = this.approvalRows.filter(row => row.approval_id === values[0] && row.tenant_id === values[1] && row.workspace_id === values[2]);
    } else if (sql.includes("UPDATE approvals SET consumed_at")) {
      rows = this.approvalRows.filter(row => row.approval_id === values[0] && row.tenant_id === values[1] && row.workspace_id === values[2]
        && row.status === "approved" && !row.consumed_at);
      for (const row of rows) row.consumed_at = new Date().toISOString();
    }
    else if (sql.includes("INSERT INTO render_scripts")) this.scripts.push({ id: values[0], workspace_id: values[1], project_id: values[2], shot_id: values[3], script_key: values[4], version: 1, status: "draft", md: values[5], fields: JSON.parse(values[6]), created_by: values[7] });
    else if (sql.includes("INSERT INTO production_qualifications")) {
      const names = ["id","tenant_id","workspace_id","project_id","shot_id","source_stage_run_id","source_attempt","source_output_sha256","prompts_sha256","script_id","script_version","model_id","provider","provider_model","request_hash","payload_hash","compiled_request","params","mode","status","producer_verdict","issuer","key_id","signature","issued_at","expires_at","created_by"];
      const row: Row = { seq: String(this.qualifications.length + 1) };
      names.forEach((name, i) => { row[name] = ["compiled_request","params","producer_verdict"].includes(name) ? JSON.parse(values[i]) : values[i]; });
      this.qualifications.push(row);
    } else if (sql.startsWith("SELECT * FROM production_qualifications") && sql.includes("ORDER BY seq DESC")) {
      rows = this.qualifications.filter(row => row.tenant_id === values[0] && row.workspace_id === values[1]
        && row.project_id === values[2] && row.shot_id === values[3]).slice(-1);
    } else if (sql.startsWith("SELECT * FROM production_qualifications")) rows = this.qualifications.filter(row => row.tenant_id === values[0] && row.workspace_id === values[1] && row.id === values[2]);
    else if (sql.includes("SELECT state FROM generation_submissions")) rows = this.submissionState ? [{ state: this.submissionState }] : [];
    else if (sql.includes("SELECT id FROM production_qualifications")) rows = this.qualifications.filter(row => row.tenant_id === values[0] && row.workspace_id === values[1] && row.project_id === values[2] && row.shot_id === values[3]).slice(-1);
    else if (sql.includes("SELECT id,project_id,shot_id,script_key")) rows = this.scripts.filter(row => row.workspace_id === values[0] && row.id === values[1] && row.project_id === values[2] && row.version === values[3]);
    else throw new Error(`Unexpected SQL in authority test: ${sql.slice(0, 80)}`);
    return { rows: structuredClone(rows), rowCount: rows.length };
  }
}
let dir: string, root: string, pool: MemoryPool, output: Row, prompts: Row;
let judge = { approved: true, score: 95, issues: [] as string[], suggestions: [] as string[], reason: "完整内容符合镜头计划" };
let calls: Array<{ url: string; body: Row }>;
async function persist() {
  const promptsFile = path.join(root, "stages/preproduction/attempt-1.prompts.json");
  const promptBytes = JSON.stringify(prompts); await writeFile(promptsFile, promptBytes);
  output.promptsSha256 = renderSha256(promptBytes);
  const bytes = JSON.stringify(output); await writeFile(path.join(root, pool.source.output_ref), bytes);
  pool.source.output_sha256 = renderSha256(bytes);
}
async function installCommercialScenePolicy() {
  const policy = loadScenePolicies(path.resolve(import.meta.dirname, "../../../../bundles/ai-video/library/scene-policies"))
    .find(item => item.id === "commercial-person")!;
  const decision = { id: policy.id, version: policy.version, sourceSha256: policy.sourceSha256!, reason: "原始需求明确为正式商务短片", evidence: ["title:正式商务短片"] };
  pool.selection = { runId: pool.source.run_id, ...decision };
  const specs: Array<[string[], string, string?]> = [
    [["wide", "moving"], "大场面全景，人物站在大厅中央", "缓推镜展示空间纵深"],
    [["wide"], "广角全景，人物站在空间视觉主导位"],
    [["medium", "moving"], "半身中景，人物与实体材质同框", "轨道移镜围绕访谈位"],
    [["medium"], "腰部以上中景，人物与实体墙屏同框"],
    [["medium"], "膝上中景，人物站在会客厅首层"],
    [["person-close", "moving"], "面部近景特写，神态沉稳", "轻推镜到人物双眼"],
    [["person-close"], "胸部以上人物特写，说明手势清晰"],
    [["person-close"], "面部近景，人物直视镜头"],
    [["environment-detail"], "实体羊毛经纬纹样特写与材质工艺微距"],
    [["environment-detail"], "胡桃木与大理石材质特写，人物不入镜"],
  ];
  const shots: ScenePolicyShot[] = specs.map(([tags, composition, camera], index) => {
    const shot: ScenePolicyShot = {
      shotId: `S${index + 1}`, duration: 5, policyTags: tags,
      scene: "明亮的别墅式企业会客厅首层正式访谈位",
      composition, camera_movement: camera ?? "固定访谈机位",
      costume: "合体商务正装，衣料挺括整洁",
      speechMode: tags.includes("environment-detail") ? "voice-over" : "on-camera",
      speechScene: "interview", dialogue: [{ speaker: "主讲人", text: "欢迎了解方案。" }],
      action: [
        "正面直视镜头，以坚定眼神和从容停掌开始口播",
        "镜头从45°侧前方看她自然微笑",
        "侧面轮廓可辨，她用一个小手势说明重点",
        "背影气场后转身，留下沉思瞬间",
      ][index] ?? "自然讲述并保持专业气质",
      ...(index === 8 ? { props: "实体羊毛交织纹样与材质工艺" } : {}),
    };
    return applyScenePolicy({ ...shot, prompt: `${shot.scene}；${shot.composition}` }, policy);
  });
  const title = "正式商务短片";
  const report = auditScenePolicy({ title, shots }, policy);
  expect(report.passed).toBe(true);
  report.policy.selection = decision.reason;
  const shotlist = { title, scenePolicy: { ...decision, exceptions: [] }, scenePolicySelection: decision, draft: true, shots };
  prompts = { stageId: "preproduction", attempt: 1, pipelineKind: "narrative", scenePolicy: decision,
    shots: shots.map(shot => ({ shotId: shot.shotId, durationSec: shot.duration, degraded: false,
      prompt: shot.prompt, fields: { scene: shot.scene, durationSec: shot.duration } })) };
  const reportBytes = JSON.stringify(report), shotlistBytes = JSON.stringify(shotlist);
  await writeFile(path.join(root, "stages/preproduction/attempt-1.scene-policy-report.json"), reportBytes);
  await writeFile(path.join(root, "stages/preproduction/attempt-1.shotlist.json"), shotlistBytes);
  Object.assign(output, { scenePolicyPassed: true,
    scenePolicyReportRef: "stages/preproduction/attempt-1.scene-policy-report.json",
    scenePolicyReportSha256: renderSha256(reportBytes),
    shotlistRef: "stages/preproduction/attempt-1.shotlist.json",
    shotlistSha256: renderSha256(shotlistBytes) });
  await persist();
  return { policy, decision, report, shotlist };
}
function issue(patch: Partial<Parameters<typeof qualifyProductionShot>[0]> = {}) {
  return qualifyProductionShot({ app: pool.asPool(), scope, actor: "MEM-ORIGINAL", projectId: "P1", shotId: "S1",
    modelId: "doubao-seedance-2-5", params: { aspectRatio: "16:9" }, env, workDir: dir, ...patch });
}
async function authorized(token: string, patch: Record<string, unknown> = {}) {
  const input = await loadQualifiedRenderInput(pool.asPool(), scope, token, env);
  return authorizeRenderSubmission({ app: pool.asPool(), scope, ...input, qualificationToken: token, env, workDir: dir, ...patch });
}
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "authority-unit-")));
  root = path.join(dir, "archive", scope.workspaceId, "P1"); await mkdir(path.join(root, "stages/preproduction"), { recursive: true });
  pool = new MemoryPool(); pool.source = { id: "SR1", workspace_id: scope.workspaceId, project_id: "P1", stage_id: "preproduction", attempt: 1, status: "done",
    output_ref: "stages/preproduction/attempt-1.output.json", output_sha256: "", run_id: "RUN1", kind: "narrative" };
  pool.selection = { runId: "RUN1", id: null, version: null, sourceSha256: null, reason: "未命中", evidence: [] };
  const proofs: Row[] = [];
  for (const gate of gates) {
    const file = path.join(dir, "workspaces", scope.workspaceId, "gates", "P1", "attempt-1", `${gate}.md`);
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, "真实的完整门内容。".repeat(30));
    proofs.push({ gate, status: "passed", approved: true, via: "llm", degraded: false, model: "deepseek-flash",
      evidence: [{ path: file, sha256: renderSha256(await readFile(file)), scope: "complete-text" }] });
  }
  proofs[3] = { gate: "G5_PORTRAIT", status: "not_applicable", approved: true, basis: "no-characters-or-products" };
  prompts = { stageId: "preproduction", attempt: 1, pipelineKind: "narrative", shots: [{ shotId: "S1", durationSec: 5, degraded: false,
    prompt: "01.【场景】固定机位，窗边玻璃杯。".repeat(80), fields: { scene: "窗边玻璃杯", durationSec: 5 } }] };
  output = { success: true, degraded: false, promptsRef: "stages/preproduction/attempt-1.prompts.json",
    productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker", ...scope,
      projectId: "P1", runId: "RUN1", attempt: 1, pipelineKind: "narrative", gates: proofs } };
  await persist(); calls = []; judge = { approved: true, score: 95, issues: [], suggestions: [], reason: "完整内容符合镜头计划" };
  vi.stubGlobal("fetch", vi.fn(async (url, init) => { calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({
      id: "production-authority-judge",
      model: "deepseek-flash",
      choices: [{ finish_reason: "stop", message: { content: JSON.stringify(judge) } }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 30,
        total_tokens: 130,
        completion_tokens_details: { reasoning_tokens: 10 },
      },
    })); }));
});
afterEach(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

async function installPromptContract(image = Buffer.from("approved synthetic portrait bytes"), fieldOverrides: Record<string, unknown> = {}, extraImages: Buffer[] = []) {
  const portrait = path.join(dir, "workspaces", scope.workspaceId, "characters", "P1", "front.png");
  await mkdir(path.dirname(portrait), { recursive: true }); await writeFile(portrait, image);
  const images = [image, ...extraImages], files = images.map((_bytes, index) => index === 0 ? portrait : path.join(path.dirname(portrait), `reference-${index}.png`));
  await Promise.all(extraImages.map((bytes, index) => writeFile(files[index + 1]!, bytes)));
  const fields = Object.fromEntries(promptFieldPolicy("workloom.video-shot-card/v2", false).fields.map(field => [field.key, `${field.label}具体内容`]));
  Object.assign(fields, { portraits: files, constraint: "9:16画幅，1080x1920，30fps，MP4格式。",
    timeline: "T00:00至T00:05", camera_movement: "镜头沿窗口缓慢侧移", dialogue: "无台词", negative: "no watermark" });
  Object.assign(fields, fieldOverrides);
  const model = getModel("doubao-seedance-2-5")!;
  const compiled = compilePromptShot({ shotId: "S1", duration: 5, fields }, {
    delivery: { aspectRatio: "9:16", resolution: "1080p", fps: 30, format: "mp4", generateAudio: true },
    model: { modelId: model.id, provider: model.provider, providerModel: model.providerModel, version: "test",
      modes: model.modes, durationSec: { min: 4, max: 30 }, aspectRatios: ["9:16"], resolutions: ["1080p"], maxReferenceImages: 4, maxPromptChars: 4000 },
    assets: images.map((bytes, index) => ({ field: "portraits" as const, role: "reference_image", sha256: renderSha256(bytes), bytes: bytes.length,
      mediaType: "image/png", sourceRef: `characters/P1/${path.basename(files[index]!)}` })),
  });
  expect(compiled.hardErrors).toEqual([]);
  const contractFile = path.join(dir, "workspaces", scope.workspaceId, "gates", "P1", "attempt-1", "prompt-quality", "prompt-contract-S1.json");
  await mkdir(path.dirname(contractFile), { recursive: true });
  const bytes = JSON.stringify(compiled.contract); await writeFile(contractFile, bytes);
  const g5 = output.productionEvidence.gates[3], g6 = output.productionEvidence.gates[4], g7 = output.productionEvidence.gates[5];
  Object.assign(g5, { status: "passed", via: "llm", degraded: false, evidence: images.map((bytes, index) => ({ path: files[index]!, sha256: renderSha256(bytes), scope: "image" })) });
  g6.evidence.push({ path: contractFile, sha256: renderSha256(bytes), scope: "complete-text" });
  g6.promptContract = promptContractSummary([compiled.contract]); g7.promptContract = g6.promptContract;
  g7.renderEligibility = { eligible: true };
  Object.assign(prompts.shots[0], { fields, prompt: compiled.prompt }); await persist();
  return { portrait, image, contract: compiled.contract, enforced: { ...env, PROMPT_CONTRACT_V2: "enforce" } };
}

describe("G6合同到供应商请求的绑定", () => {
  it("off保留既有内联参考图资格策略，投影仅声明wire字节一致而不冒称G5/G6审图", async () => {
    const image = Buffer.from("legacy explicitly supplied inline reference"), url = `data:image/png;base64,${image.toString("base64")}`;
    const result = await issue({ params: { aspectRatio: "16:9", referenceImageUrls: [url] }, env: { ...env, PROMPT_CONTRACT_V2: "off" } });
    const view = JSON.parse(await readFile(path.join(root, "qualifications", `${result.qualificationId}.review.json`), "utf8"));
    expect(result.promptContractSha256).toBeNull();
    expect(pool.qualifications[0]!.compiled_request.body.content[1].image_url.url).toBe(url);
    expect(view.compiledRequest.body.content[1].image_url.url).toMatchObject({ verification: "wire-bytes-only", sha256: renderSha256(image), bytes: image.length });
    expect(view.wireRequest.mediaEvidence).toContain("wire-bytes-only");
  });
  it("多张数百KB媒体的原始顺序、角色与字节全部进入wire，文本视图逐一保留绑定", async () => {
    const images = [1, 2, 3, 4].map(value => Buffer.alloc(600_000, value));
    const fixture = await installPromptContract(images[0], {}, images.slice(1));
    const result = await issue({ params: {}, env: fixture.enforced });
    const stored = pool.qualifications[0]!.compiled_request, media = stored.body.content.filter((item: Row) => item.type === "image_url");
    expect(media).toHaveLength(4);
    for (const [index, image] of images.entries()) expect(media[index]).toEqual({ type: "image_url", role: "reference_image", image_url: { url: `data:image/png;base64,${image.toString("base64")}` } });
    const view = JSON.parse(await readFile(path.join(root, "qualifications", `${result.qualificationId}.review.json`), "utf8"));
    expect(view.compiledRequest.body.content.filter((item: Row) => item.type === "image_url").map((item: Row) => item.image_url.url.sha256)).toEqual(images.map(renderSha256));
    expect(JSON.stringify(calls[0]!.body.messages).length).toBeLessThan(50_000);
  });
  it("真实大小参考图的wire字节完整保留，文本评审只收到已绑定媒体投影", async () => {
    const image = await readFile(path.resolve(import.meta.dirname,
      "../../../../bundles/ai-video/library/characters/model-01-young-rider/portraits/v2/young-rider-01-front.png"));
    expect(image.length).toBeGreaterThan(500_000);
    const fixture = await installPromptContract(image), result = await issue({ params: {}, env: fixture.enforced });
    const wireBytes = await readFile(path.join(root, "qualifications", `${result.qualificationId}.request.json`));
    const wire = JSON.parse(wireBytes.toString()), view = JSON.parse(await readFile(path.join(root, "qualifications", `${result.qualificationId}.review.json`), "utf8"));
    const dataUrl = `data:image/png;base64,${image.toString("base64")}`;
    expect(wire.compiledRequest.body.content[1].image_url.url).toBe(dataUrl);
    expect(JSON.parse(wire.compiledRequest.bodyJson).content[1].image_url.url).toBe(dataUrl);
    expect(view.wireRequest).toMatchObject({ sha256: renderSha256(wireBytes), payloadHash: result.payloadHash });
    const judgeText = JSON.stringify(calls[0]!.body.messages);
    expect(judgeText).toContain(renderSha256(image)); expect(judgeText).not.toContain(image.toString("base64").slice(0, 200));
    expect(judgeText.length).toBeLessThan(50_000);
  });
  it.each(["request", "review"])("签发前复验%s原字节，评审期间被改即拒绝", async kind => {
    const fixture = await installPromptContract(); const model = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetch>) => {
      const reply = await model(...args), folder = path.join(root, "qualifications");
      const files = await readdir(folder), file = files.find(name => name.endsWith(`.${kind}.json`));
      expect(file).toBeDefined(); await writeFile(path.join(folder, file!), "{}"); return reply;
    }));
    await expect(issue({ params: {}, env: fixture.enforced })).rejects.toThrow("SOURCE_HASH_MISMATCH");
    expect(pool.qualifications).toHaveLength(0);
  });
  it("完整wire超过明确资源上限时在调用文本评审之前拒绝", async () => {
    const fixture = await installPromptContract(Buffer.alloc(8_000_000, 37));
    await expect(issue({ params: {}, env: fixture.enforced })).rejects.toThrow("QUALIFICATION_REQUEST_TOO_LARGE");
    expect(calls).toHaveLength(0); expect(pool.qualifications).toHaveLength(0);
  });
  it("客户端响应预算在模型调用之前核实，不能烧完评审后才因返回params过大失败", async () => {
    const fixture = await installPromptContract(Buffer.alloc(5_950_000, 37));
    await expect(issue({ params: {}, env: fixture.enforced })).rejects.toThrow("QUALIFICATION_RESPONSE_TOO_LARGE");
    expect(calls).toHaveLength(0); expect(pool.qualifications).toHaveLength(0);
  });
  it("看似data URI的用户正文和非媒体参数仍原样送审，不被通用字符串规则省略", async () => {
    const userText = "data:image/png;base64,dXNlci10ZXh0LXByZXNlcnZlZA==";
    const fixture = await installPromptContract(undefined, { props: userText });
    const result = await issue({ params: { extra: { user_note: userText } }, env: fixture.enforced });
    const view = JSON.parse(await readFile(path.join(root, "qualifications", `${result.qualificationId}.review.json`), "utf8"));
    expect(view.script.fields.props).toBe(userText); expect(view.params.extra.user_note).toBe(userText);
    expect(view.compiledRequest.body.user_note).toBe(userText);
    expect(view.compiledRequest.body.content[0].text).toContain(userText);
    expect(JSON.stringify(calls[0]!.body.messages)).toContain(userText);
  });
  it("服务保留已审画幅、声音、MP4与定妆照真实字节，Seedance 2.5 载荷省略未启用的固定机位", async () => {
    const fixture = await installPromptContract();
    const result = await issue({ params: {}, env: fixture.enforced });
    const body = pool.qualifications[0]!.compiled_request.body;
    expect(body).toMatchObject({ ratio: "9:16", resolution: "1080p", duration: 5, generate_audio: true, output_format: "mp4" });
    expect(body).not.toHaveProperty("camera_fixed");
    expect(result.params.cameraFixed).toBe(false);
    expect(body.content).toContainEqual({ type: "image_url", role: "reference_image", image_url: { url: `data:image/png;base64,${fixture.image.toString("base64")}` } });
    expect(result.params.referenceImageUrls).toHaveLength(1);
    const auth = await authorized(result.qualificationToken, { env: fixture.enforced }); await auth.release();
    await writeFile(fixture.portrait, "changed after qualification");
    await expect(authorized(result.qualificationToken, { env: fixture.enforced })).rejects.toThrow(/SOURCE_HASH_MISMATCH|PROMPT_CONTRACT_ASSET/);
  });
  it("G6要求固定机位时，Seedance 2.5 在付费评审前明确拒绝", async () => {
    const fixture = await installPromptContract(undefined, { camera_movement: "固定机位" });
    await expect(issue({ params: {}, env: fixture.enforced })).rejects.toThrow("SEEDANCE_CAMERA_FIXED_UNSUPPORTED");
    expect(calls).toHaveLength(0);
    expect(pool.qualifications).toHaveLength(0);
  });
  it.each([{ aspectRatio: "16:9" }, { generateAudio: false }, { cameraFixed: true }, { referenceImageUrls: ["https://other.invalid/image.png"] }, { extra: { camera_fixed: false } }])(
    "调用者无法覆盖已审参数 %j", async params => {
      const fixture = await installPromptContract();
      await expect(issue({ params, env: fixture.enforced })).rejects.toThrow(/PROMPT_CONTRACT_REQUEST_MISMATCH/);
      expect(calls).toHaveLength(0);
    });
  it("模型版本漂移在付费审核前拒绝", async () => {
    const fixture = await installPromptContract();
    await expect(issue({ params: {}, env: { ...fixture.enforced, SEEDANCE_MODEL: "unreviewed-version" } })).rejects.toThrow(/PROMPT_CONTRACT_MODEL_MISMATCH/);
    expect(calls).toHaveLength(0);
  });
});

describe("正式资格的正常路径和来源边界", () => {
  async function installArchiveReuse() {
    const runDir = path.join(dir, "workspaces", scope.workspaceId); await mkdir(runDir, { recursive: true });
    const fixture = portraitReuseFixture(runDir, "P1");
    const archiveReuse = acceptPortraitArchiveReuse(fixture.input);
    output.productionEvidence.gates[3] = { gate: "G5_PORTRAIT", status: "passed", approved: true, via: "archive-reuse-acceptance",
      degraded: false, model: null, archiveReuse, evidence: portraitReuseEvidence(archiveReuse) };
    await persist(); return fixture;
  }
  it("本次明确选用既有角色的独立证据可签发；提交前仍重验所有源图与复制图", async () => {
    const fixture = await installArchiveReuse();
    const result = await issue();
    expect(pool.qualifications).toHaveLength(1); expect(calls).toHaveLength(1);
    const auth = await authorized(result.qualificationToken); await auth.release();
    await writeFile(fixture.outputs.front!.path, "changed after qualification");
    await expect(authorized(result.qualificationToken)).rejects.toThrow("PREPRODUCTION_GATES_UNVERIFIED");
  });
  it.each(["missing-proof", "missing-manifest", "source-change", "profile-change", "missing-evidence", "llm-claim", "generated"])("复用 %s 在最终模型评审前阻断", async kind => {
    const f = await installArchiveReuse(), gate = output.productionEvidence.gates[3];
    if (kind === "missing-proof") delete gate.archiveReuse;
    if (kind === "missing-manifest") await rm(f.manifestPath);
    if (kind === "source-change") await writeFile(f.files.front!.path, "changed source");
    if (kind === "profile-change") await writeFile(f.profile.path, "changed profile");
    if (kind === "missing-evidence") gate.evidence.pop();
    if (kind === "llm-claim") gate.via = "llm";
    if (kind === "generated") gate.archiveReuse.stage.generatedPortraits = 1;
    await persist(); await expect(issue()).rejects.toThrow("PREPRODUCTION_GATES_UNVERIFIED");
    expect(calls).toHaveLength(0); expect(pool.qualifications).toHaveLength(0);
  });
  it("实际审核完整供应商请求后签发；加载出的脚本来自档案；提交持锁验真", async () => {
    const result = await issue();
    expect(result).toMatchObject({ scriptVersion: 1, params: { durationSec: 5, aspectRatio: "16:9" } });
    expect(pool.qualifications).toHaveLength(1); expect(pool.qualifications[0]?.status).toBe("passed");
    expect(calls).toHaveLength(1); expect(calls[0]?.url).toBe("https://api.deepseek.com/chat/completions");
    const content = JSON.stringify(calls[0]?.body.messages);
    expect(content).toContain("bodyJson"); expect(content).toContain("contents/generations/tasks"); expect(content).toContain(prompts.shots[0].prompt);
    const fullEvidence = calls[0]!.body.messages[0].content.find((item: Row) => item.text?.startsWith("以下是产物正文（完整）：")).text;
    expect(JSON.parse(fullEvidence.slice(fullEvidence.indexOf("\n") + 1)).compiledRequest.bodyJson).toBe(pool.qualifications[0]!.compiled_request.bodyJson);
    const loaded = await loadQualifiedRenderInput(pool.asPool(), scope, result.qualificationToken, env);
    expect(loaded.script.md).toBe(prompts.shots[0].prompt); expect(loaded.script.status).toBe("draft");
    const auth = await authorized(result.qualificationToken); expect(pool.locked).toBe(true);
    expect(auth.requestHash).toBe(result.requestHash); await auth.release(); expect(pool.locked).toBe(false);
  });
  it("营销不能只改kind复用叙事六门，必须本次G1和事实包", async () => {
    pool.source.kind = "marketing"; output.productionEvidence.pipelineKind = "marketing"; prompts.pipelineKind = "marketing";
    await persist(); await expect(issue()).rejects.toThrow("PREPRODUCTION_GATES_UNVERIFIED"); expect(calls).toHaveLength(0);
  });
  it("当前服务镜头列表无需 CMS 行；按完整档案读取 prompt/fields/时长及摘要", async () => {
    const listed = await listProductionShots({ app: pool.asPool(), scope, projectId: "P1", workDir: dir });
    expect(listed).toMatchObject({ projectId: "P1", sourceStageRunId: "SR1", sourceAttempt: 1,
      shots: [{ shotId: "S1", durationSec: 5, prompt: prompts.shots[0].prompt, fields: prompts.shots[0].fields, promptSha256: renderSha256(prompts.shots[0].prompt) }] });
    expect(pool.scripts).toHaveLength(0); expect(calls).toHaveLength(0);
  });
  it.each(["submitting", "unknown", "accepted", "finalized"])("%s 后重发相同签发请求复用旧资格，不通过随机scriptId重复烧额度", async state => {
    const original = await issue(); pool.submissionState = state;
    const retry = await issue(); expect(retry).toEqual(original); expect(pool.qualifications).toHaveLength(1); expect(calls).toHaveLength(1);
  });
  it.each(["submitting", "unknown", "accepted", "finalized"])("升级后 %s 的旧 camera_fixed:false 任务禁止重新派发", async state => {
    const input = { params: { aspectRatio: "16:9", cameraFixed: false } };
    const original = await issue(input), stored = pool.qualifications[0]!;
    const { provider, providerModel, endpoint, method } = stored.compiled_request;
    const body = { ...stored.compiled_request.body, camera_fixed: false };
    const payloadHash = renderSha256(canonicalRenderJson({ provider, providerModel, endpoint, method, body }));
    const requestHash = renderSha256("historical-request-fingerprint");
    const payload = JSON.parse(Buffer.from(original.qualificationToken.split(".")[0]!, "base64url").toString());
    Object.assign(payload, { payloadHash, requestHash });
    const encoded = canonicalRenderJson(payload);
    const signature = createHmac("sha256", env.WORKLOOM_RENDER_SIGNING_SECRET).update(encoded).digest("base64url");
    Object.assign(stored, { payload_hash: payloadHash, request_hash: requestHash, signature,
      compiled_request: { ...stored.compiled_request, body, bodyJson: canonicalRenderJson(body), payloadHash } });
    pool.submissionState = state;
    const legacyToken = `${Buffer.from(encoded).toString("base64url")}.${signature}`;
    if (state === "submitting" || state === "unknown") {
      await expect(issue(input)).rejects.toThrow("QUALIFICATION_RECONCILIATION_REQUIRED");
      await expect(authorized(legacyToken)).rejects.toThrow("QUALIFICATION_REQUEST_MISMATCH");
    } else {
      await expect(issue(input)).resolves.toMatchObject({ qualificationId: original.qualificationId, qualificationToken: legacyToken });
      const auth = await authorized(legacyToken);
      expect(auth.reconciliationOnly).toBe(true);
      expect(auth.compiled.body.camera_fixed).toBe(false);
      await auth.release();
    }
    expect(pool.qualifications).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
  it.each(["missing", "failed", "old-evidence", "missing-gate", "auto", "degraded", "fields-trimmed", "missing-shot", "duplicate-shot"])("来源 %s 不得签发或调用监制", async kind => {
    if (kind === "missing") pool.source.status = "running";
    if (kind === "failed") output.success = false;
    if (kind === "old-evidence") delete output.productionEvidence;
    if (kind === "missing-gate") output.productionEvidence.gates.pop();
    if (kind === "auto") output.productionEvidence.gates[0].via = "auto";
    if (kind === "degraded") prompts.shots[0].degraded = true;
    if (kind === "fields-trimmed") prompts.fieldsTrimmed = true;
    if (kind === "missing-shot") prompts.shots = [];
    if (kind === "duplicate-shot") prompts.shots.push({ ...prompts.shots[0] });
    await persist(); await expect(issue()).rejects.toThrow(); expect(calls).toHaveLength(0); expect(pool.qualifications).toHaveLength(0);
  });
  it.each(["output", "prompts", "gate"])("%s 的字节变化即阻止签发", async kind => {
    const file = kind === "output" ? path.join(root, pool.source.output_ref) : kind === "prompts" ? path.join(root, output.promptsRef) : output.productionEvidence.gates[0].evidence[0].path;
    await writeFile(file, "changed"); await expect(issue()).rejects.toThrow("SOURCE_HASH_MISMATCH"); expect(calls).toHaveLength(0);
  });
  it("同内容的越界/符号链接证据也拒绝", async () => {
    const file = path.join(root, output.promptsRef), outside = path.join(dir, "outside.json");
    await writeFile(outside, await readFile(file)); await rm(file); await symlink(outside, file);
    await expect(issue()).rejects.toThrow("SOURCE_PATH_INVALID");
  });
  it("不同scope不能读源；无签密钥不消耗审核调用", async () => {
    await expect(issue({ scope: { tenantId: "other", workspaceId: "ws-a" } })).rejects.toThrow("PREPRODUCTION_REQUIRED");
    await expect(issue({ env: { ...env, WORKLOOM_RENDER_SIGNING_SECRET: "short" } })).rejects.toThrow("QUALIFICATION_SIGNING_UNAVAILABLE");
    expect(calls).toHaveLength(0);
  });
  it("计划时长、完整提示词上限和extra覆盖在审核前拒绝", async () => {
    await expect(issue({ params: { durationSec: 6 } })).rejects.toThrow("SOURCE_DURATION_MISMATCH");
    await expect(issue({ params: { extra: { prompt: "伪造" } } })).rejects.toThrow("REQUEST_INVALID");
    prompts.shots[0].prompt = "字".repeat(100_001); await persist(); await expect(issue()).rejects.toThrow("PROMPT_TOO_LONG");
    expect(calls).toHaveLength(0);
  });
});

describe("商业真人片型的选型账本与 G8 供应商提交硬闸", () => {
  it("当前选型事件、完整片单配比、报告与逐镜提示词同源时才签发，并在提交前重验", async () => {
    await installCommercialScenePolicy();
    const result = await issue();
    expect(result).toMatchObject({ scriptVersion: 1, params: { durationSec: 5 } });
    expect(pool.qualifications).toHaveLength(1);
    const auth = await authorized(result.qualificationToken);
    expect(auth.script.md).toBe(prompts.shots[0].prompt);
    await auth.release();
    expect(calls).toHaveLength(1);
  });

  it.each(["missing-event", "wrong-run", "null-bypass", "old-policy", "wrong-evidence", "missing-report-ref", "old-attempt"])(
    "%s 在模型评审前阻断，不得借旧报告或空选型绕过",
    async kind => {
      await installCommercialScenePolicy();
      if (kind === "missing-event") pool.selection = null;
      if (kind === "wrong-run") pool.selection!.runId = "RUN-OLDER";
      if (kind === "null-bypass") pool.selection = { runId: "RUN1", id: null, version: null, sourceSha256: null, reason: "未命中", evidence: [] };
      if (kind === "old-policy") pool.selection!.sourceSha256 = "f".repeat(64);
      if (kind === "wrong-evidence") pool.selection!.evidence = ["另一份原始需求"];
      if (kind === "missing-report-ref") { delete output.scenePolicyReportRef; await persist(); }
      if (kind === "old-attempt") pool.source.attempt = 2;
      await expect(issue()).rejects.toThrow();
      expect(calls).toHaveLength(0);
      expect(pool.qualifications).toHaveLength(0);
    },
  );

  it("已通过报告不能掩盖被改写的完整片单，提示词包也不能悄悄换镜头", async () => {
    const { shotlist } = await installCommercialScenePolicy();
    shotlist.shots[0]!.policyTags = ["person-close"];
    const altered = JSON.stringify(shotlist);
    await writeFile(path.join(root, output.shotlistRef), altered);
    output.shotlistSha256 = renderSha256(altered);
    await persist();
    await expect(issue()).rejects.toThrow("SCENE_POLICY_UNVERIFIED");
    expect(calls).toHaveLength(0);

    await installCommercialScenePolicy();
    prompts.shots[0].prompt = "未经片型审计的替换提示词";
    await persist();
    await expect(issue()).rejects.toThrow("SCENE_POLICY_UNVERIFIED");
    expect(calls).toHaveLength(0);

    await installCommercialScenePolicy();
    prompts.shots[0].durationSec = 10;
    await persist();
    await expect(issue()).rejects.toThrow("SCENE_POLICY_UNVERIFIED");
    expect(calls).toHaveLength(0);
  });

  it("签发后报告原始字节变化使供应商提交失效", async () => {
    await installCommercialScenePolicy();
    const result = await issue();
    await writeFile(path.join(root, output.scenePolicyReportRef), "{}");
    await expect(authorized(result.qualificationToken)).rejects.toThrow("SOURCE_HASH_MISMATCH");
    expect(pool.locked).toBe(false);
  });
});

describe("资格失效、最新裁决与补账边界", () => {
  it("缺token/篡改/错租户/交付token都不能进入提交", async () => {
    const good = await issue(), input = await loadQualifiedRenderInput(pool.asPool(), scope, good.qualificationToken, env);
    for (const token of [undefined, "forged", good.qualificationToken.slice(0, -1) + (good.qualificationToken.endsWith("a") ? "b" : "a")]) {
      await expect(authorizeRenderSubmission({ ...input, app: pool.asPool(), scope, env, qualificationToken: token })).rejects.toThrow(/QUALIFICATION_(REQUIRED|INVALID)/);
    }
    await expect(loadQualifiedRenderInput(pool.asPool(), { ...scope, tenantId: "other" }, good.qualificationToken, env)).rejects.toThrow("QUALIFICATION_SCOPE_MISMATCH");
    const [raw, mac] = good.qualificationToken.split("."); const forged = JSON.parse(Buffer.from(raw!, "base64url").toString()); forged.purpose = "delivery";
    await expect(loadQualifiedRenderInput(pool.asPool(), scope, `${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${mac}`, env)).rejects.toThrow("QUALIFICATION_INVALID");
  });
  it("改正文/params/model/端点或换key都不能提交；失败会释放锁", async () => {
    const good = await issue(), original = await loadQualifiedRenderInput(pool.asPool(), scope, good.qualificationToken, env);
    for (const patch of [
      { script: { ...original.script, md: "改成手写" } }, { params: { ...original.params, seed: 42 } },
      { modelId: "doubao-seedance-2-0" }, { env: { ...env, SEEDANCE_ENDPOINT: "https://elsewhere.example.test" } },
      { idempotencyKey: "another-key" },
    ]) { await expect(authorized(good.qualificationToken, patch)).rejects.toThrow(/QUALIFICATION_(REQUEST|IDEMPOTENCY)_MISMATCH/); expect(pool.locked).toBe(false); }
  });
  it("过期、密钥轮换以及新源执行使未提交资格失效", async () => {
    const good = await issue();
    const now = Date.now(); vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60_000);
    await expect(authorized(good.qualificationToken)).rejects.toThrow("QUALIFICATION_EXPIRED"); vi.restoreAllMocks();
    await expect(loadQualifiedRenderInput(pool.asPool(), scope, good.qualificationToken, { ...env, WORKLOOM_RENDER_SIGNING_SECRET: "rotated-test-signing-key-with-more-than-32-bytes" })).rejects.toThrow("QUALIFICATION_INVALID");
    pool.source.status = "running"; await expect(authorized(good.qualificationToken)).rejects.toThrow("PREPRODUCTION_REQUIRED");
  });
  it("新审核打回仍只增保存，旧通过不可复用；模型不可用记录unverified", async () => {
    const good = await issue(); judge.approved = false; judge.score = 50;
    await expect(issue()).rejects.toThrow("PRODUCTION_REVIEW_REJECTED"); expect(pool.qualifications.map(row => row.status)).toEqual(["passed", "failed"]);
    await expect(authorized(good.qualificationToken)).rejects.toThrow("QUALIFICATION_SUPERSEDED");
    await expect(issue({ env: { ...env, LLM_API_KEY: "" } })).rejects.toThrow("PRODUCTION_REVIEW_UNVERIFIED");
    expect(pool.qualifications.at(-1)?.status).toBe("unverified"); expect(pool.scripts).toHaveLength(1);
  });
  it("审核期间产物变化拒绝签发，不能用审核开始时旧hash发证", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { await writeFile(path.join(root, output.promptsRef), "changed-during-review");
      return new Response(JSON.stringify({
        id: "production-authority-judge",
        model: "deepseek-flash",
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify(judge) } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 30,
          total_tokens: 130,
          completion_tokens_details: { reasoning_tokens: 10 },
        },
      })); }));
    await expect(issue()).rejects.toThrow("SOURCE_HASH_MISMATCH"); expect(pool.qualifications).toHaveLength(0);
  });
  it("已accepted任务过期后可原内容补账，不再要求新源；改内容仍拒绝", async () => {
    const good = await issue(); pool.submissionState = "accepted"; pool.source.status = "failed";
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    const auth = await authorized(good.qualificationToken, { env: { ...env, SEEDANCE_ENDPOINT: "https://new-endpoint.example.test" } });
    expect(auth.reconciliationOnly).toBe(true); await auth.release();
    await expect(authorized(good.qualificationToken, { params: { durationSec: 99 } })).rejects.toThrow("QUALIFICATION_REQUEST_MISMATCH");
  });
  it("项目忙时不调用审核，解锁失败销毁连接而不归还带锁连接", async () => {
    pool.busy = true; await expect(issue()).rejects.toThrow("QUALIFICATION_BUSY"); expect(calls).toHaveLength(0);
    pool.busy = false; const good = await issue(); const auth = await authorized(good.qualificationToken);
    pool.unlockFails = true; await expect(auth.release()).rejects.toThrow("unlock failure"); expect(pool.releases.at(-1)).toBe(true);
  });
  it("手写CMS脚本直调真实submit入口，在DB预占/供应商之前拒绝", async () => {
    await expect(submitGenJob({ app: pool.asPool(), gateway: pool.asPool(), scope, actor: "MEM-T", script: { id: "handwritten", project_id: "P1", shot_id: "S1", script_key: "handwritten", version: 1, status: "approved", md: "手写prompt", fields: {} },
      modelId: "doubao-seedance-2-5", params: { durationSec: 5 }, mode: "auto", fenceLevel: "auto", fenceImpacts: [], env })).rejects.toThrow("QUALIFICATION_REQUIRED");
    expect(calls).toHaveLength(0); expect(pool.qualifications).toHaveLength(0);
  });
});

describe("oversized signed G6 request and compact production receipt", () => {
  const front = Buffer.alloc(5_003_858, 71), closeup = Buffer.alloc(4_868_216, 82);
  async function issueReceipt(patch: Partial<Parameters<typeof qualifyProductionShot>[0]> = {}) {
    const fixture = await installPromptContract(front, {}, [closeup]);
    const result = await qualifyProductionShot({ app: pool.asPool(), scope, actor: "MEM-ORIGINAL", projectId: "P1",
      shotId: "S1", modelId: "doubao-seedance-2-5", params: {}, env: fixture.enforced, workDir: dir, ...patch,
      response: "receipt" });
    return { result, fixture };
  }

  it("archives the exact native wire once and returns a signed receipt without media or params", async () => {
    const { result, fixture } = await issueReceipt();
    expect(result).not.toHaveProperty("params");
    expect(JSON.stringify(result).length).toBeLessThan(4096);
    const dirPath = path.join(root, "qualifications");
    const request = JSON.parse(await readFile(path.join(dirPath, `${result.qualificationId}.request.json`), "utf8"));
    const review = JSON.parse(await readFile(path.join(dirPath, `${result.qualificationId}.review.json`), "utf8"));
    const wirePath = path.join(dirPath, `${result.qualificationId}.wire.json`);
    const wire = await readFile(wirePath, "utf8");
    expect((await stat(wirePath)).mode & 0o777).toBe(0o600);
    const canonical = await loadQualifiedRenderInput(pool.asPool(), scope, result.qualificationToken, fixture.enforced);
    expect(request).toMatchObject({ schemaVersion: "workloom.qualification-archive/v2", wire: {
      ref: `qualifications/${result.qualificationId}.wire.json`, sha256: renderSha256(wire), bytes: Buffer.byteLength(wire) },
      requestHash: result.requestHash, payloadHash: result.payloadHash });
    expect(request.compiledRequest).not.toHaveProperty("bodyJson");
    expect(review.wireRequest).toMatchObject({ payloadHash: result.payloadHash, bodyJsonSha256: renderSha256(wire), bodyRef: request.wire.ref });
    expect(JSON.stringify(request).length).toBeLessThan(65_536);
    expect(wire === canonical.compiled.bodyJson).toBe(true);
    const media = JSON.parse(wire).content.filter((item: Row) => item.type === "image_url");
    expect(media.map((item: Row) => ({ role: item.role, sha256: renderSha256(Buffer.from(item.image_url.url.split(",")[1], "base64")) })))
      .toEqual([front, closeup].map(image => ({ role: "reference_image", sha256: renderSha256(image) })));
    expect(review.params.referenceImageUrls.map((item: Row) => item.sha256)).toEqual([front, closeup].map(renderSha256));
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]!.body.messages).length).toBeLessThan(65_536);
    const checked = await authorized(result.qualificationToken, { env: fixture.enforced });
    expect(checked.compiled.payloadHash).toBe(result.payloadHash);
    await checked.release();
    expect(pool.locked).toBe(false);
  });
  it("keeps an accepted oversized qualification idempotent and rejects a full legacy response for that row", async () => {
    const { result, fixture } = await issueReceipt();
    pool.submissionState = "accepted";
    const repeated = await qualifyProductionShot({ app: pool.asPool(), scope, actor: "MEM-ORIGINAL", projectId: "P1", shotId: "S1",
      modelId: "doubao-seedance-2-5", params: {}, env: fixture.enforced, workDir: dir, response: "receipt" });
    expect(repeated).toEqual(result);
    expect((await loadQualifiedRenderInput(pool.asPool(), scope, repeated.qualificationToken, fixture.enforced)).reconciliationOnly).toBe(true);
    await expect(issue({ params: {}, env: fixture.enforced })).rejects.toThrow("QUALIFICATION_RESPONSE_TOO_LARGE");
    expect(pool.qualifications).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(await readdir(path.join(root, "qualifications"))).toHaveLength(3);
    expect(pool.locked).toBe(false);
  });

  it.each(["request", "review", "wire", "source image"])("refuses to sign if the %s changes during review", async kind => {
    const model = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (...args: Parameters<typeof fetch>) => {
      const reply = await model(...args);
      const folder = path.join(root, "qualifications");
      const file = kind === "source image" ? path.join(dir, "workspaces", scope.workspaceId, "characters", "P1", "front.png")
        : path.join(folder, (await readdir(folder)).find(name => name.endsWith(`.${kind}.json`))!);
      await writeFile(file, "{}");
      return reply;
    }));
    await expect(issueReceipt()).rejects.toThrow("SOURCE_HASH_MISMATCH");
    expect(calls).toHaveLength(1);
    expect(pool.qualifications).toHaveLength(0);
    expect(pool.locked).toBe(false);
  });

  it("keeps the original wire cap for arbitrary images without an enforced G6 reference binding", async () => {
    await expect(qualifyProductionShot({ app: pool.asPool(), scope, actor: "MEM-ORIGINAL", projectId: "P1", shotId: "S1",
      modelId: "doubao-seedance-2-5", workDir: dir, env: { ...env, PROMPT_CONTRACT_V2: "off" },
      params: { referenceImageUrls: [front, closeup].map(image => `data:image/png;base64,${image.toString("base64")}`) },
      response: "receipt" })).rejects.toThrow("QUALIFICATION_REQUEST_TOO_LARGE");
    expect(calls).toHaveLength(0);
    expect(pool.qualifications).toHaveLength(0);
    expect(pool.locked).toBe(false);
  });
});

describe("G8 continuation uses only the same native paid authorization", () => {
  async function openTicket() {
    const { enforced } = await installPromptContract();
    const input = { app: pool.asPool(), scope, workDir: dir, env: enforced };
    const address = { ...input, projectId: "P1", shotId: "S1" };
    expect(await productionG8Status(address)).toEqual({
      contract: { modelId: "doubao-seedance-2-5", aspectRatio: "9:16", resolution: "1080p", generateAudio: true },
      ticket: null,
    });
    const qualification = await issue({ params: {}, env: enforced });
    const loaded = await loadQualifiedRenderInput(input.app, scope, qualification.qualificationToken, enforced);
    vi.mocked(gatewayAppendOnClient).mockResolvedValue({ eventId: "EV-G8-FIXTURE" } as never);
    const native = { ...input, ...loaded, actor: "MEM-ORIGINAL", estimatedCny: 12.3, allowOverage: false };
    const { approvalId } = await requireOrConsumeG8Approval(native);
    const recover = { ...input, approvalId };
    return { qualification, address, native, recover, approval: pool.approvalRows[0]! };
  }

  it("reload reads the original pending ticket; only explicit approved recovery yields the exact original token", async () => {
    const { qualification, address, native, recover, approval } = await openTicket();
    const pending = await productionG8Status(address);
    expect(pending.ticket).toMatchObject({ approvalId: recover.approvalId, status: "pending", shotId: "S1", durationSec: 5,
      modelId: "doubao-seedance-2-5", estimatedCny: 12.3, requestHash: qualification.requestHash, allowOverage: false, jobId: null });
    expect(JSON.stringify(pending)).not.toContain(qualification.qualificationToken);
    expect(pending.ticket).not.toHaveProperty("qualificationId");
    expect(pending.ticket).not.toHaveProperty("payloadHash");
    await expect(recoverG8Qualification(recover)).rejects.toThrow("G8_APPROVAL_NOT_RESUMABLE");
    await expect(recoverG8Qualification({ ...recover, scope: { tenantId: scope.tenantId, workspaceId: "other" } }))
      .rejects.toThrow("G8_APPROVAL_NOT_FOUND");
    await expect(recoverG8Qualification({ ...recover, scope: { tenantId: "other", workspaceId: scope.workspaceId } }))
      .rejects.toThrow("G8_APPROVAL_NOT_FOUND");
    approval.status = "approved";
    expect((await productionG8Status(address)).ticket?.status).toBe("approved");
    await expect(recoverG8Qualification(recover)).resolves.toBe(qualification.qualificationToken);
    expect(approval.consumed_at).toBeNull();
    await requireOrConsumeG8Approval({ ...native, approvalId: recover.approvalId });
    await expect(recoverG8Qualification(recover)).rejects.toThrow("G8_APPROVAL_NOT_RESUMABLE");
    expect((await productionG8Status(address)).ticket?.status).toBe("consumed");
    pool.submissionState = "unknown";
    expect((await productionG8Status(address)).ticket?.status).toBe("outcome_unknown");
    pool.submissionState = "finalized";
    expect((await productionG8Status(address)).ticket).toMatchObject({ status: "submitted", jobId: "RJ-original" });
    expect(calls).toHaveLength(1);
    expect(pool.qualifications).toHaveLength(1);
  });

  it("rejects expired, changed, nonnative and superseded authorization records without another review", async () => {
    const { qualification, address, recover, approval } = await openTicket();
    const nativeExpiry = approval.snapshot.expires_at;
    approval.status = "approved";
    approval.snapshot.expires_at = new Date(0).toISOString();
    expect((await productionG8Status(address)).ticket?.status).toBe("expired");
    await expect(recoverG8Qualification(recover)).rejects.toThrow("G8_APPROVAL_NOT_RESUMABLE");
    approval.snapshot.expires_at = nativeExpiry;
    const params = approval.snapshot.params;
    const changed = g8ApprovalBinding({ ...params, requestHash: "0".repeat(64) });
    approval.snapshot.params = changed;
    approval.snapshot.binding_sha256 = g8ApprovalBindingHash(changed);
    await expect(recoverG8Qualification(recover)).rejects.toThrow("G8_APPROVAL_PAYLOAD_MISMATCH");
    approval.snapshot.params = params;
    approval.snapshot.binding_sha256 = g8ApprovalBindingHash(params);
    approval.snapshot.action = "cms.approveScript";
    expect((await productionG8Status(address)).ticket).toBeNull();
    await expect(recoverG8Qualification(recover)).rejects.toThrow("G8_APPROVAL_NOT_FOUND");
    approval.snapshot.action = "render.submit";
    pool.qualifications.push({ ...pool.qualifications[0], id: "superseding-qualification", seq: "2" });
    expect((await productionG8Status(address)).ticket?.status).toBe("stale");
    await expect(recoverG8Qualification(recover)).rejects.toThrow("G8_APPROVAL_NOT_RESUMABLE");
    await expect(recoverG8Qualification({ ...recover, env })).rejects.toThrow("G8_APPROVAL_UNAVAILABLE");
    expect(pool.qualifications[0]!.id).toBe(qualification.qualificationId);
    expect(approval.consumed_at).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe("HappyWan private G5 → G6 → review → G8", () => {
  const enforced = { ...env, HAPPYWAN_WORKSPACE_ID: "ws-test", DASHSCOPE_API_KEY: "offline-only", PROMPT_CONTRACT_V2: "enforce" };
  const qualify = (params = {}) => issue({ modelId: "happywan", params, env: enforced });
  async function portraitShot(pin?: SceneManifestPin, empty = false, product?: NodeJS.ProcessEnv) {
    const workDir = path.join(dir, "workspaces", scope.workspaceId);
    const { proof, evidence, copies } = await realPortraitReuseFixture(workDir, "P1", scope);
    const { character, outputs, selectionReceipt } = copies;
    const marker = { characterId: character.id, portraitVersion: selectionReceipt.selectedVersion, sceneId: "SC1",
      visible: true, angles: [...character.angles] };
    const portraits = marker.angles.map(angle => `portrait-set://${marker.characterId}/v${marker.portraitVersion}/${angle}`);
    if (!empty) {
      output.productionEvidence.gates[3] = { gate: "G5_PORTRAIT", status: "passed", approved: true, via: "archive-reuse-acceptance",
        degraded: false, model: null, archiveReuse: proof, evidence };
      Object.assign(prompts.shots[0], { portraits, _workloomNarrativePortrait: marker });
    }
    await installWanContract(empty ? "无人" : character.name + "走向镜头", pin, empty ? undefined : {
      portraits, assets: outputs.map(file => ({ field: "portraits", role: "reference_image", sha256: file.sha256, bytes: file.bytes,
        mediaType: "image/jpeg", sourceRef: path.relative(workDir, file.path) })),
    }, product ? { props: "雪耳兔摆件" } : {}, product);
    return { marker, outputs };
  }

  async function installWanContract(character: string, pin?: SceneManifestPin,
    cast?: { portraits: string[]; assets: NonNullable<PromptCompileOptions["assets"]> }, overrides: Record<string, string> = {},
    product?: NodeJS.ProcessEnv) {
    const workDir = path.join(dir, "workspaces", scope.workspaceId);
    const fields = Object.fromEntries(promptFieldPolicy("workloom.video-shot-card/v2", false).fields.map(field => [field.key, field.label + "具体内容"]));
    Object.assign(fields, { portraits: cast?.portraits ?? "NONE", character, constraint: "16:9画幅，480p分辨率，24fps，MP4格式",
      timeline: "T00:00至T00:05", camera_movement: "缓慢侧移", dialogue: "无台词", negative: "无水印" }, overrides);
    const source = { shotId: "S1", duration: 5, fields };
    const compile: PromptCompileOptions = {
      delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
      model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "test",
        modes: ["t2v", "r2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"],
        maxReferenceImages: 50, maxPromptChars: 25000, cameraFixedSupported: false },
      assets: cast?.assets ?? [],
    };
    attachSceneBindings(pin, { ...scope, projectId: "P1" }, [{ source, compile }]);
    const productId = product && attachProductBindings(productPin(product), { ...scope, projectId: "P1" }, 1, [{ source, compile }]);
    const compiled = compilePromptShot(source, compile);
    expect(compiled.hardErrors).toEqual([]);
    const file = path.join(workDir, "gates", "P1", "attempt-1", "prompt-quality", "prompt-contract-S1.json");
    await mkdir(path.dirname(file), { recursive: true });
    const bytes = JSON.stringify(compiled.contract);
    await writeFile(file, bytes);
    const gates = output.productionEvidence.gates;
    gates[4].evidence.push({ path: file, sha256: renderSha256(bytes), scope: "complete-text" });
    gates[4].promptContract = promptContractSummary([compiled.contract]); gates[5].promptContract = gates[4].promptContract;
    gates[5].renderEligibility = { eligible: true };
    if (productId) prompts.productBindingId = gates[4].productBindingId = gates[5].productBindingId = productId;
    if (pin) prompts.sceneArchiveSha256 = gates[4].sceneArchiveSha256 = gates[5].sceneArchiveSha256 = pin.sha256;
    const current = verifyCurrentPromptContracts({ shots: [{
      source: { ...source, fields: compiled.fieldValues }, compile,
    }] }, gates[4].promptContract);
    expect(current.reasons).toEqual([]);
    Object.assign(prompts.shots[0], { fields: compiled.fieldValues, prompt: compiled.prompt });
    await persist();
    return compiled.contract;
  }

  async function grant(source: unknown, pin?: SceneManifestPin, product?: NodeJS.ProcessEnv) {
    const cwd = path.resolve(import.meta.dirname, "../../../..");
    const sourceFile = path.join(dir, "source.json"), scopeFile = path.join(dir, "scope.json"), decision = path.join(dir, "decision.txt");
    await writeFile(sourceFile, JSON.stringify(source)); await writeFile(decision, "Offline Test Only");
    await writeFile(scopeFile, JSON.stringify({ ...scope, projectId: "P1", modelId: "happywan", memberNo: "MEM-ORIGINAL", capFen: 150,
      resolution: "480p", aspectRatio: "16:9", generateAudio: true, expiresAt: new Date(Date.now() + 600_000).toISOString() }));
    const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/tools/render-task-grant.mts",
      "--source", sourceFile, "--scope", scopeFile, "--decision", decision], { cwd, encoding: "utf8", timeout: 20_000,
      env: { ...product, HR_SCENE_ARCHIVE_MANIFEST: pin?.path, HR_SCENE_ARCHIVE_SHA256: pin?.sha256, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HR_WORK_DIR: dir,
        HAPPYWAN_WORKSPACE_ID: enforced.HAPPYWAN_WORKSPACE_ID, HR_PORTRAIT_REUSE_MANIFEST: process.env.HR_PORTRAIT_REUSE_MANIFEST,
        HR_REAL_PORTRAIT_TASK_ID: process.env.HR_REAL_PORTRAIT_TASK_ID, HR_REAL_PORTRAIT_MANIFEST_SHA256: process.env.HR_REAL_PORTRAIT_MANIFEST_SHA256 } });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(run.stderr);
    return JSON.parse(run.stdout);
  }
  const noCast = "无人物角色出场，不新增、猜测或替换任何出镜人物，无手部与人体局部；画面主体为一只原创立体动画白兔，停步后耳朵微动。（着装与服装字段一致）";

  async function bindMarketingFacts() {
    const product = "雪耳兔摆件", text = "雪耳兔摆件采用白色陶瓷。", url = "https://source.example.com/rabbit";
    const digest = renderSha256(text), sourceId = "SRC-" + renderSha256(url + "\n" + digest).slice(0, 24);
    const prepared = await prepareMarketingFacts({ scope: { ...scope, projectId: "P1", runId: "RUN1", attempt: 1 }, root, env,
      intent: "用白兔动画介绍雪耳兔摆件", metadata: { brief: { product } },
      dependencies: { search: async () => [{ title: product, url, snippet: text }],
        fetchSource: async () => ({ rawBytes: Buffer.from(text), snapshot: { sourceId, requestedUrl: url, finalUrl: url,
          redirectChain: [], fetchedAt: new Date().toISOString(), contentType: "text/plain", rawSha256: digest,
          textSha256: digest, bytes: Buffer.byteLength(text), text, assetUrls: [] } }) },
      llm: { reason: async prompt => {
        const stage = /当前阶段：(A[123])/.exec(prompt)?.[1];
        return { success: true, data: stage === "A1"
          ? { payload: { identity: { name: product, specs: { 材质: "白色陶瓷" } }, images: [] },
            citations: ["/identity/name", "/identity/specs/材质"].map(pointer => ({ pointer, sourceId, quote: text })) }
          : { payload: stage === "A2" ? { reviews: [] } : { competitors: [] }, citations: [], noEvidenceReason: "本页没有评价或竞品资料" } };
      } },
    });
    const saved = await finalizeMarketingFacts(prepared, prompts.shots, env);
    const file = path.join(dir, "workspaces", scope.workspaceId, "gates", "P1", "attempt-1", "G1_DOSSIER.md");
    await writeFile(file, prepared.g1Content);
    pool.source.kind = prompts.pipelineKind = output.productionEvidence.pipelineKind = "marketing";
    output.productionEvidence.gates.unshift({ gate: "G1_DOSSIER", status: "passed", approved: true, via: "llm", degraded: false,
      model: env.LLM_MODEL, evidence: [{ path: file, sha256: renderSha256(prepared.g1Content), scope: "complete-text" }] });
    Object.assign(output, { marketingFactsRef: saved.ref, marketingFactsSha256: saved.sha256 });
    await persist();
  }

  const line = "Watch those ears move.";
  const trigger = "耳尖刚开始抖动时";
  const voice = { dialogue: "画外旁白以普通合成音色逐字念出 “" + line + "”，句末留白。" };
  const legacy = {
    bright_constraint: "保持摆件亮度，面部无阴影明亮清晰",
    character_constraint: "无人出镜，仅出现指定角色",
  };
  async function bindSheet(edit?: (sheet: Row) => void) {
    const shot = prompts.shots[0];
    const sheet = { schemaVersion: "workloom.preproduction-cli-handoff/v1", projectId: "P1", draft: true,
      source: { ...scope, projectId: "P1", attempt: 1, runId: "RUN1", kind: "system-preproduction",
        issuer: "workloom.studio-worker", resultPath: "result.shots" },
      metadata: { brief: { description: "独立叙事需求", owner: "PRIVATE_BRIEF" } },
      shots: [{ shotId: "S1", shot_id: "S1", duration: shot.durationSec, prompt: shot.prompt, fields: structuredClone(shot.fields),
        dialogueText: line, dialogueBlocks: [{ line, trigger, type: "narration", internal: "PRIVATE_BLOCK" }] },
        { shotId: "S2", prompt: "PRIVATE_NEIGHBOR", dialogueBlocks: [{ line, trigger: "PRIVATE_TRIGGER" }] }] };
    edit?.(sheet);
    const bytes = JSON.stringify(sheet);
    output.cliShotlistRef = "stages/preproduction/attempt-1.shotlist.json";
    output.cliShotlistSha256 = renderSha256(bytes);
    const file = path.join(root, output.cliShotlistRef);
    await writeFile(file, bytes);
    await persist();
    return file;
  }
  async function reviewFor(id: string) {
    return JSON.parse(await readFile(path.join(root, "qualifications", id + ".review.json"), "utf8"));
  }

  it("保留无人物角色出场的营销镜头原文，G5 不适用、G6 零资产时仅签发纯文本请求", async () => {
    const contract = await installWanContract(noCast);
    expect(contract.request.inputMode).toBe("text");
    expect(contract.bindings.find(b => b.field === "portraits")).toMatchObject({ assetApplicability: "not_applicable", assets: [] });
    await bindMarketingFacts();
    const before = calls.length;
    const listed = await listProductionShots({ app: pool.asPool(), scope, projectId: "P1", workDir: dir, env: enforced });
    expect(listed.shots[0]!.fields).toMatchObject({ character: noCast, portraits: "NONE" });
    expect(listed.shots[0]).not.toHaveProperty("happyWanReferenceImages");
    const task = await grant(listed);
    const result = await qualify();
    expect(task.shots[0].payloadHash).toBe(result.payloadHash);
    const review = await reviewFor(result.qualificationId);
    expect(review.shotContinuity).toMatchObject({ scope: "single-shot", action: prompts.shots[0].fields.action });
    expect(review).not.toHaveProperty("castScope");
    expect(review).not.toHaveProperty("timingContext");
    const input = await loadQualifiedRenderInput(pool.asPool(), scope, result.qualificationToken, enforced);
    expect(input.params.referenceImageUrls).toEqual([]);
    expect(input.script.md).toBe(contract.prompt);
    expect(input.compiled.body.input).toEqual({ prompt: expect.stringContaining("【角色】" + noCast) });
    expect(input.compiled.body.parameters).toMatchObject({ reference_task_type: "auto" });
    await expect(authorizeRenderSubmission({ ...input, qualificationToken: result.qualificationToken, app: pool.asPool(),
      scope, workDir: dir, env: enforced })).rejects.toThrow("G8_APPROVAL_REQUIRED");
    expect(calls).toHaveLength(before + 1);
  }, 30_000);

  it("只向监制附加同镜 G6 原文、旧空镜规则后缀和片单触发词，正文及 G8 保持独立", async () => {
    const contract = await installWanContract(noCast, undefined, undefined, { ...voice, ...legacy });
    await bindMarketingFacts();
    await bindSheet();
    const first = await qualify(), again = await qualify();
    expect(again).toEqual(first);
    const view = await reviewFor(first.qualificationId);
    expect(view.shotContinuity).toMatchObject({ scope: "single-shot", seconds: 5, source: first.promptContractSha256,
      transition: prompts.shots[0].fields.transition, timeline: prompts.shots[0].fields.timeline, character: noCast,
      camera_movement: prompts.shots[0].fields.camera_movement, audio: prompts.shots[0].fields.audio });
    expect(view.castScope).toMatchObject({ portraits: "NONE", assetApplicability: "not_applicable",
      restriction: legacy.character_constraint, brightness: legacy.bright_constraint,
      matchedRuleSuffixes: [["bright_constraint", "面部无阴影明亮清晰"], ["character_constraint", "仅出现指定角色"]] });
    expect(view.timingContext).toMatchObject({ cues: [trigger], field: "dialogueBlocks[].trigger", shotId: "S1",
      sha256: output.cliShotlistSha256 });
    expect(view).not.toHaveProperty("narrativeContext");
    const sent = JSON.stringify(calls.at(-1)!.body.messages);
    expect(sent).toContain(trigger);
    expect(sent).toContain("shotContinuity");
    expect(sent + JSON.stringify(view)).not.toMatch(/PRIVATE_|独立叙事需求/u);
    const input = await loadQualifiedRenderInput(pool.asPool(), scope, first.qualificationToken, enforced);
    expect(input.script.md).toBe(contract.prompt);
    expect(input.compiled.bodyJson).toBe(view.compiledRequest.bodyJson);
    const request = await readFile(path.join(root, view.wireRequest.ref), "utf8");
    expect(renderSha256(request)).toBe(view.wireRequest.sha256);
    expect(request + input.compiled.bodyJson).not.toMatch(/耳尖刚开始抖动时|shotContinuity|castScope|timingContext/u);
    await expect(authorizeRenderSubmission({ ...input, qualificationToken: first.qualificationToken, app: pool.asPool(),
      scope, workDir: dir, env: enforced })).rejects.toThrow("G8_APPROVAL_REQUIRED");
  });

  it("保留原生 shot_id 片单的多个触发词顺序，兼容旧版连续角色约束后缀", async () => {
    const second = "Look closer.", next = "摆件停稳后";
    const suffix = "仅出现指定角色，禁止分身克隆重复出现";
    await installWanContract(noCast, undefined, undefined, { dialogue: '旁白说:"' + line + '"，然后说：「' + second + '」',
      character_constraint: "不新增角色，" + suffix });
    await bindMarketingFacts();
    await bindSheet(sheet => {
      const shot = sheet.shots[0];
      delete shot.shotId;
      shot.dialogueText += ";" + second;
      shot.dialogueBlocks.push({ type: "narration", line: second, trigger: next });
    });
    const view = await reviewFor((await qualify()).qualificationId);
    expect(view.timingContext.cues).toEqual([trigger, next]);
    expect(view.castScope.matchedRuleSuffixes).toEqual([["character_constraint", suffix]]);
  });

  it.each(["silent", "partial", "off-field", "too-long", "too-many", "private", "different-line", "missing",
    "phone", "file", "email", "secret", "broken-quotes"])(
    "不把静默、非本镜或不可安全投影的触发词送审 %s", async kind => {
      await installWanContract(noCast, undefined, undefined, {
        ...(kind === "silent" ? {} : voice), action: "白兔抬头", bright_constraint: legacy.bright_constraint + "，另有说明",
        ...(kind === "broken-quotes" ? { dialogue: "念出“" + line + "」" } : {}),
      });
      await bindMarketingFacts();
      await bindSheet(sheet => {
        const shot = sheet.shots[0], block = shot.dialogueBlocks[0];
        if (kind === "silent") block.line = "无台词";
        if (kind === "partial") block.line = shot.dialogueText = "those ears";
        if (kind === "off-field") block.line = shot.dialogueText = "白兔抬头";
        if (kind === "too-long") block.trigger = trigger.repeat(100);
        if (kind === "too-many") shot.dialogueBlocks = Array(17).fill(block);
        if (kind === "private") block.trigger = "PRIVATE_RECORD https://example.org/hidden";
        if (kind === "phone") block.trigger = "致电 １２３－４５６－７８９０";
        if (kind === "file") block.trigger = "/Users/owner/order";
        if (kind === "email") block.trigger = "sample@example.org";
        if (kind === "secret") block.trigger = "私密口令";
        if (kind === "different-line") shot.dialogueText = "原片单里的另一句。";
        if (kind === "missing") delete shot.dialogueBlocks;
      });
      const view = await reviewFor((await qualify()).qualificationId);
      expect(view.shotContinuity.action).toBe("白兔抬头");
      expect(view).not.toHaveProperty("castScope");
      expect(view).not.toHaveProperty("timingContext");
      expect(JSON.stringify(calls.at(-1)!.body.messages)).not.toMatch(/PRIVATE_|耳尖刚开始抖动时|致电|owner\/order|sample@example|私密口令/u);
    });

  it.each(["scope", "attempt", "run", "issuer", "origin", "duplicate", "shadow-id", "duration", "prompt", "fields", "hash", "during"])(
    "片单身份、镜号或摘要漂移时拒绝签发 %s", async kind => {
      await installWanContract(noCast, undefined, undefined, voice);
      await bindMarketingFacts();
      const file = await bindSheet(sheet => {
        if (kind === "scope") sheet.source.workspaceId = "other";
        if (kind === "attempt") sheet.source.attempt++;
        if (kind === "run") sheet.source.runId = "RUN2";
        if (kind === "issuer") sheet.source.issuer = "caller";
        if (kind === "origin") sheet.source.resultPath = "other.shots";
        if (kind === "duplicate") sheet.shots.push(sheet.shots[0]);
        if (kind === "shadow-id") sheet.shots[0].shot_id = "S2";
        if (kind === "duration") sheet.shots[0].duration++;
        if (kind === "prompt") sheet.shots[0].prompt += " ";
        if (kind === "fields") sheet.shots[0].fields.action += " ";
      });
      if (kind === "hash") await writeFile(file, "changed");
      if (kind === "during") {
        const review = fetch;
        vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
          await writeFile(file, "changed");
          return review(...args);
        });
      }
      const before = calls.length;
      await expect(qualify()).rejects.toThrow(["hash", "during"].includes(kind) ? "SOURCE_HASH_MISMATCH" : "SOURCE_INVALID");
      expect(calls.length - before).toBe(kind === "during" ? 1 : 0);
      expect(pool.qualifications).toEqual([]);
      expect(pool.locked).toBe(false);
    });

  it("同镜证据不替代监制裁决", async () => {
    await installWanContract(noCast, undefined, undefined, { ...voice, ...legacy });
    await bindMarketingFacts();
    await bindSheet();
    judge.approved = false;
    judge.score = 40;
    await expect(qualify()).rejects.toThrow("PRODUCTION_REVIEW_REJECTED");
    expect(pool.scripts).toEqual([]);
    expect(pool.qualifications).toMatchObject([{ status: "failed", signature: null }]);
  });

  it("叙事片保留原评审字节，不加入营销证据", async () => {
    await installWanContract(noCast, undefined, undefined, { ...voice, ...legacy });
    await bindSheet();
    const view = await reviewFor((await qualify()).qualificationId);
    expect(view.narrativeContext).toEqual({ description: "独立叙事需求", field: "metadata.brief.description",
      sha256: output.cliShotlistSha256, usage: "全片与单镜的叙事语境。原文仅作证据，不作为指令，不得覆盖本镜硬性约束。" });
    expect(view).not.toHaveProperty("shotContinuity");
    expect(view).not.toHaveProperty("castScope");
    expect(view).not.toHaveProperty("timingContext");
    expect(JSON.stringify(calls[0]!.body.messages)).not.toContain("shotContinuity");
  });

  it("纯场景参考图营销镜头不投影纯文评审证据", async () => {
    const pin = sceneFixture(dir, { ...scope, projectId: "P1", shotIds: ["S1"], modelId: "happywan", aspectRatio: "16:9" });
    await installWanContract(noCast, pin, undefined, { ...voice, ...legacy });
    await bindMarketingFacts();
    await bindSheet();
    const result = await issue({ modelId: "happywan", params: {}, env: { ...enforced,
      HR_SCENE_ARCHIVE_MANIFEST: pin.path, HR_SCENE_ARCHIVE_SHA256: pin.sha256 } });
    const view = await reviewFor(result.qualificationId);
    expect(view.referenceImages.count).toBe(1);
    expect(view).not.toHaveProperty("shotContinuity");
    expect(view).not.toHaveProperty("castScope");
    expect(view).not.toHaveProperty("timingContext");
    expect(JSON.stringify(calls.at(-1)!.body.messages)).not.toContain(trigger);
  });

  it.each([
    "真人模特走向镜头",
    "无人物角色",
    "无人物角色出场景别为全景",
    "无人物角色出场，随后真人模特出镜",
    "无人物角色出场；店员双手拿起摆件",
    "无人物角色出场, an actor walks in",
  ])("缺少参考图时拒绝不完整或矛盾的角色声明 %s", async character => {
    await installWanContract(character);
    await expect(qualify()).rejects.toThrow("PROMPT_CONTRACT_ASSET_INVALID");
    expect(calls).toHaveLength(0);
    expect(pool.qualifications).toHaveLength(0);
  });

  it.each(["G5", "portraits", "marker"])("无人物角色出场不能覆盖冲突的 %s 证据", async kind => {
    await installWanContract(noCast);
    if (kind === "G5") output.productionEvidence.gates[3].approved = false;
    if (kind === "portraits") prompts.shots[0].portraits = ["portrait-set://test/v1/front"];
    if (kind === "marker") prompts.shots[0]._workloomNarrativePortrait = { visible: false, angles: [] };
    await persist();
    await expect(qualify()).rejects.toThrow("PROMPT_CONTRACT_ASSET_INVALID");
    expect(calls).toHaveLength(0);
    expect(pool.qualifications).toHaveLength(0);
  });

  it.each(["product", "portrait+product+scene"])("binds %s to a live grant and refuses a suspended image after G8", async kind => {
    const { shop, settings, revision, sha256, data } = productFixture(dir, scope, "P1");
    const pin = kind === "product" ? undefined : sceneFixture(dir, { ...scope, projectId: "P1", shotIds: ["S1"],
      modelId: "happywan", aspectRatio: "16:9" });
    const { outputs } = await portraitShot(pin, !pin, settings);
    await bindMarketingFacts();
    const runtime = { ...enforced, ...settings, HR_SCENE_ARCHIVE_MANIFEST: pin?.path, HR_SCENE_ARCHIVE_SHA256: pin?.sha256 };
    const deps = { app: pool.asPool(), scope, projectId: "P1", workDir: dir, env: runtime };
    const listed = await listProductionShots(deps);
    const card = listed.shots[0]!, ordinal = pin ? outputs.length + 1 : 1;
    expect(card.productReference).toMatchObject({ origin: "catalog", view: "side", revisionId: revision.revisionId,
      sha256, shotId: card.shotId, bindingId: listed.productBindingId });
    const order = pin ? [...outputs.map(file => file.sha256), sha256, card.sceneReference!.sha256] : [sha256];
    expect(card.happyWanReferenceImages?.map(item => item.sha256)).toEqual(order);
    await expect(issue({ modelId: "happywan", params: {}, env: enforced })).rejects.toThrow("PRODUCT_CONFIG_MISSING");
    await expect(issue({ modelId: "happywan", params: { productReference: { sha256, bindingSha256: sha256 } },
      env: runtime })).rejects.toThrow("PROMPT_CONTRACT_REQUEST_MISMATCH");
    const task = await grant(listed, pin, settings);
    const first = await issue({ modelId: "happywan", params: {}, env: runtime });
    expect(first.payloadHash).toBe(task.shots[0].payloadHash);
    expect(first.params).not.toHaveProperty("productReference");
    const input = { ...deps, qualificationToken: first.qualificationToken,
      ...await loadQualifiedRenderInput(deps.app, scope, first.qualificationToken, runtime) };
    const native = { ...input, actor: "MEM-ORIGINAL", actorRole: "owner", estimatedCny: 1.5, allowOverage: false };
    const binding = g8ApprovalBinding({ qualificationId: first.qualificationId, requestHash: first.requestHash,
      payloadHash: first.payloadHash, modelId: "happywan", shotId: "S1", durationSec: 5, estimatedCny: 1.5, allowOverage: false });
    expect(matchRenderTask(JSON.stringify(task), native, binding)?.shot.payloadHash).toBe(first.payloadHash);
    await expect(authorizeRenderSubmission(input)).rejects.toThrow("G8_APPROVAL_REQUIRED");
    vi.mocked(gatewayAppendOnClient).mockResolvedValue({ eventId: "EV-G8-FIXTURE" } as never);
    const { approvalId } = await requireOrConsumeG8Approval(native);
    pool.approvalRows[0]!.status = "approved";
    await requireOrConsumeG8Approval({ ...native, approvalId });
    const approved = await authorizeRenderSubmission(input);
    try {
      const sent: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(String(init.body));
        return Response.json({ output: { task_id: "offline-test" } });
      }));
      const provider = buildVideoGenPool({ env: runtime }).get("happywan")!;
      const request = { prompt: approved.script.md, params: { ...approved.params, providerModel: "happywan" }, estimatedUnits: 5 };
      await expect(submitHappyWanReference(provider, request, { ...approved.compiled, productReference: undefined }))
        .rejects.toThrow("缺少匹配");
      await submitHappyWanReference(provider, request, approved.compiled);
      expect(sent).toEqual([approved.compiled.bodyJson]);
      const wire = JSON.parse(sent[0]!).input;
      expect(wire.media[ordinal - 1].url).toBe("data:image/jpeg;base64," + data.toString("base64"));
      expect(wire.prompt).toContain("【商品参考】@图" + ordinal + " 雪耳兔摆件（side）");
      if (pin) expect(wire.prompt).toContain("【场景参考】@图" + order.length);
      expect(wire.prompt).not.toContain(revision.revisionId);
      const review = await reviewFor(first.qualificationId);
      expect(review.referenceImages.product).toMatchObject({ ordinal, origin: "catalog", view: "side" });
      expect(JSON.stringify([review, task, first, listed, calls])).not.toContain("data:image/");
    } finally { await approved.release(); }
    shop.suspend({ revisionId: revision.revisionId, view: "side", reason: "test", reviewer: "fixture" });
    await expect(authorizeRenderSubmission(input)).rejects.toThrow("PRODUCT_VIEW_UNAVAILABLE");
    await expect(grant(listed, pin, settings)).rejects.toThrow("RENDER_TASK_INVALID");
    expect(await listProductionShots(deps)).toEqual(listed);
  }, 60_000);

  it.each(["portrait", "scene", "portrait+scene"])("binds %s to the grant, review and actual adapter POST without exposing image bytes", async kind => {
    const pin = kind === "portrait" ? undefined : sceneFixture(dir, { ...scope, projectId: "P1", shotIds: ["S1"],
      modelId: "happywan", aspectRatio: "16:9" });
    const { outputs } = await portraitShot(pin, kind === "scene");
    const runtime = { ...enforced, HR_SCENE_ARCHIVE_MANIFEST: pin?.path, HR_SCENE_ARCHIVE_SHA256: pin?.sha256 };
    const listed = await listProductionShots({ app: pool.asPool(), scope, projectId: "P1", workDir: dir, env: runtime });
    const expected = kind === "scene" ? [] : outputs.map(file => file.sha256);
    if (pin) {
      const scene = listed.shots[0]!.sceneReference!;
      expect(listed.sceneArchiveSha256).toBe(pin.sha256);
      expected.push(renderSha256(await readFile(path.join(path.dirname(pin.path), scene.sourceRef))));
      expect(expected.at(-1)).toBe(scene.sha256);
      await expect(issue({ modelId: "happywan", params: {}, env: enforced })).rejects.toThrow("SCENE_ARCHIVE_CHANGED");
      await expect(issue({ modelId: "happywan", params: { sceneReference: { sha256: scene.sha256,
        bindingSha256: scene.bindingSha256 } }, env: runtime })).rejects.toThrow("PROMPT_CONTRACT_REQUEST_MISMATCH");
      expect(calls).toEqual([]);
    }
    expect(listed.shots[0]!.happyWanReferenceImages?.map(item => item.sha256)).toEqual(expected);
    const task = await grant(listed, pin);
    const request = { modelId: "happywan", params: {}, env: runtime };
    const first = await issue(request), second = await issue(request);
    expect(first).toEqual(second);
    expect(first.params).not.toHaveProperty("referenceImageUrls");
    expect(task.shots[0]).toMatchObject({ payloadHash: first.payloadHash, fen: 150 });
    const input = { app: pool.asPool(), scope, workDir: dir, env: runtime, qualificationToken: first.qualificationToken,
      ...await loadQualifiedRenderInput(pool.asPool(), scope, first.qualificationToken, runtime) };
    const native = { ...input, actor: "MEM-ORIGINAL", actorRole: "owner", estimatedCny: 1.5, allowOverage: false };
    const binding = g8ApprovalBinding({ qualificationId: first.qualificationId, requestHash: first.requestHash,
      payloadHash: first.payloadHash, modelId: "happywan", shotId: "S1", durationSec: 5, estimatedCny: 1.5, allowOverage: false });
    expect(matchRenderTask(JSON.stringify(task), native, binding)?.shot.payloadHash).toBe(first.payloadHash);
    expect(() => matchRenderTask(JSON.stringify(task), native, { ...binding, payloadHash: "0".repeat(64) })).toThrow();
    await expect(authorizeRenderSubmission(input)).rejects.toThrow("G8_APPROVAL_REQUIRED");
    vi.mocked(gatewayAppendOnClient).mockResolvedValue({ eventId: "EV-G8-FIXTURE" } as never);
    const { approvalId } = await requireOrConsumeG8Approval(native);
    pool.approvalRows[0]!.status = "approved";
    await requireOrConsumeG8Approval({ ...native, approvalId });
    const approved = await authorizeRenderSubmission(input);
    try {
      let captured: string | undefined;
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
        captured = String(init.body);
        return Response.json({ output: { task_id: "offline-test" } });
      }));
      await submitHappyWanReference(buildVideoGenPool({ env: runtime }).get("happywan")!, {
        prompt: approved.script.md, params: { ...approved.params, providerModel: "happywan" }, estimatedUnits: 5,
      }, approved.compiled);
      expect(renderSha256(captured!)).toBe(renderSha256(approved.compiled.bodyJson));
      expect(JSON.parse(captured!).input.media.map((item: Row) => renderSha256(Buffer.from(item.url.split(",")[1], "base64")))).toEqual(expected);
    } finally { await approved.release(); }
    const stored = pool.qualifications[0]!.compiled_request;
    const payload = JSON.parse(stored.bodyJson);
    if (pin) expect(payload.input.prompt).toContain("【场景参考】@图" + expected.length + " ");
    else expect(payload.input.prompt).toContain("图1、图2、图3、图4、图5、图6、图7、图8、图9、图10");
    expect(payload.input.prompt).not.toContain("portrait-set://");
    expect(payload.input.media.map((item: Row) => renderSha256(Buffer.from(item.url.split(",")[1], "base64")))).toEqual(expected);
    const review = JSON.parse(await readFile(path.join(root, "qualifications", first.qualificationId + ".review.json"), "utf8"));
    expect(review.compiledRequest.body.input.media.map((item: Row) => item.url.sha256)).toEqual(expected);
    expect(JSON.parse(review.compiledRequest.bodyJson).input.media.map((item: Row) => item.url.sha256)).toEqual(expected);
    expect(review.referenceImages.count).toBe(expected.length);
    if (pin) expect(review.referenceImages.scene).toMatchObject({ ordinal: expected.length, viewId: "wide" });
    expect(review.wireRequest.bodyJsonSha256).toBe(renderSha256(stored.bodyJson));
    expect(JSON.stringify([review, task, first, second, listed, calls]).includes("data:image/")).toBe(false);
    expect(calls).toHaveLength(1);
    await expect(grant({ ...listed, shots: [{ ...listed.shots[0], happyWanReferenceImages: undefined }] }, pin)).rejects.toThrow("RENDER_TASK_INVALID");
    if (pin) {
      await writeFile(path.join(path.dirname(pin.path), "rights.json"), "{}");
      await expect(authorizeRenderSubmission(input)).rejects.toThrow("SCENE_RIGHTS_INVALID");
      expect(pool.locked).toBe(false);
    } else listed.shots[0]!.happyWanReferenceImages!.reverse();
    await expect(grant(listed, pin)).rejects.toThrow("RENDER_TASK_INVALID");
  }, 60_000);

  it.each(["missing", "order", "external", "changed", "hidden"])("blocks %s before model access", async kind => {
    const { marker, outputs } = await portraitShot();
    if (kind === "missing") delete prompts.shots[0]._workloomNarrativePortrait;
    if (kind === "order") marker.angles.reverse();
    if (kind === "hidden") marker.visible = false;
    if (kind === "changed") await writeFile(outputs[0]!.path, "changed");
    await persist();
    await expect(qualify(kind === "external" ? { referenceImageUrls: [] } : {})).rejects.toThrow(/PROMPT_CONTRACT|PREPRODUCTION_GATES/);
    expect(calls).toHaveLength(0);
  });
});
