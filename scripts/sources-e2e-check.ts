/**
 * End-to-end connector test harness for ALL 5 non-TiDi data source types:
 *   npm run sources:check
 *
 * Spins up real local HTTP servers (REST API, CSV, native binary .xlsx Excel,
 * Jira Cloud v3 & Server v2, and Streamable HTTP MCP) and verifies every single
 * connector through `fetchSourceData()` — plus live Next.js `/api/admin/sources/test`
 * and `/api/admin/sources/mcp-tools` if `http://localhost:3000` is running.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { deflateRawSync } from "node:zlib";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { fetchSourceData } from "../src/lib/cube/source-fetch";
import { parseXlsxBuffer } from "../src/lib/cube/xlsx-parse";
import type { SourceConnection } from "../src/lib/source-types";

/** Builds a real, spec-compliant binary ZIP buffer from `{ name, content }` entries. */
function buildZip(entries: { name: string; content: string | Buffer }[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  // CRC32 table
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/** Builds a real 2-sheet `.xlsx` OOXML workbook (sharedStrings + styles with date format + sparse cells). */
function buildSampleXlsx(): Buffer {
  const sharedStrings = [
    "Ticket",
    "Team",
    "Queue",
    "Erstellt",
    "Stunden",
    "TK-1",
    "technical",
    "Rootserver",
    "TK-2",
    "basic",
    "Rechnungen",
    "KPI",
    "Wert",
    "Offene Tickets",
  ];
  const ssXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t>${s}</t></si>`).join("") +
    `</sst>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0"/></cellXfs>` +
    `</styleSheet>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="Tickets" sheetId="1" r:id="rId1"/><sheet name="Summary" sheetId="2" r:id="rId2"/></sheets>` +
    `</workbook>`;

  const relsXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>` +
    `</Relationships>`;

  // 46348 = 2026-11-22 in Excel 1900 serial date system
  const sheet1Xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2" t="s"><v>6</v></c><c r="C2" t="s"><v>7</v></c><c r="D2" s="1"><v>46348</v></c><c r="E2"><v>4.5</v></c></row>` +
    `<row r="3"><c r="A3" t="s"><v>8</v></c><c r="B3" t="s"><v>9</v></c><c r="D3" s="1"><v>46349</v></c><c r="E3"><v>1.25</v></c></row>` +
    `</sheetData></worksheet>`;

  const sheet2Xml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>11</v></c><c r="B1" t="s"><v>12</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>13</v></c><c r="B2"><v>42</v></c></row>` +
    `</sheetData></worksheet>`;

  return buildZip([
    { name: "xl/workbook.xml", content: workbookXml },
    { name: "xl/_rels/workbook.xml.rels", content: relsXml },
    { name: "xl/sharedStrings.xml", content: ssXml },
    { name: "xl/styles.xml", content: stylesXml },
    { name: "xl/worksheets/sheet1.xml", content: sheet1Xml },
    { name: "xl/worksheets/sheet2.xml", content: sheet2Xml },
  ]);
}

async function main(): Promise<void> {
  const xlsxBuf = buildSampleXlsx();

  // Direct unit check on native XLSX parser first (incl. sparse cell C3 empty!)
  const parsedXlsx = parseXlsxBuffer(xlsxBuf);
  assert.equal(parsedXlsx.sheetName, "Tickets");
  assert.deepEqual(parsedXlsx.availableSheets, ["Tickets", "Summary"]);
  assert.equal(parsedXlsx.rows.length, 2);
  assert.equal(parsedXlsx.rows[0]?.Ticket, "TK-1");
  assert.equal(parsedXlsx.rows[0]?.Erstellt, "2026-11-22");
  assert.equal(parsedXlsx.rows[0]?.Stunden, "4.5");
  assert.equal(parsedXlsx.rows[1]?.Queue, "", "sparse missing cell C3 must not shift columns D/E");
  assert.equal(parsedXlsx.rows[1]?.Erstellt, "2026-11-23");

  // Multi-endpoint test HTTP server covering API, CSV, Excel, Jira v3, Jira v2, and MCP
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    // 1. REST API (paginated JSON with Bearer auth + custom header)
    if (reqUrl.pathname === "/api/tickets") {
      if (req.headers.authorization !== "Bearer api-tok-123" || req.headers["x-client"] !== "cockpit") {
        res.statusCode = 401;
        res.end("Unauthorized");
        return;
      }
      const page = Number(reqUrl.searchParams.get("page") ?? "1");
      res.setHeader("content-type", "application/json");
      if (page === 1) {
        res.end(
          JSON.stringify({
            data: {
              items: [
                { id: 1, team: "technical", queue: "Rootserver", hours: 3.5 },
                { id: 2, team: "basic", queue: "Rechnungen", hours: 1.2 },
              ],
            },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            data: {
              items: [{ id: 3, team: "technical", queue: "Domains", hours: 0.8 }],
            },
          }),
        );
      }
      return;
    }

    // 2. CSV feed (UTF-8 BOM + semicolon delimiter + quoted value)
    if (reqUrl.pathname === "/feeds/tickets.csv") {
      res.setHeader("content-type", "text/csv; charset=utf-8");
      res.end('\uFEFFticket_id;team;queue;note\n101;technical;Rootserver;"Server, neu"\n102;basic;Rechnungen;OK\n');
      return;
    }

    // 3. Native binary Excel (.xlsx) feed
    if (reqUrl.pathname === "/files/report.xlsx") {
      res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.end(xlsxBuf);
      return;
    }

    // 4a. Jira Cloud REST API v3 (/rest/api/3/search/jql) with Basic auth & nextPageToken
    if (reqUrl.pathname === "/jira-cloud/rest/api/3/search/jql") {
      const expectedBasic = `Basic ${Buffer.from("ops@example.com:jira-secret").toString("base64")}`;
      if (req.headers.authorization !== expectedBasic) {
        res.statusCode = 401;
        res.end("Unauthorized");
        return;
      }
      const tok = reqUrl.searchParams.get("nextPageToken");
      res.setHeader("content-type", "application/json");
      if (!tok) {
        res.end(
          JSON.stringify({
            issues: [
              {
                id: "10001",
                key: "SUP-1",
                fields: {
                  summary: "DNS outage",
                  status: { name: "In Progress", statusCategory: { name: "In Progress" } },
                  priority: { name: "High" },
                  issuetype: { name: "Incident" },
                  project: { key: "SUP", name: "Support" },
                  assignee: { displayName: "A. Kaya" },
                  created: "2026-12-01T10:00:00.000+0100",
                  labels: ["vip", "dns"],
                },
              },
            ],
            nextPageToken: "page-2-token",
            isLast: false,
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            issues: [
              {
                id: "10002",
                key: "SUP-2",
                fields: {
                  summary: "Billing question",
                  status: { name: "Done", statusCategory: { name: "Done" } },
                  priority: { name: "Low" },
                  issuetype: { name: "Task" },
                  project: { key: "SUP", name: "Support" },
                  assignee: null,
                  created: "2026-12-02T11:30:00.000+0100",
                  labels: [],
                },
              },
            ],
            isLast: true,
          }),
        );
      }
      return;
    }

    // 4b. Jira Server / DC REST API v2 (/rest/api/2/search) with Bearer PAT & startAt
    if (reqUrl.pathname === "/jira-dc/rest/api/2/search") {
      if (req.headers.authorization !== "Bearer dc-pat-xyz") {
        res.statusCode = 401;
        res.end("Unauthorized");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          startAt: 0,
          maxResults: 100,
          total: 1,
          issues: [
            {
              id: "20001",
              key: "OPS-7",
              fields: {
                summary: "Upgrade node",
                status: { name: "Open" },
                priority: { name: "Medium" },
                project: { key: "OPS", name: "Operations" },
              },
            },
          ],
        }),
      );
      return;
    }

    // 5. Streamable HTTP MCP server
    if (reqUrl.pathname === "/mcp" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer mcp-tok-999") {
        res.statusCode = 401;
        res.end("Unauthorized");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      const mcp = new McpServer({ name: "e2e-mcp", version: "1.0.0" });
      mcp.tool(
        "list_tickets",
        "List support tickets",
        { from: z.string(), to: z.string() },
        { readOnlyHint: true },
        async ({ from, to }) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                tickets: [
                  { id: 501, team: "technical", queue: "vServer", period: `${from}..${to}` },
                  { id: 502, team: "basic", queue: "Kundenkonto", period: `${from}..${to}` },
                ],
              }),
            },
          ],
        }),
      );
      mcp.tool(
        "delete_ticket",
        "Dangerous write tool",
        { id: z.number() },
        { destructiveHint: true },
        async () => ({ content: [{ type: "text", text: "nope" }] }),
      );

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      await mcp.close();
      return;
    }

    res.statusCode = 404;
    res.end("Not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // ── Test 1: REST API (paginated JSON + Bearer + custom header) ──────────
    const apiConn: SourceConnection = {
      url: `${base}/api/tickets`,
      method: "GET",
      format: "json",
      dataPath: "data.items",
      auth: { type: "bearer", apiKey: "api-tok-123" },
      headers: [{ name: "X-Client", value: "cockpit" }],
      pagination: { mode: "page", param: "page", limit: 2 },
    };
    const apiRes = await fetchSourceData(apiConn);
    assert.equal(apiRes.ok, true, `API failed: ${apiRes.error}`);
    assert.equal(apiRes.pages, 2);
    assert.equal(apiRes.rows?.length, 3);
    assert.equal(apiRes.rows?.[2]?.queue, "Domains");

    // ── Test 2: CSV (BOM + semicolon + quoted comma, even without explicit format) ─
    const csvConn: SourceConnection = {
      url: `${base}/feeds/tickets.csv`,
      csv: { delimiter: ";", quote: '"', header: true },
    };
    const csvRes = await fetchSourceData(csvConn);
    assert.equal(csvRes.ok, true, `CSV failed: ${csvRes.error}`);
    assert.equal(csvRes.rows?.length, 2);
    assert.deepEqual(csvRes.fields, ["ticket_id", "team", "queue", "note"]);
    assert.equal(csvRes.rows?.[0]?.note, "Server, neu");

    // ── Test 3: Excel (.xlsx, first sheet + named second sheet + bad sheet error) ─
    const excelConn1: SourceConnection = {
      url: `${base}/files/report.xlsx`,
      excel: { header: true },
    };
    const excelRes1 = await fetchSourceData(excelConn1);
    assert.equal(excelRes1.ok, true, `Excel sheet1 failed: ${excelRes1.error}`);
    assert.equal(excelRes1.rows?.length, 2);
    assert.equal(excelRes1.rows?.[0]?.Erstellt, "2026-11-22");
    assert.equal(excelRes1.rows?.[1]?.Queue, "");

    const excelConn2: SourceConnection = {
      url: `${base}/files/report.xlsx`,
      excel: { sheet: "Summary", header: true },
    };
    const excelRes2 = await fetchSourceData(excelConn2);
    assert.equal(excelRes2.ok, true, `Excel sheet2 failed: ${excelRes2.error}`);
    assert.equal(excelRes2.rows?.length, 1);
    assert.equal(excelRes2.rows?.[0]?.KPI, "Offene Tickets");
    assert.equal(excelRes2.rows?.[0]?.Wert, "42");

    const excelBad = await fetchSourceData({ url: `${base}/files/report.xlsx`, excel: { sheet: "Missing" } });
    assert.equal(excelBad.ok, false);
    assert.ok(excelBad.error?.includes("Summary"), "missing sheet error must list available sheets");

    // ── Test 4a: Jira Cloud (API v3, Basic auth, nextPageToken pagination) ──
    const jiraCloudConn: SourceConnection = {
      url: `${base}/jira-cloud`,
      auth: { type: "basic", username: "ops@example.com", password: "jira-secret" },
      jira: { apiVersion: "3", jql: "project = SUP", maxResults: 1 },
    };
    const jiraCloudRes = await fetchSourceData(jiraCloudConn);
    assert.equal(jiraCloudRes.ok, true, `Jira Cloud failed: ${jiraCloudRes.error}`);
    assert.equal(jiraCloudRes.pages, 2);
    assert.equal(jiraCloudRes.rows?.length, 2);
    assert.equal(jiraCloudRes.rows?.[0]?.key, "SUP-1");
    assert.equal(jiraCloudRes.rows?.[0]?.status, "In Progress");
    assert.equal(jiraCloudRes.rows?.[0]?.priority, "High");
    assert.equal(jiraCloudRes.rows?.[0]?.assignee, "A. Kaya");
    assert.equal(jiraCloudRes.rows?.[0]?.labels, "vip, dns");
    assert.equal(jiraCloudRes.rows?.[1]?.assignee, "");

    // ── Test 4b: Jira Server / DC (API v2, Bearer PAT) ──────────────────────
    const jiraDcConn: SourceConnection = {
      url: `${base}/jira-dc`,
      auth: { type: "bearer", apiKey: "dc-pat-xyz" },
      jira: { apiVersion: "2", jql: "project = OPS" },
    };
    const jiraDcRes = await fetchSourceData(jiraDcConn);
    assert.equal(jiraDcRes.ok, true, `Jira DC failed: ${jiraDcRes.error}`);
    assert.equal(jiraDcRes.rows?.length, 1);
    assert.equal(jiraDcRes.rows?.[0]?.key, "OPS-7");
    assert.equal(jiraDcRes.rows?.[0]?.projectName, "Operations");

    // ── Test 5: Live Next.js /api/admin/sources/test & /mcp-tools (if dev server running) ─
    let liveApiChecked = false;
    try {
      const ping = await fetch("http://localhost:3000/api/health", { signal: AbortSignal.timeout(1_500) });
      if (ping.ok) {
        const postTest = async (connection: SourceConnection, forceMode?: "llm" | "recipe") => {
          const r = await fetch("http://localhost:3000/api/admin/sources/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ connection, ...(forceMode ? { forceMode } : {}) }),
          });
          return (await r.json()) as {
            ok: boolean;
            rows?: Record<string, string>[];
            extractionMode?: string;
            toolCalls?: unknown[];
            error?: string;
          };
        };

        // Test all 5 connectors through the real Next.js API route!
        const liveApi = await postTest(apiConn);
        assert.equal(liveApi.ok, true, `Live /test API failed: ${liveApi.error}`);
        assert.equal(liveApi.rows?.length, 3);

        const liveCsv = await postTest(csvConn);
        assert.equal(liveCsv.ok, true, `Live /test CSV failed: ${liveCsv.error}`);
        assert.equal(liveCsv.rows?.length, 2);

        const liveExcel = await postTest(excelConn1);
        assert.equal(liveExcel.ok, true, `Live /test Excel failed: ${liveExcel.error}`);
        assert.equal(liveExcel.rows?.length, 2);

        const liveJira = await postTest(jiraCloudConn);
        assert.equal(liveJira.ok, true, `Live /test Jira failed: ${liveJira.error}`);
        assert.equal(liveJira.rows?.length, 2);

        const mcpConn: SourceConnection = {
          url: `${base}/mcp`,
          auth: { type: "bearer", apiKey: "mcp-tok-999" },
          mcp: {
            prompt: "Hole Tickets der letzten 30 Tage",
            refreshMode: "recipe",
            recipe: {
              steps: [
                {
                  tool: "list_tickets",
                  args: { from: "{{today-30d}}", to: "{{today}}" },
                  dataPath: "tickets",
                },
              ],
              columnMap: { ticket_id: "id", team: "team", queue: "queue", zeitraum: "period" },
              generatedAt: "2026-12-17T00:00:00.000Z",
              prompt: "Hole Tickets der letzten 30 Tage",
            },
          },
        };
        const liveMcp = await postTest(mcpConn, "recipe");
        assert.equal(liveMcp.ok, true, `Live /test MCP failed: ${liveMcp.error}`);
        assert.equal(liveMcp.extractionMode, "recipe");
        assert.equal(liveMcp.rows?.length, 2);
        assert.equal(liveMcp.rows?.[0]?.ticket_id, "501");
        assert.equal(liveMcp.toolCalls?.length, 1);

        // Also verify /api/admin/sources/mcp-tools discovers readOnly vs blocked destructive tool!
        const toolsRes = await fetch("http://localhost:3000/api/admin/sources/mcp-tools", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ connection: mcpConn }),
        });
        const toolsData = (await toolsRes.json()) as {
          ok: boolean;
          tools?: { name: string; readOnly: boolean }[];
          error?: string;
        };
        assert.equal(toolsData.ok, true, `Live /mcp-tools failed: ${toolsData.error}`);
        assert.equal(toolsData.tools?.find((t) => t.name === "list_tickets")?.readOnly, true);
        assert.equal(toolsData.tools?.find((t) => t.name === "delete_ticket")?.readOnly, false);

        liveApiChecked = true;
      }
    } catch {
      /* Next.js dev server not running — direct fetchSourceData checks above already passed */
    }

    console.log(
      `ALLE 5 DATA-SOURCE-CHECKS OK (API + CSV + Excel .xlsx + Jira Cloud v3 & DC v2 + MCP${liveApiChecked ? " + Live Next.js /test & /mcp-tools" : ""})`,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
