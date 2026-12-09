// The office's edit of one waste report, without React: the draft (fields + media in display order), the media operations (hide /
// restore, move between Before and After, reorder, add / drop a new photo), the checks the database makes again
// (manager_waste_update_report, migration 20261210100000) and the save payload. Also the plain-words history of an edit.
import type { WasteEditDetails, WasteReportDetail, WasteReportMedia, WasteReportUpdate } from '../repository/wasteReportsRepository';
import { formatWasteWorkDates } from './wasteReportPdf';

export type WastePhase = 'before' | 'after';

export const WASTE_EDIT_LIMITS = {
  maxAddressLength: 500,
  maxDescriptionLength: 10_000,
  /** The reporter's submission rule, kept for edits: the work spans at most a year (end - start <= 366 days). */
  maxSpanDays: 366,
  /** Per section, of what is SHOWN (the reporter's submission limits). */
  maxPhotosPerSection: 30,
  maxVideosPerSection: 5,
  /** New photos in one save. */
  maxNewPhotosPerSave: 20,
} as const;

export interface DraftMedia {
  id: string;
  kind: 'photo' | 'video';
  phase: WastePhase;
  hidden: boolean;
  storagePath: string;
  thumbnailPath: string | null;
  durationSeconds: number | null;
  /** A photo uploaded during this edit (not yet part of the report). */
  isNew: boolean;
  /** Its position before the edit (null for a new photo). */
  originalSortOrder: number | null;
}

export interface WasteEditDraft {
  address: string;
  startDate: string;
  endDate: string;
  description: string;
  /** All media, Before first then After, each in display order. */
  media: DraftMedia[];
}

const fromMedia = (m: WasteReportMedia): DraftMedia => ({
  id: m.id,
  kind: m.kind,
  phase: m.phase,
  hidden: !!m.hiddenAt,
  storagePath: m.storagePath,
  thumbnailPath: m.thumbnailPath,
  durationSeconds: m.durationSeconds,
  isNew: false,
  originalSortOrder: m.sortOrder,
});

/** The edit form, filled with the report as it is now. */
export function startWasteEdit(report: WasteReportDetail): WasteEditDraft {
  return {
    address: report.address,
    startDate: report.startDate,
    endDate: report.endDate,
    description: report.description,
    media: [...report.media.filter((m) => m.phase === 'before'), ...report.media.filter((m) => m.phase === 'after')].map(fromMedia),
  };
}

/** The draft's media of one section, in display order. */
export const sectionMedia = (draft: WasteEditDraft, phase: WastePhase): DraftMedia[] => draft.media.filter((m) => m.phase === phase);

const withMedia = (draft: WasteEditDraft, media: DraftMedia[]): WasteEditDraft => ({
  ...draft,
  media: [...media.filter((m) => m.phase === 'before'), ...media.filter((m) => m.phase === 'after')],
});

/** Hides an item (or shows it again). A new photo is never hidden - it is dropped instead (removeNewPhoto). */
export function toggleHidden(draft: WasteEditDraft, id: string): WasteEditDraft {
  return withMedia(
    draft,
    draft.media.map((m) => (m.id === id && !m.isNew ? { ...m, hidden: !m.hidden } : m)),
  );
}

/** Moves an item to the other section, at its end. */
export function moveToOtherSection(draft: WasteEditDraft, id: string): WasteEditDraft {
  const item = draft.media.find((m) => m.id === id);
  if (!item) return draft;
  const moved = { ...item, phase: (item.phase === 'before' ? 'after' : 'before') as WastePhase };
  return withMedia(draft, [...draft.media.filter((m) => m.id !== id), moved]);
}

/** Swaps an item with the previous (-1) or next (+1) item of the same kind in its section. Photos and videos are ordered separately. */
export function moveWithinSection(draft: WasteEditDraft, id: string, direction: -1 | 1): WasteEditDraft {
  const item = draft.media.find((m) => m.id === id);
  if (!item) return draft;
  const peers = draft.media.filter((m) => m.phase === item.phase && m.kind === item.kind);
  const at = peers.findIndex((m) => m.id === id);
  const other = peers[at + direction];
  if (!other) return draft;
  const media = [...draft.media];
  const i = media.findIndex((m) => m.id === id);
  const j = media.findIndex((m) => m.id === other.id);
  [media[i], media[j]] = [media[j], media[i]];
  return withMedia(draft, media);
}

