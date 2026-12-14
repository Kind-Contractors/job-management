import { supabase } from '../lib/supabaseClient';
import { logCurrentUserActivity } from './activityEventsRepository';
import { normaliseDistrict, normalisePostcode } from '../lib/routingData';
import type {
  PlanningArea,
  BuildingRouting, Capability, CapabilityKind, CrewDay, FieldProvenance, JobRoutingProfile, RoutingSettings, RoutingZone,
  TechnicianCapability, Van,
} from '../domain/routing';

/**
 * Routing Planner phase 1 data access (tables from 20261203100000_routing_foundations.sql). Every call runs under the
 * manager's own session and RLS (manager_full_access) - no service role, no edge function.
 */

const hhmm = (t: string | null | undefined): string | null => (t ? t.slice(0, 5) : null);
const num = (v: unknown): number | null => (v == null ? null : Number(v));
/** The database's own rules, said in plain words. Anything not listed keeps the database message. */
const RULE_MESSAGES: [RegExp, string][] = [
  [/app_settings_routing_hours_check/, 'The return time must be after the first-arrival time.'],
  [/app_settings_routing_yard_coords_check/, 'Give both yard latitude and longitude (or neither), within range.'],
  [/app_settings_routing_utilisation_check/, 'Fill a day to between 50% and 100%.'],
  [/app_settings_routing_buffer_check/, 'The daily buffer must be between 0 and 240 minutes.'],
  [/app_settings_routing_revenue_check/, 'Minimum revenue cannot be negative.'],
  [/capabilities_code_key/, 'There is already equipment or a ticket with that name.'],
  [/capabilities_code_check/, 'Use a name with letters or numbers.'],
  [/vans_name_key/, 'There is already a van with that name.'],
  [/vans_optimoroute_driver_external_id_key/, 'Another van already uses that OptimoRoute driver ID.'],
  [/vans_(water_tank|height)_check/, 'Tank size and height cannot be negative.'],
  [/crew_days_van_date_key/, 'That van already has a crew that day.'],
  [/only be on one crew per day/, 'That person is already on another crew that day.'],
  [/inactive technician on a crew/, 'That technician is deactivated and cannot be put on a crew.'],
  [/plan an inactive van/, 'That van is not in use. Mark it in use in Setup first.'],
  [/crew_days_second_differs_check/, 'The second person must be someone other than the lead.'],
  [/routing_zones_charge_check/, 'The daily charge cannot be negative.'],
  [/planning_areas_name_key/, 'There is already an area with that name.'],
  [/planning_areas_colour_check/, 'Choose a colour.'],
  [/planning_areas_districts_check/, 'Postcode districts look like E2, EC1 or SW1A.'],
  [/job_routing_profiles_durations_check/, 'Time on site must be between 1 and 720 minutes.'],
  [/job_routing_profiles_flex_check/, 'A visit can move at most 31 days either way.'],
  [/building_routing_coords_check/, 'Give both latitude and longitude (or neither), within range.'],
  [/building_routing_height_check/, 'The height limit must be more than 0.'],
];
const fail = (what: string, error: { message: string } | null) => {
  if (!error) return;
  const plain = RULE_MESSAGES.find(([re]) => re.test(error.message))?.[1];
  throw new Error(plain ?? `Failed to ${what}: ${error.message}`);
};

// ---- settings (single app_settings row) -----------------------------------------------------------------------------
const SETTINGS_SELECT =
  'routing_yard_address, routing_yard_lat, routing_yard_lng, routing_first_arrival, routing_return_by, routing_min_revenue_solo, routing_min_revenue_pair, routing_daily_buffer_minutes, routing_max_utilisation_percent, routing_default_flex';

