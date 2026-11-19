/**
 * Shows what the TiDi MCP server offers: `npm run mcp:inspect`
 *
 * Connects with TIDI_MCP_URL + TIDI_TOKEN (or TIDI_MCP_COMMAND) from .env.local,
 * lists every tool with its parameters and whether the cockpit would let the LLM use it.
 * Writes the full tool list (with JSON schemas) to data/mcp-tools.json.
 * Only lists tools – it never calls one.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

type Schema = { properties?: Record<string, { type?: string; description?: string; enum?: unknown[] }>; required?: string[] };

async function main() {
  // Imported after loading the env, because getConfig() reads process.env
  const { getConfig } = await import("../src/lib/config");
  const { connectTidiMcp, isAllowed } = await import("../src/lib/tidi/mcp");
  type McpTool = import("../src/lib/tidi/mcp").McpTool;

  const cfg = getConfig();
  const target = cfg.TIDI_MCP_URL ?? (cfg.TIDI_MCP_COMMAND && `${cfg.TIDI_MCP_COMMAND} ${cfg.TIDI_MCP_ARGS.join(" ")}`);
  if (target) console.log(`Verbinde mit ${target} …`);
  const client = await connectTidiMcp();
  try {
    const server = client.getServerVersion();
    console.log(`Verbunden: ${server?.name ?? "?"} ${server?.version ?? ""}\n`);

    const { tools } = (await client.listTools()) as { tools: McpTool[] };
    for (const t of tools) {
      const allowed = isAllowed(t, cfg.TIDI_MCP_ALLOWED_TOOLS);
      const flags = [
        allowed ? "für LLM freigegeben" : "GESPERRT",
        t.annotations?.readOnlyHint ? "readOnly" : null,
        t.annotations?.destructiveHint ? "destructive" : null,
      ].filter(Boolean);
      console.log(`■ ${t.name}  [${flags.join(", ")}]`);
      if (t.description) console.log(`  ${t.description.split("\n")[0]}`);
      const schema = t.inputSchema as Schema;
      for (const [name, p] of Object.entries(schema.properties ?? {})) {
        const req = schema.required?.includes(name) ? "*" : " ";
        const type = p.enum ? p.enum.join(" | ") : (p.type ?? "?");
        console.log(`    ${req} ${name}: ${type}${p.description ? ` – ${p.description}` : ""}`);
      }
      console.log("");
    }

    await mkdir("data", { recursive: true });
    await writeFile("data/mcp-tools.json", JSON.stringify(tools, null, 2), "utf8");
    console.log(`${tools.length} Tools, vollständig gespeichert in data/mcp-tools.json (* = Pflichtparameter)`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`Fehler: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
