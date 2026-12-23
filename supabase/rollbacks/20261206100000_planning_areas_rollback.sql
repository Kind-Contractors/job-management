-- Hand-run rollback for 20261206100000_planning_areas.sql. NEVER applied by any tool.
-- Drops only the planning areas table (its rows are lost). Buildings, coordinates and plans are untouched.
begin;
drop table if exists public.planning_areas;
commit;
