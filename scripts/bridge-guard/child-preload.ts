/**
 * Loaded with `node --import` into every child the spawn guard starts, so that a connection to a
 * guarded port from inside the child fails and is recorded in the shared violation log, exactly as
 * in the vitest worker, and so that the child's own spawns get the same backstops (a Node child
 * that builds its grandchild's environment from scratch would otherwise drop them). See
 * `net-guard.ts` and `spawn-guard.ts`.
 */
import { installFetchGuard, installNetGuard } from "./net-guard.ts";
import { installSpawnGuard } from "./spawn-guard.ts";

installNetGuard();
installFetchGuard();
installSpawnGuard();
