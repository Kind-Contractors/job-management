-- SWITCH manager waste report editing back ON after 20261210100000_waste_reports_manager_edit_disable.sql.
-- Restores exactly what 20261210100000_waste_reports_manager_edit.sql grants: the save function to signed-in users (it checks for an
-- active manager itself) and the office photo upload policy.
grant execute on function public.manager_waste_update_report(uuid, integer, text, date, date, text, jsonb, jsonb) to authenticated;
drop policy if exists manager_waste_office_insert on storage.objects;
create policy manager_waste_office_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'waste-report-media' and private.waste_manager_can_upload_object(name));
