import { readFileSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type WebSocket, WebSocketServer } from "ws";
import { AGENT_ADAPTERS, isAgentName } from "./agents.js";
import type { AppConfig, VoiceProviderName } from "./config.js";
import type { WorkspaceContext } from "./context.js";
import { GeminiLiveBridge } from "./gemini-live.js";
import { OpenAIRealtimeBridge } from "./openai-realtime.js";
import type { TaskManager } from "./task-manager.js";
import type { VoiceBridge, VoiceBridgeCallbacks } from "./voice-tools.js";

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
  provider?: string;
  voiceName?: string;
  requestId?: string;
  ok?: boolean;
  message?: string;
  enabled?: boolean;
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return true;
  const allowed = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);
  return allowed.has(origin);
}

function createVoiceBridge(
  provider: VoiceProviderName,
  voiceName: string | undefined,
  config: AppConfig,
  taskManager: TaskManager,
  workspaceContext: WorkspaceContext,
  callbacks: VoiceBridgeCallbacks,
): VoiceBridge {
  if (provider === "openai") {
    return new OpenAIRealtimeBridge(
      {
        apiKey: config.openaiApiKey,
        model: config.openaiRealtimeModel,
        voiceName: voiceName?.trim() || config.openaiVoiceName,
        workspaceDir: config.workspaceDir,
      },
      taskManager,
      workspaceContext,
      callbacks,
    );
  }

  return new GeminiLiveBridge(
    {
      apiKey: config.geminiApiKey,
      model: config.geminiLiveModel,
      voiceName: voiceName?.trim() || config.voiceName,
      workspaceDir: config.workspaceDir,
      silenceDurationMs: config.silenceDurationMs,
      thinkingBudget: config.thinkingBudget,
    },
    taskManager,
    workspaceContext,
    callbacks,
  );
}

