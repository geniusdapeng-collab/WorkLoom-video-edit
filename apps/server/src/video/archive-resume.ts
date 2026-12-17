/**
 * video/archive-resume.ts —— 恢复编排：断点推导 + 单执行者仲裁 + 复用既有补跑入口（T-2026-0926-0002）
 *
 * 设计（规格书 §6.4，含实施期修正）：
 *   ① 断点推导按**每个 stage 的最新 attempt** 判定，而不是"最早的一条 failed 行"——
 *      否则一次打回后的成功重跑仍会被判成失败断点（假断点）。
 *   ② 单执行者靠两把锁：resume 决策用 `pg_try_advisory_xact_lock`（事务级），
 *      真正的执行者租约在 `startRun` 内（会话级，见 archive-host.ts）。
 *      resume 事务内先试抢 run 锁，抢不到直接返回 busy，不重复烧额度。
 *   ③ pending approvals 按**本项目**过滤（规格书原文的 `approval_id IN (SELECT … status='pending')`
 *      是恒真子查询，会把别的项目的待审批误判成本项目断点）；这里 join biz_events 按
 *      `object.id = projectId` 或 `projectId:<gate>` 精确匹配。
 *   ④ 默认**不自动拉起**：启动扫描只把死进程留下的 `running` 台账归位为 interrupted 并留 finding，
 *      恢复动作交人工 `video.studio.resume`（规格书 §6.3 改动 C）。
 */
import path from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";
import { newId } from "@workloom/shared";
import { getAppPool, getOwnerPool } from "@workloom/db";
import { ArchiveStore, readContextBundle, type ContextBundle } from "@hyperreality/video-studio";
import { scopedRows, archiveWorkDir, projectRunLockKey, readProjectMeta, type ProjectLease } from "./archive-host.js";
import { canonicalRenderJson, renderSha256 } from "./gen/compiled-request.js";

interface Scope {
  tenantId: string;
  workspaceId: string;
}

/** 台账里"仍然是断点"的状态（done/skipped 不算） */
const OPEN_STATUSES = ["running", "failed", "interrupted"] as const;

export interface StageBreakpoint {
  stageId: string;
  attempt: number;
  status: string;
  errorClass: string | null;
  startedAt: string;
}

export interface PreproductionResumeRequest {
  intent: string;
  rawIntent: string;
  isMarketing: boolean;
  metadata: Record<string, unknown>;
}

const RESUME_INPUT_VERSION = "workloom.preproduction-resume-input/v1";

/** Freeze the worker inputs before the stage can call any external dependency. */
export function createPreproductionResumeSnapshot(input: {
  scope: Scope & { projectId: string; runId: string };
  projectCreatedAt: string | null;
  request: PreproductionResumeRequest;
}) {
  const body = { schemaVersion: RESUME_INPUT_VERSION, ...structuredClone(input) };
  return { ...body, sha256: renderSha256(canonicalRenderJson(body)) };
}

function resumeRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function verifiedResumeRequest(
  value: unknown,
  expected: { scope: Scope & { projectId: string; runId: string }; attempt: number; createdAt: string | null; isMarketing: boolean },
): PreproductionResumeRequest | null {
  const envelope = resumeRecord(value);
  if (envelope?.stageId !== "preproduction" || envelope.attempt !== expected.attempt) return null;
  const snapshot = resumeRecord(resumeRecord(envelope.input)?.resumeSnapshot);
  if (!snapshot || snapshot.schemaVersion !== RESUME_INPUT_VERSION || snapshot.projectCreatedAt !== expected.createdAt) return null;
  const { sha256, ...body } = snapshot;
  try {
    if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)
      || renderSha256(canonicalRenderJson(body)) !== sha256
      || canonicalRenderJson(snapshot.scope) !== canonicalRenderJson(expected.scope)) return null;
  } catch {
    return null;
  }
  const request = resumeRecord(snapshot.request);
  const metadata = resumeRecord(request?.metadata);
  if (!request || !metadata || typeof request.intent !== "string" || !request.intent.trim()
    || typeof request.rawIntent !== "string" || !request.rawIntent.trim()
    || request.isMarketing !== expected.isMarketing) return null;
  return { intent: request.intent, rawIntent: request.rawIntent, metadata, isMarketing: expected.isMarketing };
}

interface ArchivedInputSource extends Scope {
  projectId: string;
  projectCreatedAt: string | null;
  sourceStageRunId: string;
  attempt: number;
  runId: string;
  status: string;
  inputRef: string;
  inputSha256: string;
}

/** studio.start supplies a new request. Its project/attempt binding is server-derived, never taken from metadata. */
interface ProjectStartSource extends Scope {
  kind: "project-start";
  projectId: string;
  projectCreatedAt: string | null;
  pipelineKind: string;
  prior: { id: string; runId: string; attempt: number; status: string } | null;
}

export type PreproductionResumeSource = ArchivedInputSource | ProjectStartSource;

interface RestartOptions {
  restartPreproduction?: boolean;
  expectedRunId?: string;
  expectedAttempt?: number;
}

export type PreproductionResumeLaunch =
  | { kind: "started"; runId: string }
  | { kind: "busy" }
  | { kind: "stale" };

interface PreproductionOrigin {
  id: string | null;
  attempt: number | null;
  run_id: string | null;
  input_ref: string | null;
  output_ref: string | null;
  output_sha256: string | null;
  status: string;
  error_class: string | null;
  kind: string;
  pending_approval: string | null;
  production_started: boolean;
  unresolved: boolean;
  open_stages: StageBreakpoint[] | null;
  project_created_at: Date | string | null;
}