export function mapRoutingSettings(row: Record<string, unknown>): RoutingSettings {
  return {
    yardAddress: (row.routing_yard_address as string | null) ?? null,
    yardLat: num(row.routing_yard_lat),
    yardLng: num(row.routing_yard_lng),
    firstArrival: hhmm(row.routing_first_arrival as string) ?? '07:00',
    returnBy: hhmm(row.routing_return_by as string) ?? '16:00',
    minRevenueSolo: Number(row.routing_min_revenue_solo),
    minRevenuePair: Number(row.routing_min_revenue_pair),
    dailyBufferMinutes: Number(row.routing_daily_buffer_minutes),
    maxUtilisationPercent: Number(row.routing_max_utilisation_percent),
    defaultFlex: (row.routing_default_flex as RoutingSettings['defaultFlex']) ?? {},
  };
}

export async function getRoutingSettings(): Promise<RoutingSettings> {
  const { data, error } = await supabase.from('app_settings').select(SETTINGS_SELECT).eq('id', true).single();
  fail('load routing settings', error);
  return mapRoutingSettings(data as Record<string, unknown>);
}

export async function updateRoutingSettings(s: RoutingSettings): Promise<void> {
  const { error } = await supabase
    .from('app_settings')
    .update({
      routing_yard_address: s.yardAddress?.trim() || null,
      routing_yard_lat: s.yardLat,
      routing_yard_lng: s.yardLng,
      routing_first_arrival: s.firstArrival,
      routing_return_by: s.returnBy,
      routing_min_revenue_solo: s.minRevenueSolo,
      routing_min_revenue_pair: s.minRevenuePair,
      routing_daily_buffer_minutes: s.dailyBufferMinutes,
      routing_max_utilisation_percent: s.maxUtilisationPercent,
      routing_default_flex: s.defaultFlex,
    })
    .eq('id', true);
  fail('save routing settings', error);
}

// ---- capabilities ----------------------------------------------------------------------------------------------------
export async function listCapabilities(): Promise<Capability[]> {
  const { data, error } = await supabase.from('capabilities').select('id, code, label, kind, is_active').order('label');
  fail('load capabilities', error);
  return (data ?? []).map((r) => ({ id: r.id, code: r.code, label: r.label, kind: r.kind as CapabilityKind, isActive: r.is_active }));
}

/** A code is derived from the label (lower case, underscores) so the manager only types a name. */
export function capabilityCodeFromLabel(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

export async function createCapability(label: string, kind: CapabilityKind): Promise<void> {
  const code = capabilityCodeFromLabel(label);
  if (code.length < 2) throw new Error('Give the capability a name of at least two letters or digits.');
  const { error } = await supabase.from('capabilities').insert({ code, label: label.trim(), kind });
  fail('add capability', error);
}

export async function setCapabilityActive(id: string, isActive: boolean): Promise<void> {
  const { error } = await supabase.from('capabilities').update({ is_active: isActive }).eq('id', id);
  fail('update capability', error);
}

// ---- vans -------------------------------------------------------------------------------------------------------------
export async function listVans(): Promise<Van[]> {
  const { data, error } = await supabase
    .from('vans')
    .select('id, name, registration, is_active, water_tank_litres, ulez_compliant, height_m, optimoroute_driver_external_id, notes, van_capabilities ( capability_id )')
    .order('name');
  fail('load vans', error);
  return (data ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    registration: r.registration,
    isActive: r.is_active,
    waterTankLitres: r.water_tank_litres,
    ulezCompliant: r.ulez_compliant,
    heightM: num(r.height_m),
    optimorouteDriverExternalId: r.optimoroute_driver_external_id,
    notes: r.notes,
    capabilityIds: ((r.van_capabilities ?? []) as { capability_id: string }[]).map((c) => c.capability_id),
  }));
}

export type VanInput = Omit<Van, 'id' | 'capabilityIds'>;

function vanRow(v: VanInput) {
  return {
    name: v.name.trim(),
    registration: v.registration?.trim() || null,
    is_active: v.isActive,
    water_tank_litres: v.waterTankLitres,
    ulez_compliant: v.ulezCompliant,
    height_m: v.heightM,
    optimoroute_driver_external_id: v.optimorouteDriverExternalId?.trim() || null,
    notes: v.notes?.trim() || null,
  };
}

