/**
 * The widgets of the start page: the fixed sections (Aktuelle Lage,
 * Handlungsbedarf, Offene Tickets nach Queue, Ticketfluss, Teamstatistik). They are building blocks like
 * reports: placed, moved, resized and removed on the same grid (HomeBoard,
 * TileGrid). A widget tile stores `report: "@<key>"` – the "@" can never start a
 * report slug, so widgets and reports never collide. Shared by the server
 * (storage, API) and the client. Keys are stored per person: never rename one.
 */
export const HOME_SECTIONS = [
  { key: "lage", label: "Aktuelle Lage", h: 4, minW: 4, minPxW: 320 },
  { key: "handlung", label: "Handlungsbedarf", h: 4, minW: 4, minPxW: 320 },
  { key: "queues", label: "Offene Tickets nach Queue und Alter", h: 4, minW: 4, minPxW: 320 },
  { key: "fluss", label: "Ticketfluss", h: 5, minW: 5, minPxW: 340 },
  { key: "team", label: "Teamstatistik", h: 7, minW: 6, minPxW: 420 },
] as const;

export type HomeSectionKey = (typeof HOME_SECTIONS)[number]["key"];

export const HOME_SECTION_KEYS = HOME_SECTIONS.map((s) => s.key) as [HomeSectionKey, ...HomeSectionKey[]];

/** The tile reference of a widget (`report` field of a grid tile). */
export function widgetRef(key: HomeSectionKey): string {
  return `@${key}`;
}

/** The widget a tile shows, or undefined when the tile shows a report. */
export function widgetOf(report: string): (typeof HOME_SECTIONS)[number] | undefined {
  return report.startsWith("@") ? HOME_SECTIONS.find((s) => `@${s.key}` === report) : undefined;
}
