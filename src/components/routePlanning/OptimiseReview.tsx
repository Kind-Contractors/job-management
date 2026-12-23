import { groupExcluded, placedSummary, providerCopy, type OptimiserProvider, type ProposalResultIn, type ProposalReview } from '../../lib/optimiseReview';

/** The review pieces of the Optimise dialog (presentational: everything arrives as props). */

interface Common {
  provider: OptimiserProvider;
  jobName: (stopId: string) => string;
}

/** "Placed 14 of 14 eligible visits" - and what became of the rest. */
export function PlacedSummaryLine({ provider, sentCount, excluded, result }: { provider: OptimiserProvider; sentCount: number; excluded: unknown[]; result: ProposalResultIn }) {
  const s = placedSummary({ sentCount, excluded, result });
  const name = providerCopy(provider).name;
  return (
    <div className="mt-1 text-[12px]" data-testid="optimise-placed-summary">
      <span className="font-semibold">Placed {s.placed} of {s.eligible} eligible visit{s.eligible === 1 ? '' : 's'}</span>
      <span className="text-neutral-600">
        {s.unplaced > 0 && ` · ${s.unplaced} ${name} could not fit`}
        {s.refused > 0 && ` · ${s.refused} placed on a day not allowed (left out)`}
        {s.missing > 0 && ` · ${s.missing} not in ${name}'s answer`}
        {s.notSent > 0 && ` · ${s.notSent} not sent at all (listed below)`}
      </span>
      {s.notSent > 0 && <span className="block text-[11px] text-neutral-500">{s.considered} visit{s.considered === 1 ? '' : 's'} in these dates were looked at: {s.eligible} eligible, {s.notSent} not.</span>}
    </div>
  );
}

