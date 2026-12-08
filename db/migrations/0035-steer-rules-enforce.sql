DELETE FROM decision_rules r
WHERE r.hook = 'steer'
  AND r.mode <> 'enforce'
  AND (
    r.mode = 'off'
    OR EXISTS (
      SELECT 1 FROM decision_rules e
      WHERE e.tenant_id = r.tenant_id AND e.hook = 'steer' AND e.mode = 'enforce'
    )
    OR r.rule_id <> (
      SELECT min(o.rule_id) FROM decision_rules o
      WHERE o.tenant_id = r.tenant_id AND o.hook = 'steer' AND o.mode = 'observe'
    )
  );

UPDATE decision_rules SET mode = 'enforce' WHERE hook = 'steer' AND mode = 'observe';
