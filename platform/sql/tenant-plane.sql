-- Dedicated PostgreSQL database for a new organization.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
\ir tenant-plane-core.sql
COMMIT;
