-- Hand-run rollback for 20261205110000_route_optimisation.sql. NEVER applied by any tool.
-- Drops only what that migration added. Optimisation runs, saved revisions, route summaries, locks and estimated times
-- are lost; stop placements (crew-day + order) are kept. Orders still in OptimoRoute are NOT removed by this - run the
-- function's cancel for any run that is still 'sending' or 'planning' first.
begin;

drop function if exists public.route_plan_restore_revision(uuid, integer);
drop function if exists public.route_plan_apply_optimisation(uuid, integer);
drop function if exists public.route_plan_write_placements(uuid, jsonb, jsonb, jsonb, uuid);
drop function if exists public.route_plan_snapshot(uuid, text, uuid, text);
drop trigger if exists route_plan_stops_clear_times on public.route_plan_stops;
drop function if exists public.route_plan_stops_clear_times();
drop trigger if exists route_plan_stops_unlock_unplaced on public.route_plan_stops;
drop function if exists public.route_plan_stops_unlock_unplaced();
drop table if exists public.optimisation_runs;
drop table if exists public.route_plan_revisions;
drop table if exists public.route_plan_routes;

alter table public.route_plan_stops
  drop constraint if exists route_plan_stops_lock_check,
  drop constraint if exists route_plan_stops_times_check,
  drop column if exists locked,
  drop column if exists planned_arrival,
  drop column if exists planned_start,
  drop column if exists planned_end,
  drop column if exists travel_minutes,
  drop column if exists travel_km;

commit;
