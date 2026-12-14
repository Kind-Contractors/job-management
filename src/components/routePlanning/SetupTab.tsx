import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Technician } from '../../domain/types';
import type { CapabilityKind, RoutingSettings, RoutingZone, Van } from '../../domain/routing';
import {
  addTechnicianCapability, createCapability, createRoutingZone, createVan, removeTechnicianCapability, setCapabilityActive,
  setVanCapabilities, updateRoutingSettings, updateRoutingZone, updateVan, type VanInput,
} from '../../repository/routingRepository';
import { FREQUENCY_TYPE_LABEL } from '../../repository/mapJobRow';
import { AreasSection, LocationsSection } from './LocationsAndAreas';
import { routingKeys, useCapabilities, useRoutingSettings, useRoutingZones, useTechnicianCapabilities, useVans } from './routingQueries';

const field = 'border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal';
const h2 = 'font-heading text-[12px] font-semibold tracking-[0.12em] text-neutral-700 uppercase';
const toNum = (v: string): number | null => (v.trim() === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);

/** Shared save handling for the setup sections: one mutation per section, errors shown in place. */
function useSave(onDone?: () => void) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: () => {
      setError(null);
      setOk('Saved.');
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
      onDone?.();
    },
    onError: (e) => {
      setOk(null);
      setError(e instanceof Error ? e.message : 'Could not save.');
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
    },
  });
  const status = (
    <>
      {error && <span role="alert" className="text-[11.5px] text-missed-fg">{error}</span>}
      {ok && !error && <span role="status" className="text-[11.5px] text-done-fg">{ok}</span>}
    </>
  );
  return { run: m.mutate, pending: m.isPending, status };
}

