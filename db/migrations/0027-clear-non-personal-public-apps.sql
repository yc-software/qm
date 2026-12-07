UPDATE deployments
SET json = json - 'public'
WHERE (json ->> 'public') = 'true'
  AND COALESCE(json ->> 'ownerScopeId', '') NOT LIKE 'personal:%';
