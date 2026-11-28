import { loadConfig } from "./config.js";
import { WorkspaceContext } from "./context.js";
import { createAppServer } from "./server.js";
import { TaskManager } from "./task-manager.js";

const config = loadConfig();
const workspaceContext = new WorkspaceContext({
  workspaceDir: config.workspaceDir,
  allowedRoots: config.allowedRoots,
  reposRoot: config.reposRoot,
  skillsDirs: config.skillsDirs,
  contextDirs: config.contextDirs,
  contextFiles: config.contextFiles,
});

const taskManager = new TaskManager({
  workspaceDir: config.workspaceDir,
  claudePermissionMode: config.claudePermissionMode,
  codexSandboxMode: config.codexSandboxMode,
  requireApproval: config.requireApproval,
});

const server = createAppServer(config, taskManager, workspaceContext);

server.listen(config.port, "127.0.0.1", () => {
  console.log(`agent-realtime-chat listening on http://localhost:${config.port}`);
  console.log(`Model:     ${config.geminiLiveModel}`);
  console.log(
    `Voice:     ${config.voiceName} (VAD: ${config.silenceDurationMs ? `${config.silenceDurationMs}ms` : "Gemini default"})`,
  );
  console.log(`Workspace: ${config.workspaceDir}`);
  console.log(`Approval:  ${config.requireApproval ? "required before dispatch" : "auto-run"}`);
  console.log(
    `Context:   ${workspaceContext.snapshot.repos.length} repos, ${workspaceContext.snapshot.skills.length} skills, ${workspaceContext.snapshot.contextSnippets.length} context files`,
  );
  if (!config.geminiApiKey) {
    console.warn("Warning: GEMINI_API_KEY is not set. Add it to .env to enable Gemini Live.");
  }
});

function handleShutdown(): void {
  taskManager.shutdown();
  server.close(() => process.exit(0));
}

process.on("SIGINT", handleShutdown);
process.on("SIGTERM", handleShutdown);
