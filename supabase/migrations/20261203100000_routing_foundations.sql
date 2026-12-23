-- Routing Planner phase 1 - foundations (DRAFT: written 2026-12-03, NOT yet applied anywhere).
--
-- Adds only NEW structures. No existing table's data, columns, constraints, policies or triggers are changed, except that
-- app_settings gains routing columns with defaults (the single settings row keeps every existing value).
-- Every new table: RLS on, manager_full_access only (technicians, waste reporters and anon get nothing), anon grants
-- revoked, updated_at maintained by the existing jms_set_updated_at(). Nothing is hard-deleted by the app; rows are
-- deactivated where that matters (capabilities, vans).
-- Rollback: supabase/rollbacks/20261203100000_routing_foundations_rollback.sql (drops only what this file adds).

-- 1. Routing settings on the existing single-row app_settings --------------------------------------------------------
-- Why here: app_settings is already the one-row, manager-only settings table (RLS select/update for managers, stamped by
-- app_settings_stamp). Defaults are the values in Luke's brief and can be edited in the app.
alter table public.app_settings
  add column routing_yard_address text,
  add column routing_yard_lat numeric(9, 6),
  add column routing_yard_lng numeric(9, 6),
  add column routing_first_arrival time without time zone not null default '07:00',
  add column routing_return_by time without time zone not null default '16:00',
  add column routing_min_revenue_solo numeric(10, 2) not null default 400,
  add column routing_min_revenue_pair numeric(10, 2) not null default 600,
  add column routing_daily_buffer_minutes integer not null default 30,
  add column routing_max_utilisation_percent integer not null default 90,
  add column routing_default_flex jsonb not null default '{}'::jsonb,
  add constraint app_settings_routing_yard_coords_check check (
    (routing_yard_lat is null) = (routing_yard_lng is null)
    and (routing_yard_lat is null or routing_yard_lat between -90 and 90)
    and (routing_yard_lng is null or routing_yard_lng between -180 and 180)),
  add constraint app_settings_routing_hours_check check (routing_return_by > routing_first_arrival),
  add constraint app_settings_routing_revenue_check check (routing_min_revenue_solo >= 0 and routing_min_revenue_pair >= 0),
  add constraint app_settings_routing_buffer_check check (routing_daily_buffer_minutes between 0 and 240),
  add constraint app_settings_routing_utilisation_check check (routing_max_utilisation_percent between 50 and 100),
  add constraint app_settings_routing_default_flex_check check (jsonb_typeof(routing_default_flex) = 'object');

comment on column public.app_settings.routing_default_flex is
  'Default date flexibility per job frequency, e.g. {"monthly": {"before": 3, "after": 3}}. A job''s routing profile overrides it.';
comment on column public.app_settings.routing_first_arrival is 'Crews should be at their first site by this time.';
comment on column public.app_settings.routing_return_by is 'Crews should be back at the yard around this time.';

-- 2. Capability catalogue (equipment and tickets) ----------------------------------------------------------------------
-- Why new: nothing in the schema records equipment (water-fed pole, ladders, MEWP) or tickets (IPAF, CSCS).
create table public.capabilities (
  id uuid primary key default gen_random_uuid(),
  code text not null,
  label text not null,
  kind text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint capabilities_code_check check (code ~ '^[a-z0-9_]{2,40}$'),
  constraint capabilities_label_check check (char_length(btrim(label)) between 1 and 80),
  constraint capabilities_kind_check check (kind in ('equipment', 'ticket')),
  constraint capabilities_code_key unique (code)
);
comment on table public.capabilities is
  'Routing: equipment a van carries (kind equipment) or a ticket/qualification a person holds (kind ticket). Deactivated, never deleted.';

-- 3. Vans ----------------------------------------------------------------------------------------------------------------
-- Why new: no vehicle concept exists. A van is the routing resource (with its crew of one or two people on a given day).
create table public.vans (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  registration text,
  is_active boolean not null default true,
  water_tank_litres integer,
  ulez_compliant boolean,
  height_m numeric(4, 2),
  optimoroute_driver_external_id text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint vans_name_check check (char_length(btrim(name)) between 1 and 60),
  constraint vans_water_tank_check check (water_tank_litres is null or water_tank_litres >= 0),
  constraint vans_height_check check (height_m is null or height_m > 0),
  constraint vans_optimoroute_id_check check (optimoroute_driver_external_id is null or char_length(btrim(optimoroute_driver_external_id)) between 1 and 80),
  constraint vans_notes_check check (notes is null or char_length(notes) <= 2000)
);
create unique index vans_name_key on public.vans (lower(btrim(name)));
create unique index vans_optimoroute_driver_external_id_key on public.vans (optimoroute_driver_external_id) where optimoroute_driver_external_id is not null;
comment on table public.vans is 'Routing: a van. With the people on it on a given day (crew_days) it is one routing resource. Deactivated, never deleted.';
comment on column public.vans.optimoroute_driver_external_id is 'The externalId of the matching driver set up in OptimoRoute''s web app (drivers cannot be created through its API).';

