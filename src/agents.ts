import { resolve } from "node:path";
import { expandHome } from "./config.js";

export type AgentName = string;

export interface AgentRunRequest {
  agent: AgentName;
  prompt: string;
  cwd: string;
  uiDir?: string;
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
  permissionDenied?: boolean;
}

export interface AgentAdapter {
  name: string;
  label: string;
  description: string;
  envAllowlist: string[];
  buildCommand(req: AgentRunRequest): AgentCommand;
  parseOutput(stdout: string, stderr: string): ParsedAgentOutput;
  parseStreamLine?(line: string): string | null;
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

function formatToolActivity(toolName: string, input?: Record<string, unknown>): string {
  const lower = toolName.toLowerCase();
  if (lower === "toolsearch" || lower.includes("tool_search")) return "Loading tools…";
  if (lower.includes("calendar")) return "Checking Google Calendar…";
  if (lower.includes("gmail") || lower.includes("mail")) return "Scanning Gmail inbox…";
  if (lower.includes("linear")) return "Querying Linear issues…";
  if (lower.includes("drive") || lower.includes("docs") || lower.includes("sheets")) {
    return "Reading Google Workspace…";
  }
  if (lower.includes("write") || lower.includes("edit")) {
    const filePath = typeof input?.file_path === "string" ? input.file_path : "";
    if (filePath.includes(".ui/cards") || filePath.includes(".ui/canvas")) {
      return "Updating Live Stage UI…";
    }
    return "Editing workspace files…";
  }
  if (lower.includes("read") || lower.includes("glob") || lower.includes("grep")) {
    return "Inspecting files…";
  }
  if (lower.includes("bash") || lower.includes("command") || lower.includes("shell")) {
    return "Running command…";
  }
  if (lower.includes("web") || lower.includes("search") || lower.includes("fetch")) {
    return "Searching the web…";
  }
  if (lower.includes("browser") || lower.includes("chrome") || lower.includes("playwright")) {
    return "Controlling browser…";
  }
  const clean = toolName
    .replace(/^mcp__[^_]+__/, "")
    .replaceAll("_", " ")
    .trim();
  return clean ? `Using ${clean.slice(0, 36)}…` : "Working…";
}

function extractDeniedActions(parsed: {
  denied_actions?: unknown;
  permission_denials?: unknown;
}): string[] {
  const names: string[] = [];
  if (Array.isArray(parsed.denied_actions)) {
    for (const item of parsed.denied_actions) {
      if (item && typeof item === "object") {
        const rec = item as { display_name?: unknown; action?: unknown };
        const label =
          (typeof rec.display_name === "string" && rec.display_name) ||
          (typeof rec.action === "string" && rec.action);
        if (label) names.push(label);
      }
    }
  }
  if (Array.isArray(parsed.permission_denials)) {
    for (const item of parsed.permission_denials) {
      if (typeof item === "string") {
        names.push(item);
      } else if (item && typeof item === "object") {
        const rec = item as { tool_name?: unknown; name?: unknown };
        const label =
          (typeof rec.tool_name === "string" && rec.tool_name) ||
          (typeof rec.name === "string" && rec.name);
        if (label) names.push(label);
      }
    }
  }
  return Array.from(new Set(names));
}

function parseJsonAgentOutput(
  stdout: string,
  stderr: string,
  fallbackLabel: string,
): ParsedAgentOutput {
  const trimmed = stdout.trim();
  if (trimmed) {
    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const candidates = lines.length > 1 ? [...lines.reverse(), trimmed] : [trimmed];
    let fallbackSessionId: string | undefined;

    for (const candidate of candidates) {
      if (!candidate.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(candidate) as {
          type?: unknown;
          status?: unknown;
          is_error?: unknown;
          result?: unknown;
          message?: unknown;
          text?: unknown;
          response?: unknown;
          error?: unknown;
          session_id?: unknown;
          sessionId?: unknown;
          conversation_id?: unknown;
          conversationId?: unknown;
          denied_actions?: unknown;
          permission_denials?: unknown;
        };

        const sessionId =
          sanitizeSessionId(parsed.session_id) ??
          sanitizeSessionId(parsed.sessionId) ??
          sanitizeSessionId(parsed.conversation_id) ??
          sanitizeSessionId(parsed.conversationId);
        if (sessionId && !fallbackSessionId) {
          fallbackSessionId = sessionId;
        }

        // For Claude stream-json, skip non-result events unless no result event exists.
        if (
          lines.length > 1 &&
          typeof parsed.type === "string" &&
          parsed.type !== "result" &&
          parsed.result === undefined
        ) {
          continue;
        }

        const nonEmpty = (val: unknown): string | undefined =>
          typeof val === "string" && val.trim().length > 0 ? val : undefined;

        const denied = extractDeniedActions(parsed);
        const resultText =
          nonEmpty(parsed.result) ??
          nonEmpty(parsed.response) ??
          nonEmpty(parsed.message) ??
          nonEmpty(parsed.text) ??
          nonEmpty(parsed.error);

        if (resultText !== undefined) {
          return {
            summary: truncateText(resultText),
            sessionId: sessionId ?? fallbackSessionId,
            permissionDenied: parsed.is_error === true || parsed.status === "ERROR",
          };
        }

        if (denied.length > 0) {
          return {
            summary: `${fallbackLabel} blocked headless permission for: ${denied.join(", ")}. Allow these tools in ${fallbackLabel} settings or switch harness.`,
            sessionId: sessionId ?? fallbackSessionId,
            permissionDenied: true,
          };
        }
      } catch {
        // Not valid JSON; keep scanning.
      }
    }

    if (stderr.trim()) {
      return { summary: truncateText(stderr), sessionId: fallbackSessionId };
    }
    return { summary: truncateText(trimmed), sessionId: fallbackSessionId };
  }
  return { summary: truncateText(stderr || `${fallbackLabel} finished with no output.`) };
}

function parseClaudeStreamLine(line: string): string | null {
  if (!line.startsWith("{")) return null;
  try {
    const event = JSON.parse(line) as {
      type?: unknown;
      subtype?: unknown;
      message?: {
        content?: Array<{ type?: unknown; name?: unknown; input?: Record<string, unknown> }>;
      };
    };
    if (event.type === "system" && event.subtype === "init") {
      return "Connected to tools…";
    }
    if (event.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block.type === "tool_use" && typeof block.name === "string") {
          return formatToolActivity(block.name, block.input);
        }
      }
    }
  } catch {
    // Ignore non-JSON lines.
  }
  return null;
}

