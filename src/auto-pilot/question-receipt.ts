import { rejectedBeforeSend } from "../agent/agent-tools/surface-validation.ts";
import { batchPostMessageArgs } from "../slack/delivery.ts";
import { slackPostText } from "../slack/messaging.ts";
import { blocksWithContext } from "../slack/mrkdwn.ts";

export function singleSlackPost(raw: string) {
  const text = slackPostText(raw);
  const args = { channel: "", text };
  return (
    !!text.trim() &&
    batchPostMessageArgs(args).length === 1 &&
    batchPostMessageArgs({ ...args, blocks: blocksWithContext(text, []) }).length === 1
  );
}

const card = (row: "x" | "d") =>
  `(${row}.destination ?| ARRAY['keychainAskId','commandApprovalId','deploymentAccess'])`;
const dmRoute = "^dm:D[A-Z0-9]+(:[0-9]+[.][0-9]+)?$";
const separateRoute = (
  route: "c.route" | "substr(x.recipient_thread_ref,4)" | "(x.destination->>'target')",
) => `(${route} ~ '^[CDG][A-Z0-9]+(:[0-9]+[.][0-9]+)?$'
  AND d.route ~ '^[CDG][A-Z0-9]+(:[0-9]+[.][0-9]+)?$'
  AND (split_part(${route},':',1)<>split_part(d.route,':',1)
    OR (split_part(${route},':',2)<>'' AND split_part(d.route,':',2)<>'' AND ${route}<>d.route)))`;

