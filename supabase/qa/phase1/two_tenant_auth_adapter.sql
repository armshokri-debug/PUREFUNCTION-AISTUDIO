-- Disposable two-tenant acceptance only; never apply to a live project.
-- Synthetic fixture adapter: committed core Auth hook, not Production DDL.
-- The commercial platform test uses the same allowlist table contract.
CREATE TABLE private.coach_allowlist(email text PRIMARY KEY);

-- Test-only identity probe: verifies the same JWT predicates used by the clients INSERT policy.
CREATE FUNCTION public.pf_test_auth_context() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS
'SELECT jsonb_build_object(
  ''uid'', auth.uid(),
  ''role'', (SELECT p.role FROM public.profiles p WHERE p.id=auth.uid()),
  ''basic_is_coach'', private.basic_is_coach(),
  ''email_confirmed'', EXISTS(SELECT 1 FROM auth.users u WHERE u.id=auth.uid() AND u.email_confirmed_at IS NOT NULL)
)';
REVOKE ALL ON FUNCTION public.pf_test_auth_context() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pf_test_auth_context() TO authenticated;

-- Restore the catalog-captured owner guards omitted from the compact baseline fixture.
CREATE FUNCTION private.basic_set_client_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS
'BEGIN
  IF NOT private.basic_is_coach() THEN RAISE EXCEPTION ''Verified coach required'' USING ERRCODE=''42501''; END IF;
  IF NEW.coach_id IS NOT NULL AND NEW.coach_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION ''Cannot create a client for another coach'' USING ERRCODE=''42501'';
  END IF;
  NEW.coach_id := auth.uid();
  RETURN NEW;
END;';
REVOKE ALL ON FUNCTION private.basic_set_client_owner() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.basic_set_client_owner() TO authenticated;
CREATE TRIGGER basic_owner_on_insert BEFORE INSERT ON public.clients
FOR EACH ROW EXECUTE FUNCTION private.basic_set_client_owner();

CREATE FUNCTION private.basic_owner_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS
'BEGIN
  IF NEW.coach_id IS DISTINCT FROM OLD.coach_id THEN
    RAISE EXCEPTION ''Client owner is immutable'' USING ERRCODE=''42501'';
  END IF;
  RETURN NEW;
END;';
REVOKE ALL ON FUNCTION private.basic_owner_immutable() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.basic_owner_immutable() TO authenticated;
CREATE TRIGGER basic_owner_on_update BEFORE UPDATE ON public.clients
FOR EACH ROW EXECUTE FUNCTION private.basic_owner_immutable();

create function private.link_user(uid uuid, user_email text, user_name text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  coach_email text;
  cid text;
  cname text;
begin
  if exists (select 1 from public.profiles where id = uid) then
    return;
  end if;
  select value into coach_email from private.settings where key = 'coach_email';
  if coach_email is not null and lower(user_email) = lower(coach_email) then
    insert into public.profiles (id, role, display_name)
    values (uid, 'coach', coalesce(nullif(user_name, ''), split_part(user_email, '@', 1)));
    return;
  end if;
  select c.id, c.data->>'name' into cid, cname
  from public.clients c
  where lower(c.email) = lower(user_email)
  limit 1;
  if cid is not null then
    insert into public.profiles (id, role, display_name, client_id)
    values (uid, 'client', coalesce(cname, split_part(user_email, '@', 1)), cid);
  end if;
end;
$$;

create function private.on_auth_user_created() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.link_user(new.id, new.email, new.raw_user_meta_data->>'display_name');
  return new;
end;
$$;

REVOKE ALL ON FUNCTION private.link_user(uuid,text,text), private.on_auth_user_created() FROM PUBLIC, anon, authenticated;
