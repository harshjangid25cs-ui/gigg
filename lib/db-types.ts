/**
 * Typed representation for PostGIS `geography(Point, 4326)` columns in Kysely.
 * Never use `any`; construct or cast via explicit PostGIS SQL helpers.
 */
export type GeographyPoint = string & {
  readonly __postgisGeography: "Point4326";
};
