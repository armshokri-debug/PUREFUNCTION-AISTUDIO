-- Run after restoring the reviewed public/private schema DDL, before Phase 1
-- and tenant-plane.sql. Supabase system schemas must already be initialized.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
DECLARE relation record;
DECLARE populated boolean;
BEGIN
  IF to_regclass('public.organizations') IS NOT NULL OR to_regclass('pf_platform.tenants') IS NOT NULL THEN
    RAISE EXCEPTION 'expected fresh schema-only application target' USING ERRCODE='55000';
  END IF;
  LOCK TABLE auth.users, storage.objects IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS(SELECT 1 FROM auth.users) OR EXISTS(SELECT 1 FROM storage.objects) THEN
    RAISE EXCEPTION 'target has Auth accounts or Storage objects' USING ERRCODE='55000';
  END IF;
  FOR relation IN SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname IN ('public','private') AND c.relkind IN ('r','p')
    ORDER BY n.nspname,c.relname
  LOOP
    EXECUTE format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE',relation.nspname,relation.relname);
    EXECUTE format('SELECT EXISTS(SELECT 1 FROM %I.%I)',relation.nspname,relation.relname) INTO populated;
    IF populated THEN
      RAISE EXCEPTION 'target contains inherited data in %.%',relation.nspname,relation.relname USING ERRCODE='55000';
    END IF;
  END LOOP;
END $guard$;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION private.on_auth_user_created();
COMMIT;
