import { existsSync, mkdirSync, readFileSync, rmSync, watch } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type WebSocket, WebSocketServer } from "ws";
import { isAgentName, listAgentAdapters } from "./agents.js";
import type { AppConfig, VoiceProviderName } from "./config.js";
import type { WorkspaceContext } from "./context.js";
import { GeminiLiveBridge } from "./gemini-live.js";
import { OpenAIRealtimeBridge } from "./openai-realtime.js";
import type { TaskManager } from "./task-manager.js";
import { LiveCardStore } from "./ui-cards.js";
import { type VoiceBridge, type VoiceBridgeCallbacks, buildBackendPrompt } from "./voice-tools.js";

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const PUBLIC_INDEX_PATH = resolve(CURRENT_DIR, "../public/index.html");

interface ClientMessage {
  type: string;
  data?: string;
  text?: string;
  taskId?: string;
  cardId?: string;
  agent?: string;
  prompt?: string;
  skill?: string;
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

export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const allowed = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  return allowed.has(host.toLowerCase());
}

export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (!origin) return false;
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
  const MAX_CANVAS_BYTES = 256_000;
  const uiDir = join(config.workspaceDir, ".ui");
  const canvasFile = join(uiDir, "canvas.html");
  mkdirSync(uiDir, { recursive: true });
  const cardStore = new LiveCardStore(uiDir);

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!isAllowedHost(req.headers.host, config.port)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden host");
      return;
    }

    const url = req.url ?? "/";
    if (url === "/" || url === "/index.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(readFileSync(PUBLIC_INDEX_PATH, "utf8"));
      return;
    }

    if (url === "/health") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(
        JSON.stringify({
          ok: true,
          defaultVoiceProvider: config.defaultVoiceProvider,
          defaultAgent: taskManager.defaultAgent,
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
          cardCount: cardStore.listCards().length,
          agents: listAgentAdapters().map((a) => a.name),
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
    verifyClient: (info: { origin?: string; req: IncomingMessage }) =>
      isAllowedHost(info.req.headers.host, config.port) &&
      isAllowedOrigin(info.origin, config.port),
  });

  const broadcast = (payload: Record<string, unknown>) => {
    for (const client of wss.clients) {
      sendJson(client, payload);
    }
  };

  const readCanvasHtml = (): string | null => {
    if (!existsSync(canvasFile)) return null;
    try {
      const raw = readFileSync(canvasFile, "utf8");
      if (!raw.trim()) return null;
      return raw.length > MAX_CANVAS_BYTES ? raw.slice(0, MAX_CANVAS_BYTES) : raw;
    } catch {
      return null;
    }
  };

  let canvasTimer: ReturnType<typeof setTimeout> | null = null;
  const canvasWatcher = watch(uiDir, (_eventType, filename) => {
    if (filename && filename !== "canvas.html") return;
    if (canvasTimer) clearTimeout(canvasTimer);
    canvasTimer = setTimeout(() => {
      canvasTimer = null;
      broadcast({
        type: "canvas_update",
        html: readCanvasHtml(),
        updatedAt: Date.now(),
      });
    }, 120);
  });

  cardStore.watch((cards) => {
    broadcast({
      type: "cards_update",
      cards,
      updatedAt: Date.now(),
    });
  });

  server.on("close", () => {
    if (canvasTimer) clearTimeout(canvasTimer);
    canvasWatcher.close();
    cardStore.close();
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
        defaultAgent: taskManager.defaultAgent,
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
        agents: listAgentAdapters().map((a) => ({
          name: a.name,
          label: a.label,
          description: a.description,
        })),
      },
      tasks: taskManager.listTasks(),
      cards: cardStore.listCards(),
      canvasHtml: readCanvasHtml(),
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

        // Refresh context/, skills/, and repos so newly synced briefings load automatically.
        workspaceContext.refresh();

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

      if (msg.type === "clear_canvas") {
        try {
          if (existsSync(canvasFile)) rmSync(canvasFile, { force: true });
        } catch {
          // Ignore unlink errors.
        }
        broadcast({ type: "canvas_update", html: null, updatedAt: Date.now() });
        return;
      }

      if (msg.type === "dismiss_card" && typeof msg.cardId === "string") {
        cardStore.removeCard(msg.cardId);
        broadcast({ type: "cards_update", cards: cardStore.listCards(), updatedAt: Date.now() });
        return;
      }

      if (msg.type === "clear_cards") {
        cardStore.clearCards();
        broadcast({ type: "cards_update", cards: [], updatedAt: Date.now() });
        return;
      }

      if (msg.type === "set_require_approval" && typeof msg.enabled === "boolean") {
        taskManager.setRequireApproval(msg.enabled);
        broadcast({ type: "approval_mode", enabled: taskManager.requireApproval });
        return;
      }

      if (msg.type === "set_default_agent" && typeof msg.agent === "string") {
        if (taskManager.setDefaultAgent(msg.agent)) {
          broadcast({ type: "default_agent", agent: taskManager.defaultAgent });
        }
        return;
      }

      if (msg.type === "approve_task" && typeof msg.taskId === "string") {
        const res = taskManager.approveTask(msg.taskId);
        if (!res.ok) {
          sendJson(ws, { type: "error", message: res.message });
        }
        return;
      }

      if (msg.type === "reject_task" && typeof msg.taskId === "string") {
        const res = taskManager.rejectTask(msg.taskId);
        if (!res.ok) {
          sendJson(ws, { type: "error", message: res.message });
        }
        return;
      }

      if (msg.type === "cancel_task" && typeof msg.taskId === "string") {
        const res = taskManager.cancelTask(msg.taskId);
        if (!res.ok) {
          sendJson(ws, { type: "error", message: res.message });
        }
        return;
      }

      if (msg.type === "manual_dispatch" && typeof msg.prompt === "string") {
        const rawPrompt = msg.prompt.trim();
        if (!rawPrompt) return;
        const agent =
          msg.agent && isAgentName(msg.agent) ? msg.agent.toLowerCase() : taskManager.defaultAgent;
        const resolvedRepo = workspaceContext.resolveRepoDir(msg.cwd);
        if (!resolvedRepo.ok) {
          sendJson(ws, { type: "error", message: resolvedRepo.error });
          return;
        }
        const { prompt, resolvedSkill } = buildBackendPrompt(
          rawPrompt,
          workspaceContext,
          typeof msg.skill === "string" ? msg.skill : undefined,
        );
        try {
          taskManager.dispatch({
            agent,
            prompt,
            displayPrompt: rawPrompt,
            cwd: resolvedRepo.path,
            skill: resolvedSkill,
            bypassApproval: true,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          sendJson(ws, { type: "error", message });
        }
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
