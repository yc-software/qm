SET LOCAL lock_timeout = '5s';

UPDATE public.channel_messages m
   SET raw = jsonb_strip_nulls(jsonb_build_object(
         'type', 'message',
         'ts', m.ts,
         'subtype', NULLIF(m.subtype, ''),
         'text', replace(replace(replace(m.text, '&', '&amp;'), '<', '&lt;'), '>', '&gt;'),
         'thread_ts', m.sub,
         'user', m.author_id,
         'username', m.author_name,
         'bot_id', m.bot_id,
         'files', (
           SELECT jsonb_agg(jsonb_build_object('id', f.file_id, 'name', f.name, 'title', f.title, 'mimetype', f.mimetype, 'size', f.size) ORDER BY f.file_id)
             FROM public.channel_files f
            WHERE f.tenant_id = m.tenant_id
              AND f.org_id = m.org_id
              AND f.surface = m.surface
              AND f.account = m.account
              AND f.container = m.container
              AND f.ts = m.ts
         )
       ))
 WHERE m.raw IS NULL
   AND m.surface = 'slack'
   AND (m.author_id IS NOT NULL OR m.bot_id IS NOT NULL OR m.text <> '');
