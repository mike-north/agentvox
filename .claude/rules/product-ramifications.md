# Product ramifications are stated, and decided with the person directing the work

## When to apply

Opening or updating a pull request, and any time a change would alter what a user can do, what is
restricted, how security trades against usability, what something costs, or what a default is.

## Rules

1. **Every PR has a "User-facing ramifications and trade-offs" section** (the template in
   `.github/pull_request_template.md` provides it), written for someone who will not read the code.
2. **The section is never empty and never only gains.** It covers what a user can now hear, see or
   do and what they can no longer do; trade-offs made, with the option not taken; anything that
   behaves worse, costs more or is newly risky. If none of that applies, it says "Internal only: no
   user-facing change" and why the work is worth doing now.
3. **Whoever opens the PR makes the section articulable.** If you cannot say what the change means
   for a user, you do not yet understand the change.
4. **Product decisions are raised when found, not at PR time.** On meeting a choice with product
   ramifications (what a user can do, what is restricted, security versus usability, cost,
   defaults), pause that decision and put it, with the options and their user-facing effects, to
   the person directing the work. Carry on with whatever does not depend on it. Do not settle it on
   the engineering side.
5. **Weigh the section against the product principles** in `docs/product-principles.md`. Where a
   change bears on one, say so in the section. Only the maintainer adds or changes a principle.
6. **The person directing the work reviews the section** before merge and may send the PR back for
   it.
7. **No CI enforces this.** A check could confirm a heading exists but not that the content is
   honest, so the review in rule 6 is the control.

## Verify

The PR body has the section; it names at least one cost or restriction, or states "Internal only";
it is weighed against `docs/product-principles.md`; and no product decision in the diff was settled without the person directing the work.
