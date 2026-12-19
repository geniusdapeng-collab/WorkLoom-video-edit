-- Raise the per-project HappyWan video limit from 10 yuan (1000 fen) to 20 yuan
-- (2000 fen). The 30-yuan task ceiling and 24-hour rolling guard stay unchanged.
-- 0063 remains untouched; this migration replaces its guard function in place.
-- Only paid HappyWan claims use this guard. Existing receipts stay unchanged.
-- Ordinary app queries remain subject to workspace RLS. This trigger returns no
-- balances, identifiers or other tenants' rows and has no public entry point.
CREATE OR REPLACE FUNCTION public.guard_happywan_render_budget() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET row_security = off
AS $$
DECLARE
  quote NUMERIC;
  seconds NUMERIC;
  project_cap NUMERIC;
  project_used NUMERIC;
  rolling_used NUMERIC;
  invalid BOOLEAN;
  cutoff TIMESTAMPTZ;
BEGIN
  -- An older worker must not introduce HappyWan for the first time at dispatch.
  -- Leave already accepted legacy jobs recoverable without sending anything.
  IF OLD.state <> 'reserved' THEN
    IF OLD.provider IS DISTINCT FROM 'happywan' OR NEW.provider IS DISTINCT FROM OLD.provider
       OR NEW.provider_model IS DISTINCT FROM OLD.provider_model THEN
      RAISE EXCEPTION 'HAPPYWAN hold required' USING ERRCODE='PHW03';
    END IF;
    IF OLD.state='submitting' AND NEW.state='submitting' AND (
      OLD.receipt->'happyWanGuard' IS DISTINCT FROM '1'::jsonb OR NEW.receipt IS DISTINCT FROM OLD.receipt
      OR OLD.dispatch_count<>0 OR NEW.dispatch_count<>1
    ) THEN
      RAISE EXCEPTION 'HAPPYWAN single dispatch required' USING ERRCODE='PHW03';
    END IF;
    IF OLD.state='submitting' AND OLD.receipt->'happyWanGuard'='1'::jsonb AND (
      NEW.receipt->'estCny' IS DISTINCT FROM OLD.receipt->'estCny'
      OR NEW.receipt->'mock' IS DISTINCT FROM 'false'::jsonb
      OR NEW.receipt->'happyWanProjectCapFen' IS DISTINCT FROM OLD.receipt->'happyWanProjectCapFen'
      OR (NEW.state='accepted' AND (OLD.dispatch_count<>1 OR NEW.receipt->>'provider' IS DISTINCT FROM 'happywan'))
    ) THEN
      RAISE EXCEPTION 'HAPPYWAN hold mismatch' USING ERRCODE='PHW03';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.tenant_id IS DISTINCT FROM current_setting('app.tenant_id',true)
     OR NEW.workspace_id IS DISTINCT FROM current_setting('app.workspace_id',true)
     OR current_setting('transaction_isolation') <> 'read committed'
     OR NEW.provider IS DISTINCT FROM 'happywan' OR NEW.provider_model IS DISTINCT FROM 'happywan'
     OR NEW.state <> 'submitting' OR NEW.dispatch_count <> 0
     OR NEW.receipt->>'phase' IS DISTINCT FROM 'render-hold'
     OR NEW.receipt->'mock' IS DISTINCT FROM 'false'::jsonb
     OR jsonb_typeof(NEW.receipt->'estCny') IS DISTINCT FROM 'number'
     OR jsonb_typeof(NEW.receipt->'happyWanSeconds') IS DISTINCT FROM 'number'
     OR jsonb_typeof(NEW.receipt->'happyWanProjectCapFen') IS DISTINCT FROM 'number' THEN
    RAISE EXCEPTION 'HAPPYWAN invalid hold' USING ERRCODE='PHW03';
  END IF;
  quote := (NEW.receipt->>'estCny')::numeric;
  seconds := (NEW.receipt->>'happyWanSeconds')::numeric;
  project_cap := (NEW.receipt->>'happyWanProjectCapFen')::numeric;
  IF seconds NOT BETWEEN 2 AND 45 OR seconds<>trunc(seconds) OR quote*100<>seconds*30
     OR project_cap NOT BETWEEN 1 AND 2000 OR project_cap<>trunc(project_cap) THEN
    RAISE EXCEPTION 'HAPPYWAN invalid quote or cap' USING ERRCODE='PHW03';
  END IF;

  -- All service instances sharing this database use one lock, including workers
  -- using a different credential. The following query takes a fresh snapshot
  -- after waiting (VOLATILE trigger at READ COMMITTED), before the hold commits.
  PERFORM pg_advisory_xact_lock(hashtextextended('workloom.video.happywan.render-budget',0));
  cutoff := clock_timestamp() - interval '24 hours';

  WITH submissions AS (
    SELECT workspace_id,project_id,job_id,state,script_id,script_version,
      CASE WHEN jsonb_typeof(receipt->'estCny')='number' THEN (receipt->>'estCny')::numeric END AS estimate,
      CASE WHEN jsonb_typeof(receipt->'happyWanProjectCapFen')='number'
        THEN (receipt->>'happyWanProjectCapFen')::numeric END AS cap_fen
    FROM public.generation_submissions
    WHERE provider='happywan' AND state IN ('submitting','unknown','accepted','finalized')
      AND receipt->'mock' IS DISTINCT FROM 'true'::jsonb
  ), jobs AS (
    SELECT workspace_id,project_id,id,script_id,script_version,status,est_seconds,est_cny,actual_seconds,actual_cny
    FROM public.render_jobs WHERE provider='happywan' AND NOT mock
  ), calls AS (
    -- A finalized submission and its render job describe one call. Include
    -- pre-upgrade jobs without a submission, and submissions without a job.
    SELECT coalesce(s.workspace_id,j.workspace_id) AS workspace_id,
      coalesce(s.project_id,j.project_id) AS project_id,coalesce(s.job_id,j.id) AS job_id,
      coalesce(s.estimate,j.est_cny) AS estimate,j.actual_cny AS actual,j.status,s.cap_fen,
      j.est_seconds,j.actual_seconds,
      (s.job_id IS NOT NULL AND j.id IS NOT NULL AND
        (s.state<>'finalized' OR s.project_id<>j.project_id OR s.script_id<>j.script_id
          OR s.script_version<>j.script_version OR s.estimate IS DISTINCT FROM j.est_cny)) AS mismatch
    FROM submissions s FULL JOIN jobs j ON s.workspace_id=j.workspace_id AND s.job_id=j.id
  ), billed AS (
    SELECT workspace_id,project_id,idempotency_key,amount,currency,occurred_at,meta
    FROM public.budget_ledger WHERE cost_kind='render'
  ), exposure AS (
    SELECT coalesce(c.project_id,b.project_id) AS project_id,c.cap_fen,
      -- Timeouts and failed jobs do not demonstrate non-billing. Only a
      -- matching positive settlement starts the 24-hour expiry clock.
      CASE WHEN c.job_id IS NULL OR (c.status='done' AND c.actual=b.amount AND b.amount>0)
        THEN b.occurred_at END AS paid_at,
      CASE WHEN c.job_id IS NULL OR (c.status='done' AND c.actual=b.amount AND b.amount>0)
        THEN b.amount ELSE greatest(c.estimate,c.actual,b.amount) END AS amount,
      (coalesce(c.project_id,b.project_id) IS NULL OR c.mismatch
        OR (c.job_id IS NOT NULL AND (c.estimate IS NULL OR c.estimate<=0 OR c.estimate<>round(c.estimate,2)
          OR c.actual<0 OR c.actual<>round(c.actual,2)
          OR c.est_seconds*0.30<>c.estimate OR c.actual_seconds*0.30<>c.actual))
        OR b.currency<>'CNY' OR b.amount<=0 OR b.project_id<>c.project_id
        OR (c.job_id IS NOT NULL AND (b.meta->>'provider'<>'happywan' OR b.meta->'mock'='true'::jsonb
          OR b.meta->>'jobId'<>c.job_id OR b.amount<>c.actual))) AS bad
    FROM calls c FULL JOIN billed b
      ON b.workspace_id=c.workspace_id AND b.idempotency_key='render:' || c.job_id
    WHERE c.job_id IS NOT NULL OR (b.meta->>'provider'='happywan' AND b.meta->'mock' IS DISTINCT FROM 'true'::jsonb)
  )
  SELECT coalesce(sum(amount) FILTER (WHERE project_id=NEW.project_id),0),
         coalesce(sum(amount) FILTER (WHERE paid_at IS NULL OR paid_at>=cutoff),0),
         least(project_cap,min(cap_fen) FILTER (WHERE project_id=NEW.project_id)),
         coalesce(bool_or(bad OR amount IS NULL),false)
    INTO project_used,rolling_used,project_cap,invalid
    FROM exposure;
  IF invalid THEN
    RAISE EXCEPTION 'HAPPYWAN unverified exposure' USING ERRCODE='PHW03';
  END IF;
  IF (project_used+quote)*100 > project_cap THEN
    RAISE EXCEPTION 'HAPPYWAN project cap' USING ERRCODE='PHW01';
  END IF;
  IF rolling_used+quote > 200 THEN
    RAISE EXCEPTION 'HAPPYWAN rolling cap' USING ERRCODE='PHW02';
  END IF;
  NEW.receipt := NEW.receipt || jsonb_build_object('happyWanGuard',1,'happyWanProjectCapFen',project_cap);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_happywan_render_budget() FROM PUBLIC;
-- The 0063 trigger already points at this function by name; replacing the
-- function in place keeps its event and row condition without recreating it.