export async function createVan(v: VanInput): Promise<string> {
  const { data, error } = await supabase.from('vans').insert(vanRow(v)).select('id').single();
  fail('add van', error);
  return data!.id as string;
}

export async function updateVan(id: string, v: VanInput): Promise<void> {
  const { error } = await supabase.from('vans').update(vanRow(v)).eq('id', id);
  fail('save van', error);
}

/** Replaces a van's equipment with exactly `capabilityIds` (adds the new ones, removes the others). */
export async function setVanCapabilities(vanId: string, current: string[], next: string[]): Promise<void> {
  const add = next.filter((id) => !current.includes(id));
  const remove = current.filter((id) => !next.includes(id));
  if (add.length) {
    const { error } = await supabase.from('van_capabilities').insert(add.map((capability_id) => ({ van_id: vanId, capability_id })));
    fail('add van equipment', error);
  }
  if (remove.length) {
    const { error } = await supabase.from('van_capabilities').delete().eq('van_id', vanId).in('capability_id', remove);
    fail('remove van equipment', error);
  }
}

// ---- technician tickets ------------------------------------------------------------------------------------------------
export async function listTechnicianCapabilities(): Promise<TechnicianCapability[]> {
  const { data, error } = await supabase.from('technician_capabilities').select('id, technician_id, capability_id, expires_on');
  fail('load technician tickets', error);
  return (data ?? []).map((r) => ({ id: r.id, technicianId: r.technician_id, capabilityId: r.capability_id, expiresOn: r.expires_on }));
}

export async function addTechnicianCapability(technicianId: string, capabilityId: string, expiresOn: string | null): Promise<void> {
  const { error } = await supabase.from('technician_capabilities').insert({ technician_id: technicianId, capability_id: capabilityId, expires_on: expiresOn });
  fail('add ticket', error);
}

export async function removeTechnicianCapability(id: string): Promise<void> {
  const { error } = await supabase.from('technician_capabilities').delete().eq('id', id);
  fail('remove ticket', error);
}

// ---- crew-days ---------------------------------------------------------------------------------------------------------
function mapCrewDay(r: Record<string, unknown>): CrewDay {
  return {
    id: r.id as string,
    workDate: r.work_date as string,
    vanId: r.van_id as string,
    leadTechnicianId: r.lead_technician_id as string,
    secondTechnicianId: (r.second_technician_id as string | null) ?? null,
    startsAt: hhmm(r.starts_at as string | null),
    endsAt: hhmm(r.ends_at as string | null),
    notes: (r.notes as string | null) ?? null,
  };
}

export async function listCrewDays(from: string, to: string): Promise<CrewDay[]> {
  const { data, error } = await supabase
    .from('crew_days')
    .select('id, work_date, van_id, lead_technician_id, second_technician_id, starts_at, ends_at, notes')
    .gte('work_date', from)
    .lte('work_date', to)
    .order('work_date');
  fail('load crews', error);
  return (data ?? []).map(mapCrewDay);
}

export type CrewDayInput = Omit<CrewDay, 'id'>;

function crewDayRow(c: CrewDayInput) {
  return {
    work_date: c.workDate,
    van_id: c.vanId,
    lead_technician_id: c.leadTechnicianId,
    second_technician_id: c.secondTechnicianId,
    starts_at: c.startsAt,
    ends_at: c.endsAt,
    notes: c.notes?.trim() || null,
  };
}

export async function createCrewDay(c: CrewDayInput): Promise<void> {
  const { error } = await supabase.from('crew_days').insert(crewDayRow(c));
  fail('add crew', error);
}

export async function updateCrewDay(id: string, c: CrewDayInput): Promise<void> {
  const { error } = await supabase.from('crew_days').update(crewDayRow(c)).eq('id', id);
  fail('save crew', error);
}

export async function deleteCrewDay(id: string): Promise<void> {
  const { error } = await supabase.from('crew_days').delete().eq('id', id);
  fail('remove crew', error);
}

