-- Hand-run rollback for 20261205100000_routing_ai.sql. NEVER applied by any tool.
-- Drops only what that migration added: the extraction runs and suggestions are lost (accepted values already saved to
-- routing profiles stay there - they are ordinary profile values with source 'ai_accepted').
begin;
drop table if exists public.routing_field_suggestions;
drop table if exists public.routing_ai_runs;
drop function if exists public.routing_field_suggestions_guard();
commit;
