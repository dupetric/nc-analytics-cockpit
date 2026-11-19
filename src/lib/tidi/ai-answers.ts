import type { Range } from "../ranges";
import { tidiGet } from "./api";

/**
 * `$.totals` of GET /ai/answer-posts. The outcomes overlap (one answer can be both
 * prompted and edited), so they do not add up to `posts`.
 */
export type AiAnswerTotals = { posts: number; ready: number; prompted: number; edited: number };
export type AiAnswerStats = { totals: Record<Range, AiAnswerTotals>; fetchedAt: string };
export type RangeWindows = Record<Range, { from: Date; to: Date }>;

const TZ = "Europe/Berlin";

/** Minutes Europe/Berlin is ahead of UTC at instant `d` (60 or 120). */
function berlinOffsetMinutes(d: Date): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "shortOffset" })
    .formatToParts(d)
    .find((p) => p.type === "timeZoneName")?.value;
  const m = name?.match(/GMT([+-])(\d+)(?::(\d+))?/);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) : 0;
}

/** 00:00 Berlin time of the given calendar day, as an instant */
function berlinMidnight(y: number, month: number, day: number): Date {
  const utcMidnight = new Date(Date.UTC(y, month, day));
  return new Date(utcMidnight.getTime() - berlinOffsetMinutes(utcMidnight) * 60_000);
}

/** Time windows matching the cockpit filters; "day" = the previous workday, 0–24 h Berlin time. */
export function rangeWindows(now = new Date()): RangeWindows {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const d = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  do d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);

  const dayStart = berlinMidnight(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dayEnd = berlinMidnight(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  return {
    day: { from: dayStart, to: dayEnd },
    "7d": { from: ago(7), to: now },
    "30d": { from: ago(30), to: now },
  };
}

const ZERO: AiAnswerTotals = { posts: 0, ready: 0, prompted: 0, edited: 0 };

/**
 * AI answer totals of a team for each range: the sum of `$.totals` per member
 * (the endpoint has no team filter). limit=1 – only the totals are used, never the answers.
 */
export async function fetchTeamAiAnswers(userIds: string[], windows: RangeWindows): Promise<Record<Range, AiAnswerTotals>> {
  const jobs = (Object.keys(windows) as Range[]).flatMap((range) => userIds.map((userId) => ({ range, userId })));
  const result = Object.fromEntries((Object.keys(windows) as Range[]).map((r) => [r, { ...ZERO }])) as Record<Range, AiAnswerTotals>;

  // At most 6 requests at a time, to be gentle with TiDi
  for (let i = 0; i < jobs.length; i += 6) {
    const chunk = jobs.slice(i, i + 6);
    const totals = await Promise.all(
      chunk.map(({ range, userId }) =>
        tidiGet<{ totals: AiAnswerTotals }>("/ai/answer-posts", {
          from: windows[range].from.toISOString(),
          to: windows[range].to.toISOString(),
          userId,
          limit: 1,
        }).then((r) => r.totals),
      ),
    );
    chunk.forEach(({ range }, k) => {
      const sum = result[range];
      sum.posts += totals[k].posts;
      sum.ready += totals[k].ready;
      sum.prompted += totals[k].prompted;
      sum.edited += totals[k].edited;
    });
  }
  return result;
}
