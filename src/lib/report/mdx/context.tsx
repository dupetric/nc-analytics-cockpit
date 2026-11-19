"use client";

import { createContext, useContext } from "react";
import type { Snapshot } from "@/lib/report/schema";
import type { Team } from "@/lib/teams";

export type ReportData = { team: Team; snapshot: Snapshot | null };

/** Provides the report's team + snapshot to every allowlisted widget. */
const ReportDataContext = createContext<ReportData | null>(null);

export function ReportDataProvider({ team, snapshot, children }: { team: Team; snapshot: Snapshot | null; children: React.ReactNode }) {
  return <ReportDataContext.Provider value={{ team, snapshot }}>{children}</ReportDataContext.Provider>;
}

/** The snapshot the author picked via the front-matter "team" field; null outside a provider. */
export function useReportData(): ReportData | null {
  return useContext(ReportDataContext);
}
