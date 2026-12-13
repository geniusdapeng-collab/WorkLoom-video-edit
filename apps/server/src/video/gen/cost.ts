/**
 * video/gen/cost.ts —— 报价预估、上限闸与渲染成本入账（T-2026-0921-0002）
 *
 * 口径：
 *   · 报价来自模型目录（币种单价 + 核价日期）；缺价=null（不臆造），提交前 UI 标注"未核价"。
 *   · CNY 原生单价直接计费，美元折算用 VIDEO_USD_CNY_RATE（默认 7.2，可配置）；账本货币沿用系统 CNY 口径。
 *   · 上限闸：VIDEO_MONTHLY_CAP_CNY / VIDEO_DAILY_CAP_CNY（0 或未配置 = 不设上限）；
 *     预估超限即拒（PRECONDITION_FAILED），提示调额或换低成本模型——不静默放行。
 *   · 实际成本入账走 cost-ledger.recordCost（幂等键 render:<jobId>），行与事件同事务（D16）。
 */
import type { getAppPool, getGatewayPool } from "@workloom/db";
import { recordCost } from "@workloom/base/cost-ledger";
import type { GenEstimate, MediaModel } from "./types.js";
import { scopedQuery, type Scope } from "./db.js";

export function usdCnyRate(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.VIDEO_USD_CNY_RATE ?? "7.2");
  return Number.isFinite(raw) && raw > 0 ? raw : 7.2;
}

export interface EstimateInput {
  /** 视频秒数（unit=second 时必填；默认取目录 limits.default） */
  seconds?: number;
  /** 图像张数（unit=image 时；默认 1） */
  images?: number;
}

/** 预估成本：按目录单价 × 计量单位；缺价时 usd/cny 为 null 并给出 note（UI 显式标注） */
export function estimateCost(model: MediaModel, input: EstimateInput = {}): GenEstimate {
  const pricing = model.pricing;
  const unit = pricing?.unit ?? (model.kind === "image" ? "image" : "second");
  const units = unit === "second"
    ? Math.max(1, Math.round(input.seconds ?? model.limits?.durationSec?.default ?? 5))
    : unit === "image"
      ? Math.max(1, Math.round(input.images ?? 1))
      : 1;
  if (pricing?.cny !== undefined) {
    return { modelId: model.id, provider: model.provider, unit, units, usd: null,
      cny: Math.round(pricing.cny * units * 100) / 100, pricingAsOf: pricing.asOf, note: pricing.note };
  }
  if (!pricing || pricing.usd === null) {
    return {
      modelId: model.id, provider: model.provider, unit, units, usd: null, cny: null,
      note: pricing?.note ?? "供应商未公开单价（以控制台账单为准）",
      promo: pricing?.promo, pricingAsOf: pricing?.asOf,
    };
  }
  const usd = Math.round(pricing.usd * units * 10000) / 10000;
  const cny = Math.round(usd * usdCnyRate() * 100) / 100;
  return {
    modelId: model.id, provider: model.provider, unit, units, usd, cny,
    promo: pricing.promo, pricingAsOf: pricing.asOf, note: pricing.note,
  };
}

export interface CostCaps {
  dailyCapCny: number | null;
  monthlyCapCny: number | null;
}

