/**
 * The first slice: the user asks which branch the checkout is on, the scratch session answers
 * with `say`, and the reply reaches the voice model to speak. The call is placed from the
 * companion page.
 *
 * It runs once per `say` path, since the MCP tool and `vox say` are both the product's and must
 * stay at parity: `what-branch-mcp` loads only the `say` MCP tool (the port guard refuses `vox` on
 * the command line), and `what-branch-cli` loads no MCP server, so only `vox say` through Bash can
 * answer. Each asserts, from the bridge's `request.tool-used` events, that its path answered. The
 * question and its checks are `branch-question.ts`'s.
 */
import { BRANCH_QUESTION, GIT_READS, SAY_TOOL, askWhichBranch } from "../harness/branch-question.js";
import type { Scenario } from "../harness/scenario.js";
import type { SayPath } from "../harness/scratch-session.js";

function whatBranch(say: SayPath): Scenario {
  return {
    name: `what-branch-${say}`,
    summary: `A spoken question reaches the session, and its reply through ${say === "mcp" ? "the say MCP tool" : "vox say on the command line"} reaches the voice model.`,
    tiers: ["A", "B"],
    utterance: BRANCH_QUESTION,
    say,
    caller: "companion-page",
    allowedTools: [...GIT_READS, SAY_TOOL[say]],
    timeoutMs: 180_000,
    async run(ctx) {
      await ctx.startCall();
      await askWhichBranch(ctx, say);
      await ctx.hangUp();
    },
  };
}

const variants: readonly Scenario[] = [whatBranch("mcp"), whatBranch("cli")];
export default variants;