/**
 * Copies one day's crews to other dates (e.g. the same crews every working day of a week). Dates that already have
 * a crew for a van are left as they are; the database refuses anyone already on another crew that day.
 */
export async function copyCrewDays(source: CrewDay[], toDates: string[], existing: CrewDay[]): Promise<{ created: number; skipped: number }> {
  const rows = [];
  let skipped = 0;
  for (const date of toDates) {
    for (const c of source) {
      if (existing.some((e) => e.workDate === date && e.vanId === c.vanId)) {
        skipped += 1;
        continue;
      }
      rows.push(crewDayRow({ ...c, workDate: date }));
    }
  }
  if (rows.length) {
    const { error } = await supabase.from('crew_days').insert(rows);
    fail('copy crews', error);
  }
  return { created: rows.length, skipped };
}

// ---- job routing profiles ----------------------------------------------------------------------------------------------
const PROFILE_SELECT =
  'job_id, duration_1p_min, duration_2p_min, min_crew, window_from, window_to, flex_days_before, flex_days_after, preferred_technician_id, preference_strength, planning_value, field_sources, notes, status, approved_at, approved_by';

export function mapJobRoutingProfile(r: Record<string, unknown>, requiredCapabilityIds: string[] = []): JobRoutingProfile {
  return {
    jobId: r.job_id as string,
    duration1pMin: num(r.duration_1p_min),
    duration2pMin: num(r.duration_2p_min),
    minCrew: r.min_crew == null ? null : (Number(r.min_crew) as 1 | 2),
    windowFrom: hhmm(r.window_from as string | null),
    windowTo: hhmm(r.window_to as string | null),
    flexDaysBefore: num(r.flex_days_before),
    flexDaysAfter: num(r.flex_days_after),
    preferredTechnicianId: (r.preferred_technician_id as string | null) ?? null,
    preferenceStrength: (r.preference_strength as JobRoutingProfile['preferenceStrength']) ?? null,
    planningValue: num(r.planning_value),
    fieldSources: (r.field_sources as Record<string, FieldProvenance>) ?? {},
    notes: (r.notes as string | null) ?? null,
    status: (r.status as JobRoutingProfile['status']) ?? 'draft',
    approvedAt: (r.approved_at as string | null) ?? null,
    approvedBy: (r.approved_by as string | null) ?? null,
    requiredCapabilityIds,
  };
}

/** Profiles (with required capabilities) for all jobs - one round trip each, keyed by job id. */
export async function listJobRoutingProfiles(): Promise<Map<string, JobRoutingProfile>> {
  const [{ data, error }, { data: req, error: reqError }] = await Promise.all([
    supabase.from('job_routing_profiles').select(PROFILE_SELECT),
    supabase.from('job_required_capabilities').select('job_id, capability_id'),
  ]);
  fail('load routing profiles', error);
  fail('load job requirements', reqError);
  const reqByJob = new Map<string, string[]>();
  for (const r of req ?? []) reqByJob.set(r.job_id, [...(reqByJob.get(r.job_id) ?? []), r.capability_id]);
  const out = new Map<string, JobRoutingProfile>();
  for (const r of data ?? []) out.set(r.job_id, mapJobRoutingProfile(r, reqByJob.get(r.job_id) ?? []));
  // Jobs with requirements but no profile row yet still report their requirements.
  for (const [jobId, ids] of reqByJob) if (!out.has(jobId)) out.set(jobId, { ...emptyJobRoutingProfile(jobId), requiredCapabilityIds: ids });
  return out;
}

export function emptyJobRoutingProfile(jobId: string): JobRoutingProfile {
  return {
    jobId, duration1pMin: null, duration2pMin: null, minCrew: null, windowFrom: null, windowTo: null, flexDaysBefore: null, flexDaysAfter: null,
    preferredTechnicianId: null, preferenceStrength: null, planningValue: null, fieldSources: {}, notes: null, status: 'draft',
    approvedAt: null, approvedBy: null, requiredCapabilityIds: [],
  };
}

