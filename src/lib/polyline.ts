/**
 * Decodes an encoded polyline (Google's format, the one OptimoRoute returns for a route's driving path) into [lat, lng]
 * points. OptimoRoute uses precision 5 (checked on DEV 2026-12-04: decoded paths start and end at the yard and pass within
 * 0.2 km of every stop). Returns [] for anything that does not decode cleanly, so a bad path never draws a wrong line.
 */
export function decodePolyline(encoded: string | null | undefined, precision = 5): [number, number][] {
  if (!encoded) return [];
  const factor = 10 ** precision;
  const points: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number | null => {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      if (index >= encoded.length) return null;
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) return null;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && shift < 35);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < encoded.length) {
    const dLat = next();
    const dLng = next();
    if (dLat === null || dLng === null) return [];
    lat += dLat;
    lng += dLng;
    const p: [number, number] = [lat / factor, lng / factor];
    if (Math.abs(p[0]) > 90 || Math.abs(p[1]) > 180) return [];
    points.push(p);
  }
  return points;
}
