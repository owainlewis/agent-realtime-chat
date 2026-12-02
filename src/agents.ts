import { resolve } from "node:path";
import { expandHome } from "./config.js";

export type AgentName = string;

export interface AgentRunRequest {
  agent: AgentName;
  prompt: string;
  cwd: string;
  sessionId?: string;
  claudePermissionMode: string;
  claudeModel?: string;
  claudeAllowedTools?: string[];
  codexSandboxMode: string;
  agyMode: string;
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
  name: string;
  label: string;
  description: string;
  envAllowlist: string[];
  buildCommand(req: AgentRunRequest): AgentCommand;
  parseOutput(stdout: string, stderr: string): ParsedAgentOutput;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function isValidSessionId(value: string | undefined): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

function isValidModelName(value: string | undefined): value is string {
  return typeof value === "string" && MODEL_NAME_PATTERN.test(value);
}

function truncateText(text: string, maxChars = 1800): string {
  const cleaned = text.trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}\n... (truncated)`;
}

function sanitizeSessionId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return isValidSessionId(trimmed) ? trimmed : undefined;
}

function parseJsonAgentOutput(
  stdout: string,
  stderr: string,
  fallbackLabel: string,
): ParsedAgentOutput {
  const trimmed = stdout.trim();
  if (trimmed) {
    const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
    for (const candidate of candidates) {
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(candidate) as {
          result?: unknown;
          message?: unknown;
          text?: unknown;
          response?: unknown;
          error?: unknown;
          session_id?: unknown;
          sessionId?: unknown;
          conversation_id?: unknown;
          conversationId?: unknown;
        };
        const sessionId =
          sanitizeSessionId(parsed.session_id) ??
          sanitizeSessionId(parsed.sessionId) ??
          sanitizeSessionId(parsed.conversation_id) ??
          sanitizeSessionId(parsed.conversationId);

        const nonEmpty = (val: unknown): string | undefined =>
          typeof val === "string" && val.trim().length > 0 ? val : undefined;

        const resultText =
          nonEmpty(parsed.result) ??
          nonEmpty(parsed.message) ??
          nonEmpty(parsed.text) ??
          nonEmpty(parsed.response) ??
          nonEmpty(parsed.error);

        if (resultText !== undefined) {
          return { summary: truncateText(resultText), sessionId };
        }
      } catch {
        // Not valid JSON; keep scanning.
      }
    }
    return { summary: truncateText(trimmed) };
  }
  return { summary: truncateText(stderr || `${fallbackLabel} finished with no output.`) };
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
      };
      const maybeId = sanitizeSessionId(event.thread_id) ?? sanitizeSessionId(event.session_id);
      if (maybeId) sessionId = maybeId;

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

const BUILTIN_ADAPTERS: AgentAdapter[] = [
  {
    name: "claude",
    label: "Claude Code",
    description: "Anthropic Claude Code CLI (supports --resume, MCP, and skills)",
    envAllowlist: [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ],
    buildCommand(req) {
      const args = ["-p", "--output-format", "json"];
      if (isValidModelName(req.claudeModel)) {
        args.push("--model", req.claudeModel);
      }
      if (req.claudePermissionMode) {
        args.push("--permission-mode", req.claudePermissionMode);
      }
      if (req.claudeAllowedTools && req.claudeAllowedTools.length > 0) {
        args.push("--allowed-tools", req.claudeAllowedTools.join(","));
      }
      if (isValidSessionId(req.sessionId)) {
        args.push("--resume", req.sessionId);
      }
      args.push("--", req.prompt);
      return { command: "claude", args };
    },
    parseOutput: (stdout, stderr) => parseJsonAgentOutput(stdout, stderr, "Claude Code"),
  },
  {
    name: "codex",
    label: "OpenAI Codex",
    description: "OpenAI Codex CLI (kernel sandbox + thread resume + MCP)",
    envAllowlist: ["OPENAI_API_KEY", "CODEX_HOME"],
    buildCommand(req) {
      if (isValidSessionId(req.sessionId)) {
        return {
          command: "codex",
          args: [
            "exec",
            "resume",
            req.sessionId,
            "--json",
            "-C",
            req.cwd,
            "-s",
            req.codexSandboxMode,
            "--",
            req.prompt,
          ],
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
          "--",
          req.prompt,
        ],
      };
    },
    parseOutput: parseCodexOutput,
  },
  {
    name: "agy",
    label: "Antigravity (agy)",
    description: "Google Antigravity CLI (built-in --sandbox, --resume, MCP, and plugins)",
    envAllowlist: ["AGY_ACCOUNT", "GOOGLE_API_KEY"],
    buildCommand(req) {
      const args = ["-p", "--output-format", "json", "--sandbox"];
      if (req.agyMode) {
        args.push("--mode", req.agyMode);
      }
      if (isValidSessionId(req.sessionId)) {
        args.push("--resume", req.sessionId);
      }
      args.push("--", req.prompt);
      return { command: "agy", args };
    },
    parseOutput: (stdout, stderr) => parseJsonAgentOutput(stdout, stderr, "Antigravity"),
  },
  {
    name: "pi",
    label: "Pi",
    description: "Pi coding agent CLI (minimal, model-agnostic; unsandboxed by default)",
    envAllowlist: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"],
    buildCommand(req) {
      return { command: "pi", args: ["-p", "--", req.prompt] };
    },
    parseOutput(stdout, stderr) {
      return { summary: truncateText(stdout.trim() || stderr.trim() || "Pi finished.") };
    },
  },
  {
    name: "mock",
    label: "Mock Agent",
    description: "Local test agent that simulates an async coding task without external API calls",
    envAllowlist: [],
    buildCommand(req) {
      const script = [
        "const prompt = process.argv[1];",
        "const session = process.argv[2] || 'mock-session-' + Date.now();",
        "setTimeout(() => {",
        "  console.log(JSON.stringify({ session_id: session, result: 'Mock completed: ' + prompt }));",
        "}, 250);",
      ].join(" ");
      return {
        command: process.execPath,
        args: ["-e", script, req.prompt, req.sessionId ?? ""],
      };
    },
    parseOutput: (stdout, stderr) => parseJsonAgentOutput(stdout, stderr, "Mock Agent"),
  },
];

export const AGENT_REGISTRY = new Map<string, AgentAdapter>(
  BUILTIN_ADAPTERS.map((adapter) => [adapter.name, adapter]),
);

export const AGENT_ADAPTERS: Record<string, AgentAdapter> = Object.fromEntries(AGENT_REGISTRY);

export function listAgentAdapters(): AgentAdapter[] {
  return Array.from(AGENT_REGISTRY.values());
}

export function getAgentAdapter(name: string): AgentAdapter | undefined {
  return AGENT_REGISTRY.get(name.trim().toLowerCase());
}

export function isAgentName(value: string): boolean {
  return AGENT_REGISTRY.has(value.trim().toLowerCase());
}

export function resolveWorkingDir(baseDir: string, requestedDir?: string): string {
  if (!requestedDir || !requestedDir.trim()) {
    return resolve(baseDir);
  }
  const expanded = expandHome(requestedDir.trim());
  return resolve(baseDir, expanded);
}
