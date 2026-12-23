import { Link } from 'react-router-dom';
import { jobsInActivePlan, type InPlanning } from '../../lib/planningMembership';
import { monthBounds } from '../../lib/monthMatrix';
import { isRoutingNotSetUp, useRoutePlan, useRouteStops } from './routingQueries';
import { getPlanForPeriod, listRouteStops } from '../../repository/routePlansRepository';

export interface PlanBookingConflict extends InPlanning {
  /** 'YYYY-MM' of the plan the job is in. */
  monthPrefix: string;
}

/**
 * Whether booking `jobId` on `dateISO` by hand would clash with the route plan of that month: the job already has a visit waiting
 * in the month's ACTIVE (draft or approved) plan, which books it when the plan is published - the same rule Monthly Plan's
 * "In planning" uses (jobsInActivePlan). The booking forms block such a booking and point to the plan instead. While it is being
 * checked they wait. When route planning cannot be loaded at all (not set up) nothing is blocked here - the database still
 * refuses to approve or publish a plan over a visit booked elsewhere.
 */
export function usePlanBookingConflict(jobId: string | null, dateISO: string | null): { conflict: PlanBookingConflict | null; pending: boolean } {
  const monthPrefix = dateISO && /^\d{4}-\d{2}-\d{2}$/.test(dateISO) ? dateISO.slice(0, 7) : null;
  const range = monthPrefix ? monthBounds(Number(monthPrefix.slice(0, 4)), Number(monthPrefix.slice(5, 7))) : { from: '', to: '' };
  const enabled = !!jobId && !!monthPrefix;
  const plan = useRoutePlan(range.from, range.to, enabled);
  const stops = useRouteStops(enabled ? plan.data?.id ?? null : null);
  if (!enabled) return { conflict: null, pending: false };
  const pending = plan.isLoading || (plan.data != null && stops.isLoading);
  const inPlan = jobsInActivePlan(plan.data ?? null, stops.data ?? [], []).get(jobId!);
  return { conflict: inPlan && monthPrefix ? { ...inPlan, monthPrefix } : null, pending };
}

/**
 * The same check for a booking made without a form (Schedule's drag-a-job-onto-a-day): reads the month's plan and refuses with
 * the explanation if the job is waiting in it. Route planning not set up in this database = nothing to clash with.
 */
export async function assertNoPlanBookingConflict(jobId: string, dateISO: string): Promise<void> {
  const monthPrefix = dateISO.slice(0, 7);
  const range = monthBounds(Number(monthPrefix.slice(0, 4)), Number(monthPrefix.slice(5, 7)));
  let conflict: InPlanning | undefined;
  try {
    const plan = await getPlanForPeriod(range.from, range.to);
    const stops = plan && (plan.status === 'draft' || plan.status === 'approved') ? await listRouteStops(plan.id) : [];
    conflict = jobsInActivePlan(plan, stops, []).get(jobId);
  } catch (e) {
    if (isRoutingNotSetUp(e)) return;
    throw e;
  }
  if (conflict) {
    throw new Error(
      `This job already has a visit in the ${monthName(monthPrefix)} route plan (${conflict.planStatus}). It is booked when that plan is published - change it in Monthly Plan › Plan this month instead, so it is not booked twice.`,
    );
  }
}

function monthName(monthPrefix: string): string {
  return new Date(Date.UTC(Number(monthPrefix.slice(0, 4)), Number(monthPrefix.slice(5, 7)) - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** The explanation a booking form shows instead of letting a clashing booking through. */
export function PlanConflictNote({ conflict }: { conflict: PlanBookingConflict }) {
  return (
    <div role="alert" className="border border-teal bg-teal-100/40 px-2 py-1.5 text-[11.5px] text-ink" data-testid="plan-booking-conflict">
      This job already has a visit in the {monthName(conflict.monthPrefix)} route plan ({conflict.planStatus === 'approved' ? 'approved' : 'draft'}). It is booked when
      that plan is published - change it in the plan rather than booking it here, so it is not booked twice.{' '}
      <Link to={`/monthly-plan?month=${conflict.monthPrefix}&plan=schedule`} className="font-semibold text-teal-700 hover:underline" data-testid="plan-booking-conflict-link">
        Open the plan
      </Link>
    </div>
  );
}
