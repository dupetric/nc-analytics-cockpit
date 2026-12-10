/**
 * Hollow ("outline") variant of the Analytics Cockpit cube mark ("Weiche
 * Innenkanten") for the Anexia design, used as the cube icon on `/reports`
 * and in `CubePicker`. Each of the three faces is inset by half a stroke
 * width inside a 24x24 viewBox so the contours match the filled mark's
 * silhouette while staying cleanly separated at all three seams.
 */
export function CockpitMarkOutline({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12,2.37 L18.7,6.25 L13.73,9.1 A3.45,3.45 0 0,1 10.27,9.1 L5.3,6.25 Z" />
      <path d="M3.65,9.1 L8.63,11.96 A3.45,3.45 0 0,1 10.35,14.95 L10.35,20.7 L3.65,16.82 Z" />
      <path d="M20.35,9.1 L20.35,16.82 L13.65,20.7 L13.65,14.95 A3.45,3.45 0 0,1 15.37,11.96 Z" />
    </svg>
  );
}
