// Strict allow-list validation of the one request the relay forwards: { model: ShipmentModel, options? }. Only the fields the JMS
// Edge Function builds are accepted (anything else - other Google fields, a project, a parent, a matrix - is refused), with hard
// limits on counts, numbers and lengths. The relay then builds the Google request itself.
import type { RelayConfig } from './config.ts';

export class ValidationError extends Error {}

type Obj = Record<string, unknown>;
const LABEL = /^[A-Za-z0-9_.:-]{1,64}$/;
const DURATION = /^\d{1,6}(\.\d{1,9})?s$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function only(v: unknown, where: string, allowed: string[], required: string[] = []): Obj {
  if (!isObj(v)) throw new ValidationError(`${where} must be an object.`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new ValidationError(`${where}.${k} is not allowed.`);
  for (const k of required) if (v[k] === undefined) throw new ValidationError(`${where}.${k} is required.`);
  return v;
}
function arr(v: unknown, where: string, min: number, max: number): unknown[] {
  if (!Array.isArray(v) || v.length < min || v.length > max) throw new ValidationError(`${where} must be a list of ${min} to ${max} items.`);
  return v;
}
function num(v: unknown, where: string, min: number, max: number): void {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new ValidationError(`${where} must be a number from ${min} to ${max}.`);
}
function label(v: unknown, where: string): void {
  if (typeof v !== 'string' || !LABEL.test(v)) throw new ValidationError(`${where} is not a valid label.`);
}
function duration(v: unknown, where: string, maxSeconds: number): void {
  if (typeof v !== 'string' || !DURATION.test(v) || Number.parseFloat(v) > maxSeconds) throw new ValidationError(`${where} must be a duration like "1800s".`);
}
function time(v: unknown, where: string): number {
  if (typeof v !== 'string' || !RFC3339.test(v) || Number.isNaN(Date.parse(v))) throw new ValidationError(`${where} must be an RFC 3339 time.`);
  return Date.parse(v);
}
function latLng(v: unknown, where: string): void {
  const o = only(v, where, ['latitude', 'longitude'], ['latitude', 'longitude']);
  num(o.latitude, `${where}.latitude`, -90, 90);
  num(o.longitude, `${where}.longitude`, -180, 180);
}
function windows(v: unknown, where: string, max: number): void {
  arr(v, where, 0, max).forEach((w, i) => {
    const o = only(w, `${where}[${i}]`, ['startTime', 'endTime']);
    const s = o.startTime === undefined ? null : time(o.startTime, `${where}[${i}].startTime`);
    const e = o.endTime === undefined ? null : time(o.endTime, `${where}[${i}].endTime`);
    if (s != null && e != null && e < s) throw new ValidationError(`${where}[${i}] ends before it starts.`);
  });
}

export interface OptimizeBody {
  model: Obj;
  options: { considerRoadTraffic: boolean };
}

export function validateOptimizeBody(body: unknown, cfg: RelayConfig): OptimizeBody {
  const b = only(body, 'body', ['model', 'options'], ['model']);
  const opts = b.options === undefined ? {} : only(b.options, 'options', ['considerRoadTraffic']);
  if (opts.considerRoadTraffic !== undefined && typeof opts.considerRoadTraffic !== 'boolean') throw new ValidationError('options.considerRoadTraffic must be true or false.');
  const model = only(b.model, 'model', ['shipments', 'vehicles', 'globalStartTime', 'globalEndTime'], ['shipments', 'vehicles', 'globalStartTime', 'globalEndTime']);
  const gs = time(model.globalStartTime, 'model.globalStartTime');
  const ge = time(model.globalEndTime, 'model.globalEndTime');
  if (ge <= gs || ge - gs > cfg.maxHorizonDays * 86_400_000) throw new ValidationError(`The planning period must be under ${cfg.maxHorizonDays} days.`);

  const vehicles = arr(model.vehicles, 'model.vehicles', 1, cfg.maxVehicles);
  vehicles.forEach((v, i) => {
    const w = `model.vehicles[${i}]`;
    const o = only(v, w, ['label', 'startLocation', 'endLocation', 'startTimeWindows', 'endTimeWindows', 'costPerHour', 'costPerTraveledHour', 'costPerKilometer', 'fixedCost', 'extraVisitDurationForVisitType'], ['label', 'startLocation', 'endLocation']);
    label(o.label, `${w}.label`);
    latLng(o.startLocation, `${w}.startLocation`);
    latLng(o.endLocation, `${w}.endLocation`);
    if (o.startTimeWindows !== undefined) windows(o.startTimeWindows, `${w}.startTimeWindows`, 2);
    if (o.endTimeWindows !== undefined) windows(o.endTimeWindows, `${w}.endTimeWindows`, 2);
    for (const k of ['costPerHour', 'costPerTraveledHour', 'costPerKilometer', 'fixedCost']) if (o[k] !== undefined) num(o[k], `${w}.${k}`, 0, 1_000_000);
    if (o.extraVisitDurationForVisitType !== undefined) {
      if (!isObj(o.extraVisitDurationForVisitType)) throw new ValidationError(`${w}.extraVisitDurationForVisitType must be an object.`);
      const entries = Object.entries(o.extraVisitDurationForVisitType);
      if (entries.length > cfg.maxShipments) throw new ValidationError(`${w}.extraVisitDurationForVisitType has too many entries.`);
      for (const [k, d] of entries) {
        label(k, `${w}.extraVisitDurationForVisitType key`);
        duration(d, `${w}.extraVisitDurationForVisitType.${k}`, 86_400);
      }
    }
  });

  const shipments = arr(model.shipments, 'model.shipments', 1, cfg.maxShipments);
  shipments.forEach((s, i) => {
    const w = `model.shipments[${i}]`;
    const o = only(s, w, ['label', 'deliveries', 'allowedVehicleIndices', 'penaltyCost'], ['label', 'deliveries', 'allowedVehicleIndices']);
    label(o.label, `${w}.label`);
    const allowed = arr(o.allowedVehicleIndices, `${w}.allowedVehicleIndices`, 1, vehicles.length);
    if (!allowed.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) < vehicles.length) || new Set(allowed).size !== allowed.length) {
      throw new ValidationError(`${w}.allowedVehicleIndices must list distinct vehicles of this request.`);
    }
    if (o.penaltyCost !== undefined) num(o.penaltyCost, `${w}.penaltyCost`, 0, 1_000_000_000);
    const deliveries = arr(o.deliveries, `${w}.deliveries`, 1, 1);
    const d = only(deliveries[0], `${w}.deliveries[0]`, ['label', 'arrivalLocation', 'duration', 'timeWindows', 'visitTypes'], ['arrivalLocation', 'duration']);
    if (d.label !== undefined) label(d.label, `${w}.deliveries[0].label`);
    latLng(d.arrivalLocation, `${w}.deliveries[0].arrivalLocation`);
    duration(d.duration, `${w}.deliveries[0].duration`, 86_400);
    if (d.timeWindows !== undefined) windows(d.timeWindows, `${w}.deliveries[0].timeWindows`, 31);
    if (d.visitTypes !== undefined) arr(d.visitTypes, `${w}.deliveries[0].visitTypes`, 0, 4).forEach((t, j) => label(t, `${w}.deliveries[0].visitTypes[${j}]`));
  });

  return { model, options: { considerRoadTraffic: opts.considerRoadTraffic === true } };
}
