import { z } from "zod";
import { TEAMS } from "../teams";

export { RANGES, RANGE_LABEL, type Range } from "../ranges";

const status = z.enum(["ok", "warn", "bad", "neutral"]);

export const kpiSchema = z.object({
  label: z.string(),
  value: z.number(),
  /** Shown small after the value, e.g. "h" or "/ 63" */
  suffix: z.string().optional(),
  /** Small line below the value: `pre` **bold** `post`, e.g. { bold: "+41", post: "seit Montag" } */
  hint: z.object({ pre: z.string().optional(), bold: z.string().optional(), post: z.string().optional() }).optional(),
  status,
});

export const actionSchema = z.object({
  severity: z.enum(["bad", "warn", "good"]),
  title: z.string(),
  detail: z.string(),
  cta: z.string(),
  /** Follow-up question for the cockpit when the button is clicked */
  ask: z.string().optional(),
  /** Deep link into TiDi, if available */
  href: z.string().url().optional(),
});

export const queueSchema = z.object({
  name: z.string(),
  open: z.number().int().nonnegative(),
  under24h: z.number().int().nonnegative(),
  from24to48h: z.number().int().nonnegative(),
  over48h: z.number().int().nonnegative(),
});

export const flowSchema = z.object({
  /** Calendar week labels for history + forecast, e.g. ["KW 32", …] */
  weeks: z.array(z.string()).min(2),
  incoming: z.array(z.number()),
  closed: z.array(z.number()),
  /** Forecast for the weeks after the history; same order as the remaining `weeks` */
  forecast: z.array(z.object({ low: z.number(), mid: z.number(), high: z.number() })),
  capacityPerWeek: z.number(),
});

export const memberSchema = z.object({
  name: z.string(),
  /** Open assigned tickets over the last 5 workdays */
  openAssigned: z.array(z.number().int().nonnegative()).length(5),
  overloaded: z.boolean().default(false),
  worklogsPerDay: z.number(),
  reopenRate: z.number(),
  assessment: z.enum(["strong", "ok", "overloaded", "below_median", "check_quality", "talk"]),
});

export const snapshotSchema = z.object({
  team: z.enum(TEAMS),
  generatedAt: z.string(),
  dataAsOf: z.string(),
  source: z.enum(["mock", "tidi"]),
  queues: z.array(z.string()),
  kpis: z.object({ day: z.array(kpiSchema), "7d": z.array(kpiSchema), "30d": z.array(kpiSchema) }),
  actions: z.array(actionSchema),
  openByQueue: z.array(queueSchema),
  channels: z.string().optional(),
  flow: flowSchema,
  members: z.array(memberSchema),
  medianWorklogs: z.number(),
  suggestedQuestions: z.array(z.string()).max(4),
});

export type Kpi = z.infer<typeof kpiSchema>;
export type Action = z.infer<typeof actionSchema>;
export type QueueLoad = z.infer<typeof queueSchema>;
export type Flow = z.infer<typeof flowSchema>;
export type Member = z.infer<typeof memberSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
