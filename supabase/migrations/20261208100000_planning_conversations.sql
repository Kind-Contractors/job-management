-- Routing Planner - planning assistant conversations (written 2026-12-04, NOT yet applied anywhere).
-- Requires 20261204100000_route_plans and 20261207100200_route_plan_groups.
--
-- Luke talks to the planning assistant on the Organise tab. Gemini only turns each message into a checked planning
-- instruction (the routing-ai-plan Edge Function validates it against the plan's own area and client names and the month's
-- dates); JMS then computes the geographic proposal itself. This keeps the conversation, the instruction after every turn,
-- the proposal JMS showed, and whether it was applied. Nothing here changes the plan: applying a proposal is the existing
-- route_plan_save_groups (revision-checked, snapshotted), after which the message is marked applied.
--
-- Additive: two new tables (manager-only RLS) and one function. No existing table, row or policy changes.
-- Rollback: supabase/rollbacks/20261208100000_planning_conversations_rollback.sql.

-- 1. Conversations: one thread of messages about one route plan ------------------------------------------------------------
create table public.planning_conversations (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.route_plans (id) on delete restrict,
  -- Number of messages so far; a turn is recorded only if the caller saw exactly this many (two windows cannot interleave).
  message_count integer not null default 0,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint planning_conversations_count_check check (message_count >= 0)
);
create index planning_conversations_plan_idx on public.planning_conversations (plan_id, created_at desc);
comment on table public.planning_conversations is
  'Routing: a planning-assistant conversation about one route plan. Internal only.';

-- 2. Messages ------------------------------------------------------------------------------------------------------------------
create table public.planning_messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.planning_conversations (id) on delete restrict,
  seq integer not null,
  role text not null,
  -- The manager's words (scrubbed of codes, phone numbers and e-mail addresses before storing), or the assistant's reply.
  text text not null,
  -- Idempotency key of the manager's request (manager messages only).
  request_id uuid,
  -- Assistant only: the complete validated instruction after this turn (null when it asked a question instead).
  intent jsonb,
  -- Assistant only: what the instruction changed, in plain words.
  intent_changes jsonb,
  -- Assistant only: the question asked instead of guessing, and the names/dates it could not match.
  clarification text,
  unknown_names text[] not null default '{}',
  model text,
  attempts integer,
  -- Assistant only, written by the app after JMS computed it: the proposal shown (groups + left-out visits + what changed).
  proposal jsonb,
  proposal_plan_revision integer,
  -- Set when the manager applied this proposal with Save groups.
  applied_at timestamptz,
  applied_by text,
  applied_plan_revision integer,
  created_by text,
  created_at timestamptz not null default now(),
  constraint planning_messages_seq_key unique (conversation_id, seq),
  constraint planning_messages_request_key unique (request_id),
  constraint planning_messages_role_check check (role in ('manager', 'assistant')),
  constraint planning_messages_text_check check (char_length(text) between 1 and 4000),
  constraint planning_messages_assistant_only_check check (
    role = 'assistant' or (intent is null and intent_changes is null and clarification is null and proposal is null and applied_at is null)),
  constraint planning_messages_request_check check ((role = 'manager') = (request_id is not null)),
  constraint planning_messages_intent_check check (intent is null or jsonb_typeof(intent) = 'object'),
  constraint planning_messages_proposal_check check (proposal is null or jsonb_typeof(proposal) = 'object'),
  constraint planning_messages_applied_check check ((applied_at is null) = (applied_plan_revision is null))
);
comment on table public.planning_messages is
  'Routing: one message in a planning-assistant conversation, with the validated instruction and the proposal JMS computed. Internal only.';

do $$
declare
  t text;
begin
  foreach t in array array['planning_conversations', 'planning_messages'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy manager_full_access on public.%I for all using (private.current_app_role() = ''manager'') with check (private.current_app_role() = ''manager'')', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated, service_role', t);
  end loop;
end;
$$;
create trigger jms_set_updated_at before update on public.planning_conversations
  for each row execute function public.jms_set_updated_at();

-- 3. Guards: messages are added only by planning_record_turn; afterwards only the proposal (once) and "applied" can be set ---
create function public.planning_messages_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if coalesce(current_setting('jms.planning_internal', true), '') = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (to_jsonb(new) - 'proposal' - 'proposal_plan_revision' - 'applied_at' - 'applied_by' - 'applied_plan_revision')
       = (to_jsonb(old) - 'proposal' - 'proposal_plan_revision' - 'applied_at' - 'applied_by' - 'applied_plan_revision')
       and (old.proposal is null or new.proposal is not distinct from old.proposal)
       and (old.applied_at is null or (new.applied_at is not distinct from old.applied_at and new.applied_plan_revision is not distinct from old.applied_plan_revision)) then
      return new;
    end if;
    raise exception 'A conversation message cannot be changed (only its proposal, once, and when it was applied).' using errcode = 'P0001';
  end if;
  raise exception 'Conversation messages are kept. They are added by the planning assistant.' using errcode = 'P0001';