// A missing project differs from a project whose first production has not yet started.
// Keep approval and open-stage checks in the same scoped snapshot, including at lease hand-off.
function latestPreproductionOrigin(locked = false) {
  return `SELECT p.kind, p.created_at AS project_created_at, origin.*,
       (EXISTS (SELECT 1 FROM generation_submissions s
                WHERE s.tenant_id=w.tenant_id AND s.workspace_id=p.workspace_id AND s.project_id=p.id)
          OR EXISTS (SELECT 1 FROM render_jobs j WHERE j.workspace_id=p.workspace_id AND j.project_id=p.id)
          OR EXISTS (SELECT 1 FROM production_qualifications q
                     WHERE q.tenant_id=w.tenant_id AND q.workspace_id=p.workspace_id AND q.project_id=p.id)) AS production_started,
       EXISTS (SELECT 1 FROM production_stage_runs history
               WHERE history.workspace_id=p.workspace_id AND history.project_id=p.id AND history.pipeline_run_id IS NULL
                 AND (history.error_class='RECEIPT_UNVERIFIED' OR history.status='running'
                   OR (history.status='interrupted' AND history.output_ref IS NOT NULL))) AS unresolved,
       (SELECT a.approval_id FROM approvals a
          JOIN biz_events e ON e.event_id=a.event_id AND e.workspace_id=a.workspace_id
         WHERE a.workspace_id=$1 AND a.status='pending'
           AND (e.payload->'object'->>'id'=$2 OR starts_with(e.payload->'object'->>'id', $2 || ':')
             OR e.payload->'decision'->'after'->>'projectId'=$2)
         ORDER BY a.created_at DESC LIMIT 1) AS pending_approval,
       (SELECT json_agg(latest) FROM (
          SELECT DISTINCT ON (stage_id) stage_id AS "stageId", attempt, status, error_class AS "errorClass"
            FROM production_stage_runs
           WHERE workspace_id=$1 AND project_id=$2 AND pipeline_run_id IS NULL
           ORDER BY stage_id, attempt DESC
        ) latest WHERE status IN ('running','interrupted','failed')) AS open_stages
  FROM video_projects p JOIN workspaces w ON w.id=p.workspace_id AND w.tenant_id=current_setting('app.tenant_id')
  LEFT JOIN LATERAL (
      SELECT r.id, r.attempt, r.run_id, r.input_ref, r.output_ref, r.output_sha256, r.status, r.error_class
        FROM production_stage_runs r
       WHERE r.workspace_id=p.workspace_id AND r.project_id=p.id AND r.stage_id='preproduction' AND r.pipeline_run_id IS NULL
       ORDER BY r.attempt DESC LIMIT 1 ${locked ? "FOR SHARE OF r" : ""}
  ) origin ON true
 WHERE p.workspace_id=$1 AND p.id=$2 ${locked ? "FOR SHARE OF p" : ""}`;
}

function matchesRestart(origin: PreproductionOrigin, opts: RestartOptions): boolean {
  return opts.restartPreproduction === true && !!origin.run_id && opts.expectedRunId === origin.run_id
    && typeof origin.attempt === "number" && origin.attempt > 0 && opts.expectedAttempt === origin.attempt;
}

async function unverifiedStage(archive: ArchiveStore, stages: StageBreakpoint[]) {
  for (const stage of stages) {
    const stem = `stages/${stage.stageId}/attempt-${stage.attempt}`;
    const meta = await archive.readJson<{ errorClass?: string }>(`${stem}.meta.json`);
    if (stage.errorClass === "RECEIPT_UNVERIFIED" || meta?.errorClass === "RECEIPT_UNVERIFIED"
      || (stage.status === "interrupted" && await archive.readBytes(`${stem}.output.json`) !== null)) return stage;
  }
  return null;
}

async function restartBlocked(archive: ArchiveStore, current: PreproductionOrigin) {
  if (current.production_started) return "项目已有生成提交、渲染或资格记录，请在原任务工作单接续或对账，禁止从头重做。";
  if (current.pending_approval) return "项目有待审批门，请接续原审批。";
  if (current.status === "running" || current.open_stages?.some(stage => stage.status === "running")) {
    return "项目有运行中的阶段，请先核对原任务工作单。";
  }
  if (current.unresolved || current.error_class === "RECEIPT_UNVERIFIED" || await unverifiedStage(archive, current.open_stages ?? [])) {
    return "完成回执待核实，请先核对原任务工作单和台账。";
  }
  return null;
}

