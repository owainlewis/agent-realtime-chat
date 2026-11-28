import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AGENT_ADAPTERS, resolveWorkingDir } from "../src/agents.js";

describe("AGENT_ADAPTERS", () => {
  it("builds Claude Code fresh and resume commands", () => {
    const fresh = AGENT_ADAPTERS.claude.buildCommand({
      agent: "claude",
      prompt: "Summarize README",
      cwd: "/tmp/repo",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
    });
    assert.equal(fresh.command, "claude");
    assert.deepEqual(fresh.args, [
      "-p",
      "Summarize README",
      "--output-format",
      "json",
      "--permission-mode",
      "acceptEdits",
    ]);

    const resumed = AGENT_ADAPTERS.claude.buildCommand({
      agent: "claude",
      prompt: "Now run tests",
      cwd: "/tmp/repo",
      sessionId: "sess-123",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
    });
    assert.ok(resumed.args.includes("--resume"));
    assert.ok(resumed.args.includes("sess-123"));
  });

  it("parses Claude Code JSON output with session_id", () => {
    const parsed = AGENT_ADAPTERS.claude.parseOutput(
      JSON.stringify({ session_id: "abc-99", result: "Fixed the login bug." }),
      "",
    );
    assert.equal(parsed.sessionId, "abc-99");
    assert.equal(parsed.summary, "Fixed the login bug.");
  });

  it("builds Codex fresh and resume commands", () => {
    const fresh = AGENT_ADAPTERS.codex.buildCommand({
      agent: "codex",
      prompt: "Check tests",
      cwd: "/tmp/repo",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
    });
    assert.equal(fresh.command, "codex");
    assert.equal(fresh.args[0], "exec");
    assert.ok(fresh.args.includes("--json"));
    assert.ok(fresh.args.includes("/tmp/repo"));

    const resumed = AGENT_ADAPTERS.codex.buildCommand({
      agent: "codex",
      prompt: "Fix the failing assertion",
      cwd: "/tmp/repo",
      sessionId: "thread-7",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
    });
    assert.deepEqual(resumed.args, [
      "exec",
      "resume",
      "thread-7",
      "--json",
      "Fix the failing assertion",
    ]);
  });

  it("parses Codex JSONL output for thread_id and last agent message", () => {
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thr-42" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "All 12 unit tests pass." },
      }),
    ].join("\n");

    const parsed = AGENT_ADAPTERS.codex.parseOutput(stdout, "");
    assert.equal(parsed.sessionId, "thr-42");
    assert.equal(parsed.summary, "All 12 unit tests pass.");
  });

  it("resolves relative and absolute working directories", () => {
    assert.equal(resolveWorkingDir("/base/dir"), "/base/dir");
    assert.equal(resolveWorkingDir("/base/dir", "sub/repo"), "/base/dir/sub/repo");
    assert.equal(resolveWorkingDir("/base/dir", "/other/path"), "/other/path");
  });
});
