SET LOCAL lock_timeout = '5s';

CREATE TABLE public.file_edit_blobs (
  tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL REFERENCES public.tenants(id),
  blob_key text NOT NULL,
  reclaim_after bigint NOT NULL,
  claim_token uuid,
  PRIMARY KEY (tenant_id, blob_key),
  CONSTRAINT file_edit_blobs_key_namespace CHECK (
    starts_with(blob_key, 'files/edits/' || replace(tenant_id::text, '-', '') || '/')
    AND length(blob_key) = 77
    AND ltrim(substr(blob_key, 46), '0123456789abcdef') = ''
  )
);

CREATE INDEX file_edit_blobs_reclaim
  ON public.file_edit_blobs (tenant_id, reclaim_after, blob_key);

ALTER TABLE public.file_edit_blobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.file_edit_blobs
  USING (tenant_id = public.qm_bound_tenant())
  WITH CHECK (tenant_id = public.qm_bound_tenant());

CREATE UNIQUE INDEX file_artifacts_edit_blob_unique
  ON public.file_artifacts (tenant_id, blob_key)
  WHERE starts_with(blob_key, 'files/edits/');

CREATE FUNCTION public.retire_file_edit_blob() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF OLD.blob_key IS NOT NULL
     AND starts_with(OLD.blob_key, 'files/edits/' || replace(OLD.tenant_id::text, '-', '') || '/')
     AND (TG_OP = 'DELETE' OR OLD.blob_key IS DISTINCT FROM NEW.blob_key) THEN
    INSERT INTO public.file_edit_blobs (tenant_id, blob_key, reclaim_after)
    VALUES (
      OLD.tenant_id,
      OLD.blob_key,
      floor(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint + 900000
    )
    ON CONFLICT (tenant_id, blob_key) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER file_artifacts_retire_edit_blob
  AFTER UPDATE OF blob_key OR DELETE ON public.file_artifacts
  FOR EACH ROW
  EXECUTE FUNCTION public.retire_file_edit_blob();

CREATE FUNCTION public.complete_published_file_upload() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  UPDATE public.file_uploads
     SET state = 'complete'
   WHERE tenant_id = NEW.tenant_id
     AND id = NEW.id
     AND state = 'completing'
     AND actor_id = NEW.created_by
     AND data->>'scopeId' = NEW.owner_scope_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER file_artifacts_complete_upload
  AFTER INSERT ON public.file_artifacts
  FOR EACH ROW
  WHEN (NEW.blob_key = 'files/uploads/' || NEW.id)
  EXECUTE FUNCTION public.complete_published_file_upload();

CREATE FUNCTION public.claim_reclaimable_file_edit_blobs()
  RETURNS TABLE(tenant_id uuid, id text)
  LANGUAGE sql SECURITY DEFINER
  SET search_path TO 'public', 'pg_temp'
AS $_$
  WITH due AS (
    SELECT b.tenant_id, b.blob_key
    FROM public.qm_serving_tenants() AS st(tenant_id)
    CROSS JOIN LATERAL (
      SELECT f.tenant_id, f.blob_key, f.reclaim_after
      FROM public.file_edit_blobs f
      WHERE f.tenant_id = st.tenant_id
        AND f.reclaim_after <= floor(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint
      ORDER BY f.reclaim_after, f.blob_key
      FOR UPDATE OF f SKIP LOCKED
      LIMIT 100
    ) b
    ORDER BY b.reclaim_after, b.tenant_id, b.blob_key
    LIMIT 100
  )
  UPDATE public.file_edit_blobs target
     SET reclaim_after = floor(EXTRACT(EPOCH FROM statement_timestamp()) * 1000)::bigint + 60000,
         claim_token = gen_random_uuid()
    FROM due
   WHERE target.tenant_id = due.tenant_id
     AND target.blob_key = due.blob_key
   RETURNING target.tenant_id, target.blob_key || ' ' || target.claim_token::text AS id
$_$;

UPDATE public.file_uploads u
   SET state = 'complete'
  FROM public.file_artifacts f
 WHERE u.tenant_id = f.tenant_id
   AND u.id = f.id
   AND u.state = 'completing'
   AND f.blob_key = 'files/uploads/' || f.id
   AND u.actor_id = f.created_by
   AND u.data->>'scopeId' = COALESCE(f.created_in_scope, f.owner_scope_id);
