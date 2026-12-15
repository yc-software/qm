DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'pgboss' AND table_name = 'queue' AND column_name = 'notify'
  ) THEN
    EXECUTE 'UPDATE pgboss.queue SET notify = true WHERE name = ''slack-delivery'' AND NOT notify';
  END IF;
END $$;
