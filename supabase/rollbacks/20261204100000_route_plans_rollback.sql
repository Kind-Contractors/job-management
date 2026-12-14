-- Hand-run rollback for 20261204100000_route_plans.sql. NEVER applied by any tool.
-- Drops only what that migration added. Plans and stops are lost (export first if they matter). Visits that a plan
-- PUBLISHED are ordinary visits and are NOT removed - but their route_plan_stops link is, so drop is refused while any
-- published stop exists unless you accept losing that link (remove the guard below deliberately).
-- After running it, also delete the migration's row from supabase_migrations.schema_migrations so it can be re-applied.
begin;

do $$
begin
  if exists (select 1 from public.route_plan_stops where published_visit_id is not null) then
    raise exception 'Published route plans exist; their visits stay, but the plan history would be lost. Export it first.';
  end if;
end;
$$;

drop trigger if exists crew_days_plan_guard on public.crew_days;
drop function if exists public.crew_days_plan_guard();
drop function if exists public.route_plan_publish(uuid, integer);
drop function if exists public.route_plan_approve(uuid, integer, text);
drop function if exists public.route_plan_place_stops(uuid, jsonb);
drop function if exists public.route_plan_blocking_issues(uuid);
drop table if exists public.route_plan_stops;
drop table if exists public.route_plans;
drop function if exists public.route_plan_stops_guard();
drop function if exists public.route_plans_guard();
drop function if exists private.route_plan_internal();

commit;
