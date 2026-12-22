// The same server-only shim as sync-worker.ts. Install before loading application modules.
import Module from "node:module";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());
const loader = Module as unknown as { _resolveFilename: (...args: unknown[]) => string };
const resolve = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) {
  return request === "server-only" ? "node:path" : resolve.call(this, request, ...rest);
};

export function fail(message: string): never {
  throw new RecoveryError(message);
}
class RecoveryError extends Error {}

// Driver diagnostics and validation failures can contain row contents or credentials.
export async function run(main: () => Promise<void>) {
  try {
    await main();
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "recovery.error",
        error:
          error instanceof RecoveryError
            ? error.message
            : "Operation failed. Check configuration, permissions, storage and data formats.",
        code: String((error as NodeJS.ErrnoException)?.code ?? "").match(/^[A-Z0-9_]{1,32}$/)?.[0],
      }),
    );
    process.exitCode = 1;
  } finally {
    const { closePool } = await import("../../src/lib/db/pool");
    const { closeClickHouseClient } = await import("../../src/lib/db/clickhouse");
    await Promise.all([closePool(), closeClickHouseClient()]);
  }
}