/**
 * Saves a job's routing profile (insert or update by job id). Saving edits always returns it to draft - only an explicit
 * approve (approveJobRoutingProfile) marks it approved.
 */
export async function saveJobRoutingProfile(p: JobRoutingProfile, previousCapabilityIds: string[]): Promise<void> {
  const { error } = await supabase.from('job_routing_profiles').upsert(
    {
      job_id: p.jobId,
      duration_1p_min: p.duration1pMin,
      duration_2p_min: p.duration2pMin,
      min_crew: p.minCrew,
      window_from: p.windowFrom,
      window_to: p.windowTo,
      flex_days_before: p.flexDaysBefore,
      flex_days_after: p.flexDaysAfter,
      preferred_technician_id: p.preferredTechnicianId,
      preference_strength: p.preferredTechnicianId ? (p.preferenceStrength ?? 'preferred') : null,
      planning_value: p.planningValue,
      field_sources: p.fieldSources,
      notes: p.notes?.trim() || null,
      status: 'draft',
      approved_at: null,
      approved_by: null,
    },
    { onConflict: 'job_id' },
  );
  fail('save routing profile', error);
  const add = p.requiredCapabilityIds.filter((id) => !previousCapabilityIds.includes(id));
  const remove = previousCapabilityIds.filter((id) => !p.requiredCapabilityIds.includes(id));
  if (add.length) {
    const { error: e } = await supabase.from('job_required_capabilities').insert(add.map((capability_id) => ({ job_id: p.jobId, capability_id })));
    fail('add job requirement', e);
  }
  if (remove.length) {
    const { error: e } = await supabase.from('job_required_capabilities').delete().eq('job_id', p.jobId).in('capability_id', remove);
    fail('remove job requirement', e);
  }
}

export async function approveJobRoutingProfile(jobId: string, approvedBy: string): Promise<void> {
  const { error } = await supabase
    .from('job_routing_profiles')
    .update({ status: 'approved', approved_at: new Date().toISOString(), approved_by: approvedBy })
    .eq('job_id', jobId);
  fail('approve routing profile', error);
}

// ---- building routing --------------------------------------------------------------------------------------------------
export async function listBuildingRouting(): Promise<Map<string, BuildingRouting>> {
  const { data, error } = await supabase
    .from('building_routing')
    .select('building_id, lat, lng, geocode_source, vehicle_height_limit_m, access_from, access_to, field_sources, notes');
  fail('load building routing', error);
  return new Map(
    (data ?? []).map((r) => [
      r.building_id as string,
      {
        buildingId: r.building_id,
        lat: num(r.lat),
        lng: num(r.lng),
        geocodeSource: r.geocode_source,
        vehicleHeightLimitM: num(r.vehicle_height_limit_m),
        accessFrom: hhmm(r.access_from),
        accessTo: hhmm(r.access_to),
        fieldSources: r.field_sources ?? {},
        notes: r.notes,
      } as BuildingRouting,
    ]),
  );
}

export async function saveBuildingRouting(b: BuildingRouting): Promise<void> {
  const { error } = await supabase.from('building_routing').upsert(
    {
      building_id: b.buildingId,
      lat: b.lat,
      lng: b.lng,
      geocode_source: b.lat == null ? null : (b.geocodeSource ?? 'manual'),
      vehicle_height_limit_m: b.vehicleHeightLimitM,
      access_from: b.accessFrom,
      access_to: b.accessTo,
      field_sources: b.fieldSources,
      notes: b.notes?.trim() || null,
    },
    { onConflict: 'building_id' },
  );
  fail('save building routing', error);
}

// ---- zones -------------------------------------------------------------------------------------------------------------
export async function listRoutingZones(): Promise<RoutingZone[]> {
  const { data, error } = await supabase.from('routing_zones').select('id, name, kind, daily_charge, postcode_districts, is_active').order('name');
  fail('load zones', error);
  return (data ?? []).map((r) => ({
    id: r.id, name: r.name, kind: r.kind, dailyCharge: Number(r.daily_charge), postcodeDistricts: r.postcode_districts ?? [], isActive: r.is_active,
  }));
}

