/**
 * Content frame of the Analyze areas. The top bar is not part of it: it comes
 * from the root layout (`AppFrame`) and stays mounted across Home and all
 * Analyze areas, so only the content is swapped on navigation.
 */
export function AppShell({ children }: { children: React.ReactNode }) {
  return <main>{children}</main>;
}
