-- Hand-run rollback for 20261203100000_routing_foundations.sql. NEVER applied by any tool.
-- Drops only what that migration added. All routing data entered since (vans, crews, profiles, capabilities, zones,
-- routing settings) is lost - export it first if it matters. Existing jobs, buildings, visits, technicians are untouched.
-- After running it, also delete the migration's row from supabase_migrations.schema_migrations so it can be re-applied.
begin;

drop table if exists public.job_required_capabilities;
drop table if exists public.job_routing_profiles;
drop table if exists public.building_routing;
drop table if exists public.technician_capabilities;
drop table if exists public.van_capabilities;
drop trigger if exists check_crew_day on public.crew_days;
drop table if exists public.crew_days;
drop function if exists public.check_crew_day();
drop table if exists public.vans;
drop table if exists public.capabilities;
drop table if exists public.routing_zones;

alter table public.app_settings
  drop constraint if exists app_settings_routing_yard_coords_check,
  drop constraint if exists app_settings_routing_hours_check,
  drop constraint if exists app_settings_routing_revenue_check,
  drop constraint if exists app_settings_routing_buffer_check,
  drop constraint if exists app_settings_routing_utilisation_check,
  drop constraint if exists app_settings_routing_default_flex_check,
  drop column if exists routing_yard_address,
  drop column if exists routing_yard_lat,
  drop column if exists routing_yard_lng,
  drop column if exists routing_first_arrival,
  drop column if exists routing_return_by,
  drop column if exists routing_min_revenue_solo,
  drop column if exists routing_min_revenue_pair,
  drop column if exists routing_daily_buffer_minutes,
  drop column if exists routing_max_utilisation_percent,
  drop column if exists routing_default_flex;

commit;
