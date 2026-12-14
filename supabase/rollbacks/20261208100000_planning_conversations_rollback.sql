-- Rollback of 20261208100000_planning_conversations.sql: removes the planning-assistant conversations (and their history).
-- Route plans, stops and groups are not touched.
drop function if exists public.planning_record_turn(uuid, integer, uuid, text, jsonb);
drop table if exists public.planning_messages;
drop table if exists public.planning_conversations;
drop function if exists public.planning_messages_guard();
drop function if exists public.planning_conversations_guard();
