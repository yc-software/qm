SET LOCAL lock_timeout = '5s';

DROP FUNCTION IF EXISTS public.claim_approval_grants_tenants_by_actorid(text);
DROP STATISTICS IF EXISTS public.approval_grants_actorid_stats;
DROP INDEX IF EXISTS public.approval_grants_actorid_fold;
DROP INDEX IF EXISTS public.approval_grants_actorid_unicode;
