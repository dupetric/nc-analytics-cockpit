// Standalone tsx processes run exclusively on the server. Resolve the marker to
// Next's empty server entry. Node 22 expects a filename here, even for builtins.
import Module from "node:module";

const serverEntry = require.resolve("next/dist/compiled/server-only/empty");
const loader = Module as unknown as { _resolveFilename: (...args: unknown[]) => string };
const resolve = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) {
  return request === "server-only" ? serverEntry : resolve.call(this, request, ...rest);
};
