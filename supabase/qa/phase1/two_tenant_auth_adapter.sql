-- Disposable two-tenant acceptance only; never apply to a live project.
-- Synthetic fixture adapter: committed core Auth hook, not Production DDL.
-- The commercial platform test uses the same allowlist table contract.
CREATE TABLE private.coach_allowlist(email text PRIMARY KEY);

-- Test-only identity probe: verifies the same JWT predicates used by the clients INSERT policy.
CREATE FUNCTION public.pf_test_auth_context() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $
  SELECT jsonb_build_object(
    'uid', auth.uid(),
    'role', (SELECT p.role FROM public.profiles p WHERE p.id=auth.uid()),
    'basic_is_coach', private.basic_is_coach(),
    'email_confirmed', EXISTS(SELECT 1 FROM auth.users u WHERE u.id=auth.uid() AND u.email_confirmed_at IS NOT NULL)
  );
$;
GRANT EXECUTE ON FUNCTION public.pf_test_auth_context() TO authenticated;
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
