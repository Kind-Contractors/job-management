-- READ-ONLY. Office photos (waste-report-media, office/...) that no waste report uses and that are older than a day: uploads left
-- behind by an edit that was closed without Save or Cancel. Changes nothing.
--
-- Removing them: direct SQL deletes from storage.objects are blocked by Supabase (storage.protect_delete), so remove them through the
-- Storage API / dashboard - as the manager who uploaded them, whose delete policy allows only his own unused office photos - after
-- reviewing this list. Their waste_media_checks rows are harmless and can stay.
select o.name,
       split_part(o.name, '/', 2) as waste_report_id,
       r.address,
       o.owner_id as uploaded_by_user_id,
       a.display_name as uploaded_by,
       o.created_at,
       (o.metadata->>'size')::bigint as size_bytes,
       c.ok as check_ok,
       c.reason as check_reason
from storage.objects o
left join public.waste_reports r on r.id::text = split_part(o.name, '/', 2)
left join public.app_users a on a.id::text = o.owner_id
left join public.waste_media_checks c on c.storage_path = o.name
where o.bucket_id = 'waste-report-media'
  and o.name like 'office/%'
  and not exists (select 1 from public.waste_report_media m where m.storage_path = o.name or m.thumbnail_path = o.name)
  and o.created_at < now() - interval '1 day'
order by o.created_at;
