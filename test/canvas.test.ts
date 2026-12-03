import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.js";
import { WorkspaceContext } from "../src/context.js";
import { createAppServer } from "../src/server.js";
import { TaskManager } from "../src/task-manager.js";

describe("Live Stage cards & Canvas watcher", () => {
  it("broadcasts live cards, canvas updates, harness switching, and immediate manual dispatch", async () => {
    const tempWorkspace = mkdtempSync(join(tmpdir(), "arc-canvas-"));
    const baseConfig = loadConfig();

    const ctx = new WorkspaceContext({
      workspaceDir: tempWorkspace,
      allowedRoots: [tempWorkspace],
      reposRoot: null,
      skillsDirs: [],
      contextDirs: [],
      contextFiles: [],
    });

    const tm = new TaskManager({
      workspaceDir: tempWorkspace,
      allowedRoots: [tempWorkspace],
      claudePermissionMode: "auto",
      codexSandboxMode: "workspace-write",
      requireApproval: true,
      silentAudit: true,
    });

    const probeServer = createAppServer(
      { ...baseConfig, workspaceDir: tempWorkspace, allowedRoots: [tempWorkspace], port: 0 },
      tm,
      ctx,
    );
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const port = (probeServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const server = createAppServer(
      { ...baseConfig, workspaceDir: tempWorkspace, allowedRoots: [tempWorkspace], port },
      tm,
      ctx,
    );
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      origin: `http://127.0.0.1:${port}`,
    });

    const received: Record<string, unknown>[] = [];
    const waitForType = (predicate: (msg: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), 3000);
        const check = () => {
          const hit = received.find(predicate);
          if (hit) {
            clearTimeout(timer);
            resolve(hit);
          }
        };
        ws.on("message", (raw) => {
          received.push(JSON.parse(raw.toString()) as Record<string, unknown>);
          check();
        });
        check();
      });

    try {
      const initMsg = await waitForType((m) => m.type === "init");
      assert.equal(initMsg.canvasHtml, null);
      assert.deepEqual(initMsg.cards, []);

      // 1. Live structured cards watcher
      const cardsDir = join(tempWorkspace, ".ui", "cards");
      mkdirSync(cardsDir, { recursive: true });
      const cardUpdatePromise = waitForType(
        (m) =>
          m.type === "cards_update" &&
          Array.isArray(m.cards) &&
          (m.cards as { id?: string }[]).some((c) => c.id === "calendar"),
      );
      writeFileSync(
        join(cardsDir, "calendar.json"),
        JSON.stringify({
          id: "calendar",
          kind: "schedule",
          title: "Today's Schedule",
          source: "Google Calendar",
          items: [{ time: "1:30 PM", title: "1:1 Sync", status: "next" }],
        }),
      );
      const cardMsg = await cardUpdatePromise;
      const cards = cardMsg.cards as { id: string; title: string }[];
      assert.equal(cards[0]?.title, "Today's Schedule");

      // Dismiss card cleanly
      const dismissPromise = waitForType(
        (m) => m.type === "cards_update" && Array.isArray(m.cards) && m.cards.length === 0,
      );
      ws.send(JSON.stringify({ type: "dismiss_card", cardId: "calendar" }));
      await dismissPromise;
      assert.equal(existsSync(join(cardsDir, "calendar.json")), false);

      // 2. Switching default harness live
      const agentSwitchPromise = waitForType(
        (m) => m.type === "default_agent" && m.agent === "codex",
      );
      ws.send(JSON.stringify({ type: "set_default_agent", agent: "codex" }));
      await agentSwitchPromise;
      assert.equal(tm.defaultAgent, "codex");

      // 3. Manual dispatch bypasses approval even when requireApproval is true
      const taskDonePromise = waitForType(
        (m) =>
          m.type === "task_update" &&
          (m.task as { status?: string; agent?: string })?.status === "completed",
      );
      ws.send(
        JSON.stringify({
          type: "manual_dispatch",
          agent: "mock",
          prompt: "Check live card protocol",
        }),
      );
      await taskDonePromise;

      // 4. Custom HTML canvas watcher
      const canvasDir = join(tempWorkspace, ".ui");
      const html = "<html><body><h1>Linear Board</h1></body></html>";
      const updatePromise = waitForType(
        (m) => m.type === "canvas_update" && typeof m.html === "string",
      );
      writeFileSync(join(canvasDir, "canvas.html"), html);
      const updateMsg = await updatePromise;
      assert.equal(updateMsg.html, html);

      const clearPromise = waitForType((m) => m.type === "canvas_update" && m.html === null);
      ws.send(JSON.stringify({ type: "clear_canvas" }));
      await clearPromise;
      assert.equal(existsSync(join(canvasDir, "canvas.html")), false);
    } finally {
      ws.close();
      tm.shutdown();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tempWorkspace, { recursive: true, force: true });
    }
  });
});