/** Adds a photo uploaded and checked for this edit, at the end of its section. */
export function addNewPhoto(draft: WasteEditDraft, photo: { id: string; storagePath: string; phase: WastePhase }): WasteEditDraft {
  const item: DraftMedia = { ...photo, kind: 'photo', hidden: false, thumbnailPath: null, durationSeconds: null, isNew: true, originalSortOrder: null };
  return withMedia(draft, [...draft.media, item]);
}

/** Drops a photo uploaded during this edit (its file is removed by the caller). */
export function removeNewPhoto(draft: WasteEditDraft, id: string): WasteEditDraft {
  return withMedia(
    draft,
    draft.media.filter((m) => !(m.id === id && m.isNew)),
  );
}

const daysBetween = (start: string, end: string) => Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);

/** What is shown in each section: { 'before:photo': n, ... }. */
function shownCounts(media: { phase: string; kind: string; hidden: boolean }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of media) if (!m.hidden) out[`${m.phase}:${m.kind}`] = (out[`${m.phase}:${m.kind}`] ?? 0) + 1;
  return out;
}

/**
 * The problems that stop a save, in plain words - the same rules the database applies. Future work dates are allowed. A section's
 * 30-photo / 5-video limit is only checked when the edit makes that section show more than before.
 */
export function checkWasteEdit(report: WasteReportDetail, draft: WasteEditDraft): string[] {
  const problems: string[] = [];
  const address = draft.address.trim();
  if (!address) problems.push('Enter the job address.');
  else if (address.length > WASTE_EDIT_LIMITS.maxAddressLength) problems.push(`The address is too long (${WASTE_EDIT_LIMITS.maxAddressLength} characters at most).`);
  if (!draft.startDate || !draft.endDate) problems.push('Enter the start and end dates.');
  else if (draft.endDate < draft.startDate) problems.push('The end date cannot be before the start date.');
  else if (daysBetween(draft.startDate, draft.endDate) > WASTE_EDIT_LIMITS.maxSpanDays) problems.push('The work cannot span more than a year.');
  if (draft.description.length > WASTE_EDIT_LIMITS.maxDescriptionLength) problems.push('The description is too long (10,000 characters at most).');
  if (draft.media.filter((m) => m.isNew).length > WASTE_EDIT_LIMITS.maxNewPhotosPerSave) problems.push(`Add at most ${WASTE_EDIT_LIMITS.maxNewPhotosPerSave} photos at a time.`);
  const before = shownCounts(report.media.map((m) => ({ phase: m.phase, kind: m.kind, hidden: !!m.hiddenAt })));
  const after = shownCounts(draft.media);
  for (const phase of ['before', 'after'] as const) {
    const label = phase === 'before' ? 'Before' : 'After';
    const photos = after[`${phase}:photo`] ?? 0;
    const videos = after[`${phase}:video`] ?? 0;
    if (photos > WASTE_EDIT_LIMITS.maxPhotosPerSection && photos > (before[`${phase}:photo`] ?? 0)) problems.push(`${label} can show at most ${WASTE_EDIT_LIMITS.maxPhotosPerSection} photos. Hide some first.`);
    if (videos > WASTE_EDIT_LIMITS.maxVideosPerSection && videos > (before[`${phase}:video`] ?? 0)) problems.push(`${label} can show at most ${WASTE_EDIT_LIMITS.maxVideosPerSection} videos. Hide some first.`);
  }
  return problems;
}

/**
 * Positions to save, per section. The items that were already in the section keep their positions as long as they keep their order
 * and everything else (photos moved in from the other section, new photos) comes after them - numbered on from the highest - so an edit
 * that only changes the text, or moves one item across, records no reordering of the others. A section whose order changed is
 * numbered 0, 1, 2... in display order.
 */
function positions(report: WasteReportDetail, draft: WasteEditDraft): Map<string, number> {
  const out = new Map<string, number>();
  const originalPhase = new Map(report.media.map((m) => [m.id, m.phase]));
  for (const phase of ['before', 'after'] as const) {
    const items = sectionMedia(draft, phase);
    const stays = (m: DraftMedia) => !m.isNew && originalPhase.get(m.id) === phase;
    const stayed = items.filter(stays);
    const originalOrder = report.media.filter((m) => m.phase === phase && stayed.some((s) => s.id === m.id)).map((m) => m.id);
    const sameOrder = stayed.every((m, i) => m.id === originalOrder[i]);
    const arrivalsAfter = items.slice(0, stayed.length).every(stays);
    if (sameOrder && arrivalsAfter) {
      let next = stayed.reduce((max, m) => Math.max(max, (m.originalSortOrder as number) + 1), 0);
      for (const m of items) out.set(m.id, stays(m) ? (m.originalSortOrder as number) : next++);
    } else {
      items.forEach((m, i) => out.set(m.id, i));
    }
  }
  return out;
}

