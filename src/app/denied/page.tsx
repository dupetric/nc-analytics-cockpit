import { loadBrand } from "@/lib/brand";

export default async function Denied({ searchParams }: { searchParams: Promise<{ reason?: string }> }) {
  const { reason } = await searchParams;
  const brand = await loadBrand();
  const text =
    reason === "logout"
      ? { h: "Abgemeldet", p: `Du hast dich von ${brand.name} abgemeldet.` }
      : reason === "login"
        ? { h: "Anmeldung fehlgeschlagen", p: "Die Anmeldung über das Firmenkonto hat nicht geklappt. Bitte versuche es erneut." }
        : {
            h: "Kein Zugriff",
            p: `${brand.name} ist nur für ausgewählte Teamleads im Kundensupport freigegeben. Wenn du Zugriff brauchst, wende dich an die Supportleitung.`,
          };

  return (
    <div className="center">
      <div className="card">
        <h3>{text.h}</h3>
        <p>{text.p}</p>
        {reason && (
          <a className="btn" href="/api/auth/login">
            Erneut anmelden
          </a>
        )}
      </div>
    </div>
  );
}
