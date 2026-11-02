// Print the last few turns of a thread (thread/read with includeTurns), one
// line per item, so a steer or interrupt can be checked against the history
// the TUI sees. Usage: node read-thread.mjs [--url ws://127.0.0.1:7788] [--thread ID] [--turns N]

import { connect } from "./client.mjs";

const opt = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : dflt;
};
const client = await connect();
await client.initialize("vox-read");
const threadId = opt("--thread") ?? (await client.request("thread/loaded/list", {})).data[0];
const { thread } = await client.request("thread/read", { threadId, includeTurns: true });
console.log(
  `thread ${thread.id} status=${JSON.stringify(thread.status)} turns=${thread.turns.length}`,
);
for (const turn of thread.turns.slice(-Number(opt("--turns", 2)))) {
  console.log(`turn ${turn.id} status=${turn.status}`);
  for (const item of turn.items) {
    const text =
      item.type === "userMessage"
        ? item.content.map((c) => c.text ?? c.type).join(" ")
        : item.type === "agentMessage"
          ? item.text
          : item.type === "commandExecution"
            ? `${item.command} -> ${item.status}`
            : "";
    console.log(
      `  ${item.type}: ${JSON.stringify(text.slice(0, 80))}${text.length > 80 ? "…" : ""}`,
    );
  }
}
client.close();
