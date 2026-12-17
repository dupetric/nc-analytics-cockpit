import type { MDXComponents } from "mdx/types";
import {
  Callout,
  Chart,
  Handlungsbedarf,
  KpiBand,
  MembersTable,
  OpenByQueueTable,
  Stat,
  StatGrid,
  Ticketfluss,
} from "./widgets";
import { QueryCube } from "./query-cube";
import { QuerySql } from "./query-sql";

/**
 * The complete set of components an MDX report may use. Everything else is either a
 * plain markdown element (styled by reports.css) or rendered as nothing (deny-list
 * below). Reports are committed and reviewed in VCS; on top of that the MDX compiler
 * strips JavaScript expressions (blockJS) and blocks imports/exports in RSC mode, and
 * no component ever renders model or user text as raw HTML. Widgets pull their numbers
 * from the current snapshot via ReportDataProvider – nothing is written by hand except
 * the explicit Stat/Chart props.
 */
export const mdReportComponents: MDXComponents = {
  // Widgets (client components, read the team snapshot from context)
  KpiBand,
  Handlungsbedarf,
  Ticketfluss,
  OpenByQueueTable,
  MembersTable,
  Stat,
  StatGrid,
  Callout,
  Chart,
  QueryCube,
  QuerySql,

  // Links jump out of the cockpit, never into it.
  a: (props) => <a {...props} target="_blank" rel="noreferrer noopener" />,

  // HTML that must never appear in a report: third-party embeds, scripts and forms.
  img: () => null,
  iframe: () => null,
  object: () => null,
  embed: () => null,
  script: () => null,
  style: () => null,
  link: () => null,
  meta: () => null,
  form: () => null,
  input: () => null,
  button: () => null,
  select: () => null,
  textarea: () => null,
  video: () => null,
  audio: () => null,
};