/** A continuation can have called a reviewer before a crash, with no new production_stage_runs row. */
async function restartNeedsReconciliation(scope: Scope, archive: ArchiveStore, origin: PreproductionOrigin) {
  if (!origin.id) return false;
  const root = archiveWorkDir();
  const dir = path.join("workspaces", archive.workspaceId, "gates", archive.projectId, `attempt-${origin.attempt}`);
  for (const continuation of ["g6-continuation", "g3-continuation"]) {
    try {
      await lstat(path.join(root, dir, continuation));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  // Only a scope-derived file can be inspected. Never follow a path from stored JSON.
  let reportSha256: string | undefined;
  const relative = path.join(dir, "prompt-quality", "semantic-quality-report.json");
  try {
    const file = path.join(root, relative);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 16_000_000 || stat.nlink !== 1
      || await realpath(file) !== path.join(await realpath(root), relative)) return true;
    const report = await readFile(file);
    reportSha256 = renderSha256(report);
    const shots = resumeRecord(JSON.parse(report.toString("utf8")))?.shotOutcomes;
    if (!Array.isArray(shots) || !shots.length || shots.some(shot => !resumeRecord(shot)
      || shot.status === "unknown_receipt" || shot.nextAction === "reconcile")) return true;
  } catch (error) {
    if (error instanceof SyntaxError) return true;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const ref = `stages/preproduction/attempt-${origin.attempt}.output.json`;
  const bytes = await archive.readBytes(ref);
  if (!bytes) return Boolean(origin.output_ref || origin.output_sha256 || reportSha256);
  if (origin.output_ref !== ref || renderSha256(bytes) !== origin.output_sha256) return true;
  let output: Record<string, unknown> | null;
  try { output = resumeRecord(JSON.parse(bytes.toString("utf8"))); }
  catch { return true; }
  if (!output || output.receiptUnverified === true || output.promptContinuation) return true;
  if (output.modelCallOutcomes !== undefined && (!Array.isArray(output.modelCallOutcomes)
    || output.modelCallOutcomes.some(item => resumeRecord(item)?.dispatchOutcome !== "verified-complete"))) return true;
  const proof = resumeRecord(output.productionEvidence);
  if (!proof) return Boolean(reportSha256);
  if (proof.tenantId !== scope.tenantId || proof.workspaceId !== archive.workspaceId || proof.projectId !== archive.projectId
    || proof.runId !== origin.run_id || proof.attempt !== origin.attempt || !Array.isArray(proof.gates)) return true;
  let expectedReport: unknown;
  for (const item of proof.gates) {
    const gate = resumeRecord(item);
    const checks = resumeRecord(gate?.autoApproval)?.checks;
    if (!gate || resumeRecord(gate.dispatchEvidence)?.receiptUnverified === true
      || (Array.isArray(checks) && checks.some(check => check?.status === "failed" && check.repairClass === "reconcile"))) return true;
    if (gate.gate === "G6_PROMPT") {
      const evidence = resumeRecord(resumeRecord(gate.promptQuality)?.evidence);
      expectedReport = resumeRecord(evidence?.sha256)?.semanticReport;
    }
  }
  return reportSha256 !== expectedReport;
}

function createdAtOf(origin: PreproductionOrigin) {
  return origin.project_created_at ? new Date(origin.project_created_at).toISOString() : null;
}

/** The request snapshot permits a new run only. Missing, partial and rejected outputs all stay protected.
 * In particular a G6 prompt contract may already exist even if the worker died before writing its output. */
async function checkpointRequired(scope: Scope, projectId: string, archive: ArchiveStore, origin: PreproductionOrigin) {
  const runId = origin.run_id;
  const attempt = origin.attempt;
  const reviewedGates: Array<{ gate: string; approved: boolean }> = [];
  let firstIssue: string | null = null;
  const ref = `stages/preproduction/attempt-${attempt}.output.json`;
  if (runId && origin.output_ref === ref && origin.output_sha256) {
    const bytes = await archive.readBytes(ref);
    if (bytes && renderSha256(bytes) === origin.output_sha256) {
      let output: unknown;
      try { output = JSON.parse(bytes.toString("utf8")); }
      catch { firstIssue = "预生产输出格式异常，需要核对原回执"; }
      const proof = resumeRecord(resumeRecord(output)?.productionEvidence);
      if (proof?.schemaVersion === "workloom.preproduction-authority/v1" && proof.issuer === "workloom.studio-worker"
        && proof.tenantId === scope.tenantId && proof.workspaceId === scope.workspaceId && proof.projectId === projectId
        && proof.runId === runId && proof.attempt === attempt && Array.isArray(proof.gates)) {
        for (const item of proof.gates) {
          const gate = resumeRecord(item);
          if (!gate || typeof gate.gate !== "string" || typeof gate.approved !== "boolean") continue;
          reviewedGates.push({ gate: gate.gate, approved: gate.approved });
          if (!gate.approved && !firstIssue) {
            const issue = Array.isArray(gate.issues) ? gate.issues[0] : null;
            const reason = [issue, resumeRecord(issue)?.message, gate.reason]
              .find((text): text is string => typeof text === "string" && !!text.trim());
            firstIssue = `${gate.gate} 未通过${reason ? "，" + reason.slice(0, 320) : ""}`;
          }
        }
      } else firstIssue ??= "预生产输出与当前任务的绑定待核对";
    } else firstIssue = "预生产输出缺失或摘要不符";
  }
  firstIssue ??= origin.error_class ?? (origin.status === "done" ? null : "预生产未完成");
  return {
    kind: "noaction" as const, stage: "preproduction" as const, code: "PREPRODUCTION_CHECKPOINT_REQUIRED" as const,
    runId, attempt, reviewedGates, firstIssue, charged: false as const,
    message: `PREPRODUCTION_CHECKPOINT_REQUIRED：项目 ${projectId} 已有预生产记录（${runId ?? "无运行编号"}，第 ${attempt} 轮）。`
      + (firstIssue ? `${firstIssue}。` : "")
      + "请在原任务工作单使用 --continue 查看进度。接续同轮 G6 用 --continue --resume-preproduction。"
      + "仅明确要从头重做时用 --continue --restart-preproduction 并核对原轮次。本次没有启动新一轮，没有新增扣费。",
  };
}

/** Never launch an existing project through the unguarded new-project worker. */
export async function prepareProjectStart(scope: Scope, projectId: string, opts: RestartOptions) {
  const [origin] = await scopedRows<PreproductionOrigin>(scope, latestPreproductionOrigin(), [scope.workspaceId, projectId]);
  if (!origin) return { kind: "missing" as const };
  const archive = new ArchiveStore(archiveWorkDir(), scope.workspaceId, projectId);
  const blocked = await restartBlocked(archive, origin);
  if (blocked) return { kind: "blocked" as const, message: "PREPRODUCTION_CHECKPOINT_REQUIRED：" + blocked };
  if (origin.id && !matchesRestart(origin, opts)) {
    const checkpoint = await checkpointRequired(scope, projectId, archive, origin);
    return { kind: "blocked" as const, message: checkpoint.message };
  }
  if (await restartNeedsReconciliation(scope, archive, origin)) {
    return { kind: "blocked" as const, message: "PREPRODUCTION_CHECKPOINT_REQUIRED：请先核对原任务工作单和接续回执。" };
  }
  if (!origin.id && opts.restartPreproduction === true) {
    return { kind: "blocked" as const, message: "PREPRODUCTION_CHECKPOINT_REQUIRED：项目没有匹配的预生产记录，不能按指定轮次重启。" };
  }
  const source: ProjectStartSource = {
    ...scope, projectId, kind: "project-start", projectCreatedAt: createdAtOf(origin), pipelineKind: origin.kind,
    prior: origin.id && origin.run_id && origin.attempt
      ? { id: origin.id, runId: origin.run_id, attempt: origin.attempt, status: origin.status } : null,
  };
  return { kind: "ready" as const, source };
}

/** Revalidate inside the worker's real, scoped project lease before starting any work. */
export async function verifyPreproductionResumeSource(
  scope: Scope,
  lease: ProjectLease,
  source: PreproductionResumeSource,
): Promise<boolean> {
  if (scope.workspaceId !== source.workspaceId || scope.tenantId !== source.tenantId || lease.projectId !== source.projectId) return false;
  return lease.withScopedTransaction(async (client) => {
    const result = await client.query<PreproductionOrigin>(
      latestPreproductionOrigin(true),
      [scope.workspaceId, source.projectId],
    );
    const current = result.rows[0];
    if (!current || createdAtOf(current) !== source.projectCreatedAt) return false;
    const archive = new ArchiveStore(archiveWorkDir(), scope.workspaceId, source.projectId);
    if (await restartBlocked(archive, current) || await restartNeedsReconciliation(scope, archive, current)) return false;
    if ("kind" in source) {
      const prior = source.prior;
      return current.kind === source.pipelineKind && (prior === null ? current.id === null
        : current.id === prior.id && current.run_id === prior.runId
          && current.attempt === prior.attempt && current.status === prior.status);
    }
    if (current.id !== source.sourceStageRunId || current.attempt !== source.attempt
      || current.run_id !== source.runId || current.status !== source.status || current.status === "running"
      || current.input_ref !== source.inputRef || current.error_class === "RECEIPT_UNVERIFIED") return false;
    const stem = `stages/preproduction/attempt-${source.attempt}`;
    if (source.inputRef !== `${stem}.input.json`) return false;
    const bytes = await archive.readBytes(source.inputRef);
    if (!bytes || renderSha256(bytes) !== source.inputSha256) return false;
    const meta = await archive.readJson<{ errorClass?: string }>(`${stem}.meta.json`);
    return meta?.errorClass !== "RECEIPT_UNVERIFIED"
      && (current.status !== "interrupted" || await archive.readBytes(`${stem}.output.json`) === null);
  });
}

export interface ResumeOptions extends RestartOptions {
  projectId: string;
  /** 仅选择阶段，不能授权重做。 */
  fromStage?: string;
  /** 可显式改写本次意图，其他输入来自已归档的本次请求。 */
  intent?: string;
  /** 复用既有补跑入口（router 传 `startRun(scope, …)`） */
  startRun: (input: PreproductionResumeRequest & { projectId: string }, source: PreproductionResumeSource)
    => PreproductionResumeLaunch | Promise<PreproductionResumeLaunch>;
  actor: { id: string; type: "human" | "system" };
}

export type ResumeResult =
  | { kind: "busy"; stage: null; message: string }
  | { kind: "awaiting_approval"; approvalId: string; stage: string; message: string }
  | { kind: "resumed"; mode: "restart"; stage: "preproduction"; runId: string; sourceRunId: string; sourceAttempt: number; message: string }
  | Awaited<ReturnType<typeof checkpointRequired>>
  | { kind: "noaction"; stage: string; message: string };

/** 最新 attempt 的断点（每个 stage 只看最新一次；假断点会被 stage2 的成功重跑覆盖） */
export async function readStageBreakpoints(scope: Scope, projectId: string): Promise<StageBreakpoint[]> {
  return scopedRows<StageBreakpoint>(
    scope,
    `SELECT stage_id AS "stageId", attempt, status, error_class AS "errorClass", started_at AS "startedAt" FROM (
       SELECT stage_id, attempt, status, error_class, started_at,
              row_number() OVER (PARTITION BY stage_id ORDER BY attempt DESC) AS rn,
              min(started_at) OVER (PARTITION BY stage_id) AS first_at
         FROM production_stage_runs
        WHERE workspace_id=$1 AND project_id=$2 AND pipeline_run_id IS NULL
     ) latest
      WHERE rn=1 AND status = ANY($3::text[])
      ORDER BY first_at ASC, stage_id ASC`,
    [scope.workspaceId, projectId, [...OPEN_STATUSES]],
  );
}

/**
 * 本项目待审批门（精确到项目）：
 * 审批对象的 object.id 口径见 studio-worker.ts#gateObjectOf —— G7 用 projectId，
 * 其余门用 `${projectId}:${gate.toLowerCase()}`。
 */
async function findPendingApproval(scope: Scope, projectId: string): Promise<string | null> {
  const rows = await scopedRows<{ approval_id: string }>(
    scope,
    `SELECT a.approval_id
       FROM approvals a
       JOIN biz_events e ON e.event_id = a.event_id AND e.workspace_id = a.workspace_id
      WHERE a.workspace_id = $1
        AND a.status = 'pending'
        AND (e.payload->'object'->>'id' = $2 OR starts_with(e.payload->'object'->>'id', $2 || ':')
          OR e.payload->'decision'->'after'->>'projectId'=$2)
      ORDER BY a.created_at DESC
      LIMIT 1`,
    [scope.workspaceId, projectId],
  );
  return rows[0]?.approval_id ?? null;
}

/**
 * 恢复编排主体。锁口径：同一事务内先抢 resume 锁与 run 锁（都是 xact 锁，提交即释放），
 * 抢不到 run 锁 = 已有执行者在跑 → busy（不启动第二次，不重复烧额度）。
 */
export async function resumeProject(
  scope: Scope,
  opts: ResumeOptions,
): Promise<ResumeResult> {
  const app = getAppPool();
  const client = await app.connect();
  let interruptedRows = 0;
  let breakpoints: StageBreakpoint[] = [];
  let pendingApprovalId: string | null = null;
  let discard = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.workspace_id', $1, true)", [scope.workspaceId]);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);

    const resumeLock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok",
      [JSON.stringify(["archive-resume", scope.tenantId, scope.workspaceId, opts.projectId])],
    );
    if (resumeLock.rows[0]?.ok !== true && resumeLock.rows[0]?.ok !== false) throw new Error("RESUME_LOCK_RECEIPT_INVALID");
    if (resumeLock.rows[0].ok === false) {
      await client.query("ROLLBACK");
      return { kind: "busy", stage: null, message: `项目 ${opts.projectId} 已有恢复动作在执行（resume 锁未抢到）` };
    }
    const runLock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok",
      [projectRunLockKey(scope, opts.projectId)],
    );
    if (runLock.rows[0]?.ok !== true && runLock.rows[0]?.ok !== false) throw new Error("PROJECT_LEASE_RECEIPT_INVALID");
    if (runLock.rows[0].ok === false) {
      await client.query("ROLLBACK");
      return {
        kind: "busy",
        stage: null,
        message: `项目 ${opts.projectId} 已有执行者持有运行租约（不重复启动，避免双份烧额度）`,
      };
    }

    const pending = await client.query<{ approval_id: string }>(
      `SELECT a.approval_id
         FROM approvals a
         JOIN biz_events e ON e.event_id = a.event_id AND e.workspace_id = a.workspace_id
        WHERE a.workspace_id = $1
          AND a.status = 'pending'
          AND (e.payload->'object'->>'id' = $2 OR starts_with(e.payload->'object'->>'id', $2 || ':')
            OR e.payload->'decision'->'after'->>'projectId'=$2)
        ORDER BY a.created_at DESC
        LIMIT 1`,
      [scope.workspaceId, opts.projectId],
    );
    pendingApprovalId = pending.rows[0]?.approval_id ?? null;

    // Legacy polling stages retain their interruption recovery. Inspecting preproduction itself stays read-only.
    if (!pendingApprovalId && opts.restartPreproduction !== true) {
      const legacy = await client.query(
        `SELECT 1 FROM production_stage_runs WHERE workspace_id=$1 AND project_id=$2
          AND pipeline_run_id IS NULL AND status='running' AND stage_id<>'preproduction'
          AND NOT EXISTS (SELECT 1 FROM production_stage_runs WHERE workspace_id=$1 AND project_id=$2
            AND pipeline_run_id IS NULL AND stage_id='preproduction') LIMIT 1`,
        [scope.workspaceId, opts.projectId],
      );
      if (legacy.rows.length) {
        await client.query(
          `UPDATE production_stage_runs SET status='interrupted', finished_at=now()
            WHERE workspace_id=$1 AND project_id=$2 AND pipeline_run_id IS NULL AND status='running'
              AND stage_id<>'preproduction'`,
          [scope.workspaceId, opts.projectId],
        );
      }
    }
    // Only a matching explicit restart may reconcile its orphan row.
    if (!pendingApprovalId && opts.restartPreproduction === true && opts.expectedRunId && opts.expectedAttempt
      && (!opts.fromStage || opts.fromStage === "preproduction")) {
      const interrupted = await client.query(
        `UPDATE production_stage_runs SET status='interrupted', finished_at=now()
          WHERE workspace_id=$1 AND project_id=$2 AND pipeline_run_id IS NULL AND status='running'
            AND stage_id='preproduction' AND run_id=$3 AND attempt=$4
            AND attempt=(SELECT max(attempt) FROM production_stage_runs WHERE workspace_id=$1 AND project_id=$2
              AND pipeline_run_id IS NULL AND stage_id='preproduction') RETURNING id`,
        [scope.workspaceId, opts.projectId, opts.expectedRunId, opts.expectedAttempt],
      );
      interruptedRows = interrupted.rowCount ?? 0;
    }

    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      discard = true;
      throw new AggregateError([err, rollbackError], "archive-resume-rollback-failed");
    }
    throw err;
  } finally {
    client.release(discard);
  }

  // 断点在事务提交后按同一口径重读（列别名与 readStageBreakpoints 保持一致，避免驼峰/蛇形漂移）
  breakpoints = await readStageBreakpoints(scope, opts.projectId);
  const stuckStage = opts.fromStage ?? breakpoints[0]?.stageId ?? "preproduction";
  const archive = new ArchiveStore(archiveWorkDir(), scope.workspaceId, opts.projectId);
  const stage = await unverifiedStage(archive, breakpoints);
  if (stage) {
    return {
      kind: "noaction", stage: stage.stageId,
      message: `阶段 ${stage.stageId} attempt=${stage.attempt} 的完成回执待核实；先对账已有产物与台账，禁止在未知外部结果下重跑。`,
    };
  }

  /**
   * 审批等待中断保护分支：有 pending approval 就接续审批轮询，不重跑。
   * 为什么：resume 重跑会产生新 event，而 approvals 的幂等键是 (event_id, channel)，
   * 挡不住"新事件 → 第二张 approvals 行"，会同时出现两张待批单。
   */
  if (pendingApprovalId) {
    return {
      kind: "awaiting_approval",
      approvalId: pendingApprovalId,
      stage: stuckStage,
      message: "存在本项目待审批门：走审批中心接续（批准/修改/驳回），不需要重跑管线",
    };
  }

  if (breakpoints.length === 0 && !opts.fromStage && opts.restartPreproduction !== true) {
    return { kind: "noaction", stage: stuckStage, message: "没有待恢复的阶段；已有完成回执的项目不会通过恢复入口重新执行。" };
  }

  if (stuckStage === "preproduction") {
    const project = await readProjectMeta(scope, opts.projectId);
    if (!project) {
      return { kind: "noaction", stage: stuckStage, message: `项目 ${opts.projectId} 不存在或不属于当前工作区` };
    }
    const [origin] = await scopedRows<PreproductionOrigin>(
      scope, latestPreproductionOrigin(), [scope.workspaceId, opts.projectId],
    );
    if (origin?.status === "running") {
      return { kind: "busy", stage: null, message: "项目已有新的预生产执行者，当前恢复未启动。" };
    }
    if (origin?.id) {
      const blocked = await restartBlocked(archive, origin);
      if (blocked) return { kind: "noaction", stage: stuckStage, message: blocked };
      if (!matchesRestart(origin, opts)) return checkpointRequired(scope, opts.projectId, archive, origin);
      if (await restartNeedsReconciliation(scope, archive, origin)) {
        return { kind: "noaction", stage: stuckStage, message: "请先核对原任务工作单和接续回执。本次没有启动新一轮，没有新增扣费。" };
      }
    }
    const attempt = origin?.attempt;
    const breakpoint = breakpoints.find(stage => stage.stageId === "preproduction");
    const expectedRef = `stages/preproduction/attempt-${attempt}.input.json`;
    let request: PreproductionResumeRequest | null = null;
    let inputSha256: string | null = null;
    if (origin?.id && origin.run_id && typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt > 0
      && (!breakpoint || breakpoint.attempt === attempt) && origin.input_ref === expectedRef) {
      const bytes = await archive.readBytes(expectedRef);
      if (bytes) {
        let envelope: unknown;
        try { envelope = JSON.parse(bytes.toString("utf8")); }
        catch { envelope = null; }
        request = verifiedResumeRequest(envelope, {
          scope: { ...scope, projectId: opts.projectId, runId: origin.run_id },
          attempt, createdAt: project.createdAt, isMarketing: project.kind === "marketing",
        });
        inputSha256 = renderSha256(bytes);
      }
    }
    if (!request || !inputSha256 || !origin?.run_id || !origin.id || !attempt) {
      return { kind: "noaction", stage: stuckStage,
        message: "缺少当前轮次可核验的完整预生产输入。请在原任务工作单核对记录。本次没有启动新一轮，没有新增扣费。" };
    }
    const launch = await opts.startRun({
      projectId: opts.projectId,
      ...request,
      ...(opts.intent !== undefined ? { intent: opts.intent, rawIntent: opts.intent } : {}),
    }, {
      ...scope, projectId: opts.projectId, projectCreatedAt: project.createdAt, sourceStageRunId: origin.id,
      attempt, runId: origin.run_id, status: origin.status, inputRef: expectedRef, inputSha256,
    });
    if (launch.kind === "busy") {
      return { kind: "busy", stage: null, message: "项目已有新的预生产执行者，当前恢复未启动。" };
    }
    if (launch.kind === "stale") {
      return { kind: "noaction", stage: stuckStage, message: "等待启动期间预生产台账或输入已经变化，本次恢复未启动。" };
    }
    return {
      kind: "resumed",
      stage: "preproduction",
      runId: launch.runId,
      mode: "restart",
      sourceRunId: origin.run_id,
      sourceAttempt: attempt,
      message:
        `已按明确指令从 ${origin.run_id} 第 ${attempt} 轮的归档输入重新启动预生产。新运行 ${launch.runId} 可能重新计费。`
        + (interruptedRows > 0 ? `已把 ${interruptedRows} 条 running 台账归位为 interrupted。` : ""),
    };
  }

  // 渲染/后期/交付段：poller 与 delivery 都从 PG 恢复，server 运行即自动接续
  return {
    kind: "noaction",
    stage: stuckStage,
    message: `断点在「${stuckStage}」段：该段由轮询/台账驱动，server 运行即自动接续；明细见 video.studio.archive`,
  };
}

