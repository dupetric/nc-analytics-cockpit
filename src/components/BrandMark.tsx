import { CockpitMark } from "./CockpitMark";

/** Navigation and standalone screens share the tenant logo and design fallback. */
export function BrandMark({ logo }: { logo?: string }) {
  if (logo && logo !== "/logo.svg") {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className="brand-mark tenant-logo" src={logo} alt="" />;
  }
  return <>
    <svg className="brand-mark brand-mark-cube" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
    </svg>
    <CockpitMark className="brand-mark brand-mark-anexia" />
  </>;
}
