/**
 * Loaded with `node --import` into every bridge client the spawn guard admits (`vox`'s Node
 * programs, the MCP server, `cli.ts`), so that a connection to the bridge's default port from
 * inside the child fails and is recorded in the shared violation log, exactly as in the vitest
 * worker. See `net-guard.ts`.
 */
import { installFetchGuard, installNetGuard } from "./net-guard.ts";

installNetGuard();
installFetchGuard();
