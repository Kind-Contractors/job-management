-- READ ONLY. After applying: one 6-argument write_placements (default false), apply_optimisation asks for scoped mode, restore does not.
select proname, pg_get_function_identity_arguments(oid) as args, proacl::text as acl from pg_proc where pronamespace = 'public'::regnamespace and proname in ('route_plan_write_placements') ;
select proname, prosrc ~ 'p_run_id, true\)' as asks_for_scoped from pg_proc where pronamespace = 'public'::regnamespace and proname in ('route_plan_apply_optimisation', 'route_plan_restore_revision') order by 1;
-- Expected: asks_for_scoped = true for apply_optimisation, false for restore_revision.
