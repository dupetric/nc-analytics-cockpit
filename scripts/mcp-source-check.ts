/**
 * Verification harness for Prompt-Driven MCP Data Sources:
 *   npm run mcp:source:check
 *
 * Tests:
 *   1. Read-only MCP tool classification (including destructiveHint override & allowlist)
 *   2. SSRF & transport URL validation (remote HTTP(S) only; blocks stdio/file/metadata/prod-localhost)
 *   3. Dynamic UTC date-template expansion (`{{today}}`, `{{today-30d}}`, `{{today-3m}}`, `{{today-1y}}`)
 *   4. Deterministic JSON extraction, nested flattening, columnMap projection & compact LLM capture summary
 *   5. Live end-to-end Streamable HTTP MCP server round-trip (tool discovery + recipe replay + date templates)
 */

import "./server-runtime";
import assert from "node:assert/strict";
import http from "node:http";
import { loadEnvConfig } from "@next/env";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  classifyMcpTool,
  expandDateTemplates,
  extractRowsFromMcpText,
  summarizeCaptureForLlm,
  validateMcpEndpointUrl,
} from "../src/lib/cube/mcp-extract";
import { isCubeFeedableSourceKind } from "../src/lib/source-types";

loadEnvConfig(process.cwd());
if (!process.env.SESSION_SECRET) {
  process.env.SESSION_SECRET = "test-session-secret-at-least-32-chars-long";
}
if (!process.env.APP_URL) {
  process.env.APP_URL = "http://localhost:3000";
}

function checkToolClassification(): void {
  assert.equal(classifyMcpTool({ name: "list_tickets" }).readOnly, true);
  assert.equal(classifyMcpTool({ name: "get_stats" }).readOnly, true);
  assert.equal(classifyMcpTool({ name: "custom_report", annotations: { readOnlyHint: true } }).readOnly, true);

  assert.equal(classifyMcpTool({ name: "delete_ticket" }).readOnly, false);
  assert.equal(classifyMcpTool({ name: "update_ticket" }).readOnly, false);
  assert.equal(classifyMcpTool({ name: "opaque_action" }).readOnly, false);

  // Explicit allowlist allows non-destructive custom tool, hides unlisted tools
  assert.equal(classifyMcpTool({ name: "opaque_action" }, ["opaque_action"]).readOnly, true);
  assert.equal(classifyMcpTool({ name: "list_tickets" }, ["opaque_action"]).readOnly, false);

  // Destructive tools are ALWAYS blocked, even when explicitly allowlisted
  const destructive = classifyMcpTool(
    { name: "delete_ticket", annotations: { destructiveHint: true, readOnlyHint: true } },
    ["delete_ticket"],
  );
  assert.equal(destructive.readOnly, false);
  assert.ok(destructive.blockedReason?.includes("destructiveHint"));
}