-- 4. Who/what has which capability -------------------------------------------------------------------------------------
-- Surrogate ids (not composite keys) for the same PostgREST reason as visit_technicians.
create table public.van_capabilities (
  id uuid primary key default gen_random_uuid(),
  van_id uuid not null references public.vans (id) on delete restrict,
  capability_id uuid not null references public.capabilities (id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint van_capabilities_unique unique (van_id, capability_id)
);

-- A ticket belongs to the person: deleting a technician (Users -> Delete user, admin-users) removes their tickets with
-- them rather than failing on them. Every other link here restricts.
create table public.technician_capabilities (
  id uuid primary key default gen_random_uuid(),
  technician_id uuid not null references public.technicians (id) on delete cascade,
  capability_id uuid not null references public.capabilities (id) on delete restrict,
  expires_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint technician_capabilities_unique unique (technician_id, capability_id)
);
comment on column public.technician_capabilities.expires_on is 'Optional ticket expiry; the planner treats an expired ticket as not held on dates after it.';

-- 5. Crew-days: who is on which van on which day ------------------------------------------------------------------------
-- Why new: no crew or availability model exists. One row = one routing resource for one day: a van with a lead
-- technician and optionally a second one. Publishing a plan turns a stop on this crew-day into an ordinary visit with
-- technician_id = lead and a visit_technicians row for the second person (the existing multi-technician model).
create table public.crew_days (
  id uuid primary key default gen_random_uuid(),
  work_date date not null,
  van_id uuid not null references public.vans (id) on delete restrict,
  lead_technician_id uuid not null references public.technicians (id) on delete restrict,
  second_technician_id uuid references public.technicians (id) on delete restrict,
  starts_at time without time zone,
  ends_at time without time zone,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint crew_days_second_differs_check check (second_technician_id is null or second_technician_id <> lead_technician_id),
  constraint crew_days_hours_check check ((starts_at is null) = (ends_at is null) and (ends_at is null or ends_at > starts_at)),
  constraint crew_days_notes_check check (notes is null or char_length(notes) <= 500),
  constraint crew_days_van_date_key unique (work_date, van_id)
);
create index crew_days_lead_date_idx on public.crew_days (lead_technician_id, work_date);
create index crew_days_second_date_idx on public.crew_days (second_technician_id, work_date) where second_technician_id is not null;
comment on table public.crew_days is
  'Routing: one van and its one or two technicians on one date - the planner''s routing resource. Internal only; technicians never read it.';
comment on column public.crew_days.starts_at is 'Optional override of the day''s hours for this crew (both or neither).';

-- A person can be on at most one crew per day (in either seat), and only active technicians/vans can be planned.
-- Serialised per date with an advisory lock so two concurrent saves cannot both pass the check.
create function public.check_crew_day()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('crew-day:' || new.work_date::text, 0));
  if exists (
    select 1 from public.crew_days c
    where c.work_date = new.work_date
      and c.id <> new.id
      and (c.lead_technician_id in (new.lead_technician_id, new.second_technician_id)
           or c.second_technician_id in (new.lead_technician_id, new.second_technician_id))
  ) then
    raise exception 'A technician can only be on one crew per day.' using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT'
     or new.lead_technician_id is distinct from old.lead_technician_id
     or new.second_technician_id is distinct from old.second_technician_id then
    if exists (
      select 1 from public.technicians t
      where t.id in (new.lead_technician_id, new.second_technician_id) and t.is_active is not true
    ) then
      raise exception 'Cannot put an inactive technician on a crew.' using errcode = 'P0001';
    end if;
  end if;
  if tg_op = 'INSERT' or new.van_id is distinct from old.van_id then
    if not exists (select 1 from public.vans v where v.id = new.van_id and v.is_active) then
      raise exception 'Cannot plan an inactive van.' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.check_crew_day() from public, anon;

create trigger check_crew_day
  before insert or update of work_date, van_id, lead_technician_id, second_technician_id on public.crew_days
  for each row execute function public.check_crew_day();

