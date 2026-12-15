import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BuildingRow, JobRow } from '../../domain/types';
import type { BuildingRouting, Capability, PlanningArea, RoutingZone } from '../../domain/routing';
import { updateBuilding, type BuildingEditFields } from '../../repository/buildingsRepository';
import { listJobRows } from '../../repository/jobsRepository';
import { emptyJobRoutingProfile, saveBuildingRouting } from '../../repository/routingRepository';
import type { AiSuggestion } from '../../repository/routingAiRepository';
import { useAuth } from '../../auth/AuthProvider';
import { areaForPostcode, extractUkPostcode, normalisePostcode, zonesForPostcode } from '../../lib/routingData';
import { aiSuggestionOutcomes, emptyBuildingRouting, sameBuildingFacts, validateBuildingRoutingDraft } from '../../lib/routingForm';
import { routingKeys, useBuildingRouting, useCapabilities, usePlanningAreas, useRoutingZones } from '../routePlanning/routingQueries';
import { BuildingRoutingForm, focusAiField, useBuildingRoutingDraft } from '../routePlanning/routingForms';
import { recordAiOutcomes } from '../routePlanning/routingSave';
import AiSuggestionsPanel from '../routePlanning/AiSuggestionsPanel';

interface FormState {
  name: string;
  address: string;
  postcode: string;
  invoiceDetails: string;
  siteInstructions: string;
}

function formFromBuilding(building: BuildingRow): FormState {
  return {
    // The raw name, not buildingName — prefilling with the fallback display
    // string would silently turn "no name set" into a real stored name the
    // moment this form is saved.
    name: building.name ?? '',
    address: building.address,
    postcode: building.postcode,
    invoiceDetails: building.invoiceDetails,
    siteInstructions: building.siteInstructions,
  };
}

/** Builds a validated BuildingEditFields, or null while the form is incomplete/invalid. Address must stay non-empty — the database requires it. */
function toInput(form: FormState): BuildingEditFields | null {
  const address = form.address.trim();
  if (!address) return null;

  return {
    name: form.name.trim() || null,
    address,
    postcode: form.postcode.trim() || null,
    invoiceDetails: form.invoiceDetails.trim() || null,
    siteInstructions: form.siteInstructions.trim() || null,
  };
}

interface BuildingEditorProps {
  building: BuildingRow;
  onDone: () => void;
}

/** The building's routing facts as loaded (null when route planning is not set up in this database). */
interface RoutingContext {
  saved: BuildingRouting | null;
  caps: Capability[];
  areas: PlanningArea[];
  zones: RoutingZone[];
  /** Live jobs at this building - their pending AI suggestions for building facts are reviewed here. */
  jobs: JobRow[];
}

/**
 * General building details editor, opened from the Building File header — mirrors JobEditor.tsx's shape exactly. Also holds the
 * building's ROUTE PLANNING facts (building_routing: location, opening hours, height limit, routing notes), which every job here
 * shares and Monthly plan's route planning and the optimiser read. Never touches client_id or building_access (see
 * BuildingAccessEditor.tsx for the latter, kept behind its own reveal-gate), and never any job's routing details or approval.
 */
export default function BuildingEditor({ building, onDone }: BuildingEditorProps) {
  const routing = useBuildingRouting();
  const capabilities = useCapabilities();
  const areas = usePlanningAreas();
  const zones = useRoutingZones();
  const jobRows = useQuery({ queryKey: ['jobRows'], queryFn: listJobRows });
  const queries = [routing, capabilities, areas, zones];
  const loading = queries.some((q) => q.isLoading);
  // Route planning tables missing (or unreadable): the building's own fields can still be edited and saved.
  const ctx: RoutingContext | null = queries.some((q) => q.isError) || loading ? null : {
    saved: routing.data?.get(building.id) ?? null,
    caps: capabilities.data ?? [],
    areas: areas.data ?? [],
    zones: zones.data ?? [],
    jobs: (jobRows.data ?? []).filter((j) => j.buildingId === building.id),
  };
  // Re-mounted once the routing facts have loaded, so the form starts from the saved values.
  return <EditorDialog key={loading ? 'loading' : 'ready'} building={building} onDone={onDone} routing={ctx} loading={loading} />;
}

