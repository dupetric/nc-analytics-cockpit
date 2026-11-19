/**
 * Checks the TiDi REST API connection: `npm run tidi:check`
 *
 * Shows whom TIDI_TOKEN belongs to, which Teams it can see (with their ids, needed to
 * map the cockpit teams) and the dashboard counts. Only GET requests; never prints the token.
 */
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

async function main() {
  const { tidiGet, TidiApiError } = await import("../src/lib/tidi/api");
  type Me = import("../src/lib/tidi/api").TidiMe;
  type Team = import("../src/lib/tidi/api").TidiTeam;
  type Dashboard = import("../src/lib/tidi/api").TidiDashboard;

  try {
    const { user } = await tidiGet<Me>("/auth/me");
    console.log(`Token gehört: ${user.displayName} (${user.role})\n`);

    const { items: teams } = await tidiGet<{ items: Team[] }>("/teams");
    console.log(`Sichtbare Teams (${teams.length}):`);
    for (const t of teams) console.log(`  ${t.id}  ${t.name}  (${t.memberCount} Mitglieder)`);

    if (user.role === "User") {
      console.log("\nHinweis: Rolle 'User' darf keine Dashboard-Statistiken lesen. Dafür braucht es TeamLead oder Admin.");
      return;
    }
    const d = await tidiGet<Dashboard>("/dashboard");
    console.log(`\nDashboard: ${d.activeTickets} aktive, ${d.waitingTickets} wartende, ${d.unmappedTickets} ohne Zuordnung`);
    console.log(`           ${d.teams} Teams, ${d.users} User, ${d.queues} Queues`);
    if (d.availability) console.log(`           online ${d.availability.online}, Pause ${d.availability.paused}, offline ${d.availability.offline}`);
  } catch (err) {
    if (err instanceof TidiApiError && err.status === 401) {
      console.error("Token ungültig, abgelaufen oder widerrufen (401). Bitte TIDI_TOKEN in .env.local prüfen.");
    } else if (err instanceof TidiApiError && err.status === 403) {
      console.error(`Keine Berechtigung (403): ${err.message}`);
    } else {
      console.error(`Fehler: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(1);
  }
}

void main();