// ---- planning rules ---------------------------------------------------------------------------------------------------
function RulesSection({ settings }: { settings: RoutingSettings }) {
  const [s, setS] = useState<RoutingSettings>(settings);
  const { run, pending, status } = useSave();
  const set = <K extends keyof RoutingSettings>(k: K, v: RoutingSettings[K]) => setS((p) => ({ ...p, [k]: v }));
  const flexFor = (f: string) => s.defaultFlex[f] ?? { before: 0, after: 0 };
  const setFlex = (f: string, side: 'before' | 'after', v: number | null) =>
    set('defaultFlex', { ...s.defaultFlex, [f]: { ...flexFor(f), [side]: Math.max(0, Math.min(31, Math.round(v ?? 0))) } });
  const recurring = Object.keys(FREQUENCY_TYPE_LABEL).filter((f) => f !== 'ask_adhoc' && f !== 'one_off');
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-rules">
      <h2 className={h2}>Planning rules</h2>
      <div className="mt-2 grid gap-2 text-[12.5px] md:grid-cols-2">
        <label className="flex flex-col gap-1">Yard address<input value={s.yardAddress ?? ''} onChange={(e) => set('yardAddress', e.target.value)} className={field} /></label>
        <div className="flex gap-2">
          <label className="flex flex-1 flex-col gap-1">Yard latitude<input value={s.yardLat ?? ''} onChange={(e) => set('yardLat', toNum(e.target.value))} className={field} /></label>
          <label className="flex flex-1 flex-col gap-1">Yard longitude<input value={s.yardLng ?? ''} onChange={(e) => set('yardLng', toNum(e.target.value))} className={field} /></label>
        </div>
        <label className="flex flex-col gap-1">At the first site by<input type="time" value={s.firstArrival} onChange={(e) => set('firstArrival', e.target.value)} className={field} /></label>
        <label className="flex flex-col gap-1">Back at the yard around<input type="time" value={s.returnBy} onChange={(e) => set('returnBy', e.target.value)} className={field} /></label>
        <label className="flex flex-col gap-1">Minimum day’s revenue, one person (£)<input value={s.minRevenueSolo} onChange={(e) => set('minRevenueSolo', toNum(e.target.value) ?? 0)} className={field} /></label>
        <label className="flex flex-col gap-1">Minimum day’s revenue, a pair (£)<input value={s.minRevenuePair} onChange={(e) => set('minRevenuePair', toNum(e.target.value) ?? 0)} className={field} /></label>
        <label className="flex flex-col gap-1">Daily buffer for overruns (minutes)<input value={s.dailyBufferMinutes} onChange={(e) => set('dailyBufferMinutes', Math.round(toNum(e.target.value) ?? 0))} className={field} /></label>
        <label className="flex flex-col gap-1">Fill a day to at most (%)<input value={s.maxUtilisationPercent} onChange={(e) => set('maxUtilisationPercent', Math.round(toNum(e.target.value) ?? 0))} className={field} /></label>
      </div>
      <div className="mt-3 text-[12px] font-semibold text-ink">How far a visit may move, by frequency (days earlier / later)</div>
      <div className="mt-1 grid gap-x-4 gap-y-1 text-[12px] md:grid-cols-3">
        {recurring.map((f) => (
          <div key={f} className="flex items-center gap-1.5">
            <span className="w-24 text-neutral-600">{FREQUENCY_TYPE_LABEL[f as keyof typeof FREQUENCY_TYPE_LABEL]}</span>
            <input aria-label={`${FREQUENCY_TYPE_LABEL[f as keyof typeof FREQUENCY_TYPE_LABEL]}: days earlier`} value={flexFor(f).before} onChange={(e) => setFlex(f, 'before', toNum(e.target.value))} className={`${field} w-12`} />
            <span>/</span>
            <input aria-label={`${FREQUENCY_TYPE_LABEL[f as keyof typeof FREQUENCY_TYPE_LABEL]}: days later`} value={flexFor(f).after} onChange={(e) => setFlex(f, 'after', toNum(e.target.value))} className={`${field} w-12`} />
          </div>
        ))}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button disabled={pending} onClick={() => run(async () => {
          // Said here in plain words before the database would refuse it.
          if (s.returnBy <= s.firstArrival) throw new Error('The return time must be after the first-arrival time.');
          if ((s.yardLat == null) !== (s.yardLng == null)) throw new Error('Give both yard latitude and longitude, or neither.');
          await updateRoutingSettings(s);
        })} className="cursor-pointer bg-teal px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60">Save rules</button>
        {status}
      </div>
    </section>
  );
}

// ---- equipment and tickets ----------------------------------------------------------------------------------------------
function CapabilitiesSection() {
  const caps = useCapabilities();
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<CapabilityKind>('equipment');
  const { run, pending, status } = useSave(() => setLabel(''));
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-capabilities">
      <h2 className={h2}>Equipment and tickets</h2>
      <ul className="mt-2 flex flex-wrap gap-1.5">
        {(caps.data ?? []).map((c) => (
          <li key={c.id} className={`flex items-center gap-1.5 border px-2 py-0.5 text-[12px] ${c.isActive ? 'border-neutral-300' : 'border-neutral-200 text-neutral-400'}`}>
            {c.label} <span className="text-[10.5px] text-neutral-500">{c.kind === 'ticket' ? 'ticket' : 'equipment'}</span>
            <button disabled={pending} onClick={() => run(() => setCapabilityActive(c.id, !c.isActive))} className="cursor-pointer text-[11px] text-teal-700 hover:underline">
              {c.isActive ? 'Retire' : 'Restore'}
            </button>
          </li>
        ))}
        {(caps.data ?? []).length === 0 && <li className="text-[12px] text-neutral-500">None yet - e.g. Water-fed pole, Ladders, MEWP, IPAF ticket.</li>}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name" aria-label="Equipment or ticket name" className={field} />
        <select value={kind} onChange={(e) => setKind(e.target.value as CapabilityKind)} aria-label="Kind" className={field}>
          <option value="equipment">Equipment (on a van)</option>
          <option value="ticket">Ticket (held by a person)</option>
        </select>
        <button disabled={pending || !label.trim()} onClick={() => run(() => createCapability(label, kind))} className="cursor-pointer border border-teal px-3 py-1 text-xs font-semibold text-teal-700 hover:bg-teal-100 disabled:opacity-50">Add</button>
        {status}
      </div>
    </section>
  );
}