end;
$$;
revoke execute on function public.planning_messages_guard() from public, anon;
create trigger planning_messages_guard
  before insert or update or delete on public.planning_messages
  for each row execute function public.planning_messages_guard();

create function public.planning_conversations_guard() returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
  if coalesce(current_setting('jms.planning_internal', true), '') = 'on' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.message_count <> 0 then raise exception 'A new conversation starts empty.' using errcode = 'P0001'; end if;
    return new;
  end if;
  if tg_op = 'DELETE' then raise exception 'Conversations are kept.' using errcode = 'P0001'; end if;
  if new.message_count is distinct from old.message_count or new.plan_id is distinct from old.plan_id then
    raise exception 'A conversation changes only by adding messages.' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke execute on function public.planning_conversations_guard() from public, anon;
create trigger planning_conversations_guard
  before insert or update or delete on public.planning_conversations
  for each row execute function public.planning_conversations_guard();

-- 4. Recording one turn (the manager's message and the assistant's answer) in one transaction -----------------------------------
-- Called by the routing-ai-plan Edge Function as the signed-in manager. Refused if the conversation has moved on since the
-- caller loaded it (p_expected_count); the same request id returns the turn already recorded (safe to retry).
create function public.planning_record_turn(
  p_conversation_id uuid, p_expected_count integer, p_request_id uuid, p_manager_text text, p_assistant jsonb)
returns jsonb
language plpgsql
security invoker
set search_path to 'public'
as $$
declare
  v_conv planning_conversations%rowtype;
  v_actor text := coalesce(nullif(auth.jwt() ->> 'email', ''), 'unknown');
  v_prior planning_messages%rowtype;
  v_manager uuid;
  v_assistant uuid;
begin
  if private.current_app_role() is distinct from 'manager' then
    raise exception 'Not authorized.' using errcode = 'P0001';
  end if;
  select * into v_prior from planning_messages where request_id = p_request_id;
  if found then
    return jsonb_build_object('replayed', true, 'manager_message_id', v_prior.id,
      'assistant_message_id', (select id from planning_messages where conversation_id = v_prior.conversation_id and seq = v_prior.seq + 1));
  end if;
  select * into v_conv from planning_conversations where id = p_conversation_id for update;
  if not found then raise exception 'That conversation no longer exists.' using errcode = 'P0001'; end if;
  if not exists (select 1 from route_plans where id = v_conv.plan_id and status = 'draft') then
    raise exception 'The assistant works on a draft plan only. Reopen the plan first.' using errcode = 'P0001';
  end if;
  if v_conv.message_count <> p_expected_count then
    raise exception 'The conversation has moved on since it was loaded (another window?). Reload to see the latest messages.' using errcode = 'P0001';
  end if;
  if p_assistant is null or jsonb_typeof(p_assistant) <> 'object' or nullif(btrim(coalesce(p_assistant ->> 'text', '')), '') is null then
    raise exception 'The assistant''s answer was not sent correctly.' using errcode = 'P0001';
  end if;

  perform set_config('jms.planning_internal', 'on', true);
  insert into planning_messages (conversation_id, seq, role, text, request_id, created_by)
  values (p_conversation_id, v_conv.message_count + 1, 'manager', left(p_manager_text, 4000), p_request_id, v_actor)
  returning id into v_manager;
  insert into planning_messages (conversation_id, seq, role, text, intent, intent_changes, clarification, unknown_names, model, attempts, created_by)
  values (p_conversation_id, v_conv.message_count + 2, 'assistant', left(p_assistant ->> 'text', 4000),
          case when jsonb_typeof(p_assistant -> 'intent') = 'object' then p_assistant -> 'intent' end,
          case when jsonb_typeof(p_assistant -> 'intent_changes') = 'array' then p_assistant -> 'intent_changes' end,
          nullif(btrim(coalesce(p_assistant ->> 'clarification', '')), ''),
          coalesce((select array_agg(x) from jsonb_array_elements_text(case when jsonb_typeof(p_assistant -> 'unknown_names') = 'array' then p_assistant -> 'unknown_names' else '[]'::jsonb end) x), '{}'),
          nullif(p_assistant ->> 'model', ''), nullif(p_assistant ->> 'attempts', '')::int, v_actor)
  returning id into v_assistant;
  update planning_conversations set message_count = message_count + 2 where id = p_conversation_id;
  perform set_config('jms.planning_internal', 'off', true);
  return jsonb_build_object('replayed', false, 'manager_message_id', v_manager, 'assistant_message_id', v_assistant, 'message_count', v_conv.message_count + 2);
end;
$$;
revoke execute on function public.planning_record_turn(uuid, integer, uuid, text, jsonb) from public, anon;
grant execute on function public.planning_record_turn(uuid, integer, uuid, text, jsonb) to authenticated, service_role;
