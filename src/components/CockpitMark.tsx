/**
 * The Analytics Cockpit cube mark ("Weiche Innenkanten") for the Anexia design.
 * Its three faces read the `--mark-top`, `--mark-left` and `--mark-right` CSS
 * tokens from globals.css (Anexia light and dark palettes). Shown instead of
 * the netcup wireframe cube when `[data-design="anexia"]` is active.
 */
export function CockpitMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 48 48" aria-hidden="true">
      <path d="M24,3 L40.4,12.5 L28.2,19.5 A8.4,8.4 0 0,1 19.8,19.5 L7.6,12.5 Z" fill="var(--mark-top)" />
      <path d="M5.8,15.6 L18,22.6 A8.4,8.4 0 0,1 22.2,29.9 L22.2,44 L5.8,34.5 Z" fill="var(--mark-left)" />
      <path d="M42.2,15.6 L42.2,34.5 L25.8,44 L25.8,29.9 A8.4,8.4 0 0,1 30,22.6 Z" fill="var(--mark-right)" />
    </svg>
  );
}
