-- Routing Planner phase 1 - constraint fixes to 20261203100000_routing_foundations (written 2026-12-03, NOT yet applied).
--
-- Found by the DEV constraint checks: two CHECKs used `x in (...)` on a nullable column. With x null that is NULL, the
-- whole OR is NULL, and Postgres lets a NULL check through - so a preferred operative could be saved without a strength,
-- and coordinates without a geocode source. Same rules, now null-safe. Only these two constraints change; no data does.
-- Fails (and changes nothing) if a row on the database already breaks the corrected rule - fix that row first.
-- Rollback: supabase/rollbacks/20261203110000_routing_constraint_fixes_rollback.sql.

alter table public.job_routing_profiles
  drop constraint job_routing_profiles_preference_check,
  add constraint job_routing_profiles_preference_check check (
    (preferred_technician_id is null and preference_strength is null)
    or (preferred_technician_id is not null and preference_strength is not null and preference_strength in ('preferred', 'required')));

alter table public.building_routing
  drop constraint building_routing_geocode_source_check,
  add constraint building_routing_geocode_source_check check (
    (lat is null and geocode_source is null)
    or (lat is not null and geocode_source is not null and geocode_source in ('manual', 'postcode', 'address')));
