-- pgbench script: each of the N client sessions becomes service_role, opens a transaction, blocks on the
-- shared advisory lock until harness.gate() lets everyone go, then makes its call.
SET ROLE service_role;
BEGIN;
SELECT pg_advisory_xact_lock_shared(4242);
SELECT harness.go(:scn, :client_id);
END;
