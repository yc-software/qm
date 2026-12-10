SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS file_artifacts_complete_upload ON public.file_artifacts;

CREATE TRIGGER file_artifacts_complete_upload
  AFTER INSERT ON public.file_artifacts
  FOR EACH ROW
  WHEN (NEW.blob_key = 'files/uploads/' || replace(NEW.tenant_id::text, '-', '') || '/' || NEW.id)
  EXECUTE FUNCTION public.complete_published_file_upload();

UPDATE public.file_uploads
   SET state = 'failed'
 WHERE state IN ('pending', 'completing', 'aborting');
