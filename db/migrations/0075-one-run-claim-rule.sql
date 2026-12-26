CREATE FUNCTION public.run_claimable(tenant_id uuid, session_id text, status text, retry_after bigint, claim_priority smallint, last_stop text, created_at bigint, seq bigint, now bigint, behind_running boolean) RETURNS SETOF boolean
    LANGUAGE sql STABLE
    AS $$ SELECT true WHERE run_claimable.status = 'pending' AND run_claimable.retry_after <= now AND NOT EXISTS (
         SELECT 1 FROM public.runs sibling
         WHERE sibling.tenant_id = run_claimable.tenant_id AND sibling.session_id = run_claimable.session_id
           AND ((sibling.status = 'running' AND NOT behind_running) OR (sibling.status = 'pending'
             AND (sibling.retry_after > now OR (CASE
               WHEN (sibling.claim_priority > 0 AND sibling.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
                 AND (run_claimable.claim_priority > 0 AND run_claimable.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
                 THEN (sibling.created_at, sibling.seq) < (run_claimable.created_at, run_claimable.seq)
               ELSE ((CASE WHEN sibling.claim_priority <> 0 THEN 1
                   WHEN EXISTS (
                     SELECT 1 FROM public.runs ahead
                     WHERE ahead.tenant_id = sibling.tenant_id AND ahead.session_id = sibling.session_id AND ahead.status = 'pending'
                       AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
                       AND (ahead.created_at, ahead.seq) < (sibling.created_at, sibling.seq)
                   ) THEN 1 ELSE 0 END), sibling.created_at, sibling.seq)
                 < ((CASE WHEN run_claimable.claim_priority <> 0 THEN 1
                   WHEN EXISTS (
                     SELECT 1 FROM public.runs ahead
                     WHERE ahead.tenant_id = run_claimable.tenant_id AND ahead.session_id = run_claimable.session_id AND ahead.status = 'pending'
                       AND ahead.claim_priority > 0 AND (ahead.claim_priority > 0 AND ahead.last_stop::jsonb->>'kind' = 'parked') IS NOT TRUE
                       AND (ahead.created_at, ahead.seq) < (run_claimable.created_at, run_claimable.seq)
                   ) THEN 1 ELSE 0 END), run_claimable.created_at, run_claimable.seq) END))))
         OFFSET 0) $$;

CREATE OR REPLACE FUNCTION public.claim_runs(lease_until bigint, worker text, now bigint, lim integer) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ WITH picked AS (
         SELECT candidate.tenant_id, candidate.id FROM runs candidate, run_claimable(candidate.tenant_id, candidate.session_id, candidate.status, candidate.retry_after, candidate.claim_priority, candidate.last_stop, candidate.created_at, candidate.seq, $3, false)
         WHERE candidate.tenant_id IN (SELECT qm_serving_tenants())
         ORDER BY candidate.claim_priority ASC, candidate.created_at ASC, candidate.seq ASC FOR UPDATE OF candidate SKIP LOCKED LIMIT $4
       )
       UPDATE runs SET status='running', lease_token=gen_random_uuid()::text, lease_expires_at=$1, worker_id=$2,
         attempts=attempts+1, started_at=COALESCE(started_at,$3)
       FROM picked WHERE runs.tenant_id = picked.tenant_id AND runs.id = picked.id RETURNING runs.tenant_id, runs.id $_$;

CREATE OR REPLACE FUNCTION public.claim_waiting_runs(created_before bigint, now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT candidate.tenant_id, candidate.id FROM runs candidate, run_claimable(candidate.tenant_id, candidate.session_id, candidate.status, candidate.retry_after, candidate.claim_priority, candidate.last_stop, candidate.created_at, candidate.seq, $2, false)
       WHERE candidate.tenant_id IN (SELECT qm_serving_tenants())
         AND candidate.claim_priority = 0 AND candidate.created_at <= $1 LIMIT 1 $_$;
