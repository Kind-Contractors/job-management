import type { Capability, JobRoutingProfile } from '../../domain/routing';
import type { DurationExclusion, DurationStat } from '../../lib/historicalDurations';
import { equipmentMentions } from '../../lib/reportHistory';
import type { JobHistory } from '../../repository/routingDurationsRepository';

interface HistoryPanelProps {
  history: JobHistory | undefined;
  loading: boolean;
  capabilities: Capability[];
  profile: JobRoutingProfile;
  onUseDuration: (key: 'duration1pMin' | 'duration2pMin', minutes: number, basis: string) => void;
  onUseCrew: (people: 1 | 2, basis: string) => void;
  onUseCapability: (capabilityId: string, basis: string) => void;
}

const EXCLUSION_LABEL: Record<DurationExclusion, string> = {
  not_approved: 'report not approved yet',
  office_report: 'written by the office',
  missing_times: 'no on-site times',
  implausible_length: 'under 5 min or over 12 h',
  crew_unclear: 'crew not clear from the report',
  crew_not_1_or_2: 'no technician, or 3+ people',
  outlier: 'unusually short or long',
};
const d = (iso: string | null | undefined) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '?');
const span = (from: string | null | undefined, to: string | null | undefined) => (from && to ? (from === to ? d(from) : `${d(from)}-${d(to)}`) : 'dates unknown');
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const useBtn = 'cursor-pointer text-[11.5px] font-semibold text-teal-700 hover:underline';

/**
 * "From past visits" (routing details): what approved reports of THIS job show - time on site per crew size, how many
 * people were sent, and equipment the reports mention. Past observations, kept apart from the job's stated requirements
 * and from AI suggestions: every figure shows its sample size, dates and what was left out, and nothing is filled in until
 * the manager presses Use (the value is then marked "from history" with its basis).
 */
export default function HistoryPanel({ history, loading, capabilities, profile, onUseDuration, onUseCrew, onUseCapability }: HistoryPanelProps) {
  if (loading) return <section className="mb-4 text-[11.5px] text-neutral-500">Checking past visits…</section>;
  const h = history?.durations ?? null;
  const reports = history?.reports ?? [];
  const mentions = equipmentMentions(reports, capabilities);
  const excludedCounts = new Map<DurationExclusion, number>();
  for (const e of h?.excluded ?? []) excludedCounts.set(e.reason, (excludedCounts.get(e.reason) ?? 0) + 1);

  const durationRow = (key: 'duration1pMin' | 'duration2pMin', label: string, stat: DurationStat | null) => {
    if (!stat) return <div key={key} className="text-neutral-500">{label}: no usable past visits.</div>;
    const basis = `Middle of ${plural(stat.sampleSize, 'approved visit')}, ${span(stat.firstDate, stat.lastDate)}`;
    return (
      <div key={key} data-testid={`history-${key}`}>
        <span className="font-semibold text-ink">{label}: {stat.medianMinutes} min typical</span>{' '}
        <span className="text-neutral-600">(range {stat.minMinutes}-{stat.maxMinutes} min · {plural(stat.sampleSize, 'visit')} · {span(stat.firstDate, stat.lastDate)})</span>
        {stat.sampleSize < 3 && <span className="text-due-fg"> - only {stat.sampleSize}, check before using</span>}{' '}
        {profile[key] !== stat.medianMinutes && <button type="button" onClick={() => onUseDuration(key, stat.medianMinutes, basis)} className={useBtn}>Use</button>}
      </div>
    );
  };

  const c = h?.crew;
  return (
    <section className="mb-4 border border-neutral-300 bg-white p-2.5 text-[12px]" data-testid="history-panel">
      <h3 className="font-heading text-[11px] font-semibold tracking-[0.12em] text-neutral-700 uppercase">From past visits</h3>
      <div className="mb-1.5 text-[11px] text-neutral-500">What this job&apos;s approved reports show. Past patterns, not requirements - nothing is used until you press Use.</div>

      {!h ? (
        <div className="text-neutral-500" data-testid="history-none">No completed visits with a report yet.</div>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-0.5">
            <div className="text-[11px] font-semibold text-neutral-700">Time on site</div>
            {durationRow('duration1pMin', 'One person', h.onePerson)}
            {durationRow('duration2pMin', 'Two people', h.twoPerson)}
            {excludedCounts.size > 0 && (
              <div className="text-[11px] text-neutral-500" data-testid="history-excluded">
                Left out: {[...excludedCounts].map(([r, n]) => `${n} ${EXCLUSION_LABEL[r]}`).join(', ')}.
              </div>
            )}
          </div>

          {c && (
            <div data-testid="history-crew">
              <div className="text-[11px] font-semibold text-neutral-700">People sent</div>
              {c.total === 0 ? (
                <div className="text-neutral-500">No approved visit has a technician recorded{c.noTechnician ? ` (${plural(c.noTechnician, 'visit')} written by the office)` : ''}.</div>
              ) : (
                <>
                  <div className="text-ink">
                    {[c.onePerson && `1 person on ${plural(c.onePerson, 'visit')}`, c.twoPeople && `2 people on ${plural(c.twoPeople, 'visit')}`, c.threeOrMore && `3+ people on ${plural(c.threeOrMore, 'visit')}`].filter(Boolean).join(', ')}{' '}
                    <span className="text-neutral-600">({plural(c.total, 'approved visit')} · {span(c.firstDate, c.lastDate)}{c.noTechnician ? ` · ${c.noTechnician} without a technician not counted` : ''})</span>
                  </div>
                  <div className="text-[11px] text-neutral-500">
                    How many were sent, not how many the job needs.{' '}
                    {([1, 2] as const).filter((n) => (n === 1 ? c.onePerson : c.twoPeople) > 0 && profile.minCrew !== n).map((n) => (
                      <button key={n} type="button" onClick={() => onUseCrew(n, `${n === 1 ? c.onePerson : c.twoPeople} of ${c.total} approved visits had ${n === 1 ? '1 person' : '2 people'}, ${span(c.firstDate, c.lastDate)}`)} className={`${useBtn} mr-2`}>
                        Use {n === 1 ? '1 person' : '2 people'} as the minimum
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}

          <div data-testid="history-equipment">
            <div className="text-[11px] font-semibold text-neutral-700">Equipment and tickets mentioned in reports</div>
            {reports.length === 0 ? (
              <div className="text-neutral-500">No approved report text yet.</div>
            ) : mentions.length === 0 ? (
              <div className="text-neutral-500">None of the {plural(reports.length, 'approved report')} mention{reports.length === 1 ? 's' : ''} anything on your equipment list.</div>
            ) : (
              <ul className="flex flex-col gap-1">
                {mentions.map((m) => (
                  <li key={m.capabilityId} data-testid="history-mention">
                    <span className="font-semibold text-ink">{m.label}</span>{' '}
                    <span className="text-neutral-600">- mentioned in {m.reports} of {plural(m.outOf, 'approved report')}, latest {d(m.latestDate)}</span>{' '}
                    {!profile.requiredCapabilityIds.includes(m.capabilityId) && (
                      <button type="button" onClick={() => onUseCapability(m.capabilityId, `Mentioned in ${m.reports} of ${m.outOf} approved reports, latest ${d(m.latestDate)}`)} className={useBtn}>Use</button>
                    )}
                    <ul className="ml-3 text-[11px] text-neutral-600">
                      {m.evidence.map((e, i) => <li key={i}>{d(e.date)}: &ldquo;{e.snippet}&rdquo;</li>)}
                    </ul>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
