---
name: code-review
description: "Review recent git changes or a specific file for bugs, security issues, and missing tests."
---

# Code Review

Review the requested changes or files directly and concisely.

## Steps
1. Run `git status` and `git diff` (or read the named files).
2. Check for correctness bugs, security issues, missing edge-case tests, and unnecessary complexity.
3. Return a short prioritized list: critical issues first, then minor suggestions. Skip style nitpicks handled by the linter.
