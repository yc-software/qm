SET LOCAL lock_timeout = '5s';

UPDATE public.session_llm_requests
   SET usage_json = jsonb_set(usage_json::jsonb, '{costUsd}', '0')::text
 WHERE (usage_json LIKE '%"costUsd":-%' OR usage_json LIKE '%"costUsd": -%')
   AND CASE
         WHEN NOT pg_input_is_valid(usage_json, 'jsonb') THEN false
         WHEN jsonb_typeof(usage_json::jsonb -> 'costUsd') IS DISTINCT FROM 'number' THEN false
         ELSE (usage_json::jsonb ->> 'costUsd')::double precision < 0
       END;