export interface ArchiveSummary {
  projectId: string;
  archiveRoot: string;
  archiveExists: boolean;
  manifest: unknown;
  contextBundle: ContextBundle | null;
  stages: Array<{
    stageId: string;
    attempt: number;
    status: string;
    errorClass: string | null;
    errorMsg: string | null;
    outputRef: string | null;
    outputSha256: string | null;
    durationMs: number | null;
    cost: unknown;
    runId: string | null;
    startedAt: string;
    finishedAt: string | null;
    lastHeartbeatAt: string | null;
  }>;
  breakpoints: StageBreakpoint[];
  pendingApprovalId: string | null;
  recentEvents: Array<Record<string, unknown>>;
  findings: Array<Record<string, unknown>>;
}

/** Registry-independent status for a real preproduction run after the server restarts. */
export async function readPersistedPreproductionRun(scope: Scope, runId: string) {
  const [row] = await scopedRows<{
    project_id: string; attempt: number; status: string; error_msg: string | null;
    started_at: Date | string; finished_at: Date | string | null; output_ref: string | null;
  }>(scope,
  `SELECT r.project_id,r.attempt,r.status,r.error_msg,r.started_at,r.finished_at,r.output_ref
     FROM production_stage_runs r
     JOIN video_projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id
     JOIN workspaces w ON w.id=p.workspace_id AND w.tenant_id=$3
    WHERE r.workspace_id=$1 AND r.run_id=$2 AND r.stage_id='preproduction' AND r.pipeline_run_id IS NULL
    ORDER BY r.attempt DESC LIMIT 1`, [scope.workspaceId, runId, scope.tenantId]);
  if (!row) return null;
  const succeeded = row.status === "done";
  return {
    runId, projectId: row.project_id,
    status: row.status === "running" ? "running" as const : succeeded ? "finished" as const : "failed" as const,
    currentGate: row.status === "running" ? "preproduction" : null,
    pendingApprovalId: null,
    startedAt: new Date(row.started_at).toISOString(),
    finishedAt: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    error: row.error_msg ?? (row.status === "interrupted" ? "运行已中断，请先核对已有回执。" : null),
    resultSummary: { success: succeeded, producerAttempts: 1, attempt: Number(row.attempt), persisted: true,
      outputRef: row.output_ref },
  };
}

