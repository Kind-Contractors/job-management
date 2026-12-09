-- SWITCH OFF manager waste report editing (20261210100000_waste_reports_manager_edit.sql) WITHOUT losing anything.
-- Use this instead of the full rollback once the feature has been used (the full rollback refuses while edits exist).
--
-- After this: no one can save an edit or upload a new office photo. Everything already recorded stays exactly as it is - the edited
-- values, hidden marks (hidden media stays hidden and out of new PDFs), office photos, the edit history, video links. Reading
-- reports, Mark as sent / Unmark, Archive / Restore, PDFs, video links and the reporter's whole flow carry on unchanged.
-- A manager can still remove his own office photos that no report uses (cleanup of an unfinished edit).
-- Switch back on with 20261210100000_waste_reports_manager_edit_enable.sql. The app shows the save error if someone tries to edit.
revoke execute on function public.manager_waste_update_report(uuid, integer, text, date, date, text, jsonb, jsonb) from authenticated;
drop policy if exists manager_waste_office_insert on storage.objects;
