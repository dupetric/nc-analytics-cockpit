/**
 * The fixed sections of the start page that a person may remove from (and put
 * back on) their own start page. Shared by the server (storage, API) and the
 * client (HomeSection, sidebar). Keys are stored per person: never rename one.
 */
export const HOME_SECTIONS = [
  { key: "lage", label: "Aktuelle Lage" },
  { key: "handlung", label: "Handlungsbedarf" },
  { key: "fluss", label: "Ticketfluss" },
  { key: "team", label: "Teamstatistik" },
] as const;

export type HomeSectionKey = (typeof HOME_SECTIONS)[number]["key"];

export const HOME_SECTION_KEYS = HOME_SECTIONS.map((s) => s.key) as [HomeSectionKey, ...HomeSectionKey[]];
