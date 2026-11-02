// Q1 probe: what can a second client see on a shared app-server?
// Prints initialize result, loaded (in-memory) threads, recent on-disk threads
// for a cwd, and the model list. Usage: node probe.mjs [--url ws://127.0.0.1:7788] [--cwd DIR]

import { connect } from "./client.mjs";

const cwdArg = process.argv.indexOf("--cwd");
const cwd = cwdArg >= 0 ? process.argv[cwdArg + 1] : undefined;

const client = await connect({ log: (...a) => console.error("[rpc]", ...a) });
console.log("initialize:", JSON.stringify(await client.initialize("vox-probe")));
console.log("thread/loaded/list:", JSON.stringify(await client.request("thread/loaded/list", {})));
const list = await client.request("thread/list", { limit: 5, ...(cwd ? { cwd } : {}) });
for (const t of list.data ?? []) {
  console.log(
    "thread:",
    JSON.stringify({
      id: t.id,
      cwd: t.cwd,
      source: t.source,
      status: t.status,
      preview: t.preview?.slice(0, 60),
    }),
  );
}
try {
  const models = await client.request("model/list", {});
  console.log(
    "models:",
    (models.data ?? models.models ?? []).map((m) => m.id ?? m.model ?? m).join(", "),
  );
} catch (e) {
  console.log("model/list failed:", e.message);
}
client.close();
