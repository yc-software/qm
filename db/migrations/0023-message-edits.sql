SET LOCAL lock_timeout = '5s';
ALTER TABLE items ADD COLUMN target_seq bigint;
ALTER TABLE items DROP CONSTRAINT items_text_kind;
ALTER TABLE items ADD CONSTRAINT items_text_kind CHECK (text IS NULL OR kind IN ('UserMessage', 'SteeringMessage', 'AgentMessage', 'Reasoning', 'ToolResult', 'Error', 'ContextCompaction', 'Retraction')) NOT VALID;
ALTER TABLE items ADD CONSTRAINT items_target_seq_kind CHECK (target_seq IS NULL OR kind = 'Retraction') NOT VALID;
