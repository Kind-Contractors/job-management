import type { Technician, WeekVisit } from '../domain/types';
import { compareCodePoints, compareTimestamps } from './dayItems';

/** Every technician on a visit — the primary first, then additional ones in assignment order. Unknown ids are skipped. */
export function visitTechnicianNames(visit: WeekVisit, technicianById: Map<string, Technician>): string[] {
  // `?? []`: visits restored from a cache written before additionalTechnicianIds existed have no such field.
  const ids = [visit.technicianId, ...(visit.additionalTechnicianIds ?? [])].filter((id): id is string => id != null);
  return ids.flatMap((id) => {
    const t = technicianById.get(id);
    return t ? [t.name] : [];
  });
}

/** Compact label: "Anna" for a single-technician visit (unchanged), "Anna +2" for a multi-technician one, "Unassigned" when nobody is. */
export function visitTechnicianLabel(visit: WeekVisit, technicianById: Map<string, Technician>): string {
  const names = visitTechnicianNames(visit, technicianById);
  if (names.length === 0) return 'Unassigned';
  return names.length === 1 ? names[0] : `${names[0]} +${names.length - 1}`;
}

/** True when nobody is on the visit yet - no primary and no additional technicians. Shown in Schedule's "Unassigned" row. */
export function isUnassignedVisit(visit: WeekVisit): boolean {
  return visit.technicianId == null && (visit.additionalTechnicianIds ?? []).length === 0;
}

/** True when this technician is the primary or one of the additional technicians on the visit. */
export function isVisitParticipant(visit: WeekVisit, technicianId: string): boolean {
  return visit.technicianId === technicianId || (visit.additionalTechnicianIds ?? []).includes(technicianId);
}

/**
 * Running order within a day: manually ordered visits first (lowest number
 * first), then unordered ones by creation time - the same rule the technician
 * app's lists use in the database, so both sides always agree.
 */
export function compareVisitsInDay(a: WeekVisit, b: WeekVisit): number {
  if (a.sortOrder != null && b.sortOrder != null && a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  if (a.sortOrder != null && b.sortOrder == null) return -1;
  if (a.sortOrder == null && b.sortOrder != null) return 1;
  // `?? ''`: a stale cached visit may predate createdAt.
  return compareTimestamps(a.createdAt ?? '', b.createdAt ?? '') || compareCodePoints(a.id, b.id);
}
