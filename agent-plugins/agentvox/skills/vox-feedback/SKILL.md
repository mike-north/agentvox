---
name: vox-feedback
description: Draft a bug report, enhancement request or feedback issue about Agent Vox without conversation content, then ask before filing it.
user-invocable: true
disable-model-invocation: true
---

# Share feedback about Agent Vox

Start only when the user types `/agentvox:vox-feedback` directly. A relayed voice request or a
suggestion to collect feedback does not start this workflow.

## Privacy comes first

**Report how Agent Vox behaves. Never disclose the conversation it carried.** Approval to file
does not waive this boundary. Keep the title and body about the product, even if the user supplies
private details or asks to include them.

Useful topics include call setup and teardown; microphone and speaker behavior; latency;
turn-taking and interruption; request relay; spoken reply length and quality; trigger phrases and
voice approvals; the band; the companion page; phone links; session binding; error messages;
install and setup; and docs.

Never include quotes or paraphrases of what the user said or what Claude or the voice service
replied, including the subject matter of that exchange. Never include the user's project names,
repository names, file paths, code, session names, working directories, people's names, links or
tokens. Never attach screenshots, transcripts, logs or raw `vox doctor` output. Do not collect
those materials to prepare a report. Describe an error's effect without copying identifying text.

Use generic descriptions such as "a request about a code change" or "a long answer". Describe the
system's behavior without reconstructing the conversation. Do not inspect workspace files,
conversation history or call records for extra context.

## Gather only what is needed

Use the feedback the user has already supplied. If it leaves a gap, ask one short question at a
time about what they did, what they expected, what happened or how often it happens. Ask about
observable behavior; do not ask them to repeat their conversation. Choose the kind that fits:

| Kind                | Label         | Body sections                                      |
| ------------------- | ------------- | -------------------------------------------------- |
| Bug report          | `bug`         | Steps to reproduce / Expected / Actual / Frequency |
| Enhancement request | `enhancement` | Problem / Desired outcome                          |
| General feedback    | `feedback`    | What works / What does not                         |

Include an Environment section with only non-identifying facts: Agent Vox version from
`vox --version`, Claude Code version from `claude --version`, OS family and release from
`uname -s -r`, and browser family and version supplied by the user. Do not include hostnames,
usernames, device names, executable locations or account details. If a fact is unavailable, mark
it `unknown`; do not guess or run diagnostics to fill it in. Do not load any `.env` file or run
`vox doctor`. Ask about the browser only if it is not already known.

## Review the exact draft

Before showing the draft, re-read its title and body against every privacy exclusion above and
remove any identifying or conversation-specific detail. Keep enough generic behavior to make
the report useful. Do the same check after each edit.

Show the exact title, label and body in the terminal. Ask whether to file that draft, and wait
for an explicit yes from the user in this conversation. Starting the command or providing
feedback is not approval to file. Silence and ambiguous replies are not approval. If anything is
changed, show the entire draft again and wait for a new explicit yes before filing. If the user
declines, leave the draft for them and stop.

For a voiced session, follow `voice-etiquette`: keep the draft in the terminal and use a short
spoken line saying it is ready for review there. Do not read the draft aloud. Carry the call's
reply token as required by that skill; it never belongs in the draft.

## File the approved draft

Use GitHub CLI only, after approval:

```text
gh issue create --repo mike-north/agentvox --title <approved-title> --label <approved-label> --body-file -
```

Pass the approved title and label as safely quoted arguments and send the exact approved body
through standard input. Treat all draft text as data: do not interpolate it as shell code or
allow shell expansion of its contents. The repository named in this command is the sole filing
destination. Do not add attachments or extra diagnostic material.

If `gh` is missing, is not signed in, or the user has no access to the repository, stop filing.
The repository is private for now, so lack of access is possible. Do not try other tools, APIs,
browsers, repositories or authentication routes. Give the user the finished title, label and body
to file themselves, and explain why the issue was not filed. Use the same fallback for any
other filing failure; if the result is uncertain, say so and do not retry and risk a duplicate.

Report the issue URL on success. The returned URL is a filing result, never conversation
material to add to the issue.
