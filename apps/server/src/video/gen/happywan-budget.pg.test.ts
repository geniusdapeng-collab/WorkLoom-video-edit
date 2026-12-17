/** 真 PG、独立空库。正式 submitGenJob，替换资格签发与供应商，不发网络请求。 */
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { submitGenJob, type SubmitGenJobInput } from "./submit.js";
import { SubmissionLedger } from "./submission-ledger.js";
import { ProviderError } from "./types.js";
import { buildVideoGenPool } from "./providers.js";
import { renderSha256 } from "./compiled-request.js";

vi.mock("../production-authority.js", () => ({
  authorizeRenderSubmission: async (input: SubmitGenJobInput) => {
    const { compileRenderRequest } = await import("./compiled-request.js");
    const { getModel } = await import("./catalog.js");
    return { ...compileRenderRequest({ ...input, model: getModel(input.modelId)!, env: input.env ?? {} }),
      reconciliationOnly: false, release: async () => undefined };
  },
}));
const submit = vi.hoisted(() => vi.fn());
vi.mock("./providers.js", async importOriginal => ({ ...await importOriginal<typeof import("./providers.js")>(),
  videoGenPool: () => new Map(["happywan", "seedance"].map(id =>
  [id, { healthy: async () => true, submit }])) }));

const adminUrl = process.env.WORKLOOM_TEST_ADMIN_URL;
const migrations = resolve(import.meta.dirname, "../../../../../packages/db/migrations");
const first = { workspaceId: "WA", tenantId: "TA" };
const second = { workspaceId: "WB", tenantId: "TB" };
function inDb(connection: string, name: string) {
  const url = new URL(connection);
  url.pathname = "/" + name;
  url.searchParams.delete("database");
  return url.toString();
}

