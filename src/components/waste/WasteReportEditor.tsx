import { useRef } from 'react';
import type { WasteReportDetail } from '../../repository/wasteReportsRepository';
import { formatDuration } from '../../lib/reportVideoRules';
import { sectionMedia, WASTE_EDIT_LIMITS, type DraftMedia, type WasteEditDraft, type WastePhase } from '../../lib/wasteReportEdit';
import { formatWasteWhen } from './WasteReportDetailPanel';

const sectionLabel = 'mb-1.5 font-heading text-[10.5px] font-semibold tracking-[0.14em] text-neutral-600 uppercase';
const fieldLabel = 'font-heading text-[10.5px] font-semibold tracking-[0.12em] text-neutral-600 uppercase';
const input = 'w-full border border-neutral-300 bg-white px-2.5 py-1.5 text-[13px] outline-none focus:border-teal';
const small = 'cursor-pointer border border-neutral-300 bg-white px-1.5 py-0.5 text-[11px] text-neutral-700 hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-40';
const PHASE_LABEL: Record<WastePhase, string> = { before: 'Before', after: 'After' };
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface WasteReportEditorProps {
  report: WasteReportDetail;
  draft: WasteEditDraft;
  onChange: (next: WasteEditDraft) => void;
  /** Signed view URLs by storage path, and local previews of new photos by id. */
  urls: Record<string, string>;
  previews: Record<string, string>;
  problems: string[];
  dirty: boolean;
  /** Photos still uploading / being checked, per section. */
  uploading: Record<WastePhase, number>;
  uploadErrors: string[];
  saving: boolean;
  saveError: string | null;
  /** True when the save was refused because the report changed since the edit began. */
  conflict: boolean;
  confirmingCancel: boolean;
  onHide: (id: string) => void;
  onMove: (id: string) => void;
  onReorder: (id: string, direction: -1 | 1) => void;
  onAddPhotos: (phase: WastePhase, files: File[]) => void;
  onRemoveNew: (id: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onConfirmCancel: (discard: boolean) => void;
  onReload: () => void;
}

function MediaTile({ item, url, peers, onHide, onMove, onReorder, onRemoveNew, disabled }: {
  item: DraftMedia;
  url: string | undefined;
  peers: DraftMedia[];
  onHide: (id: string) => void;
  onMove: (id: string) => void;
  onReorder: (id: string, direction: -1 | 1) => void;
  onRemoveNew: (id: string) => void;
  disabled: boolean;
}) {
  const at = peers.findIndex((p) => p.id === item.id);
  const kindWord = item.kind === 'photo' ? 'photo' : 'video';
  const other = item.phase === 'before' ? 'After' : 'Before';
  return (
    <div className={`flex flex-col border ${item.hidden ? 'border-dashed border-neutral-400 bg-neutral-100' : item.isNew ? 'border-teal bg-white' : 'border-neutral-300 bg-white'}`} data-testid="waste-edit-tile" data-media-id={item.id} data-hidden={item.hidden ? 'true' : 'false'}>
      <div className={`relative aspect-square overflow-hidden bg-neutral-200 ${item.kind === 'video' ? 'aspect-video' : ''}`}>
        {url ? <img src={url} alt="" className={`h-full w-full object-cover ${item.hidden ? 'opacity-35 grayscale' : ''}`} /> : <span className="absolute inset-0 flex items-center justify-center text-[11px] text-neutral-500">{item.kind === 'video' ? 'Video' : 'No preview'}</span>}
        {item.kind === 'video' && <span className="absolute bottom-1 left-1 bg-near-black/70 px-1.5 text-[10.5px] text-white">▶ {formatDuration(item.durationSeconds)}</span>}
        {item.hidden && <span className="absolute top-1 left-1 bg-near-black/75 px-1.5 text-[10.5px] text-white">Hidden · not in the PDF</span>}
        {item.isNew && <span className="absolute top-1 left-1 bg-teal px-1.5 text-[10.5px] text-white">New</span>}
      </div>
      <div className="flex flex-wrap items-center gap-1 p-1.5">
        <button type="button" className={small} disabled={disabled || at <= 0} onClick={() => onReorder(item.id, -1)} aria-label={`Move ${kindWord} earlier`}>
          ◀
        </button>
        <button type="button" className={small} disabled={disabled || at >= peers.length - 1} onClick={() => onReorder(item.id, 1)} aria-label={`Move ${kindWord} later`}>
          ▶
        </button>
        <button type="button" className={small} disabled={disabled} onClick={() => onMove(item.id)}>
          To {other}
        </button>
        {item.isNew ? (
          <button type="button" className={small} disabled={disabled} onClick={() => onRemoveNew(item.id)}>
            Remove
          </button>
        ) : (
          <button type="button" className={small} disabled={disabled} onClick={() => onHide(item.id)}>
            {item.hidden ? 'Show' : 'Hide'}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The edit form for one waste report (office only): address, work dates (future dates allowed), description, and each section's
 * photos and videos - hide / show, move to the other section, reorder, add photos. Nothing is deleted. Presentational: every change and
 * every action is handed to the caller (WasteReportEditSession).
 */
export default function WasteReportEditor(p: WasteReportEditorProps) {
  const { report, draft } = p;
  const fileInputs = useRef<Record<WastePhase, HTMLInputElement | null>>({ before: null, after: null });
  const busy = p.saving || p.uploading.before + p.uploading.after > 0;
  const set = (patch: Partial<WasteEditDraft>) => p.onChange({ ...draft, ...patch });

  return (
    <div className="flex flex-col gap-4 p-5" data-testid="waste-report-editor">
      <div>
        <div className="font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase">Editing waste report</div>
        <div className="mt-0.5 text-[12.5px] text-neutral-600">
          Sent in by {report.reporterName} · submitted {formatWasteWhen(report.submittedAt)} (these don’t change). Only the office sees edits.
        </div>
      </div>

      {report.sentAt && (
        <p role="note" className="border border-due bg-due/10 px-3 py-2 text-[12.5px] text-due-fg" data-testid="waste-edit-sent-warning">
          This report was marked as sent to the client on {formatWasteWhen(report.sentAt)}. The client may already have the previous version. Saving changes the report here and in
          any PDF made from now on - a PDF or video link already sent stays as it was. The sent mark is kept.
        </p>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr_auto_auto]">
        <label className="flex flex-col gap-1">
          <span className={fieldLabel}>Job address</span>
          <textarea value={draft.address} onChange={(e) => set({ address: e.target.value })} rows={2} maxLength={WASTE_EDIT_LIMITS.maxAddressLength + 50} className={input} aria-label="Job address" />
        </label>
        <label className="flex flex-col gap-1">
          <span className={fieldLabel}>Start date</span>
          <input type="date" value={draft.startDate} onChange={(e) => set({ startDate: e.target.value })} className={input} aria-label="Work start date" />
        </label>
        <label className="flex flex-col gap-1">
          <span className={fieldLabel}>End date</span>
          <input type="date" value={draft.endDate} min={draft.startDate || undefined} onChange={(e) => set({ endDate: e.target.value })} className={input} aria-label="Work end date" />
        </label>
      </div>
      <label className="flex flex-col gap-1">
        <span className={fieldLabel}>Work carried out</span>
        <textarea value={draft.description} onChange={(e) => set({ description: e.target.value })} rows={5} className={input} aria-label="Work carried out" />
      </label>

      {(['before', 'after'] as const).map((phase) => {
        const items = sectionMedia(draft, phase);
        const photos = items.filter((m) => m.kind === 'photo');
        const videos = items.filter((m) => m.kind === 'video');
        const shown = items.filter((m) => !m.hidden);
        const hiddenCount = items.length - shown.length;
        return (
          <section key={phase} data-testid={`waste-edit-${phase}`}>
            <div className="flex items-center gap-2">
              <div className={`${sectionLabel} flex-1`}>
                {PHASE_LABEL[phase]} · {count(shown.filter((m) => m.kind === 'photo').length, 'photo')}, {count(shown.filter((m) => m.kind === 'video').length, 'video')} shown
                {hiddenCount > 0 ? ` · ${hiddenCount} hidden` : ''}
              </div>
              <input
                ref={(el) => {
                  fileInputs.current[phase] = el;
                }}
                type="file"
                accept="image/jpeg,image/png,image/*"
                multiple
                className="hidden"
                data-testid={`waste-edit-add-${phase}`}
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  if (files.length) p.onAddPhotos(phase, files);
                }}
              />
              <button type="button" className={small} disabled={p.saving} onClick={() => fileInputs.current[phase]?.click()}>
                + Add photos
              </button>
            </div>
            {p.uploading[phase] > 0 && <p className="mb-1 text-[12px] text-neutral-600">Uploading and checking {p.uploading[phase]} photo{p.uploading[phase] === 1 ? '' : 's'}…</p>}
            {items.length === 0 && <p className="text-[12.5px] text-neutral-500">Nothing in this section.</p>}
            {photos.length > 0 && (
              <div className="mb-2 grid grid-cols-[repeat(auto-fill,minmax(132px,1fr))] gap-2">
                {photos.map((m) => (
                  <MediaTile key={m.id} item={m} url={m.isNew ? p.previews[m.id] : p.urls[m.storagePath]} peers={photos} onHide={p.onHide} onMove={p.onMove} onReorder={p.onReorder} onRemoveNew={p.onRemoveNew} disabled={p.saving} />
                ))}
              </div>
            )}
            {videos.length > 0 && (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-2">
                {videos.map((m) => (
                  <MediaTile key={m.id} item={m} url={m.thumbnailPath ? p.urls[m.thumbnailPath] : undefined} peers={videos} onHide={p.onHide} onMove={p.onMove} onReorder={p.onReorder} onRemoveNew={p.onRemoveNew} disabled={p.saving} />
                ))}
              </div>
            )}
          </section>
        );
      })}

      {p.uploadErrors.length > 0 && (
        <ul role="alert" className="flex flex-col gap-0.5 border border-missed bg-missed/10 px-3 py-2 text-[12.5px] text-missed-fg" data-testid="waste-edit-upload-errors">
          {p.uploadErrors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
      {p.problems.length > 0 && (
        <ul className="flex flex-col gap-0.5 border border-due bg-due/10 px-3 py-2 text-[12.5px] text-due-fg" data-testid="waste-edit-problems">
          {p.problems.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {p.saveError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 border border-missed bg-missed/10 px-3 py-2 text-[12.5px] text-missed-fg" data-testid="waste-edit-save-error">
          <span className="min-w-0 flex-1">{p.saveError}</span>
          {p.conflict && (
            <button type="button" className={small} onClick={p.onReload}>
              Reload and start again
            </button>
          )}
        </div>
      )}

      <div className="sticky bottom-0 -mx-5 flex flex-wrap items-center gap-2 border-t border-divider bg-neutral-50 px-5 py-3">
        {p.confirmingCancel ? (
          <>
            <span className="min-w-0 flex-1 text-[12.5px] text-ink">Discard your changes? Photos added in this edit are removed.</span>
            <button type="button" onClick={() => p.onConfirmCancel(false)} className="cursor-pointer border border-neutral-300 bg-white px-3 py-1.5 text-[12px] text-neutral-700 hover:bg-neutral-100">
              Keep editing
            </button>
            <button type="button" onClick={() => p.onConfirmCancel(true)} className="cursor-pointer bg-missed px-3 py-1.5 text-[12px] font-semibold text-white">
              Discard changes
            </button>
          </>
        ) : (
          <>
            <span className="min-w-0 flex-1 text-[12px] text-neutral-600">{p.dirty ? 'Unsaved changes.' : 'No changes yet.'}</span>
            <button type="button" onClick={p.onCancel} disabled={p.saving} className="cursor-pointer border border-neutral-300 bg-white px-3 py-1.5 text-[12px] text-neutral-700 hover:bg-neutral-100 disabled:cursor-not-allowed disabled:opacity-60">
              Cancel
            </button>
            <button
              type="button"
              onClick={p.onSave}
              disabled={busy || !p.dirty || p.problems.length > 0}
              className="cursor-pointer bg-teal px-3 py-1.5 text-[12px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60"
            >
              {p.saving ? 'Saving…' : 'Save changes'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
