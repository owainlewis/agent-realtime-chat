import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAgentAdapter, isValidSessionId, resolveWorkingDir } from "../src/agents.js";

describe("AGENT_REGISTRY", () => {
  it("builds Claude Code stream-json fresh and resume commands with -- separator", () => {
    const claude = getAgentAdapter("claude");
    assert.ok(claude);

    const fresh = claude.buildCommand({
      agent: "claude",
      prompt: "--dangerous-flag-looking-prompt",
      cwd: "/tmp/repo",
      uiDir: "/tmp/workspace/.ui",
      claudePermissionMode: "acceptEdits",
      claudeModel: "haiku",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.equal(fresh.command, "claude");
    assert.deepEqual(fresh.args, [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "haiku",
      "--permission-mode",
      "acceptEdits",
      "--add-dir",
      "/tmp/workspace/.ui",
      "--",
      "--dangerous-flag-looking-prompt",
    ]);

    const deep = claude.buildCommand({
      agent: "claude",
      prompt: "Refactor auth",
      cwd: "/tmp/repo",
      claudePermissionMode: "auto",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.equal(deep.args.includes("--model"), false);

    const resumed = claude.buildCommand({
      agent: "claude",
      prompt: "Now run tests",
      cwd: "/tmp/repo",
      sessionId: "sess-123",
      claudePermissionMode: "auto",
      claudeAllowedTools: ["Read", "mcp__claude_ai_Linear__list_issues"],
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.ok(resumed.args.includes("--resume"));
    assert.ok(resumed.args.includes("sess-123"));
    assert.ok(resumed.args.includes("--allowed-tools"));
    assert.ok(resumed.args.includes("Read,mcp__claude_ai_Linear__list_issues"));

    // Streaming activity extraction & final result parsing
    const calActivity = claude.parseStreamLine?.(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "mcp__claude_ai_Google_Calendar__list" }] },
      }),
    );
    assert.equal(calActivity, "Checking Google Calendar…");

    const parsedStream = claude.parseOutput(
      [
        JSON.stringify({ type: "system", subtype: "init", session_id: "sid-99" }),
        JSON.stringify({
          type: "result",
          subtype: "success",
          session_id: "sid-99",
          result: "You have 2 meetings today.",
        }),
      ].join("\n"),
      "",
    );
    assert.equal(parsedStream.sessionId, "sid-99");
    assert.equal(parsedStream.summary, "You have 2 meetings today.");
    assert.equal(parsedStream.permissionDenied, false);
  });

  it("rejects invalid sessionId values from being injected as flags", () => {
    assert.equal(isValidSessionId("a53fc717-319b-4f18-bf0d-c7c54b64483d"), true);
    assert.equal(isValidSessionId("--dangerously-skip-permissions"), false);
    const claude = getAgentAdapter("claude");
    assert.ok(claude);
    const bad = claude.buildCommand({
      agent: "claude",
      prompt: "hi",
      cwd: "/tmp",
      sessionId: "bad session with spaces; rm -rf /",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.equal(bad.args.includes("--resume"), false);
  });

  it("builds Codex fresh and resume commands with -C and -s before resume subcommand", () => {
    const codex = getAgentAdapter("codex");
    assert.ok(codex);

    const fresh = codex.buildCommand({
      agent: "codex",
      prompt: "Check tests",
      cwd: "/tmp/repo",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.equal(fresh.command, "codex");
    assert.deepEqual(fresh.args, [
      "exec",
      "--json",
      "-C",
      "/tmp/repo",
      "-s",
      "workspace-write",
      "--skip-git-repo-check",
      "--",
      "Check tests",
    ]);

    const resumed = codex.buildCommand({
      agent: "codex",
      prompt: "Fix the failing assertion",
      cwd: "/tmp/repo",
      sessionId: "thread-7",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.deepEqual(resumed.args, [
      "exec",
      "-C",
      "/tmp/repo",
      "-s",
      "workspace-write",
      "resume",
      "thread-7",
      "--json",
      "--skip-git-repo-check",
      "--",
      "Fix the failing assertion",
    ]);
  });

  it("builds Antigravity (agy) commands cleanly and detects headless permission denials", () => {
    const agy = getAgentAdapter("agy");
    assert.ok(agy);

    const fresh = agy.buildCommand({
      agent: "agy",
      prompt: "Triage ENG issues",
      cwd: "/tmp/repo",
      uiDir: "/tmp/workspace/.ui",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.equal(fresh.command, "agy");
    assert.deepEqual(fresh.args, [
      "--output-format",
      "json",
      "--sandbox",
      "--add-dir",
      "/tmp/workspace/.ui",
      "-p=Triage ENG issues",
    ]);

    const dashPrompt = agy.buildCommand({
      agent: "agy",
      prompt: "--output-format text",
      cwd: "/tmp/repo",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      agyMode: "accept-edits",
    });
    assert.ok(dashPrompt.args.includes("--mode"));
    assert.ok(dashPrompt.args.includes("accept-edits"));
    assert.ok(dashPrompt.args.includes("-p=--output-format text"));
    assert.equal(dashPrompt.args.filter((arg) => arg === "--output-format").length, 1);

    const resumed = agy.buildCommand({
      agent: "agy",
      prompt: "Pick up ENG-42",
      cwd: "/tmp/repo",
      sessionId: "a53fc717-319b-4f18-bf0d-c7c54b64483d",
      claudePermissionMode: "acceptEdits",
      codexSandboxMode: "workspace-write",
      agyMode: "",
    });
    assert.ok(resumed.args.includes("--resume"));
    assert.ok(resumed.args.includes("a53fc717-319b-4f18-bf0d-c7c54b64483d"));

    const parsedSuccess = agy.parseOutput(
      JSON.stringify({
        conversation_id: "a53fc717-319b-4f18-bf0d-c7c54b64483d",
        status: "SUCCESS",
        response: "Triaged 4 issues.",
      }),
      "",
    );
    assert.equal(parsedSuccess.sessionId, "a53fc717-319b-4f18-bf0d-c7c54b64483d");
    assert.equal(parsedSuccess.summary, "Triaged 4 issues.");
    assert.equal(parsedSuccess.permissionDenied, false);

    const parsedDenied = agy.parseOutput(
      JSON.stringify({
        conversation_id: "a53fc717-319b-4f18-bf0d-c7c54b64483d",
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "command", display_name: "Bash" }],
      }),
      "",
    );
    assert.equal(parsedDenied.permissionDenied, true);
    assert.match(parsedDenied.summary, /blocked headless permission for: Bash/);

    const parsedError = agy.parseOutput(
      JSON.stringify({
        conversation_id: "a53fc717-319b-4f18-bf0d-c7c54b64483d",
        status: "ERROR",
        response: "",
        error: "print timeout after 20s",
      }),
      "",
    );
    assert.equal(parsedError.summary, "print timeout after 20s");
    assert.equal(parsedError.permissionDenied, true);
  });

  it("parses Codex JSONL output for thread_id and last agent message", () => {
    const codex = getAgentAdapter("codex");
    assert.ok(codex);
    const stdout = [
      JSON.stringify({ type: "thread.started", thread_id: "thr-42" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "All 12 unit tests pass." },
      }),
    ].join("\n");

    const parsed = codex.parseOutput(stdout, "");
    assert.equal(parsed.sessionId, "thr-42");
    assert.equal(parsed.summary, "All 12 unit tests pass.");
  });

  it("resolves relative and absolute working directories", () => {
    assert.equal(resolveWorkingDir("/base/dir"), "/base/dir");
    assert.equal(resolveWorkingDir("/base/dir", "sub/repo"), "/base/dir/sub/repo");
    assert.equal(resolveWorkingDir("/base/dir", "/other/path"), "/other/path");
  });
});
