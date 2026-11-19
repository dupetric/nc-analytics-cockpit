/**
 * Local report generation: `npm run reports [-- basic|technical]`
 * Reads .env.local / .env like Next.js does.
 */
import { loadEnvConfig } from "@next/env";
import { generateSnapshot } from "../src/lib/report/generate";
import { saveSnapshot } from "../src/lib/report/store";
import { isTeam, TEAMS } from "../src/lib/teams";

loadEnvConfig(process.cwd());

async function main() {
  const arg = process.argv[2];
  const teams = isTeam(arg) ? [arg] : [...TEAMS];
  for (const team of teams) {
    const started = Date.now();
    const file = await saveSnapshot(await generateSnapshot(team));
    console.log(`${team}: ${file} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