function checkUrlValidation(): void {
  assert.equal(validateMcpEndpointUrl("https://mcp.example.com/mcp").ok, true);
  assert.equal(validateMcpEndpointUrl("http://localhost:8080/mcp", { allowLocalhost: true }).ok, true);
  assert.equal(validateMcpEndpointUrl("http://localhost:8080/mcp", { allowLocalhost: false }).ok, false);
  assert.equal(validateMcpEndpointUrl("http://127.0.0.1:8080/mcp", { allowLocalhost: false }).ok, false);
  assert.equal(validateMcpEndpointUrl("http://[0:0:0:0:0:0:0:1]:8080/mcp", { allowLocalhost: false }).ok, false);
  assert.equal(validateMcpEndpointUrl("http://[0:0:0:0:0:0:0:0]:8080/mcp").ok, false);
  assert.equal(validateMcpEndpointUrl("http://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateMcpEndpointUrl("http://[::ffff:a9fe:a9fe]/latest/meta-data").ok, false);
  assert.equal(validateMcpEndpointUrl("http://[0:0:0:0:0:ffff:169.254.169.254]/latest/meta-data").ok, false);
  assert.equal(validateMcpEndpointUrl("http://[fd00:ec2::254]/latest/meta-data").ok, false);
  assert.equal(validateMcpEndpointUrl("http://metadata.google.internal/computeMetadata/v1").ok, false);
  assert.equal(validateMcpEndpointUrl("http://0.0.0.0:9000/mcp").ok, false);
  assert.equal(validateMcpEndpointUrl("https://user:pass@mcp.example.com/mcp").ok, false);
  assert.equal(validateMcpEndpointUrl("stdio://npx-server").ok, false);
  assert.equal(validateMcpEndpointUrl("file:///etc/passwd").ok, false);
  assert.equal(validateMcpEndpointUrl("").ok, false);
}

function checkDateTemplates(): void {
  const expanded = expandDateTemplates(
    {
      from: "{{today-30d}}",
      to: "{{today}}",
      nextWeek: "{{today+7d}}",
      quarterAgo: "{{today-3m}}",
      yearAgo: "{{today-1y}}",
      nested: [{ filter: "day >= {{today-7d}}" }],
      limit: 500,
    },
    "2026-12-17",
  );
  assert.equal(expanded.from, "2026-11-17");
  assert.equal(expanded.to, "2026-12-17");
  assert.equal(expanded.nextWeek, "2026-12-24");
  assert.equal(expanded.quarterAgo, "2026-09-17");
  assert.equal(expanded.yearAgo, "2025-12-17");
  assert.equal(expanded.nested[0]?.filter, "day >= 2026-12-10");
  assert.equal(expanded.limit, 500);
}

function checkExtractionAndSummary(): void {
  // 1. Nested data.tickets + fenced JSON + shallow flattening
  const raw = [
    "```json",
    JSON.stringify({
      data: {
        tickets: [
          { id: 101, team: "technical", meta: { queue: "Rootserver", prio: "Hoch" }, hours: 2.5 },
          { id: 102, team: "basic", meta: { queue: "Rechnungen", prio: "Mittel" }, hours: null },
        ],
      },
    }),
    "```",
  ].join("\n");

  const auto = extractRowsFromMcpText(raw);
  assert.equal(auto.ok, true);
  if (!auto.ok) return;
  assert.equal(auto.detectedPath, "data.tickets");
  assert.equal(auto.rows.length, 2);
  assert.equal(auto.rows[0]?.id, "101");
  assert.equal(auto.rows[0]?.meta_queue, "Rootserver");
  assert.equal(auto.rows[1]?.hours, "");

  // 2. Explicit dataPath + columnMap projection
  const mapped = extractRowsFromMcpText(raw, {
    dataPath: "data.tickets",
    columnMap: { ticket_id: "id", queue: "meta.queue", team: "team" },
  });
  assert.equal(mapped.ok, true);
  if (!mapped.ok) return;
  assert.deepEqual(mapped.rows[0], { ticket_id: "101", queue: "Rootserver", team: "technical" });

  // 3. Compact summary for large 1,000-row payload (only 3 sample rows sent to LLM!)
  const bigRows = Array.from({ length: 1_000 }, (_, i) => ({ id: i + 1, team: "technical", val: i * 10 }));
  const { summary, rowCount } = summarizeCaptureForLlm("cap_1", JSON.stringify({ rows: bigRows }));
  assert.equal(rowCount, 1_000);
  const parsedSummary = JSON.parse(summary) as { captureId: string; rowCount: number; sampleRows: unknown[] };
  assert.equal(parsedSummary.captureId, "cap_1");
  assert.equal(parsedSummary.rowCount, 1_000);
  assert.equal(parsedSummary.sampleRows.length, 3);
  assert.ok(summary.length < 1_500, "LLM summary must stay compact regardless of dataset size");

  assert.equal(isCubeFeedableSourceKind("mcp"), true);
  assert.equal(isCubeFeedableSourceKind("api"), true);
  assert.equal(isCubeFeedableSourceKind("jira"), true);
  assert.equal(isCubeFeedableSourceKind("excel"), true);
  assert.equal(isCubeFeedableSourceKind("csv"), true);
  assert.equal(isCubeFeedableSourceKind("tidi"), false);
}

async function checkLiveMcpRoundTrip(): Promise<void> {
  // Spin up a real in-process Streamable HTTP MCP server on an ephemeral port
  const server = http.createServer(async (req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    if (req.headers.authorization !== "Bearer test-secret-token") {
      res.statusCode = 401;
      res.end("Unauthorized");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    const mcp = new McpServer({ name: "mock-ticket-mcp", version: "1.0.0" });
    mcp.tool(
      "list_tickets",
      "List support tickets in a date range",
      { from: z.string(), to: z.string() },
      { readOnlyHint: true },
      async ({ from, to }) => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              tickets: [
                { id: 1, team: "technical", queue: "Rootserver", from, to },
                { id: 2, team: "basic", queue: "Rechnungen", from, to },
              ],
            }),
          },
        ],
      }),
    );
    mcp.tool(
      "delete_ticket",
      "Delete a ticket permanently",
      { id: z.number() },
      { destructiveHint: true },
      async () => ({ content: [{ type: "text", text: "deleted" }] }),
    );

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
    await mcp.close();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  try {
    const client = new Client({ name: "mcp-source-check", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: "Bearer test-secret-token" } },
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const classified = tools.map((t) => classifyMcpTool(t));
      assert.equal(classified.find((t) => t.name === "list_tickets")?.readOnly, true);
      assert.equal(classified.find((t) => t.name === "delete_ticket")?.readOnly, false);

      // Replay recipe step with dynamic date templates
      const expandedArgs = expandDateTemplates({ from: "{{today-30d}}", to: "{{today}}" }, "2026-12-17");
      const callRes = (await client.callTool({ name: "list_tickets", arguments: expandedArgs })) as {
        content?: { type: string; text?: string }[];
      };
      const rawText = (callRes.content ?? []).map((c) => c.text ?? "").join("\n");
      const extracted = extractRowsFromMcpText(rawText, { dataPath: "tickets" });
      assert.equal(extracted.ok, true);
      if (extracted.ok) {
        assert.equal(extracted.rows.length, 2);
        assert.equal(extracted.rows[0]?.from, "2026-11-17");
        assert.equal(extracted.rows[0]?.to, "2026-12-17");
        assert.equal(extracted.rows[0]?.queue, "Rootserver");
      }
    } finally {
      await client.close();
    }

    // Also verify mcp-fetch.ts safeFetch-backed transport + SSRF enforcement
    const { discoverMcpTools, fetchMcpSourceData } = await import("../src/lib/cube/mcp-fetch");
    const prodPolicy = { allowLocalhost: false, allowHosts: [] as string[], allowCidrs: [] as string[] };
    const allowLoopback = { allowLocalhost: false, allowHosts: [] as string[], allowCidrs: ["127.0.0.0/8"] };

    // 1. Strict prod policy blocks loopback MCP endpoint
    const blockedTools = await discoverMcpTools(
      { url, auth: { type: "bearer", apiKey: "test-secret-token" } },
      { policy: prodPolicy },
    );
    assert.equal(blockedTools.ok, false);

    // 2. OAuth2 tokenUrl pointing to metadata/private IP is blocked via safeFetch
    const blockedOauth = await discoverMcpTools(
      {
        url: "https://mcp.example.com/mcp",
        auth: {
          type: "oauth2",
          tokenUrl: "http://169.254.169.254/oauth/token",
          clientId: "cid",
          clientSecret: "csec",
        },
      },
      { policy: { allowLocalhost: true, allowCidrs: ["169.254.0.0/16"] } },
    );
    assert.equal(blockedOauth.ok, false);
    if (!blockedOauth.ok) {
      assert.ok(blockedOauth.error.includes("SSRF-Schutz"), `Expected SSRF error, got: ${blockedOauth.error}`);
    }

    const blockedPrivateOauth = await discoverMcpTools(
      {
        url: "https://mcp.example.com/mcp",
        auth: {
          type: "oauth2",
          tokenUrl: "http://10.0.0.5/oauth/token",
          clientId: "cid",
          clientSecret: "csec",
        },
      },
      { policy: prodPolicy },
    );
    assert.equal(blockedPrivateOauth.ok, false);
    if (!blockedPrivateOauth.ok) {
      assert.ok(blockedPrivateOauth.error.includes("SSRF-Schutz"));
    }

    // 3. With CIDR allowlist, discoverMcpTools & fetchMcpSourceData succeed over safeFetch-wrapped StreamableHTTPClientTransport
    const allowedTools = await discoverMcpTools(
      { url, auth: { type: "bearer", apiKey: "test-secret-token" } },
      { policy: allowLoopback },
    );
    assert.equal(allowedTools.ok, true, `discoverMcpTools failed: ${allowedTools.ok ? "" : allowedTools.error}`);
    if (allowedTools.ok) {
      assert.equal(allowedTools.tools.find((t) => t.name === "list_tickets")?.readOnly, true);
    }

    const fetchedMcp = await fetchMcpSourceData(
      {
        url,
        auth: { type: "bearer", apiKey: "test-secret-token" },
        mcp: {
          prompt: "Tickets laden",
          refreshMode: "recipe",
          recipe: {
            steps: [{ tool: "list_tickets", args: { from: "{{today-30d}}", to: "{{today}}" }, dataPath: "tickets" }],
            generatedAt: "2026-12-17T00:00:00.000Z",
            prompt: "Tickets laden",
          },
        },
      },
      { forceMode: "recipe", today: "2026-12-17", policy: allowLoopback },
    );
    assert.equal(fetchedMcp.ok, true, `fetchMcpSourceData failed: ${fetchedMcp.error}`);
    assert.equal(fetchedMcp.rows?.length, 2);
    assert.equal(fetchedMcp.rows?.[0]?.from, "2026-11-17");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  checkToolClassification();
  checkUrlValidation();
  checkDateTemplates();
  checkExtractionAndSummary();
  await checkLiveMcpRoundTrip();
  console.log("ALLE MCP-SOURCE-CHECKS OK (Read-Only-Filter + SSRF + Date-Templates + Capture/Extract + Live Streamable-HTTP MCP)");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
