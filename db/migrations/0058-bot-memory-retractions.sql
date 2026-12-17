CREATE FUNCTION public.bot_memory_note_revision() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    target bigint := NEW.target_seq;
    at_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
    IF target IS NULL AND NEW.body ? 'ts' THEN
        SELECT i.seq INTO target FROM public.items i
         WHERE i.tenant_id = NEW.tenant_id AND i.session_id = NEW.session_id AND i.kind = 'UserMessage'
           AND i.external_id = NEW.body->>'ts'
         ORDER BY i.seq LIMIT 1;
    END IF;
    IF target IS NULL THEN
        RETURN NULL;
    END IF;
    WITH touched AS (
        UPDATE public.bot_memory_cursors c SET noted_seq = GREATEST(c.noted_seq, NEW.seq), noted_at = at_ms
         WHERE c.tenant_id = NEW.tenant_id AND c.session_id = NEW.session_id AND target = ANY(c.eligible_seqs)
        RETURNING c.tenant_id, c.scope_id
    )
    UPDATE public.bot_memory_jobs j
       SET extract_due_at = COALESCE(j.extract_due_at, at_ms + 120000), pending_since = COALESCE(j.pending_since, at_ms)
      FROM touched t WHERE j.tenant_id = t.tenant_id AND j.scope_id = t.scope_id;
    RETURN NULL;
END $$;

CREATE TRIGGER bot_memory_note_revision AFTER INSERT ON public.items
    FOR EACH ROW WHEN ((NEW.kind = 'Retraction'::public.item_kind)) EXECUTE FUNCTION public.bot_memory_note_revision();
