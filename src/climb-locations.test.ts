import assert from "node:assert/strict";
import test from "node:test";
import { climbLocations, type GeotaggedClimbPhoto, roundCoordinate } from "./climb-locations.js";

const photo = (overrides: Partial<GeotaggedClimbPhoto>): GeotaggedClimbPhoto => ({
  climb_id: "climb-a",
  photo_id: "photo-1",
  is_primary: 0,
  gps_latitude: -0.4524,
  gps_longitude: -78.4738,
  gps_altitude: 3760,
  ...overrides,
});

test("picks the highest geotagged photo for each outing", () => {
  const locations = climbLocations([
    photo({ photo_id: "low", gps_latitude: -0.44, gps_altitude: 3000 }),
    photo({ photo_id: "high", gps_latitude: -0.4612, gps_longitude: -78.4701, gps_altitude: 3878 }),
    photo({ climb_id: "climb-b", photo_id: "guagua", gps_latitude: -0.1766, gps_longitude: -78.5998, gps_altitude: 4760 }),
  ]);
  assert.deepEqual(locations, [
    { climb_id: "climb-a", latitude: -0.46, longitude: -78.47, photo_id: "high" },
    { climb_id: "climb-b", latitude: -0.18, longitude: -78.6, photo_id: "guagua" },
  ]);
});

test("prefers the primary photo when altitude does not decide", () => {
  const locations = climbLocations([
    photo({ photo_id: "a", gps_altitude: null }),
    photo({ photo_id: "b", gps_altitude: null, is_primary: 1, gps_latitude: 1.234 }),
  ]);
  assert.equal(locations[0].photo_id, "b");
  assert.equal(locations[0].latitude, 1.23);
});

test("ignores photos without a usable position", () => {
  const locations = climbLocations([
    photo({ photo_id: "none", gps_latitude: null, gps_altitude: 9000 }),
    photo({ photo_id: "null-island", gps_latitude: 0, gps_longitude: 0, gps_altitude: 9000 }),
    photo({ photo_id: "out-of-range", gps_latitude: 123, gps_altitude: 9000 }),
    photo({ photo_id: "good", gps_altitude: 10 }),
  ]);
  assert.deepEqual(locations.map((location) => location.photo_id), ["good"]);
  assert.deepEqual(climbLocations([photo({ gps_longitude: null })]), []);
});

test("never publishes more than two decimals", () => {
  assert.equal(roundCoordinate(39.123456), 39.12);
  assert.equal(roundCoordinate(-105.996), -106);
  assert.equal(roundCoordinate(-0.004), 0);
  assert.ok(Object.is(roundCoordinate(-0.004), 0));
});
