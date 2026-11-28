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

describe("Live Canvas watcher", () => {
  it("broadcasts workspace/.ui/canvas.html updates and clears cleanly", async () => {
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
      requireApproval: false,
      silentAudit: true,
    });

    // Bind to an ephemeral port first to get a free port number.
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

      const canvasDir = join(tempWorkspace, ".ui");
      mkdirSync(canvasDir, { recursive: true });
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