export type RoutingZoneInput = Omit<RoutingZone, 'id'>;

function zoneRow(z: RoutingZoneInput) {
  return {
    name: z.name.trim(),
    kind: z.kind,
    daily_charge: z.dailyCharge,
    postcode_districts: [...new Set(z.postcodeDistricts.map((d) => d.toUpperCase().replace(/\s+/g, '')).filter(Boolean))],
    is_active: z.isActive,
  };
}

export async function createRoutingZone(z: RoutingZoneInput): Promise<void> {
  const { error } = await supabase.from('routing_zones').insert(zoneRow(z));
  fail('add zone', error);
}

export async function updateRoutingZone(id: string, z: RoutingZoneInput): Promise<void> {
  const { error } = await supabase.from('routing_zones').update(zoneRow(z)).eq('id', id);
  fail('save zone', error);
}

/**
 * Saves a building's postcode into the EXISTING buildings.postcode column (most are empty because the import left the
 * postcode inside the address). Only a valid UK postcode is accepted; nothing else on the building changes.
 */
export async function setBuildingPostcode(buildingId: string, postcode: string): Promise<void> {
  const normalised = normalisePostcode(postcode);
  if (!normalised) throw new Error('That is not a valid UK postcode.');
  const { error } = await supabase.from('buildings').update({ postcode: normalised }).eq('id', buildingId);
  fail('save postcode', error);
  await logCurrentUserActivity('building', buildingId, 'building_postcode_set', normalised);
}

// ---- planning areas (20261206100000_planning_areas.sql) --------------------------------------------------------------
const AREA_SELECT = 'id, name, colour, postcode_districts, sort_order, is_active';

export function mapPlanningArea(r: Record<string, unknown>): PlanningArea {
  return {
    id: r.id as string,
    name: r.name as string,
    colour: r.colour as string,
    postcodeDistricts: (r.postcode_districts as string[] | null) ?? [],
    sortOrder: Number(r.sort_order ?? 0),
    isActive: r.is_active !== false,
  };
}

export async function listPlanningAreas(): Promise<PlanningArea[]> {
  const { data, error } = await supabase.from('planning_areas').select(AREA_SELECT).order('sort_order').order('name');
  fail('load areas', error);
  return (data ?? []).map((r) => mapPlanningArea(r as Record<string, unknown>));
}

export interface PlanningAreaInput {
  name: string;
  colour: string;
  /** As typed: "E2, E3 e14" - normalised and checked here. */
  postcodeDistricts: string[];
  sortOrder: number;
  isActive: boolean;
}

/** Normalises and checks the typed districts; refuses anything that is not a postcode district, saying which. */
export function cleanAreaInput(input: PlanningAreaInput) {
  const bad: string[] = [];
  const districts: string[] = [];
  for (const raw of input.postcodeDistricts.map((d) => d.trim()).filter(Boolean)) {
    const d = normaliseDistrict(raw);
    if (!d) bad.push(raw);
    else if (!districts.includes(d)) districts.push(d);
  }
  if (bad.length) throw new Error(`Not a postcode district: ${bad.join(', ')}. Use the first half of a postcode, e.g. E2, EC1 or SW1A.`);
  if (!input.name.trim()) throw new Error('Give the area a name.');
  return { name: input.name.trim(), colour: input.colour, postcode_districts: districts, sort_order: Math.round(input.sortOrder || 0), is_active: input.isActive };
}

export async function createPlanningArea(input: PlanningAreaInput): Promise<void> {
  const { error } = await supabase.from('planning_areas').insert(cleanAreaInput(input));
  fail('add the area', error);
}

export async function updatePlanningArea(id: string, input: PlanningAreaInput): Promise<void> {
  const { error } = await supabase.from('planning_areas').update(cleanAreaInput(input)).eq('id', id);
  fail('save the area', error);
}

/** The signed-in manager's e-mail, recorded with values they set (as the activity log does). */
export async function currentActor(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user.email ?? 'manager';
}