export function createAppServer(
  config: AppConfig,
  taskManager: TaskManager,
  workspaceContext: WorkspaceContext,
): Server {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "/";
    if (url === "/" || url === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(PUBLIC_INDEX_PATH, "utf8"));
      return;
    }

    if (url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          defaultVoiceProvider: config.defaultVoiceProvider,
          providers: {
            gemini: {
              configured: Boolean(config.geminiApiKey),
              model: config.geminiLiveModel,
              voiceName: config.voiceName,
              inputSampleRate: 16000,
              supportsScreenVision: true,
            },
            openai: {
              configured: Boolean(config.openaiApiKey),
              model: config.openaiRealtimeModel,
              voiceName: config.openaiVoiceName,
              inputSampleRate: 24000,
              supportsScreenVision: false,
            },
          },
          workspaceDir: config.workspaceDir,
          requireApproval: taskManager.requireApproval,
          repoCount: workspaceContext.snapshot.repos.length,
          skillCount: workspaceContext.snapshot.skills.length,
          agents: Object.keys(AGENT_ADAPTERS),
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  const wss = new WebSocketServer({
    server,
    path: "/ws",
    verifyClient: (info: { origin?: string }) => isAllowedOrigin(info.origin, config.port),
  });

  wss.on("connection", (ws: WebSocket) => {
    let liveBridge: VoiceBridge | null = null;
    const pendingScreenRequests = new Map<
      string,
      (res: { ok: boolean; message: string }) => void
    >();
    let screenReqCounter = 1;

    const requestScreenCapture = (): Promise<{ ok: boolean; message: string }> => {
      return new Promise((resolveCapture) => {
        const requestId = `scr-${screenReqCounter++}`;
        const timer = setTimeout(() => {
          pendingScreenRequests.delete(requestId);
          resolveCapture({
            ok: false,
            message: "Screen capture timed out. Ask the user to click Link screen first.",
          });
        }, 4000);

        pendingScreenRequests.set(requestId, (result) => {
          clearTimeout(timer);
          resolveCapture(result);
        });

        sendJson(ws, { type: "request_screen_capture", requestId });
      });
    };

    const unsubscribeTasks = taskManager.onUpdate((task) => {
      sendJson(ws, { type: "task_update", task });
    });

    sendJson(ws, {
      type: "init",
      config: {
        defaultVoiceProvider: config.defaultVoiceProvider,
        providers: {
          gemini: {
            label: "Gemini Live",
            configured: Boolean(config.geminiApiKey),
            model: config.geminiLiveModel,
            defaultVoice: config.voiceName,
            voices: ["Puck", "Charon", "Kore", "Fenrir", "Aoede"],
            inputSampleRate: 16000,
            supportsScreenVision: true,
          },
          openai: {
            label: "OpenAI Realtime",
            configured: Boolean(config.openaiApiKey),
            model: config.openaiRealtimeModel,
            defaultVoice: config.openaiVoiceName,
            voices: [
              "ash",
              "alloy",
              "ballad",
              "coral",
              "echo",
              "marin",
              "sage",
              "shimmer",
              "verse",
            ],
            inputSampleRate: 24000,
            supportsScreenVision: false,
          },
        },
        workspaceDir: config.workspaceDir,
        requireApproval: taskManager.requireApproval,
        repos: workspaceContext.snapshot.repos.map((r) => r.name),
        skills: workspaceContext.snapshot.skills.map((s) => s.name),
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

        const provider: VoiceProviderName =
          msg.provider === "openai"
            ? "openai"
            : msg.provider === "gemini"
              ? "gemini"
              : config.defaultVoiceProvider;

        liveBridge = createVoiceBridge(
          provider,
          msg.voiceName,
          config,
          taskManager,
          workspaceContext,
          {
            onAudio: (data) => sendJson(ws, { type: "audio", data }),
            onInterrupted: () => sendJson(ws, { type: "interrupted" }),
            onTurnComplete: () => sendJson(ws, { type: "turn_complete" }),
            onTranscript: (role, text) => sendJson(ws, { type: "transcript", role, text }),
            onStatus: (status) => sendJson(ws, { type: "voice_status", status, provider }),
            onError: (message) => sendJson(ws, { type: "error", message }),
            onRequestScreenCapture: requestScreenCapture,
          },
        );

        try {
          await liveBridge.connect();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(ws, { type: "error", message });
          sendJson(ws, { type: "voice_status", status: "disconnected", provider });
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

      if (msg.type === "screen_frame") {
        if (typeof msg.data === "string" && liveBridge) {
          liveBridge.sendImageFrame(msg.data, msg.text);
        }
        if (msg.requestId && pendingScreenRequests.has(msg.requestId)) {
          const resolver = pendingScreenRequests.get(msg.requestId);
          pendingScreenRequests.delete(msg.requestId);
          resolver?.({
            ok: msg.ok !== false && Boolean(msg.data),
            message:
              msg.message ??
              (msg.data
                ? "Fresh screenshot sent to the live session."
                : "No screen is linked. Ask the user to click Link screen."),
          });
        }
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

      if (msg.type === "set_require_approval" && typeof msg.enabled === "boolean") {
        taskManager.setRequireApproval(msg.enabled);
        sendJson(ws, { type: "approval_mode", enabled: taskManager.requireApproval });
        return;
      }

      if (msg.type === "approve_task" && typeof msg.taskId === "string") {
        taskManager.approveTask(msg.taskId);
        return;
      }

      if (msg.type === "reject_task" && typeof msg.taskId === "string") {
        taskManager.rejectTask(msg.taskId);
        return;
      }

      if (msg.type === "cancel_task" && typeof msg.taskId === "string") {
        taskManager.cancelTask(msg.taskId);
        return;
      }

      if (msg.type === "manual_dispatch" && typeof msg.prompt === "string") {
        const agent = msg.agent && isAgentName(msg.agent) ? msg.agent : "claude";
        const resolvedRepo = workspaceContext.resolveRepoDir(msg.cwd);
        if (!resolvedRepo.ok) {
          sendJson(ws, { type: "error", message: resolvedRepo.error });
          return;
        }
        taskManager.dispatch({
          agent,
          prompt: msg.prompt,
          cwd: resolvedRepo.path,
          bypassApproval: true,
        });
      }
    });

    ws.on("close", () => {
      unsubscribeTasks();
      for (const resolvePending of pendingScreenRequests.values()) {
        resolvePending({ ok: false, message: "Browser disconnected." });
      }
      pendingScreenRequests.clear();
      liveBridge?.close();
      liveBridge = null;
    });
  });

  return server;
}
