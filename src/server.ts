import { readFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type WebSocket, WebSocketServer } from "ws";
import { AGENT_ADAPTERS, isAgentName } from "./agents.js";
import type { AppConfig } from "./config.js";
import { GeminiLiveBridge } from "./gemini-live.js";
import type { TaskManager } from "./task-manager.js";

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX_PATH = resolve(CURRENT_DIR, "../public/index.html");

interface ClientMessage {
  type: string;
  data?: string;
  text?: string;
  taskId?: string;
  agent?: string;
  prompt?: string;
  cwd?: string;
  voiceName?: string;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function createAppServer(config: AppConfig, taskManager: TaskManager): Server {
  const indexHtml = readFileSync(PUBLIC_INDEX_PATH, "utf8");

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (url === "/" || url === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(indexHtml);
      return;
    }

    if (url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          model: config.geminiLiveModel,
          voiceName: config.voiceName,
          workspaceDir: config.workspaceDir,
          hasApiKey: Boolean(config.geminiApiKey),
          agents: Object.keys(AGENT_ADAPTERS),
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (ws: WebSocket) => {
    let liveBridge: GeminiLiveBridge | null = null;

    const unsubscribeTasks = taskManager.onUpdate((task) => {
      sendJson(ws, { type: "task_update", task });
    });

    sendJson(ws, {
      type: "init",
      config: {
        model: config.geminiLiveModel,
        voiceName: config.voiceName,
        workspaceDir: config.workspaceDir,
        hasApiKey: Boolean(config.geminiApiKey),
        agents: Object.values(AGENT_ADAPTERS).map((a) => ({
          name: a.name,
          label: a.label,
          description: a.description,
        })),
      },
      tasks: taskManager.listTasks(),
    });

    ws.on("message", async (raw: Buffer | string) => {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        return;
      }

      if (msg.type === "start_voice") {
        if (liveBridge) {
          liveBridge.close();
          liveBridge = null;
        }

        const voiceName = msg.voiceName?.trim() || config.voiceName;
        liveBridge = new GeminiLiveBridge(
          {
            apiKey: config.geminiApiKey,
            model: config.geminiLiveModel,
            voiceName,
            workspaceDir: config.workspaceDir,
          },
          taskManager,
          {
            onAudio: (data) => sendJson(ws, { type: "audio", data }),
            onInterrupted: () => sendJson(ws, { type: "interrupted" }),
            onTurnComplete: () => sendJson(ws, { type: "turn_complete" }),
            onTranscript: (role, text) => sendJson(ws, { type: "transcript", role, text }),
            onStatus: (status) => sendJson(ws, { type: "voice_status", status }),
            onError: (message) => sendJson(ws, { type: "error", message }),
          },
        );

        try {
          await liveBridge.connect();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(ws, { type: "error", message });
          sendJson(ws, { type: "voice_status", status: "disconnected" });
          liveBridge = null;
        }
        return;
      }

      if (msg.type === "stop_voice") {
        liveBridge?.close();
        liveBridge = null;
        return;
      }

      if (msg.type === "audio" && typeof msg.data === "string") {
        liveBridge?.sendAudio(msg.data);
        return;
      }

      if (msg.type === "text" && typeof msg.text === "string") {
        if (!liveBridge) {
          sendJson(ws, { type: "error", message: "Start voice session before sending messages." });
          return;
        }
        liveBridge.sendText(msg.text);
        return;
      }

      if (msg.type === "cancel_task" && typeof msg.taskId === "string") {
        taskManager.cancelTask(msg.taskId);
        return;
      }

      if (msg.type === "manual_dispatch" && typeof msg.prompt === "string") {
        const agent = msg.agent && isAgentName(msg.agent) ? msg.agent : "claude";
        taskManager.dispatch({
          agent,
          prompt: msg.prompt,
          cwd: msg.cwd,
        });
      }
    });

    ws.on("close", () => {
      unsubscribeTasks();
      liveBridge?.close();
      liveBridge = null;
    });
  });

  return server;
}
