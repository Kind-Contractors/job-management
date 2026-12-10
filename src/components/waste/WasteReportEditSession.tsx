import { useEffect, useRef, useState } from 'react';
import { removeOfficeUploads, updateWasteReport, uploadOfficePhoto, type WasteReportDetail } from '../../repository/wasteReportsRepository';
import {
  addNewPhoto,
  checkWasteEdit,
  isWasteEditDirty,
  moveToOtherSection,
  moveWithinSection,
  newPhotoPaths,
  removeNewPhoto,
  startWasteEdit,
  toggleHidden,
  wasteEditPayload,
  type WasteEditDraft,
  type WastePhase,
} from '../../lib/wasteReportEdit';
import { installLeaveWarnings, registerUnsavedGuard } from '../../lib/unsavedEditsGuard';
import WasteReportEditor from './WasteReportEditor';

const CONFLICT = /changed by someone else|changed since you opened it/i;

interface WasteReportEditSessionProps {
  report: WasteReportDetail;
  /** Signed view URLs of the report's photos and posters, by storage path. */
  urls: Record<string, string>;
  /** Saved: the caller reloads the report and leaves edit mode. */
  onSaved: () => Promise<void> | void;
  /** Cancelled (or "Reload and start again"): the caller leaves edit mode; `reload` asks it to fetch the report again first. */
  onClose: (reload: boolean) => void;
}

/**
 * One edit of a waste report: keeps the draft, uploads and checks new photos, saves through manager_waste_update_report, and cleans up.
 * Photos uploaded during the edit are removed (Storage API; only the manager's own unused files can be) when the edit is cancelled,
 * left, or reloaded - never after a successful save, when they belong to the report.
 */
export default function WasteReportEditSession({ report, urls, onSaved, onClose }: WasteReportEditSessionProps) {
  const [draft, setDraft] = useState<WasteEditDraft>(() => startWasteEdit(report));
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState<Record<WastePhase, number>>({ before: 0, after: 0 });
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmingCancel, setConfirmingCancel] = useState(false);

  const dirty = isWasteEditDirty(report, draft);
  const problems = checkWasteEdit(report, draft);
  const pendingUploads = uploading.before + uploading.after;

  // Read by the leave guard and the clean-up, which outlive a render.
  const live = useRef({ draft, dirty, pendingUploads, saved: false, closed: false, previews });
  live.current = { ...live.current, draft, dirty, pendingUploads, previews };

  // Leaving with unsaved changes (closing the tab, a link elsewhere in the app, choosing another report) asks first; there is no
  // automatic save, so "flush" always refuses and the manager is asked whether to leave and lose the changes. Unmounting without a
  // save removes the photos uploaded for this edit and the local previews. Registering listeners and removing files are side effects.
  useEffect(() => {
    // (Re)opened: React may run this effect, its clean-up and this effect again for the same edit (Strict Mode).
    live.current.closed = false;
    const unregister = registerUnsavedGuard({
      hasUnsaved: () => live.current.dirty || live.current.pendingUploads > 0,
      flush: () => Promise.reject(new Error('')),
    });
    const uninstall = installLeaveWarnings();
    return () => {
      uninstall();
      unregister();
      live.current.closed = true;
      if (!live.current.saved) void removeOfficeUploads(newPhotoPaths(live.current.draft));
      for (const url of Object.values(live.current.previews)) URL.revokeObjectURL(url);
    };
  }, []);

  const addPhotos = (phase: WastePhase, files: File[]) => {
    setUploadErrors([]);
    for (const file of files) {
      setUploading((u) => ({ ...u, [phase]: u[phase] + 1 }));
      uploadOfficePhoto(report.id, file)
        .then((photo) => {
          if (live.current.closed) {
            // The edit ended while this photo was on its way: it will never be saved.
            void removeOfficeUploads([photo.storagePath]);
            return;
          }
          const preview = URL.createObjectURL(file);
          setPreviews((p) => ({ ...p, [photo.id]: preview }));
          setDraft((d) => addNewPhoto(d, { id: photo.id, storagePath: photo.storagePath, phase }));
        })
        .catch((err: unknown) => {
          if (live.current.closed) return;
          setUploadErrors((e) => [...e, `${file.name}: ${err instanceof Error ? err.message : 'The photo could not be added.'}`]);
        })
        .finally(() => {
          if (!live.current.closed) setUploading((u) => ({ ...u, [phase]: u[phase] - 1 }));
        });
    }
  };

  const removeNew = (id: string) => {
    const item = draft.media.find((m) => m.id === id && m.isNew);
    if (!item) return;
    setDraft((d) => removeNewPhoto(d, id));
    void removeOfficeUploads([item.storagePath]);
  };

  const save = async () => {
    if (!dirty || problems.length > 0 || pendingUploads > 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      await updateWasteReport(wasteEditPayload(report, draft));
      live.current.saved = true;
      await onSaved();
    } catch (err) {
      setSaveError(err instanceof Error && err.message ? err.message : 'The changes could not be saved. Try again.');
      setSaving(false);
    }
  };

  return (
    <WasteReportEditor
      report={report}
      draft={draft}
      onChange={setDraft}
      urls={urls}
      previews={previews}
      problems={dirty ? problems : []}
      dirty={dirty}
      uploading={uploading}
      uploadErrors={uploadErrors}
      saving={saving}
      saveError={saveError}
      conflict={!!saveError && CONFLICT.test(saveError)}
      confirmingCancel={confirmingCancel}
      onHide={(id) => setDraft((d) => toggleHidden(d, id))}
      onMove={(id) => setDraft((d) => moveToOtherSection(d, id))}
      onReorder={(id, dir) => setDraft((d) => moveWithinSection(d, id, dir))}
      onAddPhotos={addPhotos}
      onRemoveNew={removeNew}
      onSave={() => void save()}
      onCancel={() => (dirty || pendingUploads > 0 ? setConfirmingCancel(true) : onClose(false))}
      onConfirmCancel={(discard) => (discard ? onClose(false) : setConfirmingCancel(false))}
      onReload={() => onClose(true)}
    />
  );
}
