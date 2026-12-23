import type { RoutePlan, RouteStop } from '../domain/routing';

/**
 * Where a month's planning stands, for the one progress line on Monthly Plan: Organise -> Crews -> Placed -> Approved ->
 * Published. Pure and derived only from the records the planning screens already load - it stores nothing and decides
 * nothing (approval and publishing keep their own checks in the database).
 */
export type ProgressState = 'done' | 'current' | 'todo';

export interface PlanningProgressInput {
  plan: Pick<RoutePlan, 'status'> | null;
  stops: Pick<RouteStop, 'crewDayId' | 'publishedVisitId' | 'groupId'>[];
  /** Crew-days set up in the month (any van, any day). */
  crewDayCount: number;
  /** Saved groups in the plan. */
  groupCount: number;
}

export interface PlanningProgressStep {
  key: 'organise' | 'crews' | 'placed' | 'approved' | 'published';
  label: string;
  state: ProgressState;
  detail: string;
}

export function planningProgress({ plan, stops, crewDayCount, groupCount }: PlanningProgressInput): PlanningProgressStep[] {
  const live = stops.filter((s) => !s.publishedVisitId);
  const placed = live.filter((s) => s.crewDayId).length;
  const published = plan?.status === 'published';
  const approved = plan?.status === 'approved' || published;
  const grouped = groupCount > 0 && live.some((s) => s.groupId);

  const raw: Omit<PlanningProgressStep, 'state'>[] = [
    { key: 'organise', label: 'Organise', detail: !plan ? 'no plan yet' : grouped ? `${groupCount} group${groupCount === 1 ? '' : 's'}` : 'not grouped' },
    { key: 'crews', label: 'Crews', detail: `${crewDayCount} crew-day${crewDayCount === 1 ? '' : 's'}` },
    { key: 'placed', label: 'Placed', detail: plan ? `${placed} of ${live.length}` : '—' },
    { key: 'approved', label: 'Approved', detail: approved ? 'yes' : 'not yet' },
    { key: 'published', label: 'Published', detail: published ? 'booked on the Schedule' : 'not yet' },
  ];
  // Done = that part of the work is in place. Organising is optional (a manager may place visits without groups), so it
  // never holds the later steps back; it simply shows as done once groups exist or the plan has moved on.
  const done: Record<PlanningProgressStep['key'], boolean> = {
    organise: plan != null && (grouped || placed > 0 || approved),
    crews: crewDayCount > 0,
    placed: plan != null && live.length > 0 && placed === live.length,
    approved,
    published,
  };
  const firstOpen = raw.findIndex((s) => !done[s.key]);
  return raw.map((s, i) => ({ ...s, state: done[s.key] ? 'done' : i === firstOpen ? 'current' : 'todo' }));
}
