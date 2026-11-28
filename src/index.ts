import { loadConfig } from "./config.js";
import { createAppServer } from "./server.js";
import { TaskManager } from "./task-manager.js";

const config = loadConfig();
const taskManager = new TaskManager({
  workspaceDir: config.workspaceDir,
  claudePermissionMode: config.claudePermissionMode,
  codexSandboxMode: config.codexSandboxMode,
});

const server = createAppServer(config, taskManager);

server.listen(config.port, "127.0.0.1", () => {
  console.log(`agent-realtime-chat listening on http://localhost:${config.port}`);
  console.log(`Model:     ${config.geminiLiveModel}`);
  console.log(`Voice:     ${config.voiceName}`);
  console.log(`Workspace: ${config.workspaceDir}`);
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
