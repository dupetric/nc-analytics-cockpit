/*
 * The corporate designs the interface can wear. Client-safe (no server imports):
 * the settings section and the server both read this list.
 *
 * A design is ONE attribute on <html> (`data-design`), set by the root layout.
 * Everything it changes – colors, fonts, the brand mark – hangs off that attribute
 * in globals.css, so no component has to know which design is active.
 */
export const DESIGNS = ["netcup", "anexia"] as const;
export type Design = (typeof DESIGNS)[number];

export function isDesign(value: unknown): value is Design {
  return typeof value === "string" && (DESIGNS as readonly string[]).includes(value);
}
