#!/usr/bin/env bash
# Stage or remove the demo change used in docs/review-md-demo.md.
#   scripts/review-demo.sh setup   add the demo change to src/agents.ts
#   scripts/review-demo.sh reset   put src/agents.ts back
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
FILE=src/agents.ts

case "${1:-}" in
  setup)
    if ! git diff --quiet -- "$FILE"; then
      echo "$FILE already has changes. Run '$0 reset' first." >&2
      exit 1
    fi
    # The import must come first; the function goes at the end.
    printf 'import { spawnSync } from "node:child_process";\n%s\n' "$(cat "$FILE")" > "$FILE"
    cat >> "$FILE" <<'EOF'

/** Read an agent CLI's version so the orb tooltip can show it. */
export function agentVersion(name: string): string | undefined {
  const result = spawnSync(name, ["--version"], {
    env: process.env,
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) return undefined;
  return result.stdout.trim().split("\n")[0];
}
EOF
    echo "Demo change added to $FILE:"
    git --no-pager diff --stat -- "$FILE"
    ;;
  reset)
    git checkout -- "$FILE"
    echo "$FILE restored."
    ;;
  *)
    echo "Usage: $0 setup|reset" >&2
    exit 1
    ;;
esac
