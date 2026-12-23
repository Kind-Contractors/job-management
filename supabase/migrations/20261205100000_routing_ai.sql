-- Routing Planner phase 3 - Gemini extraction records (written 2026-12-03, NOT yet applied anywhere).
--
-- The routing-ai-extract Edge Function reads a job's ALLOWLISTED free text, asks Gemini for routing facts, validates the
-- answer on the server (every value must quote the text it came from) and stores the result here as SUGGESTIONS. Nothing
-- is ever applied automatically: the manager accepts, edits or rejects each suggestion in the routing-details editor,
-- and only an accepted value reaches the routing profile (as a normal save, with source 'ai_accepted').
--
-- Additive only: two new tables (manager-only RLS) and one trigger. No existing table, row, policy or function changes.
-- Neither the prompt text nor the job text is stored - only a hash of what was sent, and which allowlisted fields it was.
-- Rollback: supabase/rollbacks/20261205100000_routing_ai_rollback.sql.

-- 1. One row per extraction request (and per Gemini call it led to) ------------------------------------------------------
create table public.routing_ai_runs (
  id uuid primary key default gen_random_uuid(),
  -- The caller's idempotency key: repeating a request (e.g. after a lost response) returns this run, never a second call.
  request_id uuid not null,
  job_id uuid not null references public.jobs (id) on delete restrict,
  model text not null,
  prompt_version text not null,
  -- sha256 of (model, prompt version, the allowlisted input). An unchanged job is not sent again.
  input_hash text not null,
  -- Names of the allowlisted fields that were sent (never their content).
  input_fields text[] not null default '{}',
  status text not null default 'running',
  attempts integer not null default 0,
  error_code text,
  error text,
  suggestion_count integer,
  -- The model's answer after server-side validation (derived only from what was sent).
  validated_output jsonb,
  created_by text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint routing_ai_runs_request_key unique (request_id),
  constraint routing_ai_runs_status_check check (status in ('running', 'succeeded', 'failed')),
  constraint routing_ai_runs_finished_check check ((status = 'running') = (finished_at is null)),
  constraint routing_ai_runs_error_check check (error is null or char_length(error) <= 1000),
  constraint routing_ai_runs_model_check check (model !~* '(latest|preview|exp)')
);
create index routing_ai_runs_job_idx on public.routing_ai_runs (job_id, created_at desc);
comment on table public.routing_ai_runs is
  'Routing: one Gemini extraction request for a job - model, prompt version, input hash, outcome. Never the prompt or job text. Internal only.';

-- 2. Suggestions: one per routing field per run ----------------------------------------------------------------------------
create table public.routing_field_suggestions (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.routing_ai_runs (id) on delete restrict,
  job_id uuid not null references public.jobs (id) on delete restrict,
  field text not null,
  -- null when nothing usable was found (status missing/conflicting).
  value jsonb,
  status text not null,
  confidence text not null,
  -- [{ "source": "<allowlisted field>", "quote": "<verbatim text>" }] - every quote was checked against what was sent.
  evidence jsonb not null default '[]'::jsonb,
  reason text,
  review_state text not null default 'pending',
  accepted_value jsonb,
  reviewed_by text,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint routing_field_suggestions_field_check check (field in (
    'min_crew', 'time_window', 'flexibility', 'required_capabilities', 'duration_1p_min', 'duration_2p_min',
    'vehicle_height_limit_m', 'site_access_hours')),
  constraint routing_field_suggestions_status_check check (status in ('explicit', 'inferred', 'missing', 'conflicting')),
  constraint routing_field_suggestions_confidence_check check (confidence in ('high', 'medium', 'low')),
  constraint routing_field_suggestions_value_check check ((status in ('missing', 'conflicting')) = (value is null)),
  constraint routing_field_suggestions_evidence_check check (
    jsonb_typeof(evidence) = 'array' and (status = 'missing' or jsonb_array_length(evidence) > 0)),
  constraint routing_field_suggestions_reason_check check (reason is null or char_length(reason) <= 500),
  constraint routing_field_suggestions_review_check check (review_state in ('pending', 'accepted', 'edited', 'rejected', 'superseded')),
  constraint routing_field_suggestions_reviewed_check check (
    (review_state in ('accepted', 'edited')) = (accepted_value is not null)
    and (review_state in ('pending', 'superseded')) = (reviewed_at is null)),
  constraint routing_field_suggestions_acceptable_check check (review_state not in ('accepted', 'edited') or value is not null or review_state = 'edited')
);
create index routing_field_suggestions_job_idx on public.routing_field_suggestions (job_id, created_at desc);
create unique index routing_field_suggestions_one_pending on public.routing_field_suggestions (job_id, field) where review_state = 'pending';
comment on table public.routing_field_suggestions is
  'Routing: one AI-suggested routing fact for a job, with its verbatim evidence, confidence and status, and the manager''s review (accepted / edited / rejected). Internal only.';

-- 3. A suggestion's content never changes; only its review does, once, from pending --------------------------------------
create function public.routing_field_suggestions_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if new.run_id is distinct from old.run_id or new.job_id is distinct from old.job_id or new.field is distinct from old.field
     or new.value is distinct from old.value or new.status is distinct from old.status or new.confidence is distinct from old.confidence
     or new.evidence is distinct from old.evidence or new.reason is distinct from old.reason then
    raise exception 'A suggestion''s content cannot be changed. Edit the value when accepting it instead.' using errcode = 'P0001';
  end if;
  if old.review_state <> 'pending' and new.review_state is distinct from old.review_state then
    raise exception 'This suggestion has already been reviewed.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke execute on function public.routing_field_suggestions_guard() from public, anon;
create trigger routing_field_suggestions_guard
  before update on public.routing_field_suggestions
  for each row execute function public.routing_field_suggestions_guard();

-- 4. RLS, grants, updated_at ------------------------------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['routing_ai_runs', 'routing_field_suggestions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy manager_full_access on public.%I for all using (private.current_app_role() = ''manager'') with check (private.current_app_role() = ''manager'')', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update on public.%I to authenticated, service_role', t);
    execute format('create trigger jms_set_updated_at before update on public.%I for each row execute function public.jms_set_updated_at()', t);
  end loop;
end;
$$;
