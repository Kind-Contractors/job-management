import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Technician } from '../../domain/types';
import type { CrewDay } from '../../domain/routing';
import { copyCrewDays, createCrewDay, deleteCrewDay, updateCrewDay } from '../../repository/routingRepository';
import { addDays } from '../../lib/occurrences';
import { useCrewDays, useVans } from './routingQueries';

interface CrewsTabProps {
  range: { from: string; to: string };
  technicians: Technician[];
}

/** Working days (Mon-Sat) in the range. */
export function workingDays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow !== 0) out.push(d);
  }
  return out;
}

/** The Mon-Sat dates of the week containing `date`, after it and within the range. */
function restOfWeek(date: string, to: string): string[] {
  const out: string[] = [];
  let d = addDays(date, 1);
  while (d <= to && new Date(`${d}T00:00:00Z`).getUTCDay() !== 0) {
    out.push(d);
    d = addDays(d, 1);
  }
  return out;
}

const dayLabel = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * Crews per working day: for each van, who is on it (a lead and optionally a second person). One van + its people on one
 * day is one routing resource. Saved as soon as it is chosen; the database refuses anyone on two crews the same day.
 */
export default function CrewsTab({ range, technicians }: CrewsTabProps) {
  const queryClient = useQueryClient();
  const vansQuery = useVans();
  const crewQuery = useCrewDays(range.from, range.to);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const vans = (vansQuery.data ?? []).filter((v) => v.isActive);
  const active = technicians.filter((t) => t.isActive);
  const days = useMemo(() => workingDays(range.from, range.to), [range]);
  const crews = crewQuery.data ?? [];
  const crewAt = (date: string, vanId: string) => crews.find((c) => c.workDate === date && c.vanId === vanId);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['routing', 'crewDays'] });
  const run = useMutation({
    // A step may return a notice to show once it has succeeded (e.g. some days were skipped).
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: (result) => {
      setError(null);
      setNotice(typeof result === 'string' ? result : null);
      refresh();
    },
    onError: (e) => {
      setError(e instanceof Error ? e.message : 'Could not save the crew.');
      refresh();
    },
  });

  const setSeat = (date: string, vanId: string, seat: 'lead' | 'second', technicianId: string | null) => {
    const existing = crewAt(date, vanId);
    if (!existing) {
      if (seat === 'lead' && technicianId) {
        run.mutate(() => createCrewDay({ workDate: date, vanId, leadTechnicianId: technicianId, secondTechnicianId: null, startsAt: null, endsAt: null, notes: null }));
      }
      return;
    }
    if (seat === 'lead' && !technicianId) {
      run.mutate(() => deleteCrewDay(existing.id));
      return;
    }
    const next: CrewDay = { ...existing, ...(seat === 'lead' ? { leadTechnicianId: technicianId! } : { secondTechnicianId: technicianId }) };
    run.mutate(() => updateCrewDay(existing.id, next));
  };

  if (vansQuery.isLoading || crewQuery.isLoading) return <div className="py-10 text-center text-[13px] text-neutral-500">Loading crews…</div>;
  if (vans.length === 0) {
    return <div className="border border-neutral-300 bg-white py-10 text-center text-[13px] text-neutral-600">Add your vans in Planning settings first.</div>;
  }

  return (
    <div className="flex flex-col gap-2" data-testid="route-crews">
      {error && (
        <div role="alert" className="border border-missed bg-missed/10 px-3 py-1.5 text-[12px] text-missed-fg">
          {error}
        </div>
      )}
      {notice && !error && (
        <div role="status" className="border border-neutral-300 bg-neutral-50 px-3 py-1.5 text-[12px] text-neutral-700">
          {notice}
        </div>
      )}
      <div className="overflow-x-auto border border-neutral-300 bg-white">
        <table className="w-full border-collapse text-[12px]">
          <thead>
            <tr className="bg-neutral-100 text-left">
              <th className="border-b border-neutral-300 px-2 py-1.5 font-heading text-[10px] tracking-[0.12em] text-neutral-600 uppercase">Day</th>
              {vans.map((v) => (
                <th key={v.id} className="border-b border-l border-neutral-300 px-2 py-1.5 font-heading text-[10px] tracking-[0.12em] text-neutral-600 uppercase">
                  {v.name}
                </th>
              ))}
              <th className="border-b border-l border-neutral-300 px-2 py-1.5" />
            </tr>
          </thead>
          <tbody>
            {days.map((date) => {
              const dayCrews = crews.filter((c) => c.workDate === date);
              const rest = restOfWeek(date, range.to);
              return (
                <tr key={date} className="align-top">
                  <td className="border-b border-neutral-200 px-2 py-1.5 whitespace-nowrap tabular-nums">{dayLabel(date)}</td>
                  {vans.map((v) => {
                    const c = crewAt(date, v.id);
                    const pick = (value: string | null, seat: 'lead' | 'second', label: string) => (
                      <select
                        aria-label={`${label}, ${v.name}, ${date}`}
                        value={value ?? ''}
                        disabled={run.isPending || (seat === 'second' && !c)}
                        onChange={(e) => setSeat(date, v.id, seat, e.target.value || null)}
                        className="w-full border border-neutral-300 px-1 py-0.5 text-[12px] disabled:bg-neutral-50 disabled:text-neutral-400"
                      >
                        <option value="">{seat === 'lead' ? 'Not out' : 'On their own'}</option>
                        {active.map((t) => (
                          <option key={t.id} value={t.id}>{t.name}</option>
                        ))}
                      </select>
                    );
                    return (
                      <td key={v.id} className={`min-w-[150px] border-b border-l border-neutral-200 px-2 py-1.5 ${c ? 'bg-teal-100/30' : ''}`}>
                        <div className="flex flex-col gap-1">
                          {pick(c?.leadTechnicianId ?? null, 'lead', 'Lead')}
                          {pick(c?.secondTechnicianId ?? null, 'second', 'Second')}
                        </div>
                      </td>
                    );
                  })}
                  <td className="border-b border-l border-neutral-200 px-2 py-1.5">
                    {dayCrews.length > 0 && rest.length > 0 && (
                      <button
                        disabled={run.isPending}
                        onClick={() => run.mutate(async () => {
                          const r = await copyCrewDays(dayCrews, rest, crews);
                          return r.skipped > 0
                            ? `Copied ${r.created} crew(s). ${r.skipped} already had a crew for that van on that day and were left as they were.`
                            : `Copied ${r.created} crew(s) to the rest of the week.`;
                        })}
                        className="cursor-pointer text-[11.5px] whitespace-nowrap text-teal-700 hover:underline disabled:opacity-50"
                      >
                        Copy to rest of week
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="text-[11.5px] text-neutral-500">A van with one person is a solo crew; with two, a pair. Sundays are not shown.</div>
    </div>
  );
}
