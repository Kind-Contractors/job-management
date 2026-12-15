import type { BuildingRouting, Capability, JobRoutingProfile } from '../domain/routing';
import type { AiField, AiSuggestion } from '../repository/routingAiRepository';

/**
 * Routing Planner phase 3: how an AI suggestion is shown and what accepting it changes in the routing-details form. Pure.
 * Accepting only fills the FORM; the values reach the database when the manager saves, like anything typed by hand.
 */

export const AI_FIELD_LABEL: Record<AiField, string> = {
  min_crew: 'Minimum crew',
  time_window: 'Fixed arrival time',
  flexibility: 'Can move (days)',
  required_capabilities: 'Equipment and tickets',
  duration_1p_min: 'Time on site, one person',
  duration_2p_min: 'Time on site, two people',
  vehicle_height_limit_m: 'Vehicle height limit',
  site_access_hours: 'Site open',
};

export const SOURCE_LABEL: Record<string, string> = {
  'jobs.job_summary': 'Job description',
  'jobs.job_type': 'Job type',
  'jobs.frequency_type': 'Frequency',
  'jobs.job_notes': 'Job notes',
  'schedules.notes': 'Schedule notes',
  'buildings.extra_requirements': 'Site instructions',
  'building_routing.notes': 'Building routing notes',
  'reports.work_carried_out': 'Report: work carried out',
  'reports.technician_notes': 'Report: technician notes',
};

export function sourceLabel(source: string): string {
  const m = source.match(/^(.*)#(\d+)$/);
  const base = SOURCE_LABEL[m ? m[1] : source] ?? source;
  return m ? `${base} (${m[2] === '1' ? 'latest' : `report ${m[2]}`})` : base;
}

/** The value in words, e.g. "2 people", "08:00-10:00", "Water-fed pole, IPAF". */
export function formatAiValue(field: AiField, value: unknown, capabilities: Capability[]): string {
  if (value == null) return 'Not found';
  const w = value as { from?: string; to?: string; before?: number; after?: number };
  switch (field) {
    case 'min_crew':
      return value === 2 ? '2 people' : '1 person';
    case 'time_window':
    case 'site_access_hours':
      return `${w.from}-${w.to}`;
    case 'flexibility':
      return `${w.before} earlier / ${w.after} later`;
    case 'required_capabilities':
      return (value as string[]).map((code) => capabilities.find((c) => c.code === code)?.label ?? code).join(', ') || 'None';
    case 'duration_1p_min':
    case 'duration_2p_min':
      return `${value} min`;
    case 'vehicle_height_limit_m':
      return `${value} m`;
  }
}

/** A suggestion can be used only when it carries a value. */
export const isUsable = (s: AiSuggestion) => s.value != null && (s.status === 'explicit' || s.status === 'inferred');

/** The form after using a suggestion's value. Equipment is ADDED to what is already ticked, never removed. */
export function applyAiSuggestion(
  p: JobRoutingProfile,
  b: BuildingRouting,
  s: AiSuggestion,
  capabilities: Capability[],
): { profile: JobRoutingProfile; building: BuildingRouting } {
  const v = s.value as never;
  const w = s.value as { from: string; to: string; before: number; after: number };
  switch (s.field) {
    case 'min_crew':
      return { profile: { ...p, minCrew: v }, building: b };
    case 'time_window':
      return { profile: { ...p, windowFrom: w.from, windowTo: w.to }, building: b };
    case 'flexibility':
      return { profile: { ...p, flexDaysBefore: w.before, flexDaysAfter: w.after }, building: b };
    case 'required_capabilities': {
      const ids = (s.value as string[]).map((code) => capabilities.find((c) => c.code === code)?.id).filter((x): x is string => !!x);
      return { profile: { ...p, requiredCapabilityIds: [...new Set([...p.requiredCapabilityIds, ...ids])] }, building: b };
    }
    case 'duration_1p_min':
      return { profile: { ...p, duration1pMin: v }, building: b };
    case 'duration_2p_min':
      return { profile: { ...p, duration2pMin: v }, building: b };
    case 'vehicle_height_limit_m':
      return { profile: p, building: { ...b, vehicleHeightLimitM: v } };
    case 'site_access_hours':
      return { profile: p, building: { ...b, accessFrom: w.from, accessTo: w.to } };
  }
}

/** The value the form holds now for a suggestion's field, in the suggestion's own shape (to tell "accepted" from "edited"). */
export function formValueFor(field: AiField, p: JobRoutingProfile, b: BuildingRouting, capabilities: Capability[]): unknown {
  switch (field) {
    case 'min_crew':
      return p.minCrew;
    case 'time_window':
      return p.windowFrom && p.windowTo ? { from: p.windowFrom, to: p.windowTo } : null;
    case 'flexibility':
      return p.flexDaysBefore != null && p.flexDaysAfter != null ? { before: p.flexDaysBefore, after: p.flexDaysAfter } : null;
    case 'required_capabilities':
      return p.requiredCapabilityIds.map((id) => capabilities.find((c) => c.id === id)?.code).filter(Boolean).sort();
    case 'duration_1p_min':
      return p.duration1pMin;
    case 'duration_2p_min':
      return p.duration2pMin;
    case 'vehicle_height_limit_m':
      return b.vehicleHeightLimitM;
    case 'site_access_hours':
      return b.accessFrom && b.accessTo ? { from: b.accessFrom, to: b.accessTo } : null;
  }
}

/** Form key(s) whose provenance a suggestion sets. */
export const FORM_KEYS: Record<AiField, { profile?: (keyof JobRoutingProfile)[]; building?: (keyof BuildingRouting)[] }> = {
  min_crew: { profile: ['minCrew'] },
  time_window: { profile: ['windowFrom', 'windowTo'] },
  flexibility: { profile: ['flexDaysBefore', 'flexDaysAfter'] },
  required_capabilities: { profile: ['requiredCapabilityIds'] },
  duration_1p_min: { profile: ['duration1pMin'] },
  duration_2p_min: { profile: ['duration2pMin'] },
  vehicle_height_limit_m: { building: ['vehicleHeightLimitM'] },
  site_access_hours: { building: ['accessFrom', 'accessTo'] },
};

export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
