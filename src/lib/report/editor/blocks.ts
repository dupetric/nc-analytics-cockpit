/**
 * Issue #3 – the editor's insert palette ("Baustein einfügen" / "Kennzahl wählen"),
 * eazyBI-inspired: one click inserts a ready-made MDX snippet that uses an
 * allowlisted widget. Every snippet only uses components from
 * `src/lib/report/mdx/allowlist.tsx`; numbers come from the report's team
 * snapshot via ReportDataProvider. Pure data – safe to import from client and
 * server components.
 */

export const BLOCK_GROUPS = ["Kennzahlen", "Tabellen", "Diagramme", "Cubes", "Inhalte"] as const;
export type BlockGroup = (typeof BLOCK_GROUPS)[number];

export type ReportBlock = {
  key: string;
  label: string;
  group: BlockGroup;
  /** One-sentence German description shown in the tooltip / menu. */
  blurb: string;
  /** The MDX text inserted at the cursor. */
  insert: string;
};

export const REPORT_BLOCKS: ReportBlock[] = [
  // ── Kennzahlen (KPI-Band: liest die Werte aus dem Team-Snapshot) ────────────
  {
    key: "kpi-band-day",
    label: "KPI-Band – heute",
    group: "Kennzahlen",
    blurb: "Die vier aktuellen Kennzahlen des Teams (Offene, Wartende, …).",
    insert: "<KpiBand horizon=\"day\" />\n",
  },
  {
    key: "kpi-band-7d",
    label: "KPI-Band – 7 Tage",
    group: "Kennzahlen",
    blurb: "Kennzahlen über die letzten 7 Tage.",
    insert: "<KpiBand horizon=\"7d\" />\n",
  },
  {
    key: "kpi-band-30d",
    label: "KPI-Band – 30 Tage",
    group: "Kennzahlen",
    blurb: "Kennzahlen über die letzten 30 Tage.",
    insert: "<KpiBand horizon=\"30d\" />\n",
  },
  {
    key: "stat-grid",
    label: "Statistik-Karten",
    group: "Kennzahlen",
    blurb: "Beliebige Werte als KPI-Karten (Werte selbst eintragen).",
    insert: [
      "<StatGrid>",
      '  <Stat label="Beispiel" value="42" suffix="Stück" status="ok" />',
      '  <Stat label="Zweitens" value="17" suffix="%" status="warn" />',
      "</StatGrid>\n",
    ].join("\n"),
  },

  // ── Tabellen ────────────────────────────────────────────────────────────────
  {
    key: "open-by-queue",
    label: "Offene Tickets nach Queue",
    group: "Tabellen",
    blurb: "Bestand und Alter je Queue aus dem Team-Snapshot.",
    insert: "<OpenByQueueTable />\n",
  },
  {
    key: "members-table",
    label: "Teamstatistik",
    group: "Tabellen",
    blurb: "Mitglieder-Tabelle (nur für Leads/Head: enthält Personendaten).",
    insert: "<MembersTable />\n",
  },

  // ── Diagramme ───────────────────────────────────────────────────────────────
  {
    key: "chart-bar",
    label: "Balkendiagramm",
    group: "Diagramme",
    blurb: "ECharts-Balken aus eigenen Zahlen und Kategorien.",
    insert: [
      '<Chart type="bar" name="Eingang" categories="KW 45, KW 46, KW 47" values="12, 15, 9" />',
      "\n",
    ].join(""),
  },
  {
    key: "chart-line",
    label: "Liniendiagramm",
    group: "Diagramme",
    blurb: "ECharts-Linie aus eigenen Zahlen und Kategorien.",
    insert: [
      '<Chart type="line" name="Geschlossen" categories="KW 45, KW 46, KW 47" values="10, 12, 14" />',
      "\n",
    ].join(""),
  },
  {
    key: "ticketfluss",
    label: "Ticketfluss",
    group: "Diagramme",
    blurb: "Eingang, geschlossen und Prognose aus dem Team-Snapshot.",
    insert: "<Ticketfluss />\n",
  },

  // ── Cubes (MDX-Subset-Queries über das Cube-Modell) ─────────────────────
  {
    key: "cube-tickets",
    label: "Cube: offene Tickets nach Alter",
    group: "Cubes",
    blurb: "EazyBI-artige MDX-Query über den Cube [tickets] – Queue-bezogen filterbar.",
    insert:
      '<QueryCube cube="tickets" query="SELECT NON EMPTY {Measures.offene} ON COLUMNS, NON EMPTY {[Alter].Members} ON ROWS FROM [tickets]" />\n',
  },
  {
    key: "cube-eingang",
    label: "Cube: Eingang & Prognose (Wochen)",
    group: "Cubes",
    blurb: "MDX-Query über den Cube [eingang] – Eingang, geschlossen, Prognose und berechnete Kennzahlen je Kalenderwoche.",
    insert:
      '<QueryCube cube="eingang" chart="line" query="SELECT {Measures.eingang, Measures.geschlossen, Measures.saldo, Measures.schliessquote} ON COLUMNS, {[Zeit].Members} ON ROWS FROM [eingang]" />\n',
  },
  {
    key: "cube-mitarbeiter",
    label: "Cube: Mitarbeiter (Worklogs & Reopen)",
    group: "Cubes",
    blurb: "MDX-Query über den Cube [mitarbeiter] – Worklogs/Tag und Reopen-Rate je Mitglied.",
    insert:
      '<QueryCube cube="mitarbeiter" query="SELECT {Measures.worklogs, Measures.reopen} ON COLUMNS, {[Mitglied].Members} ON ROWS FROM [mitarbeiter]" />\n',
  },

  // ── Inhalte ─────────────────────────────────────────────────────────────────
  {
    key: "handlungsbedarf",
    label: "Handlungsbedarf",
    group: "Inhalte",
    blurb: "Die aktuellen Befunde des Teams aus den Regeln.",
    insert: "<Handlungsbedarf />\n",
  },
  {
    key: "callout-info",
    label: "Hinweis (Callout)",
    group: "Inhalte",
    blurb: "Markierte Box für Hinweise; Typ info/good/warn/bad.",
    insert: ['<Callout type="info" title="Hinweis">Dein Text hier.</Callout>', "\n"].join(""),
  },
  {
    key: "section",
    label: "Abschnitt (Überschrift)",
    group: "Inhalte",
    blurb: "Eine Absatz-Überschrift als Markdown-H2.",
    insert: "\n## Neue Überschrift\n",
  },
  {
    key: "text",
    label: "Textabsatz",
    group: "Inhalte",
    blurb: "Einfacher Markdown-Absatz.",
    insert: "\nHier erzählst du kurz, worum es geht.\n",
  },
];

export const BLOCK_BY_KEY: ReadonlyMap<string, ReportBlock> = new Map(REPORT_BLOCKS.map((b) => [b.key, b]));

/** A helpful first body for a brand-new report so the preview is not empty. */
export function starterMdx(): string {
  return [
    '<KpiBand horizon="day" />',
    "",
    '<Callout type="info">Du kannst oben per „Baustein einfügen“ weitere Blöcke an deiner Cursor-Position ergänzen und mit „Veröffentlichen“ für dein Team freigeben.</Callout>',
    "",
  ].join("\n");
}
