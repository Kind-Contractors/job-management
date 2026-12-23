import type { RoutePlanningRow } from './routePlanningRows';
import type { Occurrence } from './occurrences';
import { isRecurringFrequency } from './firstDueSchedule';
import { validCoordinates } from './geocode';

/**
 * THE month's planning workload, shared by every part of the planning workspace (readiness line, Organise, the Plan board) so
 * they all count the same visits by the same rules:
 *
 *  - toPlan:    jobs with at least one occurrence IN the month still to plan (no visit yet) and a schedule that can be trusted.
 *               This is the workload. A job whose building has no usable location stays here (it is a real visit) and is only
 *               flagged "needs a location".
 *  - booked:    jobs whose month occurrences all have a visit already - counted, never planned again.
 *  - attention: jobs with NO confirmed occurrence this month that the manager should fix - recurring work with no schedule, a
 *               schedule that contradicts the job's frequency, or one the month cannot be worked out from. Kept apart: they
 *               never inflate the month's counts. A job with neither a frequency nor a schedule is ignored, as Monthly Plan does.
 *
 * Pure: it only sorts the rows buildRoutePlanningRows already made; it adds, removes or changes nothing in any plan.
 */
export type AttentionReason = 'no_schedule' | 'schedule_mismatch' | 'not_determinable' | 'week_cadence_needs_anchor';

export interface AttentionItem {
  row: RoutePlanningRow;
  reason: AttentionReason;
}

export interface MonthPlanningSet {
  toPlan: RoutePlanningRow[];
  booked: RoutePlanningRow[];
  attention: AttentionItem[];
  counts: {
    /** Occurrences in the month still to plan. */
    visitsToPlan: number;
    jobsToPlan: number;
    /** Jobs to plan with everything route planning needs, approved. */
    ready: number;
    /** Jobs to plan whose time on site / crew is missing or whose routing details are not approved. */
    needDetails: number;
    /** Jobs to plan whose building has no usable location (not on the map; the optimiser cannot use them). */
    needLocation: number;
    /** Occurrences in the month that already have a visit. */
    bookedVisits: number;
    attention: number;
  };
}

export const ATTENTION_LABEL: Record<AttentionReason, string> = {
  no_schedule: 'Recurring, but no schedule - it never comes due',
  schedule_mismatch: 'Schedule doesn’t match the job’s frequency',
  not_determinable: 'The month can’t be worked out from its schedule',
  week_cadence_needs_anchor: 'Weekly schedule needs a start date',
};

/** The building has a location the map and the optimiser can use. */
export function hasUsableLocation(row: RoutePlanningRow): boolean {
  const b = row.buildingRouting;
  return b?.lat != null && b?.lng != null && validCoordinates(Number(b.lat), Number(b.lng));
}

export function monthPlanningSet(rows: RoutePlanningRow[]): MonthPlanningSet {
  const toPlan: RoutePlanningRow[] = [];
  const booked: RoutePlanningRow[] = [];
  const attention: AttentionItem[] = [];
  let bookedVisits = 0;
  for (const row of rows) {
    if (row.problem) {
      if (row.problem === 'no_schedule' && !isRecurringFrequency(row.job.frequencyType ?? null)) continue;
      if (row.problem === 'no_schedule' || row.problem === 'schedule_mismatch' || row.problem === 'not_determinable' || row.problem === 'week_cadence_needs_anchor') {
        attention.push({ row, reason: row.problem });
      }
      continue;
    }
    bookedVisits += row.occurrences.filter((o) => o.status === 'booked' || o.status === 'done').length;
    if (row.neededCount > 0) toPlan.push(row);
    else if (row.occurrences.length > 0) booked.push(row);
  }
  return {
    toPlan,
    booked,
    attention,
    counts: {
      visitsToPlan: toPlan.reduce((n, r) => n + r.neededCount, 0),
      jobsToPlan: toPlan.length,
      ready: toPlan.filter((r) => r.readiness === 'ready').length,
      needDetails: toPlan.filter((r) => r.missing.some((m) => m !== 'location') || r.profile?.status !== 'approved').length,
      needLocation: toPlan.filter((r) => !hasUsableLocation(r)).length,
      bookedVisits,
      attention: attention.length,
    },
  };
}

/** The month's occurrences still to plan - what "Start the plan" and "Add N new due visits" put in the plan. */
export function neededOccurrencesOf(set: MonthPlanningSet): Occurrence[] {
  return set.toPlan.flatMap((r) => r.occurrences.filter((o) => o.status === 'needed'));
}
