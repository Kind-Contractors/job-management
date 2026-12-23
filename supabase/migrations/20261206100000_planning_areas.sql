-- Routing Planner - planning Areas (written 2026-12-04, NOT yet applied anywhere).
--
-- Luke's master schedule groups jobs into named areas by postcode district (e.g. "London - East: Hackney, Bow & Poplar"
-- = E2/E3/E8/E14). This keeps those areas in JMS: a name, a colour for the map, and the districts it covers. A job's area
-- is worked out from its building's postcode (outward code); proximity grouping (real coordinates) is separate and may
-- put neighbouring buildings from different areas together.
--
-- Additive only: one new table (manager-only RLS) and its updated_at trigger. No existing table, row or policy changes.
-- Rollback: supabase/rollbacks/20261206100000_planning_areas_rollback.sql.

create table public.planning_areas (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  colour text not null default '#1E544B',
  -- Outward postcode districts, upper case without spaces, e.g. {E2,E3,E8,E14} or {EC1,WC1} (EC1 also covers EC1A..EC1Y).
  postcode_districts text[] not null default '{}',
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint planning_areas_name_check check (char_length(btrim(name)) between 1 and 80),
  constraint planning_areas_colour_check check (colour ~ '^#[0-9A-Fa-f]{6}$'),
  -- No subqueries allowed in a CHECK: every element is validated through the joined list (no nulls, each a district).
  constraint planning_areas_districts_check check (
    array_position(postcode_districts, null) is null
    and (cardinality(postcode_districts) = 0
         or array_to_string(postcode_districts, ',') ~ '^[A-Z]{1,2}[0-9][0-9A-Z]?(,[A-Z]{1,2}[0-9][0-9A-Z]?)*$'))
);
create unique index planning_areas_name_key on public.planning_areas (lower(btrim(name)));
comment on table public.planning_areas is
  'Routing: a named planning area (postcode districts + map colour) used to group jobs geographically. Internal only.';

alter table public.planning_areas enable row level security;
create policy manager_full_access on public.planning_areas
  for all using (private.current_app_role() = 'manager') with check (private.current_app_role() = 'manager');
revoke all on public.planning_areas from anon;
grant select, insert, update, delete on public.planning_areas to authenticated, service_role;
create trigger jms_set_updated_at before update on public.planning_areas
  for each row execute function public.jms_set_updated_at();
