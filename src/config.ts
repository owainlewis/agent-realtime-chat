import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export interface AppConfig {
  geminiApiKey: string;
  geminiLiveModel: string;
  voiceName: string;
  workspaceDir: string;
  port: number;
  claudePermissionMode: string;
  codexSandboxMode: string;
}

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

export function loadConfig(): AppConfig {
  loadDotEnv();

  const workspaceRaw = process.env.WORKSPACE_DIR?.trim();
  const portRaw = Number.parseInt(process.env.PORT ?? "3000", 10);

  return {
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() ?? "",
    geminiLiveModel:
      process.env.GEMINI_LIVE_MODEL?.trim() || "gemini-2.5-flash-native-audio-preview-12-2025",
    voiceName: process.env.GEMINI_VOICE_NAME?.trim() || "Puck",
    workspaceDir: workspaceRaw ? resolve(expandHome(workspaceRaw)) : process.cwd(),
    port: Number.isNaN(portRaw) ? 3000 : portRaw,
    claudePermissionMode: process.env.CLAUDE_PERMISSION_MODE?.trim() || "acceptEdits",
    codexSandboxMode: process.env.CODEX_SANDBOX_MODE?.trim() || "workspace-write",
  };
}

export function buildChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const extraDirs = [resolve(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const currentPath = baseEnv.PATH ?? "";
  const parts = currentPath.split(":").filter(Boolean);
  for (const dir of extraDirs) {
    if (!parts.includes(dir)) {
      parts.unshift(dir);
    }
  }
  return {
    ...baseEnv,
    PATH: parts.join(":"),
  };
}