/** 档案只读视图（任务详情页「制片档案」标签数据源）：文件本体 + PG 索引合并返回 */
export async function readArchiveSummary(scope: Scope, projectId: string): Promise<ArchiveSummary> {
  const store = new ArchiveStore(archiveWorkDir(), scope.workspaceId, projectId);
  const projects = await scopedRows<{ id: string }>(
    scope,
    "SELECT id FROM video_projects WHERE workspace_id=$1 AND id=$2",
    [scope.workspaceId, projectId],
  );
  if (projects.length === 0) {
    return {
      projectId, archiveRoot: store.root, archiveExists: false, manifest: null, contextBundle: null,
      stages: [], breakpoints: [], pendingApprovalId: null, recentEvents: [], findings: [],
    };
  }
  const manifest = await store.readManifest();
  const contextBundle = await readContextBundle(store);
  const recentEvents = await store.readEvents(20);

  const stages = await scopedRows<{
    stage_id: string; attempt: number; status: string; error_class: string | null; error_msg: string | null;
    output_ref: string | null; output_sha256: string | null; duration_ms: number | null; cost: unknown;
    run_id: string | null; started_at: string; finished_at: string | null; last_heartbeat_at: string | null;
  }>(
    scope,
    `SELECT stage_id, attempt, status, error_class, error_msg, output_ref, output_sha256,
            duration_ms, cost, run_id, started_at, finished_at, last_heartbeat_at
       FROM production_stage_runs
      WHERE workspace_id=$1 AND project_id=$2
      ORDER BY started_at ASC, attempt ASC`,
    [scope.workspaceId, projectId],
  );
  const findings = await scopedRows<Record<string, unknown>>(
    scope,
    `SELECT id, category, severity, source, stage_id, title, evidence, status, task_ref, fix_ref, dedupe_key, created_at
       FROM engineering_findings
      WHERE workspace_id=$1 AND project_id=$2
      ORDER BY created_at DESC LIMIT 20`,
    [scope.workspaceId, projectId],
  );

  return {
    projectId,
    archiveRoot: store.root,
    archiveExists: manifest !== null,
    manifest,
    contextBundle,
    stages: stages.map((row) => ({
      stageId: row.stage_id,
      attempt: Number(row.attempt),
      status: row.status,
      errorClass: row.error_class,
      errorMsg: row.error_msg,
      outputRef: row.output_ref,
      outputSha256: row.output_sha256,
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      cost: row.cost,
      runId: row.run_id,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at === null ? null : String(row.finished_at),
      lastHeartbeatAt: row.last_heartbeat_at === null ? null : String(row.last_heartbeat_at),
    })),
    breakpoints: await readStageBreakpoints(scope, projectId),
    pendingApprovalId: await findPendingApproval(scope, projectId),
    recentEvents,
    findings,
  };
}

