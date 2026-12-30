/**
 * Token scope constants, shared between server and client. This module must stay
 * free of server-only imports (no node:*, no pg) so client components can import it.
 */
export const DEFAULT_SCOPE = "read";
export const TOKEN_SCOPE_GROUPS = ["situation", "actions", "teamstats", "reports", "forecast", "cubes"] as const;
export type TokenScopeGroup = (typeof TOKEN_SCOPE_GROUPS)[number];
