/**
 * Routing Planner domain types (phase 1 foundations). Mirrors supabase/migrations/20261203100000_routing_foundations.sql.
 * Everything here is internal (manager-only); none of it is shown to technicians or clients.
 */

export interface RoutingSettings {
  yardAddress: string | null;
  yardLat: number | null;
  yardLng: number | null;
  /** 'HH:MM' - be at the first site by. */
  firstArrival: string;
  /** 'HH:MM' - back at the yard around. */
  returnBy: string;
  minRevenueSolo: number;
  minRevenuePair: number;
  dailyBufferMinutes: number;
  maxUtilisationPercent: number;
  /** Default flexibility per job frequency type, e.g. { monthly: { before: 3, after: 3 } }. */
  defaultFlex: Record<string, { before: number; after: number }>;
}

export type CapabilityKind = 'equipment' | 'ticket';

export interface Capability {
  id: string;
  code: string;
  label: string;
  kind: CapabilityKind;
  isActive: boolean;
}

export interface Van {
  id: string;
  name: string;
  registration: string | null;
  isActive: boolean;
  waterTankLitres: number | null;
  ulezCompliant: boolean | null;
  heightM: number | null;
  optimorouteDriverExternalId: string | null;
  notes: string | null;
  /** Capability ids (equipment) on this van. */
  capabilityIds: string[];
}

export interface TechnicianCapability {
  id: string;
  technicianId: string;
  capabilityId: string;
  /** 'YYYY-MM-DD' or null = no expiry. */
  expiresOn: string | null;
}

export interface CrewDay {
  id: string;
  /** 'YYYY-MM-DD' */
  workDate: string;
  vanId: string;
  leadTechnicianId: string;
  secondTechnicianId: string | null;
  /** 'HH:MM' overrides of the day's hours (both or neither). */
  startsAt: string | null;
  endsAt: string | null;
  notes: string | null;
}

/** Where a routing value came from - kept per field so the manager can always see what is confirmed. */
export type FieldSource = 'manual' | 'history' | 'ai_accepted';

export interface FieldProvenance {
  source: FieldSource;
  /** For 'ai_accepted': the routing_field_suggestions row the value came from. */
  suggestionId?: string;
  /** For 'history': what the value was based on, e.g. "Middle of 7 approved visits, 01/03/2026-12/11/2026". */
  basis?: string;
  /** ISO timestamp */
  at: string;
  by: string | null;
}

export interface JobRoutingProfile {
  jobId: string;
  duration1pMin: number | null;
  duration2pMin: number | null;
  minCrew: 1 | 2 | null;
  windowFrom: string | null;
  windowTo: string | null;
  flexDaysBefore: number | null;
  flexDaysAfter: number | null;
  preferredTechnicianId: string | null;
  preferenceStrength: 'preferred' | 'required' | null;
  planningValue: number | null;
  fieldSources: Record<string, FieldProvenance>;
  notes: string | null;
  status: 'draft' | 'approved';
  approvedAt: string | null;
  approvedBy: string | null;
  /** Required capability ids (job_required_capabilities). */
  requiredCapabilityIds: string[];
}

export interface BuildingRouting {
  buildingId: string;
  lat: number | null;
  lng: number | null;
  geocodeSource: 'manual' | 'postcode' | 'address' | null;
  vehicleHeightLimitM: number | null;
  accessFrom: string | null;
  accessTo: string | null;
  fieldSources: Record<string, FieldProvenance>;
  notes: string | null;
}

/** A named planning area (planning_areas): Luke's geographic groups, defined by postcode districts. */
export interface PlanningArea {
  id: string;
  name: string;
  /** '#RRGGBB', used on the map and in lists. */
  colour: string;
  /** Outward districts, upper case, e.g. ['E2', 'E3', 'EC1'] ('EC1' also covers EC1A..EC1Y). */
  postcodeDistricts: string[];
  sortOrder: number;
  isActive: boolean;
}

export interface RoutingZone {
  id: string;
  name: string;
  kind: 'congestion' | 'ulez';
  dailyCharge: number;
  /** Outward postcode districts, upper case without spaces. */
  postcodeDistricts: string[];
  isActive: boolean;
}

/** A draft schedule for a period (route_plans). Approved for one exact revision, then published once. */
export interface RoutePlan {
  id: string;
  periodFrom: string;
  periodTo: string;
  status: 'draft' | 'approved' | 'published' | 'cancelled';
  revision: number;
  approvedRevision: number | null;
  approvedAt: string | null;
  approvedBy: string | null;
  approvalNote: string | null;
  publishedAt: string | null;
  publishedBy: string | null;
  publishResult: { visits_created?: number; dates?: string[] } | null;
  createdAt: string;
}

/** One job occurrence in a plan and where it is placed (route_plan_stops). */
export interface RouteStop {
  id: string;
  planId: string;
  jobId: string;
  occurrenceKey: string;
  nominalDate: string | null;
  windowFrom: string;
  windowTo: string;
  matchFrom: string;
  matchTo: string;
  /** null = not placed yet. */
  crewDayId: string | null;
  /** 1-based position in the crew's day; null when not placed. */
  sequence: number | null;
  publishedVisitId: string | null;
  /** Kept on its crew-day when re-optimising. */
  locked: boolean;
  /** 'HH:MM' estimates from the applied optimisation (null when none, or the crew's day was changed by hand since). */
  plannedArrival: string | null;
  plannedStart: string | null;
  plannedEnd: string | null;
  /** Driving from the previous stop (or the yard). */
  travelMinutes: number | null;
  travelKm: number | null;
  /** The geographic group it is in (route_plan_groups), or null. Independent of its crew-day. */
  groupId: string | null;
}

/** A geographic group of a draft plan's stops (route_plan_groups). No date or crew - geography only. */
export interface RouteGroup {
  id: string;
  planId: string;
  name: string;
  colour: string;
  areaId: string | null;
  sortOrder: number;
  source: 'suggested' | 'manual';
  basis: string | null;
}

/** Estimated route of one crew-day from the applied optimisation (route_plan_routes). */
export interface CrewDayRoute {
  crewDayId: string;
  leaveYard: string | null;
  backAtYard: string | null;
  driveMinutes: number | null;
  distanceKm: number | null;
  routeMinutes: number | null;
  /** OptimoRoute's encoded driving path, or null (then the map joins the stops with straight lines). */
  polyline: string | null;
}
