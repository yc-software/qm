CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS file_artifacts_edit_blob_unique
  ON public.file_artifacts (tenant_id, blob_key)
  WHERE starts_with(blob_key, 'files/edits/');
