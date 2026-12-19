SET LOCAL lock_timeout = '5s';

ALTER TABLE public.runs ADD COLUMN report_to text;

CREATE INDEX idx_runs_pending_reports ON public.runs USING btree (id)
  WHERE status IN ('done','failed') AND returned_at IS NULL AND report_to IS NOT NULL;

CREATE OR REPLACE FUNCTION public.claim_pending_returns(lim integer, after_id text, now bigint) RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $_$ SELECT tenant_id, id FROM (SELECT * FROM (
           SELECT * FROM runs WHERE status IN ('done','failed') AND returned_at IS NULL
           AND session_id LIKE 'agent:main:subagent:%' AND id > $2
           UNION
           SELECT * FROM runs WHERE status IN ('done','failed') AND returned_at IS NULL
           AND report_to IS NOT NULL AND id > $2
           UNION
           SELECT child.* FROM runs wake JOIN runs child
           ON child.tenant_id = wake.tenant_id AND child.id = substring(wake.idempotency_key FROM length('subagent-return:') + 1)
           WHERE wake.status = 'pending' AND wake.attempts = 0 AND wake.turn_user_seq IS NULL
           AND wake.idempotency_key LIKE 'subagent-return:%'
           AND child.status IN ('done','failed')
           AND (child.session_id LIKE 'agent:main:subagent:%' OR child.report_to IS NOT NULL)
           AND child.id > $2
         ) pending) due WHERE retry_after <= $3 AND due.tenant_id IN (SELECT qm_serving_tenants()) ORDER BY id LIMIT $1 $_$;
