import { Link } from 'react-router-dom';
import type { RoutePlanningRow } from '../../lib/routePlanningRows';
import { PROBLEM_LABEL, readinessCounts } from '../../lib/routePlanningRows';
import { missingFactsText, routingDetailsHref } from '../../lib/routingForm';
import type { OccurrenceStatus } from '../../lib/occurrences';

const READINESS: Record<RoutePlanningRow['readiness'], { label: string; className: string }> = {
  ready: { label: 'Ready', className: 'border-done text-done-fg bg-done/10' },
  needs_review: { label: 'Needs review', className: 'border-due text-due-fg bg-due/10' },
  missing_data: { label: 'Missing data', className: 'border-missed text-missed-fg bg-missed/10' },
  cannot_place: { label: 'Can’t place', className: 'border-neutral-400 text-neutral-600 bg-neutral-100' },
  nothing_to_plan: { label: 'Already booked', className: 'border-neutral-300 text-neutral-500 bg-white' },
};

const OCC_STYLE: Record<OccurrenceStatus, string> = {
  needed: 'border-due text-due-fg',
  booked: 'border-teal text-teal-700',
  done: 'border-done text-done-fg',
  skipped: 'border-neutral-300 text-neutral-400 line-through',
};
const OCC_TITLE: Record<OccurrenceStatus, string> = {
  needed: 'To plan',
  booked: 'Already booked',
  done: 'Done',
  skipped: 'Skipped - a visit for this was cancelled',
};

const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

interface OccurrencesTabProps {
  rows: RoutePlanningRow[];
  loading: boolean;
  monthLabel: string;
  onEdit: (jobId: string) => void;
}

/** The month's job occurrences and what each job still needs before it can be routed. */
/** Work first: what still has to be planned, most in need of attention at the top; nothing-to-plan rows last. */
const READINESS_ORDER: RoutePlanningRow['readiness'][] = ['missing_data', 'needs_review', 'ready', 'cannot_place', 'nothing_to_plan'];

export default function OccurrencesTab({ rows: unsorted, loading, monthLabel, onEdit }: OccurrencesTabProps) {
  const rows = [...unsorted].sort((a, b) => READINESS_ORDER.indexOf(a.readiness) - READINESS_ORDER.indexOf(b.readiness));
  const c = readinessCounts(rows);
  if (loading) return <div className="py-10 text-center text-[13px] text-neutral-500">Loading {monthLabel}…</div>;
  return (
    <div className="flex flex-col gap-3" data-testid="route-occurrences">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
        {(
          [
            ['Visits to plan', c.occurrencesNeeded],
            ['Ready', c.ready],
            ['Needs review', c.needs_review],
            ['Missing data', c.missing_data],
            ['Can’t place', c.cannot_place],
          ] as [string, number][]
        ).map(([label, value]) => (
          <div key={label} className="border border-neutral-300 bg-white p-3">
            <div className="text-[11px] text-neutral-600">{label}</div>
            <div className="font-heading text-[22px] leading-none font-semibold tabular-nums">{value}</div>
          </div>
        ))}
      </div>

      {rows.length === 0 ? (
        <div className="border border-neutral-300 bg-white py-10 text-center text-[13px] text-neutral-600">Nothing is due in {monthLabel}.</div>
      ) : (
        <ul className="flex flex-col border border-neutral-300 bg-white">
          {rows.map((r) => (
            <li key={r.job.id} data-testid="route-occurrence-row" className="flex flex-wrap items-start gap-3 border-b border-divider px-3 py-2.5 last:border-b-0">
              <div className="min-w-[220px] flex-1">
                <div className="text-[13px] font-semibold text-ink">
                  {r.job.buildingName} · <span className="font-normal">{r.job.jobSummary}</span>
                </div>
                <div className="text-[11.5px] text-neutral-600">
                  {r.job.clientName} · {r.job.frequency}
                  {r.postcode ? ` · ${r.postcode}` : ''}
                  {r.postcodeFromAddress && <span className="text-due-fg"> (from address - not saved)</span>}
                </div>
                {r.problem && <div className="mt-0.5 text-[11.5px] text-missed-fg">{PROBLEM_LABEL[r.problem]}</div>}
                {!r.problem && r.missing.length > 0 && r.neededCount > 0 && (
                  <div className="mt-0.5 text-[11.5px] text-missed-fg" data-testid="route-occurrence-missing">Missing - {missingFactsText(r.missing)}</div>
                )}
                {r.unmatchedVisitIds.length > 0 && (
                  <div className="mt-0.5 text-[11.5px] text-neutral-600">{r.unmatchedVisitIds.length} other visit(s) this month not matched to a due date</div>
                )}
              </div>
              <div className="flex max-w-[360px] flex-wrap gap-1">
                {r.occurrences.map((o) => (
                  <span
                    key={o.occurrenceKey}
                    title={`${OCC_TITLE[o.status]}${o.nominalDate ? '' : ' - any day this month'}`}
                    className={`border px-1.5 py-0.5 text-[11px] tabular-nums ${OCC_STYLE[o.status]}`}
                  >
                    {o.nominalDate ? shortDate(o.nominalDate) : 'Any day'}
                  </span>
                ))}
              </div>
              <span className={`border px-2 py-0.5 text-[11px] font-semibold ${READINESS[r.readiness].className}`}>{READINESS[r.readiness].label}</span>
              <div className="flex flex-col items-end gap-0.5">
                <button onClick={() => onEdit(r.job.id)} className="cursor-pointer border border-neutral-300 px-2.5 py-1 text-[12px] text-ink hover:bg-neutral-100">
                  Routing details
                </button>
                <Link to={routingDetailsHref(r.job.buildingId, r.job.id)} className="text-[11px] text-teal-700 hover:underline" data-testid="route-occurrence-open-building">
                  Open building ›
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