/** The save request: every existing media row (as it should be) and the new photos. */
export function wasteEditPayload(report: WasteReportDetail, draft: WasteEditDraft): WasteReportUpdate {
  const pos = positions(report, draft);
  return {
    reportId: report.id,
    expectedVersion: report.version,
    address: draft.address.trim(),
    startDate: draft.startDate,
    endDate: draft.endDate,
    description: draft.description,
    media: draft.media.filter((m) => !m.isNew).map((m) => ({ id: m.id, phase: m.phase, sortOrder: pos.get(m.id) as number, hidden: m.hidden })),
    newPhotos: draft.media.filter((m) => m.isNew).map((m) => ({ id: m.id, storagePath: m.storagePath, phase: m.phase, sortOrder: pos.get(m.id) as number })),
  };
}

/** True when the draft differs from the report (what Save would change). */
export function isWasteEditDirty(report: WasteReportDetail, draft: WasteEditDraft): boolean {
  if (draft.address.trim() !== report.address || draft.startDate !== report.startDate || draft.endDate !== report.endDate || draft.description !== report.description) return true;
  const payload = wasteEditPayload(report, draft);
  if (payload.newPhotos.length > 0) return true;
  const byId = new Map(report.media.map((m) => [m.id, m]));
  return payload.media.some((m) => {
    const o = byId.get(m.id);
    return !o || o.phase !== m.phase || o.sortOrder !== m.sortOrder || !!o.hiddenAt !== m.hidden;
  });
}

/** The paths of photos uploaded during this edit (removed if the edit is not saved). */
export const newPhotoPaths = (draft: WasteEditDraft): string[] => draft.media.filter((m) => m.isNew).map((m) => m.storagePath);

// ---- history ---------------------------------------------------------------------------------------------------------------------
const FIELD_LABEL: Record<string, string> = { address: 'Address', work_start_date: 'Start date', work_end_date: 'End date', description: 'Work carried out' };
const day = (iso: string) => (/^\d{4}-\d{2}-\d{2}$/.test(iso) ? formatWasteWorkDates(iso, iso) : iso);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const oneLine = (text: string) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > 80 ? `${t.slice(0, 79)}…` : t || '(empty)';
};

/** The lines shown under an "Edited" history entry: each field's before → after, and what happened to the photos and videos. */
export function describeWasteEdit(details: WasteEditDetails): string[] {
  const lines: string[] = [];
  for (const key of ['address', 'work_start_date', 'work_end_date', 'description'] as const) {
    const change = details.fields[key];
    if (!change) continue;
    const isDate = key !== 'address' && key !== 'description';
    const from = isDate ? day(String(change.from)) : `“${oneLine(String(change.from ?? ''))}”`;
    const to = isDate ? day(String(change.to)) : `“${oneLine(String(change.to ?? ''))}”`;
    lines.push(`${FIELD_LABEL[key]}: ${from} → ${to}`);
  }
  const count = (change: string, kind: string) => details.media.filter((m) => m.change === change && m.kind === kind).length;
  const media = (change: string, verb: string) => {
    const photos = count(change, 'photo');
    const videos = count(change, 'video');
    const parts = [photos ? plural(photos, 'photo') : '', videos ? plural(videos, 'video') : ''].filter(Boolean);
    if (parts.length) lines.push(`${verb} ${parts.join(' and ')}`);
  };
  media('hidden', 'Hid');
  media('restored', 'Showed again');
  for (const phase of ['before', 'after'] as const) {
    const moved = details.media.filter((m) => m.change === 'moved' && m.to === phase);
    if (moved.length) {
      const photos = moved.filter((m) => m.kind === 'photo').length;
      const videos = moved.length - photos;
      lines.push(`Moved ${[photos ? plural(photos, 'photo') : '', videos ? plural(videos, 'video') : ''].filter(Boolean).join(' and ')} to ${phase === 'before' ? 'Before' : 'After'}`);
    }
  }
  media('reordered', 'Reordered');
  if (details.addedPhotos.length) lines.push(`Added ${plural(details.addedPhotos.length, 'photo')}`);
  if (details.wasSent) lines.push('Edited after it had been marked as sent');
  return lines;
}
