UPDATE decision_rules r
SET mode = CASE
  WHEN NOT EXISTS (
    SELECT 1 FROM decision_rules e
    WHERE e.tenant_id = r.tenant_id AND e.hook = 'steer' AND e.mode = 'enforce'
  )
  AND r.rule_id = (
    SELECT min(o.rule_id) FROM decision_rules o
    WHERE o.tenant_id = r.tenant_id AND o.hook = 'steer' AND o.mode = 'observe'
  )
  THEN 'enforce'
  ELSE 'off'
END
WHERE r.hook = 'steer' AND r.mode = 'observe';