export function costCaps(env: NodeJS.ProcessEnv = process.env): CostCaps {
  const read = (v?: string) => {
    const n = Number(v ?? "0");
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  return { dailyCapCny: read(env.VIDEO_DAILY_CAP_CNY), monthlyCapCny: read(env.VIDEO_MONTHLY_CAP_CNY) };
}

export interface CapCheck {
  allowed: boolean;
  spentDayCny: number;
  spentMonthCny: number;
  estCny: number | null;
  caps: CostCaps;
  reason?: string;
  /** 放行但有保留（例：模型未核价，预估按 0 计可能低估） */
  warning?: string;
}

/** 上限闸：预估金额 + 已花 > 上限 → 拒绝（预估缺失时只按已花判断，并在 reason 里说明） */
export function checkCostCaps(args: {
  spentDayCny: number; spentMonthCny: number; estCny: number | null; caps: CostCaps;
}): CapCheck {
  const { spentDayCny, spentMonthCny, estCny, caps } = args;
  const capsConfigured = caps.monthlyCapCny !== null || caps.dailyCapCny !== null;
  const missingPrice = "该模型未核价：预估按 0 计，可能低估，请以供应商账单为准";
  const over = (amount: number, cap: number | null): boolean => {
    if (cap === null) return false;
    const quote = estCny ?? 0;
    const fen = [amount, quote, cap].map(n => Math.round(n * 100));
    if ([amount, quote, cap].every((n, i) => Number.isSafeInteger(fen[i]) && fen[i]! / 100 === n)) {
      return fen[0]! + fen[1]! > fen[2]!;
    }
    return amount + quote > cap;
  };
  const overMonth = over(spentMonthCny, caps.monthlyCapCny);
  const overDay = over(spentDayCny, caps.dailyCapCny);
  if (overMonth || overDay) {
    const which = overMonth
      ? `本月渲染成本将达 ¥${(spentMonthCny + (estCny ?? 0)).toFixed(2)}，超过上限 ¥${caps.monthlyCapCny!.toFixed(2)}`
      : `今日渲染成本将达 ¥${(spentDayCny + (estCny ?? 0)).toFixed(2)}，超过上限 ¥${caps.dailyCapCny!.toFixed(2)}`;
    return {
      allowed: false, spentDayCny, spentMonthCny, estCny, caps,
      reason: `${which}${estCny === null ? `（${missingPrice}）` : ""}——请调高 VIDEO_MONTHLY_CAP_CNY / VIDEO_DAILY_CAP_CNY，或改用低成本档位`,
    };
  }
  return {
    allowed: true, spentDayCny, spentMonthCny, estCny, caps,
    ...(capsConfigured && estCny === null ? { warning: missingPrice } : {}),
  };
}

/**
 * One snapshot includes both the settlement and the remaining risk. A handoff
 * from accepted -> job -> budget_ledger must neither lose nor duplicate spend.
 * Unsettled calls still count across accounting periods, including timeouts.
 */
export const RENDER_EXPOSURE_SQL = `
  WITH ledger AS (
    SELECT amount, currency, occurred_at, idempotency_key
    FROM budget_ledger WHERE workspace_id=$1 AND cost_kind='render'
  ), exposure AS (
    SELECT s.job_id,
      CASE WHEN jsonb_typeof(s.receipt->'estCny')='number'
        THEN (s.receipt->>'estCny')::numeric END AS estimate, NULL::numeric AS actual
    FROM generation_submissions s
    WHERE s.workspace_id=$1 AND s.tenant_id=$2
      AND (s.state IN ('submitting','unknown','accepted') OR
        (s.state='finalized' AND NOT EXISTS (
          SELECT 1 FROM render_jobs j WHERE j.workspace_id=s.workspace_id AND j.id=s.job_id
            AND j.project_id=s.project_id AND j.script_id=s.script_id AND j.script_version=s.script_version)))
      AND (s.receipt->'mock') IS DISTINCT FROM 'true'::jsonb
    UNION ALL
    SELECT j.id, j.est_cny, j.actual_cny FROM render_jobs j
      WHERE j.workspace_id=$1 AND NOT j.mock
        AND (j.provider IS NULL OR j.provider NOT IN ('whiteboard-local','remotion-local'))
  ), held AS (
    SELECT e.*, l.amount
    FROM exposure e LEFT JOIN ledger l ON l.idempotency_key='render:' || e.job_id
    WHERE l.idempotency_key IS NULL OR l.amount <= 0 OR l.currency <> 'CNY'
      OR (e.actual IS NOT NULL AND e.actual <> l.amount)
  ), pending AS (
    SELECT COALESCE(SUM(GREATEST(estimate, actual, 0)),0) AS amount,
       COUNT(*) FILTER (WHERE estimate IS NULL OR estimate <= 0 OR actual < 0 OR amount <> 0) AS unknown
    FROM held
  )
  SELECT
    (p.amount + COALESCE(SUM(l.amount) FILTER (WHERE l.occurred_at >= date_trunc('day', now())),0))::text AS day,
    (p.amount + COALESCE(SUM(l.amount) FILTER (WHERE l.occurred_at >= date_trunc('month', now())),0))::text AS month,
    (p.unknown + COUNT(*) FILTER (WHERE l.currency <> 'CNY'))::text AS unknown
  FROM pending p LEFT JOIN ledger l ON true GROUP BY p.amount,p.unknown
`;

export function readRenderExposure(row: {day:string;month:string;unknown:string} | undefined) {
  if (!row || row.unknown !== "0") throw new Error("RENDER_COST_UNVERIFIED: 仍有未核价、未对账或币种不符的渲染任务");
  const day = Number(row.day), month = Number(row.month);
  if (![day, month].every(n => Number.isSafeInteger(Math.round(n * 100)) && Math.round(n * 100) / 100 === n)) {
    throw new Error("RENDER_COST_UNVERIFIED: 工作区渲染金额不是可核对的整分数");
  }
  return { day, month };
}

/** 本月/今日渲染成本（budget_ledger 投影；cost_kind='render'，按 occurred_at 归属） */
export async function renderSpendCny(app: ReturnType<typeof getAppPool>, scope: Scope): Promise<{ month: number; day: number }> {
  const caps = costCaps();
  if (caps.dailyCapCny !== null || caps.monthlyCapCny !== null) {
    const [row] = await scopedQuery<{day:string;month:string;unknown:string}>(app, scope, RENDER_EXPOSURE_SQL, [scope.workspaceId, scope.tenantId]);
    return readRenderExposure(row);
  }
  const rows = await scopedQuery<{ month: string | null; day: string | null }>(
    app, scope,
    `SELECT
       COALESCE(SUM(amount) FILTER (WHERE occurred_at >= date_trunc('month', now())), 0)::text AS month,
       COALESCE(SUM(amount) FILTER (WHERE occurred_at >= date_trunc('day', now())), 0)::text AS day
     FROM budget_ledger
     WHERE workspace_id = $1 AND cost_kind = 'render'`,
    [scope.workspaceId],
  );
  return { month: Number(rows[0]?.month ?? 0), day: Number(rows[0]?.day ?? 0) };
}

export interface RenderCostInput {
  jobId: string;
  projectId?: string | null;
  shotId?: string | null;
  amountCny: number;
  usd?: number | null;
  provider: string;
  providerModel: string;
  seconds?: number | null;
  mock?: boolean;
  by: string;
}

/** 渲染成本入账（幂等键 render:<jobId>；mock 单入 0 元账并标注，不污染真实成本口径） */
export async function recordRenderCost(
  app: ReturnType<typeof getAppPool>,
  gateway: ReturnType<typeof getGatewayPool>,
  scope: Scope,
  input: RenderCostInput,
): Promise<{ deduped: boolean; amount: number }> {
  const amount = input.mock ? 0 : Math.round(input.amountCny * 100) / 100;
  const r = await recordCost(app, gateway, scope, {
    projectId: input.projectId ?? undefined,
    shotId: input.shotId ?? undefined,
    costKind: "render",
    amount,
    currency: "CNY",
    idempotencyKey: `render:${input.jobId}`,
    meta: {
      jobId: input.jobId, provider: input.provider, providerModel: input.providerModel,
      usd: input.usd ?? null, seconds: input.seconds ?? null, mock: Boolean(input.mock),
    },
    by: input.by,
  });
  return { deduped: r.deduped, amount };
}