-- 6. Routing profile per job ---------------------------------------------------------------------------------------------
-- Why new (not columns on jobs): none of these facts exist anywhere; jobs is the legacy table created by the Data
-- Manager project, and a 1:1 table keeps routing data and its per-field provenance separate. Job value is NOT copied:
-- it stays jobs.price_per_visit; planning_value is only for variable-priced jobs, which have no price.
create table public.job_routing_profiles (
  job_id uuid primary key references public.jobs (id) on delete restrict,
  duration_1p_min integer,
  duration_2p_min integer,
  min_crew smallint,
  window_from time without time zone,
  window_to time without time zone,
  flex_days_before integer,
  flex_days_after integer,
  preferred_technician_id uuid references public.technicians (id) on delete restrict,
  preference_strength text,
  planning_value numeric(10, 2),
  field_sources jsonb not null default '{}'::jsonb,
  notes text,
  status text not null default 'draft',
  approved_at timestamptz,
  approved_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint job_routing_profiles_durations_check check (
    (duration_1p_min is null or duration_1p_min between 1 and 720)
    and (duration_2p_min is null or duration_2p_min between 1 and 720)),
  constraint job_routing_profiles_min_crew_check check (min_crew is null or min_crew in (1, 2)),
  constraint job_routing_profiles_window_check check ((window_from is null) = (window_to is null) and (window_to is null or window_to > window_from)),
  constraint job_routing_profiles_flex_check check (
    (flex_days_before is null or flex_days_before between 0 and 31) and (flex_days_after is null or flex_days_after between 0 and 31)),
  constraint job_routing_profiles_preference_check check (
    (preferred_technician_id is null and preference_strength is null)
    or (preferred_technician_id is not null and preference_strength in ('preferred', 'required'))),
  constraint job_routing_profiles_value_check check (planning_value is null or planning_value >= 0),
  constraint job_routing_profiles_sources_check check (jsonb_typeof(field_sources) = 'object'),
  constraint job_routing_profiles_notes_check check (notes is null or char_length(notes) <= 2000),
  constraint job_routing_profiles_status_check check (status in ('draft', 'approved')),
  constraint job_routing_profiles_approval_check check ((status = 'approved') = (approved_at is not null))
);
comment on table public.job_routing_profiles is
  'Routing: the planning facts for one job (time on site for 1 and for 2 people - separate values, never derived from each other - minimum crew, time window, date flexibility, preferred operative). field_sources records where each value came from (manual / history / ai_accepted). Internal only.';

create table public.job_required_capabilities (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs (id) on delete restrict,
  capability_id uuid not null references public.capabilities (id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint job_required_capabilities_unique unique (job_id, capability_id)
);

-- 7. Routing facts per building -------------------------------------------------------------------------------------------
-- Why new: buildings has no coordinates or structured site constraints. The postcode stays in buildings.postcode and
-- access text stays in building_access (not copied here).
create table public.building_routing (
  building_id uuid primary key references public.buildings (id) on delete restrict,
  lat numeric(9, 6),
  lng numeric(9, 6),
  geocode_source text,
  vehicle_height_limit_m numeric(4, 2),
  access_from time without time zone,
  access_to time without time zone,
  field_sources jsonb not null default '{}'::jsonb,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint building_routing_coords_check check (
    (lat is null) = (lng is null) and (lat is null or lat between -90 and 90) and (lng is null or lng between -180 and 180)),
  constraint building_routing_geocode_source_check check (
    (lat is null and geocode_source is null) or (lat is not null and geocode_source in ('manual', 'postcode', 'address'))),
  constraint building_routing_height_check check (vehicle_height_limit_m is null or vehicle_height_limit_m > 0),
  constraint building_routing_access_check check ((access_from is null) = (access_to is null) and (access_to is null or access_to > access_from)),
  constraint building_routing_sources_check check (jsonb_typeof(field_sources) = 'object'),
  constraint building_routing_notes_check check (notes is null or char_length(notes) <= 2000)
);
comment on table public.building_routing is
  'Routing: coordinates and planning-relevant site facts for one building (vehicle height limit, hours the site can be accessed). Internal only.';

-- 8. Charging zones (congestion charge / ULEZ) by postcode district ------------------------------------------------------
-- Why new: no zone data exists; OptimoRoute has no zone feature, so the planner checks zones itself.
create table public.routing_zones (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null,
  daily_charge numeric(8, 2) not null default 0,
  postcode_districts text[] not null default '{}',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint routing_zones_name_check check (char_length(btrim(name)) between 1 and 80),
  constraint routing_zones_kind_check check (kind in ('congestion', 'ulez')),
  constraint routing_zones_charge_check check (daily_charge >= 0)
);
comment on column public.routing_zones.postcode_districts is 'Outward postcode districts inside the zone, upper case without spaces, e.g. {EC1A,WC2N}.';

-- 9. RLS, grants, updated_at triggers -----------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['capabilities', 'vans', 'van_capabilities', 'technician_capabilities', 'crew_days',
                           'job_routing_profiles', 'job_required_capabilities', 'building_routing', 'routing_zones']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy manager_full_access on public.%I for all using (private.current_app_role() = ''manager'') with check (private.current_app_role() = ''manager'')', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
  end loop;
  foreach t in array array['capabilities', 'vans', 'technician_capabilities', 'crew_days', 'job_routing_profiles',
                           'building_routing', 'routing_zones']
  loop
    execute format('create trigger jms_set_updated_at before update on public.%I for each row execute function public.jms_set_updated_at()', t);
  end loop;
end;
$$;