function parseCodexStreamLine(line: string): string | null {
  if (!line.startsWith("{")) return null;
  try {
    const event = JSON.parse(line) as {
      type?: unknown;
      item?: { type?: unknown; tool?: unknown; command?: unknown };
    };
    if (event.type === "thread.started") return "Starting Codex session…";
    if (event.type === "item.started" || event.type === "item.completed") {
      const itemType = typeof event.item?.type === "string" ? event.item.type : "";
      if (itemType === "command_execution") return "Running command…";
      if (itemType === "file_change") return "Updating files…";
      if (itemType === "web_search") return "Searching the web…";
      if (itemType === "mcp_tool_call") {
        const toolName = typeof event.item?.tool === "string" ? event.item.tool : "mcp";
        return formatToolActivity(toolName);
      }
    }
  } catch {
    // Ignore non-JSON lines.
  }
  return null;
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
    description: "Anthropic Claude Code CLI (streaming progress, --resume, MCP, and skills)",
    envAllowlist: [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ],
    buildCommand(req) {
      const args = ["-p", "--output-format", "stream-json", "--verbose"];
      if (isValidModelName(req.claudeModel)) {
        args.push("--model", req.claudeModel);
      }
      if (req.claudePermissionMode) {
        args.push("--permission-mode", req.claudePermissionMode);
      }
      if (req.claudeAllowedTools && req.claudeAllowedTools.length > 0) {
        args.push("--allowed-tools", req.claudeAllowedTools.join(","));
      }
      if (req.uiDir && resolve(req.uiDir) !== resolve(req.cwd)) {
        args.push("--add-dir", req.uiDir);
      }
      if (isValidSessionId(req.sessionId)) {
        args.push("--resume", req.sessionId);
      }
      args.push("--", req.prompt);
      return { command: "claude", args };
    },
    parseStreamLine: parseClaudeStreamLine,
    parseOutput: (stdout, stderr) => parseJsonAgentOutput(stdout, stderr, "Claude Code"),
  },
  {
    name: "codex",
    label: "OpenAI Codex",
    description: "OpenAI Codex CLI (kernel sandbox + thread resume + MCP)",
    envAllowlist: ["OPENAI_API_KEY", "CODEX_HOME"],
    buildCommand(req) {
      // -C and -s belong on `codex exec` BEFORE the `resume` subcommand.
      if (isValidSessionId(req.sessionId)) {
        return {
          command: "codex",
          args: [
            "exec",
            "-C",
            req.cwd,
            "-s",
            req.codexSandboxMode,
            "resume",
            req.sessionId,
            "--json",
            "--skip-git-repo-check",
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
    parseStreamLine: parseCodexStreamLine,
    parseOutput: parseCodexOutput,
  },
  {
    name: "agy",
    label: "Antigravity (agy)",
    description: "Google Antigravity CLI (built-in --sandbox, --resume, MCP, and plugins)",
    envAllowlist: ["AGY_ACCOUNT", "GOOGLE_API_KEY"],
    buildCommand(req) {
      // agy's -p takes the next argv element as its prompt, so attach the prompt
      // with "=". A bare "-p <prompt>" would swallow the next flag.
      const args = ["--output-format", "json", "--sandbox"];
      if (req.agyMode) {
        args.push("--mode", req.agyMode);
      }
      if (req.uiDir && resolve(req.uiDir) !== resolve(req.cwd)) {
        args.push("--add-dir", req.uiDir);
      }
      if (isValidSessionId(req.sessionId)) {
        args.push("--resume", req.sessionId);
      }
      args.push(`-p=${req.prompt}`);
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
    description: "Local test agent that simulates an async task without external API calls",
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
