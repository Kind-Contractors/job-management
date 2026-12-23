import { useQuery } from '@tanstack/react-query';
import { getPlanForPeriod, listRouteGroups, listRouteStops } from '../../repository/routePlansRepository';
import { getLatestConversation } from '../../repository/planningAssistantRepository';
import { getOptimiserProvider, listCrewDayRoutes, listOptimisationRuns, listPlanRevisions, planHasGoogleRoutes } from '../../repository/routeOptimisationRepository';
import {
  getRoutingSettings, listPlanningAreas, listBuildingRouting, listCapabilities, listCrewDays, listJobRoutingProfiles, listRoutingZones,
  listTechnicianCapabilities, listVans,
} from '../../repository/routingRepository';

/** Query keys for routing data. Everything sits under ['routing', ...] so one invalidation refreshes the planner. */
export const routingKeys = {
  all: ['routing'] as const,
  settings: ['routing', 'settings'] as const,
  capabilities: ['routing', 'capabilities'] as const,
  vans: ['routing', 'vans'] as const,
  technicianCapabilities: ['routing', 'technicianCapabilities'] as const,
  zones: ['routing', 'zones'] as const,
  areas: ['routing', 'areas'] as const,
  profiles: ['routing', 'profiles'] as const,
  buildingRouting: ['routing', 'buildingRouting'] as const,
  crewDays: (from: string, to: string) => ['routing', 'crewDays', from, to] as const,
  plan: (from: string, to: string) => ['routing', 'plan', from, to] as const,
  stops: (planId: string | null) => ['routing', 'stops', planId] as const,
  groups: (planId: string | null) => ['routing', 'groups', planId] as const,
  conversation: (planId: string | null) => ['routing', 'conversation', planId] as const,
};

/**
 * Routing data is never written to the offline query cache (meta.persist false): it is office planning data with no use
 * offline, and several results are Maps, which do not survive the cache's JSON round-trip (they came back as plain objects
 * after a reload and broke the view).
 */
const NO_PERSIST = { persist: false } as const;
/** A missing routing table (route planning not set up in this database) will not appear on a retry: fail at once. */
const RETRY_UNLESS_NOT_SET_UP = (count: number, error: unknown) => !isRoutingNotSetUp(error) && count < 3;

export const useRoutingSettings = () => useQuery({ queryKey: routingKeys.settings, queryFn: getRoutingSettings, meta: NO_PERSIST });
export const useCapabilities = () => useQuery({ queryKey: routingKeys.capabilities, queryFn: listCapabilities, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });
export const useVans = () => useQuery({ queryKey: routingKeys.vans, queryFn: listVans, meta: NO_PERSIST });
export const useTechnicianCapabilities = () => useQuery({ queryKey: routingKeys.technicianCapabilities, queryFn: listTechnicianCapabilities, meta: NO_PERSIST });
export const usePlanningAreas = () => useQuery({ queryKey: routingKeys.areas, queryFn: listPlanningAreas, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });
export const useRoutingZones = () => useQuery({ queryKey: routingKeys.zones, queryFn: listRoutingZones, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });
export const useJobRoutingProfiles = () => useQuery({ queryKey: routingKeys.profiles, queryFn: listJobRoutingProfiles, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });
export const useBuildingRouting = () => useQuery({ queryKey: routingKeys.buildingRouting, queryFn: listBuildingRouting, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });
export const useCrewDays = (from: string, to: string) =>
  useQuery({ queryKey: routingKeys.crewDays(from, to), queryFn: () => listCrewDays(from, to), meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });

/** True when an error means the routing tables are not in this database yet (migration not applied). */
export function isRoutingNotSetUp(error: unknown): boolean {
  const m = error instanceof Error ? error.message : String(error ?? '');
  return /does not exist|schema cache|could not find the table|routing_|PGRST205|42P01|42703/i.test(m);
}

export const useRoutePlan = (from: string, to: string, enabled = true) =>
  useQuery({ queryKey: routingKeys.plan(from, to), queryFn: () => getPlanForPeriod(from, to), enabled, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });
export const useRouteStops = (planId: string | null) =>
  useQuery({ queryKey: routingKeys.stops(planId), queryFn: () => listRouteStops(planId!), enabled: !!planId, meta: NO_PERSIST, retry: RETRY_UNLESS_NOT_SET_UP });

export const useCrewDayRoutes = (planId: string | null) =>
  useQuery({ queryKey: ['routing', 'routes', planId], queryFn: () => listCrewDayRoutes(planId!), enabled: !!planId, meta: NO_PERSIST });
export const useOptimisationRuns = (planId: string | null) =>
  useQuery({ queryKey: ['routing', 'optRuns', planId], queryFn: () => listOptimisationRuns(planId!), enabled: !!planId, meta: NO_PERSIST });
/** Which optimiser the server uses (no outside call is made to find out). An error stays an error: callers must not guess. */
export const useOptimiserProvider = () =>
  useQuery({ queryKey: ['routing', 'optimiserProvider'], queryFn: getOptimiserProvider, staleTime: 5 * 60_000, retry: false, meta: NO_PERSIST });
export const usePlanHasGoogleRoutes = (planId: string | null) =>
  useQuery({ queryKey: ['routing', 'planHasGoogle', planId], queryFn: () => planHasGoogleRoutes(planId!), enabled: !!planId, meta: NO_PERSIST });
export const usePlanRevisions = (planId: string | null) =>
  useQuery({ queryKey: ['routing', 'revisions', planId], queryFn: () => listPlanRevisions(planId!), enabled: !!planId, meta: NO_PERSIST });

/**
 * Postcodes a look-up this session came back "not found" for, read by Building locations and Organise so neither says
 * "can be looked up" about a postcode the service has already refused. Kept in memory only (not under ['routing'], so a
 * planner refresh does not clear it; a page reload does, and the next look-up asks again).
 */
export const postcodesNotFoundKey = ['postcodesNotFound'] as const;
const NONE_NOT_FOUND: string[] = [];
export const usePostcodesNotFound = () =>
  useQuery({ queryKey: postcodesNotFoundKey, queryFn: () => NONE_NOT_FOUND, staleTime: Infinity, gcTime: Infinity, meta: NO_PERSIST });

// A missing groups table (database update not applied yet) will not appear on a retry: say so at once.
export const useRouteGroups = (planId: string | null) =>
  useQuery({
    queryKey: routingKeys.groups(planId), queryFn: () => listRouteGroups(planId!), enabled: !!planId, meta: NO_PERSIST,
    retry: (count, error) => !isRoutingNotSetUp(error) && count < 3,
  });

// The plan's latest planning-assistant conversation (null when none yet). A missing table is reported at once, not retried.
export const useLatestConversation = (planId: string | null) =>
  useQuery({
    queryKey: routingKeys.conversation(planId), queryFn: () => getLatestConversation(planId!), enabled: !!planId, meta: NO_PERSIST,
    retry: (count, error) => !isRoutingNotSetUp(error) && count < 3,
  });
