import type { BuildingRow, JobRow } from '../domain/types';
import type { BuildingRouting, JobRoutingProfile, RoutingSettings } from '../domain/routing';
import { jobOccurrences, type JobOccurrences, type OccurrenceProblem } from './occurrences';
import { extractUkPostcode, missingRoutingFacts, normalisePostcode, resolveFlexibility } from './routingData';

/**
 * One row of the Route planning "Occurrences" list: a job, its occurrences in the period (matched to existing visits),
 * and what is still missing before it can be routed. Pure - built from data the page already has.
 */
export interface RoutePlanningRow {
  job: JobRow;
  occurrences: JobOccurrences['occurrences'];
  unmatchedVisitIds: string[];
  problem: OccurrenceProblem | null;
  /** Occurrences still to plan (no visit yet). */
  neededCount: number;
  profile: JobRoutingProfile | null;
  buildingRouting: BuildingRouting | null;
  /** The postcode to use: the building's own, or the one found in its address (a suggestion until saved). */
  postcode: string | null;
  postcodeFromAddress: boolean;
  missing: ReturnType<typeof missingRoutingFacts>;
  /** Ready = something to plan, nothing missing, profile approved. */
  readiness: 'ready' | 'needs_review' | 'missing_data' | 'cannot_place' | 'nothing_to_plan';
}

export function buildRoutePlanningRows(
  jobs: JobRow[],
  buildings: Map<string, BuildingRow>,
  profiles: Map<string, JobRoutingProfile>,
  buildingRouting: Map<string, BuildingRouting>,
  settings: RoutingSettings | null,
  range: { from: string; to: string },
): RoutePlanningRow[] {
  const rows: RoutePlanningRow[] = [];
  for (const job of jobs) {
    const profile = profiles.get(job.id) ?? null;
    const flex = resolveFlexibility(profile, settings, job.frequencyType);
    const occ = jobOccurrences(
      { id: job.id, lifecycleStatus: job.lifecycleStatus, serviceEndsOn: job.serviceEndsOn ?? null, frequencyType: job.frequencyType ?? null, schedule: job.schedule, visits: job.visits },
      { ...range, flex },
    );
    // Jobs with nothing in the period and no problem worth showing are left out (e.g. a quarterly job off-cycle).
    if (occ.occurrences.length === 0 && (occ.problem === null || occ.problem === 'on_request' || occ.problem === 'not_active')) continue;
    const building = buildings.get(job.buildingId);
    const routing = buildingRouting.get(job.buildingId) ?? null;
    const own = normalisePostcode(building?.postcode);
    const found = own ? null : extractUkPostcode(building?.address);
    const missing = missingRoutingFacts(profile, routing);
    const neededCount = occ.occurrences.filter((o) => o.status === 'needed').length;
    const readiness: RoutePlanningRow['readiness'] =
      occ.problem ? 'cannot_place'
        : neededCount === 0 ? 'nothing_to_plan'
          : missing.length > 0 ? 'missing_data'
            : profile?.status !== 'approved' ? 'needs_review'
              : 'ready';
    rows.push({
      job,
      occurrences: occ.occurrences,
      unmatchedVisitIds: occ.unmatchedVisitIds,
      problem: occ.problem,
      neededCount,
      profile,
      buildingRouting: routing,
      postcode: own ?? found,
      postcodeFromAddress: !own && !!found,
      missing,
      readiness,
    });
  }
  const order = { cannot_place: 0, missing_data: 1, needs_review: 2, ready: 3, nothing_to_plan: 4 } as const;
  return rows.sort((a, b) => order[a.readiness] - order[b.readiness] || a.job.clientName.localeCompare(b.job.clientName) || a.job.buildingName.localeCompare(b.job.buildingName));
}

export function readinessCounts(rows: RoutePlanningRow[]): Record<RoutePlanningRow['readiness'], number> & { occurrencesNeeded: number } {
  const c = { ready: 0, needs_review: 0, missing_data: 0, cannot_place: 0, nothing_to_plan: 0, occurrencesNeeded: 0 };
  for (const r of rows) {
    c[r.readiness] += 1;
    c.occurrencesNeeded += r.neededCount;
  }
  return c;
}

export const PROBLEM_LABEL: Record<OccurrenceProblem, string> = {
  no_schedule: 'No schedule set',
  on_request: 'On request only',
  week_cadence_needs_anchor: 'Weekly schedule needs a start date',
  not_determinable: 'Schedule can’t be placed in months',
  not_active: 'Job not active',
  schedule_mismatch: 'Schedule doesn’t match the job’s frequency',
};

export const MISSING_LABEL: Record<RoutePlanningRow['missing'][number], string> = {
  location: 'Location',
  duration: 'Time on site',
  min_crew: 'Minimum crew',
};
