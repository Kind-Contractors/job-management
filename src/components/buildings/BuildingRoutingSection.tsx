import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import type { BuildingRow, JobRow, Technician } from '../../domain/types';
import type { BuildingRouting } from '../../domain/routing';
import { useAuth } from '../../auth/AuthProvider';
import { readinessText, routingReadiness, savedProfileStatus } from '../../lib/routingForm';
import { isRoutingNotSetUp, useBuildingRouting, useCapabilities, useJobRoutingProfiles, useRoutingSettings } from '../routePlanning/routingQueries';
import JobRoutingModal, { READY_CLASS, readinessTone } from './JobRoutingModal';

interface BuildingRoutingSectionProps {
  building: BuildingRow;
  /** The building's live jobs (the same rows the page lists). */
  jobs: JobRow[];
  technicians: Technician[];
  /** A job whose Routing details open straight away (?job=… on the link from Route Planning). */
  focusJobId: string | null;
  /** Opens Edit building - where the building's shared route planning facts are kept. */
  onEditBuilding: () => void;
}

const heading = 'font-heading text-[10.5px] font-semibold tracking-[0.13em] text-neutral-700 uppercase';

/**
 * Building Details › Site file › Routing & planning: what route planning knows about this building (read-only summary; the
 * building's shared facts are edited in Edit building) and each live job's routing details (edited in a dialog per job). Route
 * planning (Monthly plan › Route planning) and the optimiser read exactly these records - nothing is copied anywhere.
 */
export default function BuildingRoutingSection({ building, jobs, technicians, focusJobId, onEditBuilding }: BuildingRoutingSectionProps) {
  const { session } = useAuth();
  const actor = session?.user.email ?? 'manager';
  const profiles = useJobRoutingProfiles();
  const routing = useBuildingRouting();
  const capabilities = useCapabilities();
  const settings = useRoutingSettings();
  const queries = [profiles, routing, capabilities, settings];
  const failed = queries.find((q) => q.isError);
  const location = useLocation();
  const [openJobId, setOpenJobId] = useState<string | null>(() => (focusJobId && jobs.some((j) => j.id === focusJobId) ? focusJobId : null));
  const openJob = jobs.find((j) => j.id === openJobId) ?? null;

  // A true side effect: the browser does not scroll to "#routing" for a page drawn after load, so bring the section into view.
  useEffect(() => {
    if (location.hash !== '#routing') return;
    const t = setTimeout(() => document.getElementById('routing')?.scrollIntoView({ block: 'start' }), 50);
    return () => clearTimeout(t);
  }, [location.hash, building.id]);

  const savedRouting: BuildingRouting | null = routing.data?.get(building.id) ?? null;
  const b = savedRouting;

  return (
    <section id="routing" data-testid="building-routing-section" className="border border-neutral-300 bg-white">
      <div className="border-b border-neutral-300 px-4 py-2.5">
        <div className={heading}>Routing &amp; planning</div>
        <div className="mt-0.5 text-[11.5px] text-neutral-600">
          Kept here and used by route planning and the optimiser for every month. The building&apos;s shared facts are in Edit building; each job
          keeps its own time on site, crew, window, equipment and operative.
        </div>
      </div>
      {failed ? (
        <div className="px-4 py-3 text-[12.5px] text-missed-fg" data-testid="building-routing-error">
          {isRoutingNotSetUp(failed.error) ? 'Route planning is not set up in this database yet.' : `Couldn't load routing details: ${failed.error instanceof Error ? failed.error.message : 'unknown error'}`}
        </div>
      ) : queries.some((q) => q.isLoading) ? (
        <div className="px-4 py-3 text-[12.5px] text-neutral-500">Loading routing details…</div>
      ) : (
        <div className="flex flex-col gap-2 p-4 text-[12.5px]">
          {/* The building's shared facts, read-only: one source of truth, edited in Edit building. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border border-neutral-200 bg-neutral-50 px-3 py-2 text-[11.5px]" data-testid="building-routing-summary">
            <span>Location: {b?.lat == null ? <span className="text-missed-fg">missing</span> : b.geocodeSource === 'postcode' ? <span className="text-due-fg">approximate (postcode centre)</span> : 'set'}</span>
            <span>Site open: {b?.accessFrom && b?.accessTo ? `${b.accessFrom.slice(0, 5)}-${b.accessTo.slice(0, 5)}` : 'any time'}</span>
            <span>Height limit: {b?.vehicleHeightLimitM != null ? `${b.vehicleHeightLimitM} m` : 'none'}</span>
            <span>Routing notes: {b?.notes ? 'yes' : 'none'}</span>
            <button type="button" onClick={onEditBuilding} className="ml-auto cursor-pointer font-semibold text-teal-700 hover:underline" data-testid="routing-edit-building">
              Edit building
            </button>
          </div>
          <div className={heading} data-testid="job-routing-heading">Jobs at this building · {jobs.length}</div>
          {jobs.length === 0 && <div className="text-neutral-500">No live jobs at this building.</div>}
          {jobs.map((job) => {
            const saved = profiles.data?.get(job.id) ?? null;
            const r = routingReadiness(saved, savedRouting);
            return (
              <div key={job.id} className="flex flex-wrap items-center gap-2 border border-neutral-300 px-3 py-2" data-testid="job-routing-card" data-job-id={job.id}>
                <span className="font-semibold text-ink">{job.jobSummary || 'Job'}</span>
                <span className="text-[11.5px] text-neutral-600">{job.frequency}</span>
                <span className={`border px-1.5 py-0.5 text-[10.5px] font-semibold ${READY_CLASS[readinessTone(r)]}`} data-testid="job-routing-readiness">{readinessText(r) ?? 'Ready for route planning'}</span>
                <span className="text-[11px] text-neutral-500" data-testid="job-routing-status">{savedProfileStatus(saved)}</span>
                <button type="button" onClick={() => setOpenJobId(job.id)} className="ml-auto cursor-pointer border border-neutral-300 px-2.5 py-1 text-[12px] text-ink hover:bg-neutral-100" data-testid="open-job-routing">
                  Routing details
                </button>
              </div>
            );
          })}
        </div>
      )}
      {openJob && !failed && !queries.some((q) => q.isLoading) && (
        <JobRoutingModal
          key={openJob.id}
          job={openJob}
          saved={profiles.data?.get(openJob.id) ?? null}
          savedRouting={savedRouting}
          technicians={technicians}
          caps={capabilities.data ?? []}
          settings={settings.data ?? null}
          actor={actor}
          onClose={() => setOpenJobId(null)}
          onEditBuilding={() => {
            setOpenJobId(null);
            onEditBuilding();
          }}
        />
      )}
    </section>
  );
}