describe.runIf(process.env.RUN_DB_TESTS === "1" && !!adminUrl && !!process.env.DATABASE_APP_URL
  && !!process.env.DATABASE_GATEWAY_URL)("HappyWan 提交前项目与滚动 24 小时上限", () => {
  // 不使用共享测试库累计金额，也不重置共享角色或修改已有权限。
  const admin = new pg.Client({ connectionString: adminUrl });
  const template = "hw_template_" + randomUUID().replaceAll("-", "");
  let createdTemplate = false;
  let db = "";
  let owner: pg.Pool, app: pg.Pool, gateway: pg.Pool;
  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${template}" TEMPLATE template0`);
    createdTemplate = true;
    const seed = new pg.Client({ connectionString: inDb(adminUrl!, template) });
    await seed.connect();
    try {
      expect((await seed.query("SELECT current_database() AS db")).rows[0].db).toBe(template);
      for (const file of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
        await seed.query(readFileSync(join(migrations, file), "utf8"));
      }
      await seed.query(`INSERT INTO tenants (id,name) VALUES ('TA','A'),('TB','B');
        INSERT INTO workspaces (id,tenant_id,name,slug) VALUES ('WA','TA','A','wa'),('WB','TB','B','wb');
        INSERT INTO video_projects (id,workspace_id,title,kind,created_by)
          VALUES ('A','WA','A','narrative','test'),('B','WB','B','narrative','test'),('C','WA','C','narrative','test')`);
    } finally { await seed.end(); }
  }, 30000);
  beforeEach(async () => {
    const name = "hw_case_" + randomUUID().replaceAll("-", "");
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
    db = name;
    owner = new pg.Pool({ connectionString: inDb(adminUrl!, db) });
    app = new pg.Pool({ connectionString: inDb(process.env.DATABASE_APP_URL!, db) });
    gateway = new pg.Pool({ connectionString: inDb(process.env.DATABASE_GATEWAY_URL!, db) });
    for (const pool of [owner, app, gateway]) expect((await pool.query("SELECT current_database() AS db")).rows[0].db).toBe(db);
    submit.mockReset().mockImplementation(async () => ({ taskId: randomUUID() }));
  });
  afterEach(async () => {
    if (!db) return;
    await Promise.all([owner.end(), app.end(), gateway.end()]);
    await admin.query(`DROP DATABASE "${db}"`);
    db = "";
  });
  afterAll(async () => {
    try { if (createdTemplate) await admin.query(`DROP DATABASE "${template}"`); }
    finally { await admin.end(); }
  });

  async function request(seconds: number, project = "A", env: NodeJS.ProcessEnv = {}): Promise<SubmitGenJobInput> {
    const scope = project === "B" ? second : first;
    const id = randomUUID();
    await owner.query(`INSERT INTO render_scripts (id,workspace_id,project_id,shot_id,script_key,md,created_by)
      VALUES ($1,$2,$3,$1,$1,'测试场景','test')`, [id, scope.workspaceId, project]);
    return { app, gateway, scope, actor: "test", modelId: "happywan", mode: "manual", fenceLevel: "review", fenceImpacts: [],
      script: { id, project_id: project, shot_id: id, script_key: id, version: 1, status: "approved", md: "测试场景" },
      params: { durationSec: seconds, aspectRatio: "16:9", resolution: "480p", generateAudio: true },
      env: { HAPPYWAN_WORKSPACE_ID: "test-space", ...env } };
  }
  async function paid(project: string, amount: string, hoursAgo = 0, currency = "CNY", provider = "happywan") {
    await owner.query(`INSERT INTO budget_ledger
      (workspace_id, project_id, cost_kind, amount, currency, idempotency_key, meta, occurred_at)
      VALUES ($1,$2,'render',$3,$4,$5,jsonb_build_object('provider',$6::text),clock_timestamp()-$7::int * interval '1 hour')`,
      [project === "B" ? "WB" : "WA", project, amount, currency, "render:" + randomUUID(), provider, hoursAgo]);
  }
  async function pending(seconds: number) {
    const r = await request(seconds);
    const ledger = new SubmissionLedger(app, r.scope);
    const row = await ledger.reserve({ projectId: r.script.project_id, scriptId: r.script.id, scriptVersion: 1,
      key: r.script.id, requestHash: "a".repeat(64), script: { shot_id: r.script.shot_id, script_key: r.script.script_key, md: r.script.md } });
    return { ledger, row };
  }

  it("无日月限额时 34 秒也在派发前拒绝，原项目重连后跨镜累计，已接受重放不扣两次", async () => {
    await expect(submitGenJob(await request(34))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    expect(submit).not.toHaveBeenCalled();
    const a = await request(30, "A", { HAPPYWAN_PROJECT_CAP_CNY: "9" });
    const created = await submitGenJob(a);
    expect(await submitGenJob(a)).toMatchObject({ deduped: true, jobId: created.jobId });
    await app.end();
    app = new pg.Pool({ connectionString: inDb(process.env.DATABASE_APP_URL!, db) });
    await expect(submitGenJob(await request(2))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    await submitGenJob(await request(2, "C"));
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("已付旧账仍进入项目累计，恰好 10 元通过，多 1 分禁止，工作区日月更严仍有效", async () => {
    await paid("A", "0.10", 30);
    await paid("B", "0.11", 30);
    await submitGenJob(await request(33));
    await expect(submitGenJob(await request(33, "B"))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    for (const key of ["VIDEO_DAILY_CAP_CNY", "VIDEO_MONTHLY_CAP_CNY"]) {
      await expect(submitGenJob(await request(2, "C", { [key]: "10" }))).rejects.toThrow("RENDER_CAP_EXCEEDED");
    }
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("23 小时前的支出仍锁定，同库跨租户并发抢最后 60 分，仅放行一个且不泄露其他明细", async () => {
    await paid("A", "199.40", 23);
    const inputs = await Promise.all(Array.from({ length: 12 }, (_, i) => request(2, i % 2 ? "B" : "C")));
    const results = await Promise.allSettled(inputs.map(input => submitGenJob(input)));
    const rejected = results.filter(result => result.status === "rejected");
    expect(rejected).toHaveLength(11);
    for (const result of rejected) {
      expect(result.reason.code).toBe("HAPPYWAN_ROLLING_CAP_EXCEEDED");
      expect(result.reason.message).not.toMatch(/199\.40|\bWA\b|\bWB\b/);
    }
    expect(submit).toHaveBeenCalledTimes(1);
    expect((await app.query("SELECT * FROM generation_submissions")).rowCount).toBe(0);
  });

  it("已付超过 24 小时后释放滚动额度，其他模型和模拟不计入，旧 HappyWan 仍受项目限额约束", async () => {
    await paid("A", "200", 25);
    await paid("B", "200", 0, "CNY", "seedance");
    await owner.query(`INSERT INTO budget_ledger (workspace_id,project_id,cost_kind,amount,idempotency_key,meta)
      VALUES ('WB','B','render',200,'render:fake','{"provider":"happywan","mock":true}')`);
    await submitGenJob(await request(33, "B"));
    await expect(submitGenJob(await request(2, "A"))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    const other = await request(2);
    await submitGenJob({ ...other, modelId: "doubao-seedance-2-5" });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("同一项目多镜并发只有三次 3 元通过，镜头不同或换幂等请求也不能超限", async () => {
    const inputs = await Promise.all(Array.from({ length: 12 }, () => request(10)));
    const results = await Promise.allSettled(inputs.map(input => submitGenJob(input)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(3);
    for (const result of results) if (result.status === "rejected") expect(result.reason.code).toBe("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    expect(submit).toHaveBeenCalledTimes(3);
  });

  it.each([422, 503])("HTTP %i 仅确定拒收保存受限诊断，未知回执保留预占，原键均不重派", async status => {
    const input = await request(33, "A", { DASHSCOPE_API_KEY: "offline-fixture-only" });
    const real = buildVideoGenPool({ env: input.env }).get("happywan")!;
    submit.mockImplementationOnce(req => real.submit(req));
    const requestId = randomUUID();
    const send = vi.fn(async () => Response.json({ code: "Example", request_id: requestId,
      message: "https://asset.invalid/private?query=PERSONAL" }, { status }));
    vi.stubGlobal("fetch", send);
    try {
      await expect(submitGenJob(input)).rejects.toMatchObject(status === 422
        ? { kind: "BAD_REQUEST", status } : { code: "SUBMISSION_UNKNOWN" });
      await expect(submitGenJob(input)).rejects.toMatchObject({ code: "SUBMISSION_UNVERIFIED" });
      const rows = await owner.query("SELECT state,last_error,dispatch_count,task_id FROM generation_submissions");
      expect(rows.rows).toEqual([{ state: status === 422 ? "rejected" : "unknown", dispatch_count: 1, task_id: null,
        last_error: status === 422 ? "ProviderError:not-accepted HappyWan HTTP 422 code_sha256=" + renderSha256("Example")
          + " request_id=" + requestId : "ProviderError:unknown" }]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect((await owner.query("SELECT * FROM render_jobs")).rowCount).toBe(0);
      const next = submitGenJob(await request(2));
      if (status === 422) await expect(next).resolves.toMatchObject({ deduped: false });
      else await expect(next).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    } finally { vi.unstubAllGlobals(); }
  });

  it("未知结果仍占用，原请求不得重发，明确拒绝才释放", async () => {
    const a = await request(33);
    submit.mockRejectedValueOnce(new Error("timeout"));
    await expect(submitGenJob(a)).rejects.toThrow("SUBMISSION_UNKNOWN");
    await expect(submitGenJob(a)).rejects.toThrow("SUBMISSION_UNVERIFIED");
    await expect(submitGenJob(await request(2))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    submit.mockRejectedValueOnce(new ProviderError("BAD_REQUEST", "rejected"));
    await expect(submitGenJob(await request(33, "B"))).rejects.toThrow("rejected");
    await submitGenJob(await request(33, "B"));
    expect(submit).toHaveBeenCalledTimes(3);
  });

  it("早于滚动窗口的超时失败仍按在途计入，缺失预估值时停止提交", async () => {
    const prior = await request(2);
    await owner.query(`INSERT INTO render_jobs
      (id,workspace_id,project_id,script_id,script_version,status,provider,est_cny,created_at,updated_at)
      VALUES ('legacy','WA','A',$1,1,'failed','happywan',0.60,now()-interval '48 hours',now()-interval '30 hours')`,
      [prior.script.id]);
    await paid("A","199.40");
    await expect(submitGenJob(await request(2,"B"))).rejects.toThrow("HAPPYWAN_ROLLING_CAP_EXCEEDED");
    await owner.query("UPDATE render_jobs SET est_cny=NULL WHERE id='legacy'");
    await expect(submitGenJob(await request(2,"B"))).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    expect(submit).not.toHaveBeenCalled();
  });

  it("未结算按较大值保留，单价漂移、实付与任务不符时挂起，核实后按入账时间释放", async () => {
    const prior = await submitGenJob(await request(5));
    await owner.query("UPDATE render_jobs SET status='done',actual_seconds=6,actual_cny=1.80 WHERE id=$1", [prior.jobId]);
    await expect(submitGenJob(await request(28))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    await owner.query(`INSERT INTO budget_ledger(workspace_id,project_id,cost_kind,amount,idempotency_key,occurred_at)
      VALUES ('WA','A','render',1.50,$1,now()-interval '25 hours')`, ["render:" + prior.jobId]);
    await expect(submitGenJob(await request(2,"B"))).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    await owner.query("UPDATE render_jobs SET actual_cny=1.50 WHERE id=$1", [prior.jobId]);
    await expect(submitGenJob(await request(2,"B"))).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    await owner.query("UPDATE render_jobs SET actual_seconds=5 WHERE id=$1", [prior.jobId]);
    await paid("A","199.40");
    await submitGenJob(await request(2,"B"));
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("受理后记账失败保留预占，同一请求仅补账，已结算从提交到作业到台账只算一次", async () => {
    const a = await request(15);
    await owner.query("ALTER TABLE render_jobs ADD CONSTRAINT test_fault CHECK (false)");
    await expect(submitGenJob(a)).rejects.toThrow("SUBMISSION_FINALIZATION_PENDING");
    await expect(submitGenJob(await request(20))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    await owner.query("ALTER TABLE render_jobs DROP CONSTRAINT test_fault");
    const accepted = await submitGenJob(a);
    expect(accepted.deduped).toBe(true);
    await owner.query("UPDATE render_jobs SET status='done',actual_cny=4.50 WHERE id=$1", [accepted.jobId]);
    await owner.query(`INSERT INTO budget_ledger (workspace_id,project_id,cost_kind,amount,idempotency_key)
      VALUES ('WA','A','render',4.50,$1)`, ["render:" + accepted.jobId]);
    await submitGenJob(await request(18));
    await expect(submitGenJob(await request(2))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("提交前预占在进程中断后仍可见，缺少预占的旧代码不能派发，错误租户无法读取或触发", async () => {
    const { ledger, row } = await pending(33);
    const held = await ledger.claim(row, "owner", { caps: { dailyCapCny: null, monthlyCapCny: null },
      estCny: 9.90, happyWan: { seconds: 33, projectCapFen: 1000 } });
    expect(held).toMatchObject({ state: "submitting", provider: "happywan",
      receipt: { estCny: 9.90, happyWanGuard: 1, happyWanProjectCapFen: 1000 } });
    expect(await new SubmissionLedger(app, second).read(row.id)).toBeNull();
    await expect(submitGenJob(await request(2))).rejects.toThrow("HAPPYWAN_PROJECT_CAP_EXCEEDED");
    await ledger.recordDispatch(row.id, "owner", "happywan", "happywan");
    await expect(ledger.recordDispatch(row.id, "owner", "happywan", "happywan")).rejects.toThrow("HAPPYWAN");
    await expect(ledger.recordDispatch(row.id, "owner", "seedance", "other")).rejects.toThrow("HAPPYWAN");
    await expect(ledger.recordAccepted(row.id, "owner", { provider: "happywan", providerModel: "happywan",
      mock: false, jobId: row.job_id, taskId: "test", estCny: 0.6, estUsd: null, degraded: [], events: [],
      happyWanProjectCapFen: 1000 })).rejects.toThrow("HAPPYWAN");
    const legacy = await pending(2);
    await legacy.ledger.claim(legacy.row, "old");
    await expect(legacy.ledger.recordDispatch(legacy.row.id, "old", "happywan", "happywan")).rejects.toThrow("HAPPYWAN");
    expect(submit).not.toHaveBeenCalled();
  });

  it("迁移缺失或禁用时整笔回滚，应用角色无权直接执行特权函数", async () => {
    const result = await app.query("SELECT has_function_privilege('public.guard_happywan_render_budget()', 'EXECUTE') AS access");
    expect(result.rows[0].access).toBe(false);
    await owner.query("ALTER TABLE generation_submissions DISABLE TRIGGER happywan_render_budget");
    await expect(submitGenJob(await request(3))).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    expect((await owner.query("SELECT state FROM generation_submissions")).rows).toEqual([{ state: "reserved" }]);
    expect(submit).not.toHaveBeenCalled();
  });

  it("拒绝无法核价、分以下、低报和不受理的额度参数，未结账币种冲突时停止", async () => {
    for (const cap of ["", "0", "-1", "1e1", " 9", "10.01", "9.999", "NaN"]) {
      await expect(submitGenJob(await request(3, "A", { HAPPYWAN_PROJECT_CAP_CNY: cap }))).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    }
    for (const value of [null, 0, 0.3, 0.599, 0.61, Number.NaN]) {
      const { ledger, row } = await pending(2);
      await expect(ledger.claim(row, "owner", { caps: { dailyCapCny: null, monthlyCapCny: null },
        estCny: value, happyWan: { seconds: 2, projectCapFen: 1000 } })).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    }
    await paid("B", "1", 0, "USD");
    await expect(submitGenJob(await request(3))).rejects.toThrow("HAPPYWAN_BUDGET_UNVERIFIED");
    expect(submit).not.toHaveBeenCalled();
  });
});
