---
name: bug-fix
description: "Reproduce a bug, write a failing test, apply the smallest clean fix, and verify tests pass."
---

# Bug Fix

Fix the reported bug cleanly without unrelated refactors.

## Steps
1. Inspect the relevant code and reproduce the bug or locate the root cause.
2. Add or update a test that fails before the fix.
3. Apply the smallest change that fixes the root cause.
4. Run the repo's lint, typecheck, and test commands and report the exact results.
