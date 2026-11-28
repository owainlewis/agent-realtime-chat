import { resolve } from "node:path";
import { expandHome } from "./config.js";

export type AgentName = "claude" | "codex" | "pi" | "mock";

export interface AgentRunRequest {
  agent: AgentName;
  prompt: string;
  cwd: string;
  sessionId?: string;
  claudePermissionMode: string;
  codexSandboxMode: string;
}

export interface AgentCommand {
  command: string;
  args: string[];
}

export interface ParsedAgentOutput {
  summary: string;
  sessionId?: string;
}

export interface AgentAdapter {
  name: AgentName;
  label: string;
  description: string;
  buildCommand(req: AgentRunRequest): AgentCommand;
  parseOutput(stdout: string, stderr: string): ParsedAgentOutput;
}

function truncateText(text: string, maxChars = 1800): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n... (truncated)`;
}

function parseClaudeOutput(stdout: string, stderr: string): ParsedAgentOutput {
  const trimmed = stdout.trim();
  if (trimmed) {
    // Try whole payload first, then last JSON line.
    const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
    for (const candidate of candidates) {
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(candidate) as {
          result?: unknown;
          session_id?: unknown;
          message?: unknown;
        };
        const sessionId = typeof parsed.session_id === "string" ? parsed.session_id : undefined;
        const resultText =
          typeof parsed.result === "string"
            ? parsed.result
            : typeof parsed.message === "string"
              ? parsed.message
              : undefined;
        if (resultText !== undefined) {
          return { summary: truncateText(resultText), sessionId };
        }
      } catch {
        // Not valid JSON; continue trying.
      }
    }
    return { summary: truncateText(trimmed) };
  }
  return { summary: truncateText(stderr || "Claude Code finished with no output.") };
}

function parseCodexOutput(stdout: string, stderr: string): ParsedAgentOutput {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let sessionId: string | undefined;
  const messages: string[] = [];

  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as {
        thread_id?: unknown;
        session_id?: unknown;
        type?: unknown;
        item?: { type?: unknown; text?: unknown };
        message?: unknown;
        text?: unknown;
      };
      if (typeof event.thread_id === "string") sessionId = event.thread_id;
      if (typeof event.session_id === "string") sessionId = event.session_id;

      if (
        event.type === "item.completed" &&
        event.item?.type === "agent_message" &&
        typeof event.item.text === "string"
      ) {
        messages.push(event.item.text);
      } else if (typeof event.message === "string") {
        messages.push(event.message);
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  if (messages.length > 0) {
    return {
      summary: truncateText(messages[messages.length - 1] ?? ""),
      sessionId,
    };
  }

  const fallback = stdout.trim() || stderr.trim() || "Codex finished with no output.";
  return { summary: truncateText(fallback), sessionId };
}

export const AGENT_ADAPTERS: Record<AgentName, AgentAdapter> = {
  claude: {
    name: "claude",
    label: "Claude Code",
    description: "Anthropic Claude Code CLI (supports session resume)",
    buildCommand(req) {
      const args = ["-p", req.prompt, "--output-format", "json"];
      if (req.claudePermissionMode) {
        args.push("--permission-mode", req.claudePermissionMode);
      }
      if (req.sessionId) {
        args.push("--resume", req.sessionId);
      }
      return { command: "claude", args };
    },
    parseOutput: parseClaudeOutput,
  },
  codex: {
    name: "codex",
    label: "OpenAI Codex",
    description: "OpenAI Codex CLI (supports thread resume)",
    buildCommand(req) {
      if (req.sessionId) {
        return {
          command: "codex",
          args: ["exec", "resume", req.sessionId, "--json", req.prompt],
        };
      }
      return {
        command: "codex",
        args: [
          "exec",
          "--json",
          "-C",
          req.cwd,
          "-s",
          req.codexSandboxMode,
          "--skip-git-repo-check",
          req.prompt,
        ],
      };
    },
    parseOutput: parseCodexOutput,
  },
  pi: {
    name: "pi",
    label: "Pi",
    description: "Pi coding agent CLI",
    buildCommand(req) {
      return { command: "pi", args: ["-p", req.prompt] };
    },
    parseOutput(stdout, stderr) {
      return { summary: truncateText(stdout.trim() || stderr.trim() || "Pi finished.") };
    },
  },
  mock: {
    name: "mock",
    label: "Mock Agent",
    description: "Local test agent that simulates an async coding task without external API calls",
    buildCommand(req) {
      const script = [
        "const prompt = process.argv[1];",
        "const session = process.argv[2] || 'mock-session-' + Date.now();",
        "setTimeout(() => {",
        "  console.log(JSON.stringify({ session_id: session, result: 'Mock completed: ' + prompt }));",
        "}, 300);",
      ].join(" ");
      return {
        command: process.execPath,
        args: ["-e", script, req.prompt, req.sessionId ?? ""],
      };
    },
    parseOutput: parseClaudeOutput,
  },
};

export function isAgentName(value: string): value is AgentName {
  return value in AGENT_ADAPTERS;
}

export function resolveWorkingDir(baseDir: string, requestedDir?: string): string {
  if (!requestedDir || !requestedDir.trim()) {
    return resolve(baseDir);
  }
  const expanded = expandHome(requestedDir.trim());
  return resolve(baseDir, expanded);
}
