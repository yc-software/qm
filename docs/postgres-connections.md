# PostgreSQL connection ownership

Ordinary queries, including the pg-boss cron queue, share the process-wide query pool for a database URL. When DATABASE_POOL_URL is configured, these queries use transaction pooling. Queue shutdown releases its pool reference without closing other stores' connections. Queue migrations retain pg-boss's single-call transaction boundaries.

Notification subscriptions share one direct connection per database URL per process. Session state, ledger events, run signals, and run streaming register their channels on that connection. Closing a consumer removes its subscription; the last unsubscribe closes the listener. Reconnection restores the active channel set before notifying consumers to resynchronize from durable state. Notifications remain wake-up hints, not durable storage.

Session advisory locks and leader leases continue to use direct session connections. Multiple processes and separate company databases still have separate listeners and pools.

Validate notification delivery, reconnection, and teardown with test/postgres-listener.test.ts against a disposable DATABASE_URL. The race and queue lifecycle tests run with the standard module-mocking test command. scripts/test-pgbouncer.sh exercises queue startup, execution, shutdown, and restart through a one-backend transaction pool.

This removes three notification connections when all four channels are in use, plus pg-boss's independent query pool. It does not promise a fixed total connection count: active queries, session locks, deployment overlap, and pooler replicas still determine server usage.

## Pool sizes

Pools open connections on demand, so a pool's maximum is a ceiling, not a reservation. When a process creates its query or session pool for a direct database URL, it reads `max_connections` and the reserved connection settings from the server and gives itself an equal share of the remaining connections, split evenly between the two pools: `(max_connections - reserved) / DATABASE_POOL_PROCESSES / 2`. That many processes can fill both pools at once without the server refusing a connection. The share is capped by what a process can use: twice WORKERS for the query pool, since each turn holds at most one query connection at a time, and 64 for the session pool.

Set DATABASE_POOL_PROCESSES to the most core processes connected to the database at the same time, counting old and new tasks during a deploy. It defaults to 2, one process plus its replacement; a deployment that runs more processes than this can open more connections than the server allows, so set it on any deployment with several replicas or tasks. Pools are per database URL, so when several databases share one server, count each process once per database.

A query pool behind DATABASE_POOL_URL keeps 20 connections, because the transaction pooler enforces its own client and backend limits. If the server's settings can't be read, a pool keeps 20 query or 64 session connections.

## Read replica

Set DATABASE_READ_URL to a read replica of DATABASE_URL (same database name) to move lag-tolerant reads off the primary. `createPgReadPool` returns a pool on the replica, or the primary's own shared pool when DATABASE_READ_URL is unset, so the setting is optional and removing it rolls routing back. Today the replica serves spend and usage reports (including spend-limit checks), admin session listings and counts, user activity for the retention and users reports, and the admin error, egress and credential-usage listings. Writes, transactions, locks, notifications and any read of a row the caller just wrote stay on the primary. Replica reads can trail the primary by replication lag, so admin listings may briefly omit the newest events.
