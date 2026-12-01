import { AppShell } from "@/components/AppShell";

// The shell (top bar + content frame) is mounted once for all three Analyze
// areas, so the highlight bubble in the top bar keeps its identity and glides
// continuously across area navigation instead of being remounted per area.
export default function AnalyzeLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
