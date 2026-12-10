SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS file_artifacts_complete_upload ON public.file_artifacts;

CREATE TRIGGER file_artifacts_complete_upload
  AFTER INSERT ON public.file_artifacts
  FOR EACH ROW
  WHEN (
    NEW.blob_key = 'files/uploads/' || replace(NEW.tenant_id::text, '-', '') || '/' || NEW.id
    OR NEW.blob_key = 'files/uploads/' || NEW.id
  )
  EXECUTE FUNCTION public.complete_published_file_upload();

UPDATE public.file_uploads
   SET data = data || jsonb_build_object('blobKey', 'files/uploads/' || id)
 WHERE NOT (data ? 'blobKey');
