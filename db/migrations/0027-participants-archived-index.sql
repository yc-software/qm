CREATE INDEX CONCURRENTLY IF NOT EXISTS participants_archived_by_principal ON public.participants USING btree (principal_id, session_id) WHERE archived;
