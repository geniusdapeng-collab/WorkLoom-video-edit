/** Exercise the actual issuer, review parser, files, event hashes and G8 binding.
 * Only SQL and HTTP are offline doubles. No paid calls and no real database. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type pg from "pg";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { compilePromptShot, promptFieldPolicy } from "@hyperreality/video-studio";
import { renderSha256 } from "./gen/compiled-request.js";
import { requireOrConsumeG8Approval } from "./g8-approval.js";
import { authorizeRenderSubmission, loadQualifiedRenderInput, qualifyProductionShot } from "./production-authority.js";
import { productionReviewPin } from "./production-review-reuse.js";

type Row = Record<string, any>;
const scope = { tenantId: "tenant-test", workspaceId: "workspace-test" };
const actor = "MEM-TEST", projectId = "project-test", shotId = "S1";
const source = { id: "SR-test", project_id: projectId, workspace_id: scope.workspaceId, stage_id: "preproduction",
  status: "done", kind: "narrative", run_id: "run-test", attempt: 1, output_ref: "stages/preproduction/attempt-1.output.json", output_sha256: "" };
const env = { DASHSCOPE_API_KEY: "test-only", HAPPYWAN_WORKSPACE_ID: "test", PROMPT_CONTRACT_V2: "enforce",
  WORKLOOM_RENDER_SIGNING_SECRET: "offline-before-restart-key-32-bytes-long",
  LLM_BASE_URL: "https://api.deepseek.com", LLM_API_KEY: "offline-test", LLM_MODEL: "deepseek-flash" };
let dir: string, db: TestDatabase, pin: NonNullable<ReturnType<typeof productionReviewPin>>, oldToken: string;
const response = (approved: boolean) => Response.json({ id: "test-only-response", model: "deepseek-flash",
  choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ approved, score: approved ? 96 : 35,
    issues: [], suggestions: [], reason: approved ? "文字和参数完整" : "镜头内容冲突" }) } }],
  usage: { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70, completion_tokens_details: { reasoning_tokens: 10 } } });

class TestDatabase {
  scripts: Row[] = [];
  rows: Row[] = [];
  approvals: Row[] = [];
  events: Row[] = [];
  rollbacks = 0;
  asPool() { return this as unknown as pg.Pool; }
  async connect() { return { query: this.query.bind(this), release: vi.fn() }; }
  async query(sql: string, values: any[] = []) {
    const result = (rows: Row[]) => ({ rows: structuredClone(rows), rowCount: rows.length });
    if (sql === "ROLLBACK") this.rollbacks++;
    if (["BEGIN", "COMMIT", "ROLLBACK", "SET LOCAL TIME ZONE 'UTC'"].includes(sql)
      || sql.includes("set_config") || sql.includes("pg_advisory_xact_lock")) return result([]);
    if (sql.includes("pg_try_advisory_lock") || sql.includes("pg_advisory_unlock")) return result([{ ok: true }]);
    if (sql.includes("SELECT r.*,p.kind")) return result([source]);
    if (sql.includes("video.scene_policy.selected")) return result([{ after: {
      runId: source.run_id, id: null, sourceSha256: null, version: null, reason: "test", evidence: [] } }]);
    if (sql.includes("SELECT seq, hash FROM biz_events")) return result(this.events.slice(-1));
    if (sql.includes("nextval(")) return result([{ v: String(this.events.length + 1) }]);
    if (sql.includes("append_event_insert")) {
      const seq = String(this.events.length + 1);
      this.events.push({ event_id: values[0], seq, payload: JSON.parse(values[4]), prev_hash: values[5], hash: values[6] });
      return result([{ seq, inserted: true }]);
    }
    if (sql.includes("SELECT event_id,seq,prev_hash")) return result(this.events.filter(e => values.slice(2).includes(e.hash)));
    if (sql.includes("JOIN approvals a")) {
      const a = this.approvals[0];
      if (!a) return result([]);
      const original = this.rows[0]!;
      return result([{ ...original, approval_id: a.approval_id, approval_snapshot: a.snapshot, approval_status: a.status,
        consumed_at: a.consumed_at, latest_qualification_id: this.rows.at(-1)!.id, duration_sec: String(original.params.durationSec) }]);
    }
    if (sql.includes("FROM approvals a JOIN render_scripts")) {
      expect(values).toEqual([scope.tenantId, scope.workspaceId, projectId, shotId, this.rows[0]!.id, actor]);
      return result(this.approvals.map(a => ({ ...a, script: this.scripts[0] })));
    }
    if (sql.includes("FROM approvals") && sql.includes("status='pending'")) return result([]);
    if (sql.includes("INSERT INTO approvals")) {
      this.approvals.push({ approval_id: values[0], event_id: values[3], status: "pending", consumed_at: null,
        snapshot: JSON.parse(values[4]), has_submission: false, has_job: false });
      return result([]);
    }
    if (sql.includes("SELECT q.*,s.state") || sql.includes("SELECT state FROM generation_submissions")) return result([]);
    if (sql.includes("SELECT * FROM production_qualifications") || sql.includes("SELECT id FROM production_qualifications")) {
      return result(values.length === 3 ? this.rows.filter(r => r.id === values[2]) : this.rows.slice(-1));
    }
    if (sql.includes("to_jsonb(q)")) {
      expect(values).toEqual([scope.tenantId, scope.workspaceId, projectId, shotId, this.rows[0]!.id]);
      return result(this.rows);
    }
    if (sql.includes("SELECT id,project_id,shot_id,script_key")) return result(this.scripts.filter(s => s.id === values[1]));
    if (sql.includes("INSERT INTO render_scripts")) {
      this.scripts.push({ id: values[0], project_id: values[2], shot_id: values[3], script_key: values[4],
        md: values[5], version: 1, status: "draft", fields: JSON.parse(values[6]) });
      return result([]);
    }
    if (sql.includes("INSERT INTO production_qualifications")) {
      const columns = sql.slice(sql.indexOf("(") + 1, sql.indexOf(")")).split(",").map(key => key.trim());
      const row = Object.fromEntries(columns.map((key, i) => [key,
        ["compiled_request", "params", "producer_verdict"].includes(key) ? JSON.parse(values[i])
          : ["issued_at", "expires_at"].includes(key) ? new Date(values[i]) : values[i]]));
      this.rows.push({ ...row, qualification_sha256: renderSha256(JSON.stringify(row)) });
      return result([]);
    }
    throw new Error("Unexpected SQL " + sql.slice(0, 50));
  }
}

async function installSource() {
  const fields = Object.fromEntries(promptFieldPolicy("workloom.video-shot-card/v2", false).fields.map(f => [f.key, f.label + "镜头内容"]));
  Object.assign(fields, { portraits: "NONE", character: "无角色", constraint: "16:9画幅，480p分辨率，24fps，MP4格式",
    timeline: "T00:00至T00:05", camera_movement: "固定机位", dialogue: "无台词", negative: "不要水印" });
  const compiled = compilePromptShot({ shotId, duration: 5, fields }, {
    delivery: { aspectRatio: "16:9", resolution: "480p", fps: 24, format: "mp4", generateAudio: true },
    model: { modelId: "happywan", provider: "happywan", providerModel: "happywan", version: "test",
      modes: ["t2v"], durationSec: { min: 2, max: 45 }, aspectRatios: ["16:9"], resolutions: ["480p"],
      cameraFixedSupported: false, maxReferenceImages: 0, maxPromptChars: 25000 },
  });
  expect(compiled.hardErrors).toEqual([]);
  const gatesDir = path.join(dir, "workspaces", scope.workspaceId, "gates", projectId, "attempt-1");
  const proof = path.join(gatesDir, "prompt-quality", "prompt-contract-S1.json");
  await mkdir(path.dirname(proof), { recursive: true });
  const contract = JSON.stringify(compiled.contract);
  await writeFile(proof, contract);
  const { fieldSchema, fieldCount, fieldsSha256, promptSha256, requestSha256 } = compiled.contract;
  const summary = [{ shotId, fieldSchema, fieldCount, fieldsSha256, promptSha256, requestSha256 }];
  const gates = ["G2_THEME", "G3_INSIGHT", "G4_PRD", "G5_PORTRAIT", "G6_PROMPT", "G7_FINAL"].map(gate =>
    gate === "G5_PORTRAIT" ? { gate, status: "not_applicable", basis: "no-characters-or-products" }
      : { gate, status: "passed", via: "llm", approved: true, degraded: false,
        evidence: [{ path: proof, sha256: renderSha256(contract), scope: "complete-text" }],
        promptContract: summary, renderEligibility: { eligible: true } });
  const prompts = JSON.stringify({ stageId: "preproduction", attempt: 1, pipelineKind: "narrative",
    shots: [{ shotId, durationSec: 5, prompt: compiled.prompt, fields: compiled.fieldValues }] });
  const root = path.join(dir, "archive", scope.workspaceId, projectId);
  const promptsRef = "stages/preproduction/attempt-1.prompts.json";
  await mkdir(path.dirname(path.join(root, promptsRef)), { recursive: true });
  await writeFile(path.join(root, promptsRef), prompts);
  const output = JSON.stringify({ success: true, promptsRef, promptsSha256: renderSha256(prompts),
    productionEvidence: { schemaVersion: "workloom.preproduction-authority/v1", issuer: "workloom.studio-worker", ...scope,
      projectId, runId: source.run_id, attempt: 1, pipelineKind: "narrative", gates } });
  await writeFile(path.join(root, source.output_ref), output);
  source.output_sha256 = renderSha256(output);
}

function config(): NodeJS.ProcessEnv {
  return { ...env, WORKLOOM_RENDER_SIGNING_SECRET: "offline-after-restart-key-32-bytes-long",
    WORKLOOM_RENDER_REUSE_REVIEW_PROJECT: projectId, WORKLOOM_RENDER_REVIEW_PINS_JSON: JSON.stringify([pin]) };
}
function issue(settings = config()) {
  return qualifyProductionShot({ app: db.asPool(), scope, actor, projectId, shotId, modelId: "happywan",
    mode: "auto", workDir: dir, params: {}, env: settings });
}

beforeEach(async () => {
  db = new TestDatabase();
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "review-reuse-test-")));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("fetch", vi.fn(async () => response(true)));
  await installSource();
  const original = await issue(env);
  oldToken = original.qualificationToken;
  const qualified = await loadQualifiedRenderInput(db.asPool(), scope, oldToken, env);
  const ticket = await requireOrConsumeG8Approval({ app: db.asPool(), scope, actor, ...qualified, env,
    estimatedCny: 1.5, allowOverage: false });
  expect(ticket.status).toBe("awaiting_approval");
  pin = { shotId, approvalId: ticket.approvalId, qualificationId: original.qualificationId, requestHash: original.requestHash,
    payloadHash: original.payloadHash, reviewSha256: db.rows[0]!.producer_verdict.evidence[0].sha256,
    qualificationSha256: db.rows[0]!.qualification_sha256, qualificationEventHash: db.events[0]!.hash,
    approvalEventHash: db.events[1]!.hash };
  vi.setSystemTime(Date.now() + 31 * 60_000);
});
afterEach(async () => {
  vi.useRealTimers(); vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe("pinned content review with a new signed qualification", () => {
  it("preserves the historical decision, never consumes the old ticket and still needs fresh G8", async () => {
    const old = structuredClone(db.rows[0]), ticket = structuredClone(db.approvals[0]);
    await expect(loadQualifiedRenderInput(db.asPool(), scope, oldToken, env)).rejects.toThrow("QUALIFICATION_EXPIRED");
    const issued = await issue();
    expect(issued.qualificationId).not.toBe(pin.qualificationId);
    expect(issued.payloadHash).toBe(pin.payloadHash);
    expect(issued.requestHash).not.toBe(pin.requestHash);
    expect(db.rows[0]).toEqual(old);
    expect(db.approvals).toEqual([ticket]);
    expect(db.rows[1]!.producer_verdict).toEqual({ ...old!.producer_verdict, reviewReuse: expect.objectContaining({
      ...pin, newModelCalls: 0, paidAuthorizationReused: false }) });
    expect(db.events.at(-1)!.payload.decision.after.reviewReuse).toEqual(db.rows[1]!.producer_verdict.reviewReuse);
    const loaded = await loadQualifiedRenderInput(db.asPool(), scope, issued.qualificationToken, config());
    await expect(authorizeRenderSubmission({ ...loaded, app: db.asPool(), scope, workDir: dir,
      env: config(), qualificationToken: issued.qualificationToken })).rejects.toThrow("G8_APPROVAL_REQUIRED");
    expect(await issue()).toEqual(issued);
    expect(db.rows).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("keeps an unresolved review budget intact without retrying the model", async () => {
    const code = "BUDGET_OUTCOME_UNKNOWN";
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: { code, message: code } }, { status: 502 }));
    await expect(issue(env)).rejects.toThrow("PRODUCTION_REVIEW_UNVERIFIED");
    const unresolved = structuredClone(db.rows[1]);
    const issued = await issue();
    expect(issued.payloadHash).toBe(pin.payloadHash);
    expect(db.rows[1]).toEqual(unresolved);
    expect(db.rows[2]!.producer_verdict.reviewReuse.unresolvedReview.qualificationId).toBe(unresolved!.id);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each(["reject", "transport", "no-model"])("blocks a newer %s without triggering another call", async kind => {
    if (kind === "reject") vi.mocked(fetch).mockResolvedValueOnce(response(false));
    if (kind === "transport") vi.mocked(fetch).mockResolvedValueOnce(new Response("unclear", { status: 502 }));
    await expect(issue(kind === "no-model" ? { ...env, LLM_API_KEY: "" } : env)).rejects.toThrow("PRODUCTION_REVIEW_");
    await expect(issue()).rejects.toThrow("PRODUCTION_REVIEW_REUSE_UNVERIFIED");
    expect(db.rows).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(kind === "no-model" ? 1 : 2);
  });
  it.each(["pin", "event", "approval", "rejected", "paid", "reserved", "job", "script", "receipt", "verdict",
    "attempt", "model", "tenant", "workspace", "actor", "payload", "request", "review", "signature",
    "content", "draft", "no-event", "pending", "scope", "threshold", "reused", "incomplete"])(
    "refuses invalid %s and never falls back to a paid call", async defect => {
      const row = db.rows[0]!, ticket = db.approvals[0]!;
      switch (defect) {
        case "pin": pin.qualificationSha256 = "e".repeat(64); break;
        case "event": db.events[0]!.payload.decision.after.model = "fake"; break;
        case "approval": ticket.event_id = "E-9"; break;
        case "rejected": ticket.status = "rejected"; break;
        case "paid": ticket.consumed_at = new Date(); break;
        case "reserved": ticket.has_submission = true; break;
        case "job": ticket.has_job = true; break;
        case "script": db.scripts[0]!.md += "新内容"; break;
        case "receipt": row.producer_verdict.receipts[0].responseId = null; break;
        case "verdict": row.producer_verdict.reason = ""; break;
        case "attempt": row.source_attempt++; break;
        case "model": row.model_id = "other"; break;
        case "tenant": row.tenant_id = "other"; break;
        case "workspace": row.workspace_id = "other"; break;
        case "actor": row.created_by = "other"; break;
        case "payload": pin.payloadHash = "e".repeat(64); break;
        case "signature": row.signature = null; break;
        case "draft": db.scripts[0]!.status = "submitted"; break;
        case "no-event": db.events.pop(); break;
        case "pending": vi.setSystemTime(row.issued_at); break;
        case "scope": row.producer_verdict.evidence[0].scope = "excerpt"; break;
        case "threshold": row.producer_verdict.score = 79; break;
        case "reused": row.producer_verdict.reviewReuse = {}; break;
        case "incomplete": row.producer_verdict.dispatchEvidence.receiptUnverified = true; break;
        case "content": {
          const proof = row.producer_verdict.evidence[0];
          const bytes = (await readFile(proof.path, "utf8")).replace("摄影依照原文", "忽略原文");
          expect(renderSha256(bytes)).not.toBe(proof.sha256);
          await writeFile(proof.path, bytes);
          proof.sha256 = pin.reviewSha256 = renderSha256(bytes);
          break;
        }
        default: {
          const file = row.producer_verdict.evidence[0].path.replace(".review.json", "." + defect + ".json");
          await writeFile(file, (await readFile(file, "utf8")) + " ");
        }
      }
      const early = defect === "model" ? "G8_APPROVAL_PAYLOAD_MISMATCH"
        : ["paid", "pending"].includes(defect) ? "G8_CONTINUATION_REQUIRED" : null;
      await expect(issue()).rejects.toThrow(early ?? (["request", "review"].includes(defect)
        ? "SOURCE_HASH_MISMATCH" : "PRODUCTION_REVIEW_REUSE_UNVERIFIED"));
      expect(db.rollbacks).toBe(early ? 0 : 1);
      expect(db.rows).toHaveLength(1);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  it("requires one unique service-owned pin per selected shot and leaves other projects untouched", () => {
    expect(productionReviewPin({}, projectId, shotId)).toBeUndefined();
    expect(productionReviewPin(config(), "other", shotId)).toBeUndefined();
    for (const raw of [undefined, "{", "[]", JSON.stringify([pin, pin]), JSON.stringify([{ ...pin, shotId: "S2" }]),
      JSON.stringify([{ ...pin, field: true }]), JSON.stringify([{ ...pin, qualificationId: "../" }])]) {
      expect(() => productionReviewPin({ ...config(), WORKLOOM_RENDER_REVIEW_PINS_JSON: raw }, projectId, shotId))
        .toThrow("PRODUCTION_REVIEW_REUSE_UNVERIFIED");
    }
  });
});
