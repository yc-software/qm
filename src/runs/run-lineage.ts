export const runLineage = (start: string) => `work AS (
           SELECT r.tenant_id, r.id, NULL::text AS child, r.request::jsonb AS req FROM ${start}
           UNION
           SELECT r.tenant_id, r.id, w.id, r.request::jsonb FROM work w
           LEFT JOIN run_signals s ON s.tenant_id=w.tenant_id AND s.run_id=w.id AND s.kind='steer' AND s.replay_outcome IS NULL
             AND (s.payload->'request'->>'spawned')::boolean
           JOIN runs r ON r.tenant_id=w.tenant_id AND r.id IN
             (w.req->>'delegatingRunId', w.req->>'continuesRunId', s.payload->'request'->>'delegatingRunId')
         )`;