export const questionReceipt = `(
  WITH transcript AS (
    SELECT i.seq,i.turn_id,i.kind,i.call_id,i.created_at,i.body,i.text,i.variant,i.is_error
    FROM items i WHERE i.tenant_id=$1 AND i.session_id=b.session
      AND i.kind IN ('UserMessage','SteeringMessage','Retraction','ToolCall','ToolResult','AgentMessage','Error')
      AND i.seq>(q.json->'boundary'->>'seq')::bigint AND i.seq<b.reply_seq
  ), posts AS (
    SELECT i.seq, i.turn_id, i.kind, i.call_id, i.created_at,i.body,
      CASE WHEN i.kind='AgentMessage' THEN i.text ELSE i.body->>'text' END AS text
    FROM transcript i WHERE (i.kind='AgentMessage' AND i.variant IS NULL AND i.text IS NOT NULL)
        OR (i.kind='ToolCall' AND i.body->>'action' IN ('post','reach'))
  ), unique_calls AS (
    SELECT call_id FROM transcript WHERE kind IN ('ToolCall','ToolResult') AND call_id<>'' GROUP BY call_id
    HAVING count(*) FILTER (WHERE kind='ToolCall')=1 AND count(*) FILTER (WHERE kind='ToolResult')=1
  ), confirmed AS (
    SELECT p.seq,t.seq AS result,d.id,d.attachments,d.message_ts,d.delivered_at,d.destination,d.recipient_thread_ref,
      CASE WHEN d.destination->>'type'='principal' THEN substr(d.recipient_thread_ref,4) ELSE d.destination->>'target' END AS route
    FROM posts p JOIN transcript t ON p.kind='ToolCall' AND t.turn_id=p.turn_id AND t.kind='ToolResult' AND t.call_id=p.call_id AND t.seq>p.seq
    JOIN deliveries d ON d.tenant_id=$1 AND d.id=t.body->>'deliveryId'
    JOIN unique_calls u ON u.call_id=p.call_id
    WHERE t.is_error IS NOT TRUE
      AND t.body @> '{"ok":true}' AND NOT (t.body ? 'interrupted')
      AND t.body->>'action'=p.body->>'action'
      AND (d.text=p.text OR p.body->>'action'='reach')
      AND ((d.attachments IS NULL AND NOT (p.body ? 'files') AND NOT (t.body ? 'files')) OR
        (p.body->>'action'='reach' AND NOT (d.destination @> '{"broadcast":true}')
          AND NOT (p.body @> '{"broadcast":true}') AND CASE WHEN jsonb_typeof(d.attachments)='array' THEN
            jsonb_array_length(d.attachments)>0 AND p.body->'files'=to_jsonb(jsonb_array_length(d.attachments))
            AND t.body->'files'=(SELECT jsonb_agg(f - 'blobId' - 'artifactViewerId' ORDER BY idx)
              FROM jsonb_array_elements(d.attachments) WITH ORDINALITY files(f,idx)
              WHERE jsonb_typeof(f)='object')
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.attachments) f
              WHERE (jsonb_typeof(f->'blobId')='string' AND f->>'blobId'<>''
                AND jsonb_typeof(f->'name')='string' AND jsonb_typeof(f->'mimetype')='string'
                AND jsonb_typeof(f->'sizeBytes')='number') IS NOT TRUE) END))
      AND NOT starts_with(d.idempotency_key,'run:') AND NOT ${card("d")}
      AND NOT (d.destination ?| ARRAY['edit','delete','react','pin','editRef'])
      AND ((d.destination->>'type' IN ('slack','group') AND d.message_ts<>'') OR
        (d.destination->>'type'='principal' AND p.body->>'action'='reach'
          AND d.recipient_thread_ref ~ '${dmRoute}'))
      AND d.provenance->>'sourceSessionId'=b.session
      AND d.provenance->>'sourceThreadRef'=q.json->>'threadRef' AND d.provenance->>'sourceRunId'=p.turn_id::text
      AND NOT d.shadow AND d.failed_reason IS NULL AND d.expired_at IS NULL
      AND d.created_at>=(q.json->>'at')::bigint AND d.delivered_at BETWEEN d.created_at AND b.replied
      AND (NOT (t.body ? 'ts') OR t.body->>'ts'=d.message_ts)
  )
  SELECT jsonb_build_object('seq',p.seq,'digest',encode(sha256(convert_to(p.text,'UTF8')),'hex'),
    'delivery',d.id,'ts',d.message_ts,'result',d.result,'deliveredAt',d.delivered_at)
  FROM posts p JOIN runs r ON r.tenant_id=$1 AND r.id=p.turn_id::text
  LEFT JOIN confirmed d ON d.seq=p.seq
  WHERE q.json->'boundary'->>'session'=b.session
    AND NOT EXISTS (SELECT 1 FROM transcript WHERE kind IN ('UserMessage','SteeringMessage','Retraction','Error') OR variant='files_delivered')
    AND NOT EXISTS (
      SELECT 1 FROM transcript t WHERE t.kind='ToolResult'
        AND (t.body->>'action' IN ('post','reach','edit','delete') OR t.body ? 'deliveryId')
        AND NOT (t.is_error IS TRUE AND t.body IN (SELECT value FROM jsonb_array_elements('${JSON.stringify(rejectedBeforeSend).replaceAll("'", "''")}'::jsonb)))
        AND NOT EXISTS (SELECT 1 FROM transcript a JOIN unique_calls u ON u.call_id=a.call_id
          WHERE a.kind='ToolCall' AND a.turn_id=t.turn_id AND a.call_id=t.call_id AND a.seq<t.seq
            AND a.body->>'action'=t.body->>'action')
    )
    AND NOT EXISTS (
      SELECT 1 FROM deliveries x WHERE x.tenant_id=$1 AND x.destination->>'type'='web'
        AND (x.destination->>'target'=r.session_id OR (x.destination->'webTranscript'->>'kind'='slack_reply'
              AND x.destination->'webTranscript'->>'sessionId'=b.session))
        AND (r.request::jsonb->>'surface'='web' AND x.provenance->>'sourceRunId'=r.id
          AND x.provenance->>'sourceSessionId'=b.session AND x.provenance->>'sourceThreadRef'=r.session_id
          AND x.provenance->>'sourceAssistantEntrySeq'=p.seq::text AND x.text=p.text
          AND x.attachments IS NULL AND NOT (x.destination ? 'webTranscript')
          AND x.idempotency_key='run:'||r.id) IS NOT TRUE
        AND LEAST(x.created_at,x.delivered_at)<=b.replied
        AND (x.delivered_at IS NULL OR x.delivered_at>=(q.json->>'at')::bigint)
    )
    AND NOT EXISTS (
      SELECT 1 FROM deliveries x WHERE x.tenant_id=$1 AND ${card("x")}
        AND x.idempotency_key IS DISTINCT FROM 'ask:'||(x.destination->>'keychainAskId')||':resolved'
        AND LEAST(x.created_at,x.delivered_at)<=b.replied
        AND (x.delivered_at IS NULL OR x.delivered_at>=(q.json->>'at')::bigint)
        AND ((x.destination->>'type'='principal' AND NOT EXISTS (
          SELECT 1 FROM user_links recipient JOIN user_links owner ON owner.tenant_id=recipient.tenant_id
          WHERE recipient.tenant_id=$1 AND recipient.alias_id=x.destination->>'target'
            AND owner.alias_id=q.json->>'actorId' AND recipient.user_id<>owner.user_id
        )) OR x.recipient_thread_ref=r.session_id
          OR x.destination->>'target'=r.session_id OR x.provenance->>'sourceSessionId'=b.session)
    )
    AND q.id='chat-pr-question:'||r.id AND r.session_id=q.json->>'threadRef' AND r.status='done'
    AND r.request::jsonb->'actor'->>'id'=q.json->>'actorId'
    AND r.last_stop IS NULL AND r.result::jsonb->>'sessionId'=b.session
    AND NOT (r.result::jsonb ?| ARRAY['stopped','stopScope','pendingApprovals','attachments','retracted'])
    AND p.created_at BETWEEN to_timestamp((q.json->>'at')::bigint/1000.0) AND to_timestamp(b.replied/1000.0)
    AND ((r.request::jsonb->>'surface'='web' AND p.kind='AgentMessage'
      AND NOT EXISTS (
        SELECT 1 FROM posts other LEFT JOIN confirmed c ON c.seq=other.seq WHERE other.seq<>p.seq AND (
          other.body->>'action'='reach' AND c.id IS NOT NULL
          AND c.recipient_thread_ref IS DISTINCT FROM r.session_id AND c.route ~ '^[CDG][A-Z0-9]+(:[0-9]+[.][0-9]+)?$'
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.tenant_id=$1 AND s.id=b.session AND s.surface='web'
            AND s.thread_ref=r.session_id)
        ) IS NOT TRUE
      )
      AND r.result::jsonb->'reply'=to_jsonb(p.text)
      AND r.result::jsonb->>'sourceAssistantEntrySeq'=p.seq::text AND r.result::jsonb->>'status'='ok'
      )
    OR (r.request::jsonb->>'surface'='slack' AND p.body->>'action'='post' AND d.destination->>'type'='slack'
      AND (r.result::jsonb - 'runtime')=jsonb_build_object('status','silent','sessionId',b.session)
      AND d.destination->>'target'=r.request::jsonb->>'deliveryTarget'
      AND NOT EXISTS (
        SELECT 1 FROM transcript a WHERE a.kind='ToolCall' AND a.body->>'action' IN ('edit','delete')
          AND (NULLIF(a.body->>'ref','') IS NULL OR a.body->>'ref'=d.message_ts)
          AND NOT EXISTS (
            SELECT 1 FROM transcript t JOIN unique_calls u ON u.call_id=t.call_id
            JOIN deliveries x ON x.tenant_id=$1 AND x.id=t.body->>'deliveryId'
            WHERE t.kind='ToolResult' AND t.turn_id=a.turn_id AND t.call_id=a.call_id AND t.seq>a.seq
              AND t.body->>'action'=a.body->>'action' AND t.body @> '{"ok":true}' AND t.is_error IS NOT TRUE
              AND NOT (t.body ? 'interrupted') AND x.provenance->>'sourceRunId'=a.turn_id::text
              AND x.provenance->>'sourceSessionId'=b.session AND x.destination->>'type' IN ('slack','group')
              AND x.destination->(a.body->>'action')->>'messageTs'=a.body->>'ref'
              AND x.delivered_at BETWEEN x.created_at AND b.replied AND NOT x.shadow AND x.failed_reason IS NULL AND x.expired_at IS NULL
              AND x.destination->>'target' ~ '^[CDG][A-Z0-9]+(:[0-9]+[.][0-9]+)?$'
              AND split_part(x.destination->>'target',':',1)<>split_part(d.destination->>'target',':',1)
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM posts other LEFT JOIN confirmed c ON c.seq=other.seq WHERE other.seq<>p.seq AND (
            (other.turn_id=p.turn_id AND other.kind='AgentMessage' AND other.seq>d.result
              AND NOT EXISTS (SELECT 1 FROM transcript a WHERE a.kind='AgentMessage' AND a.variant IS NULL AND a.seq>d.result AND a.seq<other.seq)
              AND NOT (other.body ? 'via'))
            OR (c.id<>d.id AND c.recipient_thread_ref IS DISTINCT FROM r.session_id
              AND NOT (other.body @> '{"broadcast":true}') AND NOT (c.destination @> '{"broadcast":true}')
              AND (c.attachments IS NULL OR split_part(c.route,':',1)<>split_part(d.route,':',1))
              AND ${separateRoute("c.route")})
          ) IS NOT TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM deliveries x WHERE x.tenant_id=$1 AND x.id<>d.id
          AND x.idempotency_key IS DISTINCT FROM 'ask:'||(x.destination->>'keychainAskId')||':resolved'
          AND (x.delivered_at IS NULL OR x.delivered_at>=(q.json->>'at')::bigint) AND (
            (LEAST(x.created_at,x.delivered_at)<=b.replied AND NOT x.shadow
              AND (x.recipient_thread_ref=r.session_id OR (x.destination->>'type' IN ('slack','group') AND (
                x.delivered_at BETWEEN x.created_at AND b.replied AND x.message_ts<>''
                AND x.failed_reason IS NULL AND x.expired_at IS NULL
                AND NOT (x.destination ? 'editRef') AND NOT (x.destination @> '{"broadcast":true}')
                AND ${separateRoute("(x.destination->>'target')")}) IS NOT TRUE))
              AND (x.destination ? 'keychainAskId' OR (NOT (x.destination ?| ARRAY['react','pin'])
                AND NULLIF(x.destination->'delete'->>'messageTs','') IS NULL
                AND (x.destination->>'type'='principal' OR NULLIF(x.destination->'edit'->>'messageTs','') IS NULL))))
            OR (x.destination->>'type' IN ('slack','group') AND split_part(x.destination->>'target',':',1)=split_part(d.destination->>'target',':',1)
              AND d.message_ts IN (x.message_ts,x.destination->'edit'->>'messageTs',x.destination->'delete'->>'messageTs',x.destination->>'editRef'))
            OR (x.destination->>'type'='principal' AND r.request::jsonb->'conversation'->>'kind'='dm'
              AND (x.destination->'delete'->>'messageTs'=d.message_ts OR
                ((NOT ${card("x")} AND x.delivered_at BETWEEN x.created_at AND b.replied
                    AND x.failed_reason IS NULL AND x.expired_at IS NULL AND x.recipient_thread_ref ~ '${dmRoute}'
                    AND ${separateRoute("substr(x.recipient_thread_ref,4)")}) IS NOT TRUE
                  AND LEAST(x.created_at,x.delivered_at)<=b.replied
                  AND (x.destination ? 'keychainAskId' OR NULLIF(x.destination->'delete'->>'messageTs','') IS NULL)
                )))
          )
      )))
)`;
