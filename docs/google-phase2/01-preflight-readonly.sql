-- READ ONLY. Shows what the scoped-route-estimates migration will meet on DEV. Run with --read-only.
select proname, pg_get_function_identity_arguments(oid) as args, prosecdef as security_definer, proconfig, proacl::text as acl, md5(prosrc) as source_md5
  from pg_proc where pronamespace = 'public'::regnamespace and proname in ('route_plan_write_placements', 'route_plan_apply_optimisation') order by 1;
-- Expected: write_placements has exactly ONE row with 5 arguments, md5 00595eb104eace455b83398e5fcb0e62 (whitespace-normalised: 078d4f67b0971cb1dea7f5829ed1a80f);
--           apply_optimisation md5 6aba258d2cfacbc5d1d88f53f5d3dd44 (normalised: a738e2c5e2ce7e884ee5f506db9d91c9); both invoker, search_path=public, acl postgres + authenticated + service_role.
select status, count(*) from optimisation_runs group by 1 order by 1;
-- Expected: no run in 'sending' or 'planning' (nothing mid-flight while the functions are swapped).
select (select count(*) from route_plan_routes) as route_rows, (select count(*) from route_plans where status = 'draft') as drafts;
