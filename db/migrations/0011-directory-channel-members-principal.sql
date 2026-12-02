CREATE INDEX CONCURRENTLY IF NOT EXISTS directory_channel_members_principal ON public.directory_channel_members USING btree (org_id, principal_id, channel_id);