/** Visits the optimiser could not fit, each with its reasons where the optimiser gave them (Google does). */
export function UnscheduledList({ provider, jobName, result }: Common & { result: ProposalResultIn }) {
  if (result.unscheduled.length === 0) return null;
  const copy = providerCopy(provider);
  const n = result.unscheduled.length;
  return (
    <div className="mt-2 text-[12px] text-due-fg" data-testid="optimise-unscheduled">
      {copy.couldNotFit} {n} visit{n === 1 ? '' : 's'}; using this route takes {n === 1 ? 'it' : 'them'} off their crew:
      <ul className="list-disc pl-5">
        {result.unscheduled.map((id) => {
          const why = result.unscheduled_reasons?.[id] ?? [];
          return (
            <li key={id}>
              {jobName(id)}
              {why.length > 0
                ? <span className="text-neutral-700" data-testid="optimise-skip-reason"> - {copy.name} says: {why.join('; ')}</span>
                : provider === 'optimoroute' && <span className="text-neutral-500"> - OptimoRoute gives no reason</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * Google, keep mode: placed visits it could not fit into their own day's route. Using the route would take them off their crew-day,
 * so "Use this route" stays blocked until the manager confirms that here (or discards and changes the plan first).
 */
export function KeepModeSkipBlock({ jobName, stopIds, confirmed, onConfirm }: { jobName: (stopId: string) => string; stopIds: string[]; confirmed: boolean; onConfirm: (v: boolean) => void }) {
  if (stopIds.length === 0) return null;
  const n = stopIds.length;
  const them = n === 1 ? 'it' : 'them';
  return (
    <div className="mt-2 border border-missed bg-missed/10 px-2 py-1.5 text-[12px] text-missed-fg" role="alert" data-testid="optimise-keep-skipped">
      <div className="font-semibold">Use this route is blocked: {n} placed visit{n === 1 ? '' : 's'} would be taken off {n === 1 ? 'its' : 'their'} crew-day</div>
      <div className="text-neutral-700">
        You asked Google to keep each visit on its crew and day. Google could not fit {n === 1 ? 'this visit' : 'these visits'} into {n === 1 ? 'its' : 'their'} day&rsquo;s route, and using this route would unplace {them}:
      </div>
      <ul className="list-disc pl-5 text-neutral-700">{stopIds.map((id) => <li key={id}>{jobName(id)}</li>)}</ul>
      <div className="text-neutral-700">
        Either discard this proposal, move or lighten {n === 1 ? 'that day' : 'those days'} on the plan board and optimise again - or confirm below to take {them} off {n === 1 ? 'its' : 'their'} crew-day.
      </div>
      <label className="mt-1 flex items-center gap-1.5 font-semibold text-ink">
        <input type="checkbox" checked={confirmed} onChange={(e) => onConfirm(e.target.checked)} data-testid="optimise-keep-skipped-confirm" />
        Take {n === 1 ? 'this visit' : `these ${n} visits`} off {n === 1 ? 'its' : 'their'} crew-day and use this route
      </label>
    </div>
  );
}

/** Visits not sent, grouped by reason, each group with what to do about it. */
export function NotSentGroups({ provider, jobName, excluded, open }: Common & { excluded: { stop_id: string; reason: string }[]; open: boolean }) {
  if (excluded.length === 0) return null;
  const groups = groupExcluded(excluded, provider);
  return (
    <details className="mt-2 text-[12px]" open={open} data-testid="optimise-not-sent">
      <summary className="cursor-pointer text-neutral-700">{providerCopy(provider).notSent} ({excluded.length})</summary>
      <ul className="mt-1 flex flex-col gap-1.5">
        {groups.map((g) => (
          <li key={g.key} className="border border-neutral-200 bg-neutral-50 px-2 py-1" data-testid="optimise-not-sent-group" data-group={g.key}>
            <div><span className="font-semibold">{g.title}</span> <span className="text-neutral-600">({g.stopIds.length})</span></div>
            <ul className="list-disc pl-5 text-neutral-700">
              {g.stopIds.map((id) => <li key={id}>{jobName(id)}</li>)}
            </ul>
            <div className="text-neutral-600" data-testid="optimise-not-sent-action">What to do: {g.action}</div>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** What the plan checks would say if this proposal were applied (nothing is changed by looking). */
export function ValidationSummary({ review, crewLabel }: { review: ProposalReview; crewLabel: (crewDayId: string) => string }) {
  const none = review.blocking.length === 0 && review.warnings.length === 0;
  return (
    <div className="mt-2 border border-neutral-300 px-2 py-1.5 text-[12px]" data-testid="optimise-validation">
      <div className="font-semibold">If you use this route, the plan checks would say</div>
      {none && <div className="text-done-fg" data-testid="optimise-validation-clear">Nothing to flag on the days it changes.</div>}
      {review.byRule.length > 0 && (
        <div className="text-[11.5px] text-neutral-700" data-testid="optimise-validation-counts">
          {review.byRule.map((r) => `${r.label} ${r.count}`).join(' · ')}
        </div>
      )}
      {review.blocking.length > 0 && (
        <div className="mt-1 text-missed-fg" data-testid="optimise-validation-blocking">
          Would block approval ({review.blocking.length}):
          <ul className="list-disc pl-5">{review.blocking.map((i, n) => <li key={`${i.rule}${n}`}>{i.message}</li>)}</ul>
        </div>
      )}
      {review.warnings.length > 0 && (
        <ul className="mt-1 list-disc pl-5 text-due-fg" data-testid="optimise-validation-warnings">
          {review.warnings.map((i, n) => (
            <li key={`${i.rule}${n}`} data-rule={i.rule}>
              <span className="font-semibold">{i.label}:</span> {i.message}{i.isNew ? '' : <span className="text-neutral-500"> (already there)</span>}
              {i.crewDayId && <span className="sr-only"> {crewLabel(i.crewDayId)}</span>}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-1 text-[11px] text-neutral-500">Warnings are judgement calls you can accept when approving. Driving time is included in start and return times, not in on-site hours.</div>
    </div>
  );
}
