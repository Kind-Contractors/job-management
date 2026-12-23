-- Hand-run rollback for 20261203110000_routing_constraint_fixes.sql. NEVER applied by any tool.
-- Puts back the original (null-unsafe) constraints from 20261203100000. Changes no data.
begin;

alter table public.job_routing_profiles
  drop constraint job_routing_profiles_preference_check,
  add constraint job_routing_profiles_preference_check check (
    (preferred_technician_id is null and preference_strength is null)
    or (preferred_technician_id is not null and preference_strength in ('preferred', 'required')));

alter table public.building_routing
  drop constraint building_routing_geocode_source_check,
  add constraint building_routing_geocode_source_check check (
    (lat is null and geocode_source is null) or (lat is not null and geocode_source in ('manual', 'postcode', 'address')));

commit;
