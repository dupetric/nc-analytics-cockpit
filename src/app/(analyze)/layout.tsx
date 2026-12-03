import { AppShell } from "@/components/AppShell";

// Content frame of the three Analyze areas; the top bar itself comes from the
// root layout (AppFrame) and is shared with the start page.
export default function AnalyzeLayout({ children }: { children: React.ReactNode }) {
  return <AppShell>{children}</AppShell>;
}
