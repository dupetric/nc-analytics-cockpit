/**
 * AI report chat: a small `ToolProvider` for the LLM. The cube vocabulary of
 * the report builder is the system prompt (see `prompt.ts`); these tools let
 * the model look up details it needs beyond that – most importantly the member
 * lists of dimensions whose members depend on the data (they are empty in the
 * cube schema and derived from the source table on the fly).
 *
 * Server-only: member lookup reads the stored source tables.
 */
import "server-only";
import { CUBES, getCube } from "@/lib/cube/cubes";
import { factsFromRows } from "@/lib/cube/definition";
import { loadDefinition, loadSourceTable } from "@/lib/cube/definition-store";
import {
  cubeLogicalDimensions,
  logicalDimension,
  type CubeDef,
  type CubeDimension,
  type CubeMeasure,
} from "@/lib/cube/schema";
import { RELATIVE_TIME_PRESETS } from "@/lib/cube/time";
import type { ToolDef, ToolProvider } from "@/lib/tidi/types";

function stringArg(args: Record<string, unknown>, name: string): string {
  const val = args[name];
  return typeof val === "string" ? val : "";
}

function measureLine(m: CubeMeasure): Record<string, unknown> {
  return {
    key: m.key,
    label: m.label,
    ...(m.unit ? { unit: m.unit } : {}),
    ...(m.aggregate ? { aggregate: m.aggregate } : {}),
    ...(m.calculated ? { calculated: m.calculated } : {}),
    ...(m.hidden ? { hidden: true } : {}),
    ...(m.description ? { description: m.description } : {}),
  };
}

function dimensionLine(d: CubeDimension): Record<string, unknown> {
  return {
    key: d.key,
    label: d.label,
    ...(d.group ? { group: d.group } : {}),
    ...(d.kind ? { kind: d.kind } : {}),
    ...(d.levels ? { levels: d.levels } : {}),
    ...(d.members ? { members: d.members } : {}),
    ...(d.memberLabels ? { memberLabels: d.memberLabels } : {}),
    ...(d.description ? { description: d.description } : {}),
  };
}

/** Members of a data-dependent dimension: distinct values in the facts of the cube's source table. */
async function dataMembers(cube: CubeDef, dim: CubeDimension): Promise<string[] | null> {
  const def = await loadDefinition(cube.id);
  const srcId = cube.source?.id ?? def?.source;
  if (!def || !srcId) return null;
  const table = await loadSourceTable(srcId);
  if (!table) return null;
  const facts = factsFromRows(def, table.rows);
  const members = new Set<string>();
  for (const f of facts) {
    const v = f.dims[dim.key];
    if (typeof v === "string" && v.trim() !== "") members.add(v);
  }
  return [...members];
}

function unknownCube(id: string): string {
  return `Unbekannter Cube "${id}". Verfügbare Cubes: ${CUBES.map((c) => c.id).join(", ")}.`;
}

/** A ToolProvider with `list_cubes`, `cube_info` and `cube_members`. */
export function createReportAiTools(): ToolProvider {
  const defs: ToolDef[] = [
    {
      name: "list_cubes",
      description: "Listet alle verfügbaren Cubes (Datenbereiche) mit id, Label und Beschreibung.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "cube_info",
      description: "Zeigt alle Kennzahlen und Dimensionen eines Cubes im Detail.",
      inputSchema: {
        type: "object",
        properties: { cube: { type: "string", description: "Cube-id, z. B. \"eingang\"" } },
        required: ["cube"],
        additionalProperties: false,
      },
    },
    {
      name: "cube_members",
      description:
        "Listet alle Mitglieder (Werte) einer Dimension eines Cubes – auch für Dimensionen, deren Mitglieder von den Daten abhängen.",
      inputSchema: {
        type: "object",
        properties: {
          cube: { type: "string", description: "Cube-id, z. B. \"eingang\"" },
          dimension: { type: "string", description: "Dimensionsschlüssel, z. B. \"Queue\"" },
        },
        required: ["cube", "dimension"],
        additionalProperties: false,
      },
    },
  ];

  return {
    async listTools(): Promise<ToolDef[]> {
      return defs;
    },

    async callTool(name: string, args: Record<string, unknown>): Promise<string> {
      if (name === "list_cubes") {
        return JSON.stringify(CUBES.map((c) => ({ id: c.id, label: c.label, description: c.description })));
      }

      if (name === "cube_info") {
        const cube = getCube(stringArg(args, "cube"));
        if (!cube) return unknownCube(stringArg(args, "cube"));
        return JSON.stringify({
          id: cube.id,
          label: cube.label,
          description: cube.description,
          measures: cube.measures.map(measureLine),
          dimensions: cube.dimensions.map(dimensionLine),
          logicalDimensions: cubeLogicalDimensions(cube),
        });
      }

      if (name === "cube_members") {
        const id = stringArg(args, "cube");
        const dimKey = stringArg(args, "dimension");
        const cube = getCube(id);
        if (!cube) return unknownCube(id);
        const ld = logicalDimension(cube, dimKey);
        const dim =
          cube.dimensions.find((d) => d.key === dimKey) ??
          (ld ? cube.dimensions.find((d) => d.key === ld.hierarchies[0]?.levels[0]?.key) : undefined);
        if (!dim) {
          return `Unbekannte Dimension "${dimKey}" im Cube "${cube.id}". Dimensionen: ${cube.dimensions.map((d) => d.key).join(", ")}.`;
        }
        let members = dim.members ?? [];
        if (members.length === 0) members = (await dataMembers(cube, dim)) ?? [];
        const labelOf = (m: string): string => dim.memberLabels?.[m] ?? m;
        return JSON.stringify({
          cube: cube.id,
          dimension: dimKey,
          label: ld?.label ?? dim.label,
          members: members.map(labelOf),
          ...(ld?.kind === "time" ? { relativeMembers: RELATIVE_TIME_PRESETS } : {}),
          ...(members.length === 0 ? { note: "In den Daten wurden keine Mitglieder gefunden." } : {}),
        });
      }

      return `Unbekanntes Tool "${name}".`;
    },

    async close(): Promise<void> {
      // Nothing to release.
    },
  };
}
