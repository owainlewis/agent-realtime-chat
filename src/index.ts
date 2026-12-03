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
  allowedRoots: workspaceContext.snapshot.allowedRoots,
  defaultAgent: config.defaultAgent,
  claudePermissionMode: config.claudePermissionMode,
  claudeModel: config.claudeModel,
  claudeAllowedTools: config.claudeAllowedTools,
  codexSandboxMode: config.codexSandboxMode,
  agyMode: config.agyMode,
  requireApproval: config.requireApproval,
  taskTimeoutMs: config.taskTimeoutMs,
  maxConcurrentTasks: config.maxConcurrentTasks,
});

const server = createAppServer(config, taskManager, workspaceContext);

server.listen(config.port, "127.0.0.1", () => {
  console.log(`agent-realtime-chat listening on http://localhost:${config.port}`);
  console.log(
    `Voice:     default=${config.defaultVoiceProvider} | gemini=${config.geminiApiKey ? config.geminiLiveModel : "unconfigured"} | openai=${config.openaiApiKey ? config.openaiRealtimeModel : "unconfigured"}`,
  );
  console.log(`Harness:   default=${taskManager.defaultAgent}`);
  console.log(`Workspace: ${config.workspaceDir}`);
  console.log(`Approval:  ${config.requireApproval ? "required before dispatch" : "auto-run"}`);
  console.log(
    `Context:   ${workspaceContext.snapshot.repos.length} repos, ${workspaceContext.snapshot.skills.length} skills, ${workspaceContext.snapshot.contextEntries.length} context files`,
  );
  if (!config.geminiApiKey && !config.openaiApiKey) {
    console.warn("Warning: Set GEMINI_API_KEY and/or OPENAI_API_KEY in .env to enable voice.");
  }
});

function handleShutdown(): void {
  taskManager.shutdown();
  server.close(() => process.exit(0));
}

process.on("SIGINT", handleShutdown);
process.on("SIGTERM", handleShutdown);
