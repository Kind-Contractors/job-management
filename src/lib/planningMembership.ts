import type { CrewDay, RoutePlan, RouteStop } from '../domain/routing';

/** A job of the month that is already in the month's active route plan - so it is booked by publishing that plan, not by hand. */
export interface InPlanning {
  planStatus: 'draft' | 'approved';
  /** The day of its (first) placed stop, or null while it is not placed on a crew yet. */
  placedOn: string | null;
}

/**
 * Which jobs have a visit waiting in the month's ACTIVE plan (draft or approved): an unpublished stop for the job. Booking such a
 * job directly would create a visit the plan does not know about, and publishing would then be refused ("already booked"), so
 * Monthly Plan shows these as "In planning" instead of offering Book. A published or cancelled plan is not active: its unplaced
 * leftovers are booked by hand as before. Pure - from the records the planning screens already load.
 */
export function jobsInActivePlan(
  plan: Pick<RoutePlan, 'status'> | null,
  stops: Pick<RouteStop, 'jobId' | 'crewDayId' | 'publishedVisitId'>[],
  crewDays: Pick<CrewDay, 'id' | 'workDate'>[],
): Map<string, InPlanning> {
  const out = new Map<string, InPlanning>();
  if (!plan || (plan.status !== 'draft' && plan.status !== 'approved')) return out;
  const dayOf = new Map(crewDays.map((c) => [c.id, c.workDate]));
  for (const s of stops) {
    if (s.publishedVisitId) continue;
    const day = s.crewDayId ? (dayOf.get(s.crewDayId) ?? null) : null;
    const prev = out.get(s.jobId);
    const placedOn = prev?.placedOn && day ? (prev.placedOn < day ? prev.placedOn : day) : (prev?.placedOn ?? day);
    out.set(s.jobId, { planStatus: plan.status, placedOn });
  }
  return out;
}
