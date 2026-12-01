/** A geotagged photo linked to an outing, as read from photo_climb_links and photo_exif. */
export interface GeotaggedClimbPhoto {
  climb_id: string;
  photo_id: string;
  is_primary: number;
  gps_latitude: number | null;
  gps_longitude: number | null;
  gps_altitude: number | null;
}

export interface ClimbLocation {
  climb_id: string;
  latitude: number;
  longitude: number;
  photo_id: string;
}

/** Published map positions are approximate: never more precise than 2 decimals (about 1 km). */
export function roundCoordinate(value: number): number {
  return Math.round(value * 100) / 100 || 0;
}

function hasPosition(photo: GeotaggedClimbPhoto): photo is GeotaggedClimbPhoto & { gps_latitude: number; gps_longitude: number } {
  const { gps_latitude: lat, gps_longitude: lon } = photo;
  if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
  // 0,0 is what broken GPS writers record; nobody hikes in the Gulf of Guinea.
  return !(lat === 0 && lon === 0);
}

/**
 * One approximate position per outing. The highest geotagged photo stands in for the
 * summit; ties and photos without altitude fall back to the primary photo, then photo id.
 */
export function climbLocations(photos: GeotaggedClimbPhoto[]): ClimbLocation[] {
  const best = new Map<string, GeotaggedClimbPhoto & { gps_latitude: number; gps_longitude: number }>();
  for (const photo of photos) {
    if (!hasPosition(photo)) continue;
    const current = best.get(photo.climb_id);
    if (!current || ranksAbove(photo, current)) best.set(photo.climb_id, photo);
  }
  return [...best.values()]
    .map((photo) => ({
      climb_id: photo.climb_id,
      latitude: roundCoordinate(photo.gps_latitude),
      longitude: roundCoordinate(photo.gps_longitude),
      photo_id: photo.photo_id,
    }))
    .sort((a, b) => a.climb_id.localeCompare(b.climb_id));
}

function ranksAbove(a: GeotaggedClimbPhoto, b: GeotaggedClimbPhoto): boolean {
  const altA = a.gps_altitude ?? Number.NEGATIVE_INFINITY;
  const altB = b.gps_altitude ?? Number.NEGATIVE_INFINITY;
  if (altA !== altB) return altA > altB;
  if (a.is_primary !== b.is_primary) return a.is_primary > b.is_primary;
  return a.photo_id < b.photo_id;
}
