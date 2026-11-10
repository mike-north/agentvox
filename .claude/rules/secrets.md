# Never print or commit secrets

## When to apply

Any time you touch `.env`, environment variables, logs, test fixtures, or debug a "key missing" or
403 problem.

## Rules

1. **Never read `.env` aloud.** Do not `cat`, `grep` for values, `echo $OPENAI_API_KEY`, dump `env`,
   or paste a key into a message, log, test or commit. The bridge's `~/.agentvox/.env` holds the
   OpenAI key and project id and may hold AWS settings.
2. **Check presence, not value.** To see whether a variable is set, use a test that prints nothing
   secret, for example:

   ```bash
   grep -c '^OPENAI_API_KEY=.' ~/.agentvox/.env
   ```

   ```bash
   [ -n "${OPENAI_API_KEY:-}" ] && echo set || echo unset
   ```

   The bridge's own start-up log already reports which `.env` it read and what is missing.

3. **Never stage secrets.** `.env` is git-ignored; keep it that way, and never `git add -f` it or
   copy keys into tracked files. Fixtures use obviously fake values.
4. **Code never logs credentials.** Log that a value is set or absent, never the value, and never
   send a key to the page, the mailbox bucket or a URL.
5. **AWS credentials come from the SDK's default chain.** Do not add them to `~/.agentvox/.env` or code.

## Verify

`git diff --cached` contains no key-shaped strings, and nothing you printed this session showed a
secret value.
