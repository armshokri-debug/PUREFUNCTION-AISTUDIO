-- Isolated baseline fixture for the Phase 1 proposal. Synthetic only: no real
-- account, no production row, no credential. It mirrors the parts of the live
-- shape the proposal depends on, including the current coach-wide read that
-- Phase 1b will narrow.
create schema if not exists auth;
create schema if not exists private;

do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;

create table auth.users (
  id uuid primary key,
  email text,
  email_confirmed_at timestamptz,
  is_anonymous boolean not null default false
);

create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;

create table private.settings (key text primary key, value text not null);
insert into private.settings values ('coach_email', 'head@qa.invalid');

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('coach','client','archived_coach','removed_coach')),
  display_name text not null default '',
  client_id text
);

create table public.clients (
  id text primary key,
  email text not null default '',
  coach_id uuid not null references auth.users(id),
  data jsonb not null,
  updated_at timestamptz not null default now()
);

create table public.workouts (
  id text primary key,
  client_id text not null references public.clients(id) on delete cascade,
  date date not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  unique (client_id, date)
);

create table public.program_templates (
  id text primary key,
  owner_id uuid not null references auth.users(id),
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.coach_notes_secure (
  id text primary key,
  client_id text not null references public.clients(id) on delete cascade,
  date date not null,
  text text not null,
  shared boolean not null default false
);

create function private.is_coach() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'coach');
$$;

create function private.my_client_id() returns text
language sql stable security definer set search_path = '' as $$
  select client_id from public.profiles where id = auth.uid() and role = 'client';
$$;

alter table public.profiles enable row level security;
alter table public.clients enable row level security;
alter table public.workouts enable row level security;
alter table public.program_templates enable row level security;
alter table public.coach_notes_secure enable row level security;

-- The current posture: any coach reads and writes every client. Phase 1b narrows
-- these; the proposal deliberately does not replace them.
create policy "profiles read" on public.profiles for select to authenticated
  using (id = auth.uid() or private.is_coach());
create policy "clients read" on public.clients for select to authenticated
  using (private.is_coach() or id = private.my_client_id());
create policy "clients update" on public.clients for update to authenticated
  using (private.is_coach() or id = private.my_client_id());
create policy "workouts read" on public.workouts for select to authenticated
  using (private.is_coach() or client_id = private.my_client_id());
create policy "workouts insert" on public.workouts for insert to authenticated
  with check (private.is_coach() or client_id = private.my_client_id());
create policy "workouts update" on public.workouts for update to authenticated
  using (private.is_coach() or client_id = private.my_client_id());
create policy "workouts delete" on public.workouts for delete to authenticated
  using (private.is_coach());
create policy "clients delete" on public.clients for delete to authenticated
  using (private.is_coach());
create policy "templates read" on public.program_templates for select to authenticated
  using (private.is_coach());
create policy "templates insert" on public.program_templates for insert to authenticated
  with check (private.is_coach());

grant usage on schema public, private, auth to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant execute on function private.is_coach(), private.my_client_id() to authenticated;

-- Synthetic identities and records only.
insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000000001', 'head@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000002', 'trainer.a@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000003', 'trainer.b@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000004', 'client.a@qa.invalid', now()),
  ('00000000-0000-4000-8000-000000000005', 'client.b@qa.invalid', now());

insert into public.profiles (id, role, display_name, client_id) values
  ('00000000-0000-4000-8000-000000000001', 'coach', 'Head', null),
  ('00000000-0000-4000-8000-000000000002', 'coach', 'Trainer A', null),
  ('00000000-0000-4000-8000-000000000003', 'coach', 'Trainer B', null),
  ('00000000-0000-4000-8000-000000000004', 'client', 'Client A', 'client-a'),
  ('00000000-0000-4000-8000-000000000005', 'client', 'Client B', 'client-b');

insert into public.clients (id, email, coach_id, data) values
  ('client-a', 'client.a@qa.invalid', '00000000-0000-4000-8000-000000000002', '{"name":"Synthetic A"}'::jsonb),
  ('client-b', 'client.b@qa.invalid', '00000000-0000-4000-8000-000000000003', '{"name":"Synthetic B"}'::jsonb);

insert into public.workouts (id, client_id, date, data) values
  ('wo-a-1', 'client-a', '2026-12-01', '{"status":"planned","title":"Synthetic"}'::jsonb),
  ('wo-b-1', 'client-b', '2026-12-01', '{"status":"planned","title":"Synthetic"}'::jsonb);

insert into public.program_templates (id, owner_id, data) values
  ('tpl-a', '00000000-0000-4000-8000-000000000002', '{"name":"Synthetic template"}'::jsonb);

insert into public.coach_notes_secure (id, client_id, date, text) values
  ('note-a', 'client-a', '2026-12-01', 'Synthetic note');
