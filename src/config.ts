import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export type VoiceProviderName = "gemini" | "openai";

export interface AppConfig {
  projectRoot: string;
  defaultVoiceProvider: VoiceProviderName;
  defaultAgent: string;
  geminiApiKey: string;
  geminiLiveModel: string;
  voiceName: string;
  openaiApiKey: string;
  openaiRealtimeModel: string;
  openaiVoiceName: string;
  workspaceDir: string;
  allowedRoots: string[];
  reposRoot: string | null;
  skillsDirs: string[];
  contextDirs: string[];
  contextFiles: string[];
  requireApproval: boolean;
  silenceDurationMs: number | null;
  thinkingBudget: number | null;
  taskTimeoutMs: number;
  maxConcurrentTasks: number;
  port: number;
  claudePermissionMode: string;
  claudeModel: string;
  claudeAllowedTools: string[];
  codexSandboxMode: string;
  agyMode: string;
}

const BASE_ENV_KEYS = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
];

export function loadDotEnv(filePath = resolve(process.cwd(), ".env")): void {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/")) return resolve(homedir(), inputPath.slice(2));
  return inputPath;
}

function parseCsvPaths(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(expandHome(entry)));
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

export function loadConfig(): AppConfig {
  const projectRoot = process.cwd();
  loadDotEnv(resolve(projectRoot, ".env"));

  // Default target workspace to ./workspace (isolated from bridge src/ and .env).
  const workspaceRaw = process.env.WORKSPACE_DIR?.trim();
  const workspaceDir = workspaceRaw
    ? resolve(expandHome(workspaceRaw))
    : resolve(projectRoot, "workspace");

  if (!workspaceRaw && !existsSync(workspaceDir)) {
    mkdirSync(workspaceDir, { recursive: true });
  }

  const reposRootRaw = process.env.REPOS_ROOT?.trim();
  const reposRoot = reposRootRaw ? resolve(expandHome(reposRootRaw)) : null;

  const extraAllowedRoots = parseCsvPaths(process.env.ALLOWED_ROOTS);
  const allowedRoots = Array.from(
    new Set([workspaceDir, ...(reposRoot ? [reposRoot] : []), ...extraAllowedRoots]),
  );

  // Repo-local ./skills plus any extra SKILLS_DIRS configured in .env.
  const localSkillsDir = resolve(projectRoot, "skills");
  const workspaceSkillsDir = resolve(workspaceDir, ".claude/skills");
  const extraSkillsDirs = parseCsvPaths(process.env.SKILLS_DIRS);
  const skillsDirs = Array.from(
    new Set([localSkillsDir, workspaceSkillsDir, ...extraSkillsDirs].filter(existsSync)),
  );

  // Repo-local ./context plus any extra CONTEXT_DIRS configured in .env.
  const localContextDir = resolve(projectRoot, "context");
  const extraContextDirs = parseCsvPaths(process.env.CONTEXT_DIRS);
  const contextDirs = Array.from(
    new Set([localContextDir, ...extraContextDirs].filter(existsSync)),
  );

  const contextFiles = parseCsvPaths(process.env.CONTEXT_FILES).filter(existsSync);

  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  const openaiApiKey = process.env.OPENAI_API_KEY?.trim() ?? "";

  const providerEnv = process.env.VOICE_PROVIDER?.trim().toLowerCase();
  const defaultVoiceProvider: VoiceProviderName =
    providerEnv === "openai"
      ? "openai"
      : providerEnv === "gemini"
        ? "gemini"
        : !geminiApiKey && openaiApiKey
          ? "openai"
          : "gemini";

  const portRaw = Number.parseInt(process.env.PORT ?? "3000", 10);
  const silenceEnv = process.env.SILENCE_DURATION_MS?.trim();
  const silenceRaw = silenceEnv ? Number.parseInt(silenceEnv, 10) : Number.NaN;
  const thinkingRaw = process.env.THINKING_BUDGET?.trim();
  const parsedThinking =
    thinkingRaw !== undefined && thinkingRaw !== "" ? Number.parseInt(thinkingRaw, 10) : Number.NaN;

  return {
    projectRoot,
    defaultVoiceProvider,
    defaultAgent: process.env.DEFAULT_AGENT?.trim().toLowerCase() || "claude",
    geminiApiKey,
    geminiLiveModel: process.env.GEMINI_LIVE_MODEL?.trim() || "gemini-3.1-flash-live-preview",
    voiceName: process.env.GEMINI_VOICE_NAME?.trim() || "Puck",
    openaiApiKey,
    openaiRealtimeModel: process.env.OPENAI_REALTIME_MODEL?.trim() || "gpt-realtime",
    openaiVoiceName: process.env.OPENAI_VOICE_NAME?.trim() || "ash",
    workspaceDir,
    allowedRoots,
    reposRoot,
    skillsDirs,
    contextDirs,
    contextFiles,
    requireApproval: parseBoolean(process.env.REQUIRE_APPROVAL, true),
    silenceDurationMs: Number.isNaN(silenceRaw) ? null : Math.max(300, silenceRaw),
    thinkingBudget: Number.isNaN(parsedThinking) ? null : parsedThinking,
    taskTimeoutMs: 600_000,
    maxConcurrentTasks: 4,
    port: Number.isNaN(portRaw) ? 3000 : portRaw,
    claudePermissionMode: process.env.CLAUDE_PERMISSION_MODE?.trim() || "auto",
    claudeModel: process.env.CLAUDE_MODEL?.trim() || "haiku",
    claudeAllowedTools: (process.env.CLAUDE_ALLOWED_TOOLS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
    codexSandboxMode: process.env.CODEX_SANDBOX_MODE?.trim() || "workspace-write",
    agyMode: process.env.AGY_MODE?.trim() ?? "",
  };
}

/**
 * Build a minimal, allowlisted child environment for a coding agent.
 * Prevents leaking GEMINI_API_KEY or unrelated tokens into spawned processes.
 */
export function buildAgentEnv(
  allowlist: string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const extraDirs = [resolve(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const currentPath = baseEnv.PATH ?? "";
  const parts = currentPath.split(":").filter(Boolean);
  for (const dir of extraDirs) {
    if (!parts.includes(dir)) {
      parts.unshift(dir);
    }
  }

  const env: NodeJS.ProcessEnv = {
    PATH: parts.join(":"),
  };

  const allowedKeys = new Set([...BASE_ENV_KEYS, ...allowlist]);
  // Never pass GEMINI_API_KEY to child agents unless explicitly allowlisted by that adapter.
  for (const key of allowedKeys) {
    const val = baseEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }

  return env;
}
