# Demo: REVIEW.md and `/code-review`

Since Claude Code 2.1.333, the local `/code-review` command reads a
`REVIEW.md` file from your repo. It's a short Markdown file of review
rules for this codebase: what to check, what counts as Important, and
what to skip. This page is a five-minute live demo of it.

> The official docs (code-review-local) still say local `/code-review`
> ignores REVIEW.md. The changelog says otherwise, and the tests in this
> repo agree with the changelog. Expect the docs to catch up.

## What the demo shows

The repo's [`REVIEW.md`](../REVIEW.md) has two kinds of rule:

1. **An obvious rule.** Flag every added line that contains "orb" as a
   Nit titled "Orb spotted". No normal review would report that, so if
   it shows up, REVIEW.md was read.
2. **A sensible rule.** Child processes must get their environment from
   `buildAgentEnv()`. Passing `process.env` to `spawn` is Important,
   because it leaks `GEMINI_API_KEY` to coding agents and skips the PATH
   fix. A general-purpose reviewer can't know about that rule, since it
   comes from this project's design.

The demo change adds one small function to `src/agents.ts` that breaks
both rules:

```ts
/** Read an agent CLI's version so the orb tooltip can show it. */
export function agentVersion(name: string): string | undefined {
  const result = spawnSync(name, ["--version"], {
    env: process.env,   // <- breaks the buildAgentEnv() rule
    ...
```

## Before you start (once)

1. Check your version is 2.1.333 or later: `claude --version`
2. Tell git which branch is the default branch:
   ```
   git remote set-head origin --auto
   ```
   Without this, the review prints "REVIEW.md wasn't followed: git
   doesn't know origin's default branch here" and carries on without it.
3. Make sure `REVIEW.md` is pushed to `origin/main`. The review reads the
   copy on the default branch, not the one in your working tree.
4. Have a clean working tree, so the review only sees the demo change.

## Live run

1. **Show the rules.** Open `REVIEW.md` and point out the orb rule and
   the `buildAgentEnv()` rule.
2. **Add the demo change.**
   ```
   scripts/review-demo.sh setup
   ```
   Show the diff (`git diff`). Ask the room: would a reviewer flag
   `env: process.env`? Most would not.
3. **Run the review.** In Claude Code:
   ```
   /code-review medium
   ```
   It takes about a minute.
4. **Point at the results.**
   - The first line says `Followed REVIEW.md from the default branch at <sha>`.
   - **Obvious:** a Nit titled "Orb spotted" on the doc comment.
   - **Sensible:** an Important finding on `env: process.env`, saying it
     leaks `GEMINI_API_KEY` and should use `buildAgentEnv()`. It quotes
     the REVIEW.md rule as its reason.
   - **Bonus:** `spawnSync` blocks the server for up to 5 seconds. The
     review rates that Important because REVIEW.md says anything that
     breaks a live voice session is Important. Nobody wrote a rule
     about `spawnSync`. The review got there from the reason.
   - **Nit cap:** the review lists at most three Nits and says what it
     dropped to stay under the cap.

   Exact wording changes from run to run. These four should show up
   each time.
5. **Clean up.**
   ```
   scripts/review-demo.sh reset
   ```

## What people should know

- **Where it lives.** `REVIEW.md` at the repo root applies to the whole
  repo. Since 2.1.334, a `REVIEW.md` in a folder also applies to changes
  inside that folder (for example `src/REVIEW.md`).
- **It's read from the default branch.** Edits only count once they're
  pushed to `origin/main`. This is deliberate: a pull request can't
  loosen the rules it's reviewed by.
- **It adds checks. It doesn't change the output.** Rules about what to
  look for, how severe something is, and what to skip all work. Rules
  about tone or format ("write in pirate speak", "start each finding
  with X") are ignored, and the review says so.
- **It sits next to CLAUDE.md.** CLAUDE.md is for how to work in the
  repo. REVIEW.md is for what a reviewer should care about. Keep review
  rules out of CLAUDE.md.
- **Includes.** A line like `@docs/security-review.md` pulls in another
  file. Limits: 8 included files, 150 KB total.
- **The same file drives the GitHub Code Review app,** so local reviews
  and pull request reviews follow the same rules.

## Tips for good rules

- **Write down what only your team knows.** "Use `buildAgentEnv()` for
  child processes" is useful. "Check for null pointers" is not, because
  the reviewer already does that.
- **Say why.** A rule that names the harm ("leaks `GEMINI_API_KEY`")
  gets applied to new cases the rule didn't spell out.
- **Define Important.** Saying what Important means stops style issues
  from being reported as bugs.
- **Cap the nits.** "At most three Nits" keeps reviews short.
- **List what not to report.** Anything CI already checks, generated
  files, lock files.
- **Keep it short.** A page of sharp rules beats ten pages of general
  advice.

## Tips for the live demo

- **Use `medium` or higher.** At `low`, results vary from run to run and
  the review may miss things.
- **Keep the diff small.** Large diffs can get cut off, and the review
  then says which files it didn't read. The demo change is 12 lines for
  this reason.
- **Do a dry run first**, on the same machine and branch.
- If the "Followed REVIEW.md" line is missing, check `claude --version`,
  `git remote set-head origin --auto`, and that REVIEW.md is pushed.
