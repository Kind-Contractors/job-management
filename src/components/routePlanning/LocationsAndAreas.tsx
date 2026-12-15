import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PlanningArea } from '../../domain/routing';
import { listBuildingRows } from '../../repository/buildingsRepository';
import { createPlanningArea, updatePlanningArea, type PlanningAreaInput } from '../../repository/routingRepository';
import { locationReason, locationStatus, type LocationStatus } from '../../lib/geocode';
import { editBuildingHref } from '../../lib/routingForm';
import { locationText } from './routingForms';
import { isRoutingNotSetUp, routingKeys, useBuildingRouting, usePlanningAreas, usePostcodesNotFound } from './routingQueries';

const field = 'border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal';
const h2 = 'font-heading text-[12px] font-semibold tracking-[0.12em] text-neutral-700 uppercase';
const btn = 'cursor-pointer border px-2.5 py-1 text-xs font-semibold disabled:cursor-default disabled:opacity-50';
const th = 'py-1 pr-2 font-normal';

function EditBuildingLink({ buildingId }: { buildingId: string }) {
  return (
    <Link to={editBuildingHref(buildingId)} className="font-semibold whitespace-nowrap text-teal-700 hover:underline" data-testid="location-edit-building" data-building-id={buildingId}>
      Edit building ›
    </Link>
  );
}

/**
 * Building locations: which buildings can go on the map, read-only. A building's location (like its other routing facts) is
 * set in one place only - Building Details › Edit building, which can look the postcode up or take exact coordinates - so
 * each building here links there. Every building that is not located is listed with the reason; nothing is skipped silently.
 */
