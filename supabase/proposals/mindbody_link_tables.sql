-- PROPOSAL ONLY. Not a migration. Do not apply without explicit owner approval.
-- Mindbody link + sync audit tables for the read-only prototype.
-- Design: docs/MINDBODY_INTEGRATION.md

create table if not exists public.mindbody_client_links (
  app_client_id text primary key references public.clients(id) on delete cascade,
  mindbody_client_id text not null unique,
  matched_via text not null check (matched_via in ('email', 'manual')),
  confirmed_by uuid references auth.users(id),
  confirmed_at timestamptz not null default now(),
  last_seen_at timestamptz
);

create table if not exists public.mindbody_sync_runs (
  id bigint generated always as identity primary key,
  action text not null,
  mode text not null check (mode in ('mock', 'sandbox', 'live')),
  ok boolean not null,
  record_count integer,
  error_code text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

alter table public.mindbody_client_links enable row level security;
alter table public.mindbody_sync_runs enable row level security;

-- Coach-only. Clients never read sync internals; a future client-facing view
-- (own classes/appointments) must be a separate narrow projection.
create policy "mindbody links coach only" on public.mindbody_client_links
  for all to authenticated
  using ((select private.is_coach()))
  with check ((select private.is_coach()));

create policy "mindbody sync runs coach only" on public.mindbody_sync_runs
  for select to authenticated
  using ((select private.is_coach()));
-- Writes to sync runs happen only via service-role Edge Function (bypasses RLS).