export interface StartupScanReport {
  enabled: boolean;
  staleAfterMinutes: number;
  interrupted: Array<{ workspaceId: string; projectId: string; stageId: string; attempt: number; startedAt: string }>;
  findingsWritten: number;
}

/**
 * server 启动扫描（`ARCHIVE_AUTO_RESUME=1`）：
 * 把"进程已死但台账还在 running"的行归位为 interrupted，并留一张工程发现。
 * **不自动拉起管线**（规格书口径）：自动重跑会在人不知情时重复烧额度。
 *
 * 跨租户巡检的例外点：RLS 下无法一次查询所有工作区的 stale 行，
 * 这里用 owner 池**只做工作区枚举**（与登录引导同为显式例外），
 * 实际的归位与 finding 写入都回到 app 池 + 逐工作区 set_config（受 RLS 约束）。
 */
export async function scanStaleRunsOnStartup(env: NodeJS.ProcessEnv = process.env): Promise<StartupScanReport> {
  const enabled = (env.ARCHIVE_AUTO_RESUME ?? "0") === "1";
  const staleAfterMinutes = Math.max(1, Number(env.ARCHIVE_STALE_RUNNING_MIN ?? 10) || 10);
  const report: StartupScanReport = { enabled, staleAfterMinutes, interrupted: [], findingsWritten: 0 };
  if (!enabled) return report;

  const stale = await getOwnerPool().query<{
    workspace_id: string; tenant_id: string; project_id: string; stage_id: string; attempt: number; started_at: string;
  }>(
    `SELECT r.workspace_id, w.tenant_id, r.project_id, r.stage_id, r.attempt, r.started_at
       FROM production_stage_runs r
       JOIN workspaces w ON w.id = r.workspace_id
      WHERE r.pipeline_run_id IS NULL AND r.status='running' AND COALESCE(r.last_heartbeat_at, r.started_at) < now() - ($1 || ' minutes')::interval
      ORDER BY r.started_at ASC
      LIMIT 100`,
    [String(staleAfterMinutes)],
  );
  if (stale.rows.length === 0) return report;

  const byWorkspace = new Map<string, { tenantId: string; rows: typeof stale.rows }>();
  for (const row of stale.rows) {
    const entry = byWorkspace.get(row.workspace_id) ?? { tenantId: row.tenant_id, rows: [] };
    entry.rows.push(row);
    byWorkspace.set(row.workspace_id, entry);
  }

  for (const [workspaceId, entry] of byWorkspace) {
    for (const row of entry.rows) {
      try {
        const client = await getAppPool().connect();
        let discard = false;
        try {
          await client.query("BEGIN");
          await client.query("SELECT set_config('app.workspace_id', $1, true)", [workspaceId]);
          await client.query("SELECT set_config('app.tenant_id', $1, true)", [entry.tenantId]);
          const runLock = await client.query<{ ok: boolean }>(
            "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok",
            [projectRunLockKey({ tenantId: entry.tenantId, workspaceId }, row.project_id)],
          );
          if (runLock.rows[0]?.ok === false) {
            await client.query("ROLLBACK");
            continue;
          }
          if (runLock.rows[0]?.ok !== true) throw new Error("PROJECT_LEASE_RECEIPT_INVALID");
          const updated = await client.query(
            `UPDATE production_stage_runs SET status='interrupted', finished_at=now()
              WHERE workspace_id=$1 AND project_id=$2 AND stage_id=$3 AND attempt=$4 AND pipeline_run_id IS NULL AND status='running'
                AND COALESCE(last_heartbeat_at, started_at) < now() - ($5 || ' minutes')::interval
              RETURNING id`,
            [workspaceId, row.project_id, row.stage_id, row.attempt, String(staleAfterMinutes)],
          );
          if ((updated.rowCount ?? 0) > 0) {
            const dedupeKey = JSON.stringify(["restart_leftover", row.project_id, row.stage_id, Number(row.attempt)]);
            await client.query(
              `INSERT INTO engineering_findings
                 (id, workspace_id, category, severity, source, project_id, stage_id, title, evidence, dedupe_key)
               VALUES ($1,$2,'bug','P1','runtime_log',$3,$4,$5,$6::jsonb,$7)
               ON CONFLICT (workspace_id, dedupe_key) DO UPDATE
                 SET evidence = jsonb_set(
                       engineering_findings.evidence, '{occurrences}',
                       to_jsonb(COALESCE((engineering_findings.evidence->>'occurrences')::int, 1) + 1)),
                     resolved_at = NULL
               RETURNING id`,
              [
                newId("EF"), workspaceId, row.project_id, row.stage_id,
                `重启遗留：${row.project_id}/${row.stage_id} 台账停在 running（进程死亡未收尾）`,
                JSON.stringify({
                  archiveRoot: path.join(archiveWorkDir(), "archive", workspaceId, row.project_id),
                  stageId: row.stage_id,
                  attempt: row.attempt,
                  startedAt: String(row.started_at),
                  occurrences: 1,
                  source: "server_startup_scan",
                }),
                dedupeKey,
              ],
            );
          }
          await client.query("COMMIT");
          if ((updated.rowCount ?? 0) > 0) {
            report.findingsWritten += 1;
            report.interrupted.push({
              workspaceId, projectId: row.project_id, stageId: row.stage_id,
              attempt: Number(row.attempt), startedAt: String(row.started_at),
            });
          }
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch (rollbackError) {
            discard = true;
            throw new AggregateError([err, rollbackError], "archive-scan-rollback-failed");
          }
          throw err;
        } finally {
          client.release(discard);
        }
      } catch (err) {
        console.error(
          `[archive] 启动扫描归位失败 ${row.project_id}/${row.stage_id}: ${(err as Error).message}`,
        );
      }
    }
  }
  return report;
}