// ---- vans -----------------------------------------------------------------------------------------------------------------
const EMPTY_VAN: VanInput = { name: '', registration: null, isActive: true, waterTankLitres: null, ulezCompliant: null, heightM: null, optimorouteDriverExternalId: null, notes: null };

function VanForm({ van, onDone }: { van: Van | null; onDone: () => void }) {
  const caps = useCapabilities();
  const [v, setV] = useState<VanInput>(van ? { ...van } : EMPTY_VAN);
  const [equipment, setEquipment] = useState<string[]>(van?.capabilityIds ?? []);
  const { run, pending, status } = useSave(onDone);
  const set = <K extends keyof VanInput>(k: K, value: VanInput[K]) => setV((p) => ({ ...p, [k]: value }));
  const equipmentCaps = (caps.data ?? []).filter((c) => c.kind === 'equipment' && (c.isActive || equipment.includes(c.id)));
  return (
    <div className="mt-2 border border-neutral-200 bg-neutral-50 p-2 text-[12.5px]">
      <div className="grid gap-2 md:grid-cols-3">
        <label className="flex flex-col gap-1">Name<input value={v.name} onChange={(e) => set('name', e.target.value)} className={field} /></label>
        <label className="flex flex-col gap-1">Registration<input value={v.registration ?? ''} onChange={(e) => set('registration', e.target.value)} className={field} /></label>
        <label className="flex flex-col gap-1">Water tank (litres)<input value={v.waterTankLitres ?? ''} onChange={(e) => set('waterTankLitres', toNum(e.target.value))} className={field} /></label>
        <label className="flex flex-col gap-1">Height (m)<input value={v.heightM ?? ''} onChange={(e) => set('heightM', toNum(e.target.value))} className={field} /></label>
        <label className="flex flex-col gap-1">ULEZ compliant
          <select value={v.ulezCompliant == null ? '' : v.ulezCompliant ? 'yes' : 'no'} onChange={(e) => set('ulezCompliant', e.target.value === '' ? null : e.target.value === 'yes')} className={field}>
            <option value="">Not known</option><option value="yes">Yes</option><option value="no">No</option>
          </select>
        </label>
      </div>
      {equipmentCaps.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {equipmentCaps.map((c) => (
            <label key={c.id} className="flex items-center gap-1.5">
              <input type="checkbox" checked={equipment.includes(c.id)} onChange={(e) => setEquipment(e.target.checked ? [...equipment, c.id] : equipment.filter((x) => x !== c.id))} />
              {c.label}
            </label>
          ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={v.isActive} onChange={(e) => set('isActive', e.target.checked)} /> In use</label>
        <button
          disabled={pending || !v.name.trim()}
          onClick={() => run(async () => {
            const id = van ? van.id : await createVan(v);
            if (van) await updateVan(van.id, v);
            await setVanCapabilities(id, van?.capabilityIds ?? [], equipment);
          })}
          className="cursor-pointer bg-teal px-3 py-1 text-xs font-semibold text-white disabled:opacity-60"
        >
          {van ? 'Save van' : 'Add van'}
        </button>
        <button onClick={onDone} className="cursor-pointer text-xs text-neutral-600 hover:underline">Cancel</button>
        {status}
      </div>
    </div>
  );
}

function VansSection() {
  const vans = useVans();
  const caps = useCapabilities();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const capLabel = (id: string) => caps.data?.find((c) => c.id === id)?.label ?? '?';
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-vans">
      <div className="flex items-center gap-2">
        <h2 className={h2}>Vans</h2>
        {editing !== 'new' && <button onClick={() => setEditing('new')} className="ml-auto cursor-pointer border border-teal px-2.5 py-1 text-xs font-semibold text-teal-700 hover:bg-teal-100">+ Add van</button>}
      </div>
      {editing === 'new' && <VanForm van={null} onDone={() => setEditing(null)} />}
      <ul className="mt-2 flex flex-col">
        {(vans.data ?? []).map((v) => (
          <li key={v.id} className="border-b border-divider py-1.5 text-[12.5px] last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`font-semibold ${v.isActive ? 'text-ink' : 'text-neutral-400'}`}>{v.name}</span>
              {v.registration && <span className="text-neutral-600">{v.registration}</span>}
              <span className="text-neutral-600">{v.capabilityIds.map(capLabel).join(', ') || 'No equipment set'}</span>
              {v.waterTankLitres != null && <span className="text-neutral-600">· {v.waterTankLitres} L</span>}
              {v.ulezCompliant != null && <span className="text-neutral-600">· {v.ulezCompliant ? 'ULEZ ok' : 'Not ULEZ'}</span>}
              {!v.isActive && <span className="text-neutral-400">· not in use</span>}
              <button onClick={() => setEditing(v.id)} className="ml-auto cursor-pointer text-xs text-teal-700 hover:underline">Edit</button>
            </div>
            {editing === v.id && <VanForm van={v} onDone={() => setEditing(null)} />}
          </li>
        ))}
        {(vans.data ?? []).length === 0 && editing !== 'new' && <li className="text-[12px] text-neutral-500">No vans yet.</li>}
      </ul>
    </section>
  );
}

// ---- technician tickets ------------------------------------------------------------------------------------------------------
function TicketsSection({ technicians }: { technicians: Technician[] }) {
  const caps = useCapabilities();
  const held = useTechnicianCapabilities();
  const { run, pending, status } = useSave();
  const tickets = (caps.data ?? []).filter((c) => c.kind === 'ticket' && c.isActive);
  const active = technicians.filter((t) => t.isActive);
  if (tickets.length === 0) {
    return (
      <section className="border border-neutral-300 bg-white p-3">
        <h2 className={h2}>Technician tickets</h2>
        <div className="mt-1 text-[12px] text-neutral-500">Add tickets under Equipment and tickets first.</div>
      </section>
    );
  }
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-tickets">
      <div className="flex items-center gap-2"><h2 className={h2}>Technician tickets</h2>{status}</div>
      <table className="mt-2 border-collapse text-[12px]">
        <thead>
          <tr>
            <th className="px-2 py-1 text-left font-normal text-neutral-600" />
            {tickets.map((c) => <th key={c.id} className="px-2 py-1 text-left font-semibold">{c.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {active.map((t) => (
            <tr key={t.id} className="border-t border-divider">
              <td className="px-2 py-1">{t.name}</td>
              {tickets.map((c) => {
                const row = held.data?.find((h) => h.technicianId === t.id && h.capabilityId === c.id);
                return (
                  <td key={c.id} className="px-2 py-1">
                    <input
                      type="checkbox"
                      aria-label={`${t.name} holds ${c.label}`}
                      checked={!!row}
                      disabled={pending}
                      onChange={(e) => {
                        // Read now: the save runs later, after React has put this controlled box back to its old state.
                        const holds = e.target.checked;
                        run(() => (holds ? addTechnicianCapability(t.id, c.id, null) : row ? removeTechnicianCapability(row.id) : Promise.resolve()));
                      }}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

// ---- charging zones ----------------------------------------------------------------------------------------------------
function ZoneForm({ zone, onDone }: { zone: RoutingZone | null; onDone: () => void }) {
  const [name, setName] = useState(zone?.name ?? '');
  const [kind, setKind] = useState<RoutingZone['kind']>(zone?.kind ?? 'congestion');
  const [charge, setCharge] = useState(String(zone?.dailyCharge ?? ''));
  const [districts, setDistricts] = useState((zone?.postcodeDistricts ?? []).join(', '));
  const [isActive, setIsActive] = useState(zone?.isActive ?? true);
  const { run, pending, status } = useSave(onDone);
  const input = () => ({ name, kind, dailyCharge: toNum(charge) ?? 0, postcodeDistricts: districts.split(/[,\s]+/).filter(Boolean), isActive });
  return (
    <div className="mt-2 flex flex-col gap-2 border border-neutral-200 bg-neutral-50 p-2 text-[12.5px]">
      <div className="flex flex-wrap gap-2">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Zone name" className={field} />
        <select value={kind} onChange={(e) => setKind(e.target.value as RoutingZone['kind'])} aria-label="Zone kind" className={field}>
          <option value="congestion">Congestion charge</option><option value="ulez">ULEZ</option>
        </select>
        <input value={charge} onChange={(e) => setCharge(e.target.value)} placeholder="Daily charge £" aria-label="Daily charge" className={`${field} w-28`} />
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} /> In use</label>
      </div>
      <textarea value={districts} onChange={(e) => setDistricts(e.target.value)} rows={2} placeholder="Postcode districts, e.g. EC1A, EC1M, WC2N" aria-label="Postcode districts" className={field} />
      <div className="flex items-center gap-2">
        <button disabled={pending || !name.trim()} onClick={() => run(() => (zone ? updateRoutingZone(zone.id, input()) : createRoutingZone(input())))} className="cursor-pointer bg-teal px-3 py-1 text-xs font-semibold text-white disabled:opacity-60">
          {zone ? 'Save zone' : 'Add zone'}
        </button>
        <button onClick={onDone} className="cursor-pointer text-xs text-neutral-600 hover:underline">Cancel</button>
        {status}
      </div>
    </div>
  );
}

function ZonesSection() {
  const zones = useRoutingZones();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  return (
    <section className="border border-neutral-300 bg-white p-3" data-testid="routing-zones">
      <div className="flex items-center gap-2">
        <h2 className={h2}>Charging zones</h2>
        {editing !== 'new' && <button onClick={() => setEditing('new')} className="ml-auto cursor-pointer border border-teal px-2.5 py-1 text-xs font-semibold text-teal-700 hover:bg-teal-100">+ Add zone</button>}
      </div>
      {editing === 'new' && <ZoneForm zone={null} onDone={() => setEditing(null)} />}
      <ul className="mt-2">
        {(zones.data ?? []).map((z) => (
          <li key={z.id} className="border-b border-divider py-1.5 text-[12.5px] last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`font-semibold ${z.isActive ? '' : 'text-neutral-400'}`}>{z.name}</span>
              <span className="text-neutral-600">{z.kind === 'ulez' ? 'ULEZ' : 'Congestion charge'} · £{z.dailyCharge.toFixed(2)}/day · {z.postcodeDistricts.length} districts</span>
              <button onClick={() => setEditing(z.id)} className="ml-auto cursor-pointer text-xs text-teal-700 hover:underline">Edit</button>
            </div>
            {editing === z.id && <ZoneForm zone={z} onDone={() => setEditing(null)} />}
          </li>
        ))}
        {(zones.data ?? []).length === 0 && editing !== 'new' && <li className="text-[12px] text-neutral-500">No zones yet.</li>}
      </ul>
    </section>
  );
}

/** Route planning setup: planning rules, equipment and tickets, vans, who holds which ticket, charging zones. */
export default function SetupTab({ technicians }: { technicians: Technician[] }) {
  const settings = useRoutingSettings();
  return (
    <div className="flex flex-col gap-3" data-testid="route-setup">
      {settings.data && <RulesSection settings={settings.data} />}
      <LocationsSection />
      <AreasSection />
      <CapabilitiesSection />
      <VansSection />
      <TicketsSection technicians={technicians} />
      <ZonesSection />
    </div>
  );
}