function EditorDialog({ building, onDone, routing, loading }: BuildingEditorProps & { routing: RoutingContext | null; loading: boolean }) {
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const actor = session?.user.email ?? 'manager';
  const [form, setForm] = useState<FormState>(() => formFromBuilding(building));
  const [error, setError] = useState<string | null>(null);
  // One postcode: the Postcode field below; the routing look-up reads it through the draft.
  const bd = useBuildingRoutingDraft(routing?.saved ?? emptyBuildingRouting(building.id), building.postcode, actor);
  const routingChanged = !!routing && !sameBuildingFacts(bd.b, routing.saved ?? emptyBuildingRouting(building.id));

  const saveMutation = useMutation({
    mutationFn: async (input: BuildingEditFields) => {
      const problem = routing ? validateBuildingRoutingDraft(bd.b) : null;
      if (problem) throw new Error(problem);
      await updateBuilding(building.id, input);
      // The building's route planning facts (only when one changed): every job here uses them straight away. No job's
      // routing details or approval is touched.
      if (routing && routingChanged) await saveBuildingRouting(bd.b);
      if (routing && bd.used.size > 0) await recordAiOutcomes(aiSuggestionOutcomes([...bd.used.values()], emptyJobRoutingProfile(''), bd.b, routing.caps), actor);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['buildingRows'] });
      // Name/address/postcode/invoice details are also denormalized onto
      // every JobRow at this building (buildingName/postcode/
      // clientInvoiceAddress in mapJobRow.ts) — without this, All Live
      // Jobs/Schedule/Job Inspector would keep showing the old values until
      // something unrelated happened to refetch jobs.
      queryClient.invalidateQueries({ queryKey: ['jobRows'] });
      queryClient.invalidateQueries({ queryKey: routingKeys.all });
      onDone();
    },
    onError: (err) => setError(err instanceof Error ? err.message : 'Failed to save building.'),
  });

  const input = toInput(form);

  // Closing discards unsaved changes, so it is done only deliberately (Cancel, the close button or Escape) - never by a click
  // outside the dialog - and not while a save is in flight.
  const close = () => {
    if (!saveMutation.isPending) onDone();
  };

  const takeSuggestion = (s: AiSuggestion, mode: 'accept' | 'edit') => {
    bd.takeSuggestion(s, routing?.caps ?? []);
    if (mode === 'edit') focusAiField('[data-testid="building-editor-routing"]', s.field);
  };
  const postcode = normalisePostcode(form.postcode) || extractUkPostcode(form.address);
  const area = routing ? areaForPostcode(postcode, routing.areas) : null;
  const inZones = routing ? zonesForPostcode(postcode, routing.zones) : [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/30" data-testid="building-editor-dialog"
      // A click on the backdrop does nothing - and keeps focus in the dialog, so Escape still closes it afterwards.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Edit building: ${building.buildingName}`}
        onKeyDown={(e) => {
          if (e.key === 'Escape') close();
        }}
        className="flex max-h-[90vh] w-[min(640px,95vw)] flex-col border border-neutral-300 bg-white"
      >
      <div className="flex flex-none items-center gap-2 border-b border-divider px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="font-heading text-[10px] font-semibold tracking-[0.16em] text-neutral-600 uppercase">Edit building</div>
          <div className="truncate text-[13px] font-semibold text-ink">{building.buildingName}</div>
        </div>
        <button onClick={close} aria-label="Close" className="flex-none cursor-pointer px-2 py-1 text-[15px] leading-none text-neutral-600 hover:bg-neutral-100">
          ×
        </button>
      </div>

      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto p-4">
        {/* Side by side — both are short fields; stacked full-width (in a form with no width cap) left a lot of empty space to the right of each one. */}
        <div className="flex gap-2">
          <label className="flex flex-[2] flex-col gap-1 text-[11px] text-neutral-600">
            Building name (optional)
            <input
              autoFocus
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Falls back to the address if left blank"
              className="border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal"
            />
          </label>
          <label className="flex flex-1 flex-col gap-1 text-[11px] text-neutral-600">
            Postcode (optional)
            <input
              value={form.postcode}
              onChange={(e) => {
                setForm({ ...form, postcode: e.target.value });
                bd.setPostcodeDraft(e.target.value);
              }}
              className="border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal"
            />
          </label>
        </div>

        <label className="flex flex-col gap-1 text-[11px] text-neutral-600">
          Address
          <input
            value={form.address}
            onChange={(e) => setForm({ ...form, address: e.target.value })}
            className="border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal"
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px] text-neutral-600">
          Invoice details (optional)
          <textarea
            value={form.invoiceDetails}
            onChange={(e) => setForm({ ...form, invoiceDetails: e.target.value })}
            rows={3}
            className="border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal"
          />
        </label>

        <label className="flex flex-col gap-1 text-[11px] text-neutral-600">
          Site instructions (optional)
          <textarea
            value={form.siteInstructions}
            onChange={(e) => setForm({ ...form, siteInstructions: e.target.value })}
            rows={4}
            className="border border-neutral-300 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-teal"
          />
          <span className="text-[10.5px] text-neutral-500">For the technicians on site (shown on their job file). Planning-only notes go in Routing notes below.</span>
        </label>

        {/* The building's route planning facts - shared by every job here; jobs keep their own crew, time and equipment. */}
        <div className="mt-1 border-t border-divider pt-2 text-[12.5px]" data-testid="building-editor-routing">
          <div className="mb-1 font-heading text-[10.5px] font-semibold tracking-[0.13em] text-neutral-700 uppercase">Route planning · shared by every job here</div>
          {loading ? (
            <div className="text-[11.5px] text-neutral-500">Loading route planning details…</div>
          ) : !routing ? (
            <div className="text-[11.5px] text-neutral-500" data-testid="building-editor-routing-unavailable">Route planning details are not available here (route planning is not set up). The building details above can still be saved.</div>
          ) : (
            <>
              {routing.jobs.map((j) => (
                <AiSuggestionsPanel
                  key={j.id}
                  jobId={j.id}
                  capabilities={routing.caps}
                  actor={actor}
                  usedIds={new Set(bd.used.keys())}
                  onUse={takeSuggestion}
                  only="building"
                  canAsk={false}
                  hideWhenEmpty
                  title={`AI suggestions for the building · from ${j.jobSummary || 'a job'}`}
                />
              ))}
              <BuildingRoutingForm draft={bd} address={form.address} savedPostcode={building.postcode} onError={setError} showPostcode={false} />
              <div className="mb-1 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px]" data-testid="building-routing-derived">
                <span><span className="text-neutral-600">Planning area: </span>{area ? <span className="font-semibold text-ink">{area.name}</span> : <span className="text-neutral-500">{postcode ? 'none for this postcode district' : 'needs a postcode'}</span>}</span>
                <span><span className="text-neutral-600">Charging zones: </span>{inZones.length ? <span className="font-semibold text-ink">{inZones.map((z) => z.name).join(', ')}</span> : <span className="text-neutral-500">none</span>}</span>
              </div>
              <div className="text-[10.5px] text-neutral-500">Saving changes here applies to every job at this building straight away and never changes any job&apos;s approval.</div>
            </>
          )}
        </div>

        {error && <div role="alert" className="text-[11.5px] text-missed-fg">{error}</div>}

        <div className="mt-1 flex gap-1.5">
          <button
            onClick={() => input && saveMutation.mutate(input)}
            disabled={!input || saveMutation.isPending || loading}
            className="cursor-pointer bg-teal px-2.5 py-1 text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {saveMutation.isPending ? 'Saving…' : 'Save'}
          </button>
          <button
            onClick={close}
            disabled={saveMutation.isPending}
            className="cursor-pointer border border-neutral-300 px-2.5 py-1 text-[11px] text-neutral-600 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Cancel
          </button>
        </div>
      </div>
      </div>
    </div>
  );
}