export function LocationsSection() {
  const buildings = useQuery({ queryKey: ['buildingRows'], queryFn: listBuildingRows });
  const routing = useBuildingRouting();
  const notFoundList = usePostcodesNotFound();

  const statuses = useMemo(
    () => {
      const notFound = new Set(notFoundList.data ?? []);
      return (buildings.data ?? [])
        .map((b) => ({ b, s: locationStatus(b, routing.data?.get(b.id), notFound) as LocationStatus }))
        .sort((x, y) => (x.b.name ?? '').localeCompare(y.b.name ?? ''));
    },
    [buildings.data, routing.data, notFoundList.data],
  );
  const located = statuses.filter((x) => x.s.kind === 'located');
  const approximate = located.filter((x) => x.s.kind === 'located' && x.s.source === 'postcode');
  const lookable = statuses.filter((x) => x.s.kind === 'postcode');
  const unlocated = statuses.filter((x) => x.s.kind !== 'located');

  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-locations">
      <h2 className={h2}>Building locations</h2>
      <div className="mt-1 text-[12px] text-neutral-700 tabular-nums" data-testid="locations-counts">
        {located.length} located ({approximate.length} approximate) · {lookable.length} can be looked up by postcode · {unlocated.length - lookable.length} cannot be located yet
      </div>
      <div className="mt-0.5 text-[11px] text-neutral-500" data-testid="locations-read-only">
        Read-only. A building&apos;s location is set in Building Details › Edit building (look up the postcode or enter the exact
        coordinates there); route planning uses it from there.
      </div>
      {!!(buildings.error || routing.error) && <div role="alert" className="mt-1.5 text-[11.5px] text-missed-fg">Building locations could not be loaded.</div>}

      {unlocated.length > 0 && (
        <details open className="mt-2 text-[12px]" data-testid="locations-unlocated">
          <summary className="cursor-pointer text-neutral-700">Not located yet ({unlocated.length})</summary>
          <table className="mt-1 w-full border-collapse">
            <thead><tr className="text-left text-neutral-600"><th className={th}>Building</th><th className={th}>Why</th><th className="py-1 font-normal" /></tr></thead>
            <tbody>
              {unlocated.map(({ b, s }) => (
                <tr key={b.id} className="border-t border-divider" data-testid="location-row" data-building-id={b.id}>
                  <td className="py-1 pr-2 font-semibold">{b.name || 'Unnamed building'}</td>
                  <td className="py-1 pr-2 text-neutral-700">{locationReason(s)}</td>
                  <td className="py-1 text-right"><EditBuildingLink buildingId={b.id} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      {located.length > 0 && (
        <details className="mt-2 text-[12px]" data-testid="locations-located">
          <summary className="cursor-pointer text-neutral-700">Located ({located.length})</summary>
          <table className="mt-1 w-full border-collapse">
            <thead><tr className="text-left text-neutral-600"><th className={th}>Building</th><th className={th}>Location</th><th className="py-1 font-normal" /></tr></thead>
            <tbody>
              {located.map(({ b, s }) => (
                <tr key={b.id} className="border-t border-divider" data-testid="location-row" data-building-id={b.id}>
                  <td className="py-1 pr-2 font-semibold">{b.name || 'Unnamed building'}</td>
                  <td className={`py-1 pr-2 tabular-nums ${s.kind === 'located' && s.source === 'postcode' ? 'text-due-fg' : 'text-ink'}`}>{locationText(routing.data?.get(b.id) ?? null)}</td>
                  <td className="py-1 text-right"><EditBuildingLink buildingId={b.id} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </section>
  );
}

// ---- Areas ----------------------------------------------------------------------------------------------------------------
const PALETTE = ['#1E544B', '#73C17F', '#B7791F', '#2B6CB0', '#9B2C2C', '#6B46C1', '#2C7A7B', '#C05621'];

function AreaForm({ area, nextOrder, onDone }: { area: PlanningArea | null; nextOrder: number; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(area?.name ?? '');
  const [colour, setColour] = useState(area?.colour ?? PALETTE[nextOrder % PALETTE.length]);
  const [districts, setDistricts] = useState((area?.postcodeDistricts ?? []).join(', '));
  const [order, setOrder] = useState(String(area?.sortOrder ?? nextOrder));
  const [isActive, setIsActive] = useState(area?.isActive ?? true);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const input: PlanningAreaInput = { name, colour, postcodeDistricts: districts.split(/[,\s/]+/), sortOrder: Number(order) || 0, isActive };
      if (area) await updatePlanningArea(area.id, input);
      else await createPlanningArea(input);
    },
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: routingKeys.all }); onDone(); },
    onError: (e) => setError(e instanceof Error ? e.message : 'Could not save.'),
  });
  return (
    <div className="mt-2 flex flex-col gap-2 border border-neutral-200 bg-neutral-50 p-2 text-[12.5px]" data-testid="area-form">
      <div className="flex flex-wrap items-center gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. London - East: Hackney, Bow & Poplar" aria-label="Area name" className={`${field} min-w-[280px] flex-1`} />
        <input type="color" value={colour} onChange={(e) => setColour(e.target.value)} aria-label="Area colour" className="h-7 w-10 cursor-pointer border border-neutral-300" />
        <input value={order} onChange={(e) => setOrder(e.target.value)} aria-label="Order" className={`${field} w-14`} />
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} /> In use</label>
      </div>
      <textarea value={districts} onChange={(e) => setDistricts(e.target.value)} rows={2} placeholder="Postcode districts, e.g. E2, E3, E8, E14 (EC1 also covers EC1A, EC1M ...)" aria-label="Area postcode districts" className={field} />
      {error && <div role="alert" className="text-[11.5px] text-missed-fg">{error}</div>}
      <div className="flex items-center gap-2">
        <button disabled={save.isPending || !name.trim()} onClick={() => save.mutate()} className={`${btn} border-teal bg-teal text-white`}>{area ? 'Save area' : 'Add area'}</button>
        <button onClick={onDone} className="cursor-pointer text-xs text-neutral-600 hover:underline">Cancel</button>
      </div>
    </div>
  );
}

/** Planning areas: Luke's named geographic groups (postcode districts + a map colour). */
export function AreasSection() {
  const areas = usePlanningAreas();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const list = areas.data ?? [];
  if (areas.error && isRoutingNotSetUp(areas.error)) {
    return (
      <section className="border border-neutral-300 bg-white p-3" data-testid="routing-areas">
        <h2 className={h2}>Areas</h2>
        <div role="alert" className="mt-1 text-[12px] text-due-fg">Areas need the planning-areas database update (20261206100000) applied first.</div>
      </section>
    );
  }
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-areas">
      <div className="flex items-center gap-2">
        <h2 className={h2}>Areas</h2>
        {editing !== 'new' && <button onClick={() => setEditing('new')} className={`${btn} ml-auto border-teal text-teal-700 hover:bg-teal-100`}>+ Add area</button>}
      </div>
      <div className="mt-0.5 text-[11px] text-neutral-500">Named groups of postcode districts, like the Area / Cluster column in the master schedule. Nearby jobs in different areas can still be grouped together when planning.</div>
      {editing === 'new' && <AreaForm area={null} nextOrder={list.length} onDone={() => setEditing(null)} />}
      <ul className="mt-2">
        {list.map((a) => (
          <li key={a.id} className="border-b border-divider py-1.5 text-[12.5px] last:border-b-0" data-testid="area-row">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-block h-3 w-3 border border-neutral-400" style={{ background: a.colour }} aria-hidden />
              <span className={`font-semibold ${a.isActive ? 'text-ink' : 'text-neutral-400'}`}>{a.name}</span>
              <span className="text-neutral-600">{a.postcodeDistricts.join(', ') || 'no districts yet'}</span>
              <button onClick={() => setEditing(a.id)} className="ml-auto cursor-pointer text-xs text-teal-700 hover:underline">Edit</button>
            </div>
            {editing === a.id && <AreaForm area={a} nextOrder={a.sortOrder} onDone={() => setEditing(null)} />}
          </li>
        ))}
        {list.length === 0 && editing !== 'new' && <li className="text-[12px] text-neutral-500">No areas yet.</li>}
      </ul>
    </section>
  );
}
