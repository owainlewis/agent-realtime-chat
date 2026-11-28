import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildAgentEnv } from "../src/config.js";
import { WorkspaceContext, isPathWithinRoots, parseSkillFrontmatter } from "../src/context.js";
import { isAllowedHost, isAllowedOrigin } from "../src/server.js";

describe("WorkspaceContext and security", () => {
  it("parses skill YAML frontmatter cleanly", () => {
    const parsed = parseSkillFrontmatter(
      [
        "---",
        "name: linear-triage",
        'description: "Triage Linear issues via MCP"',
        "---",
        "# Linear Triage",
      ].join("\n"),
      "fallback",
    );
    assert.equal(parsed.name, "linear-triage");
    assert.equal(parsed.description, "Triage Linear issues via MCP");
  });

  it("discovers repo-local context and skills and enforces realpath root confinement", () => {
    const root = mkdtempSync(join(tmpdir(), "arc-context-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "arc-outside-"));
    try {
      const workspaceDir = join(root, "workspace");
      const contextDir = join(root, "context");
      const skillDir = join(root, "skills/code-review");
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(contextDir, { recursive: true });
      mkdirSync(skillDir, { recursive: true });

      writeFileSync(join(contextDir, "README.md"), "Ignore readme in briefing");
      writeFileSync(join(contextDir, "profile.md"), "# Profile\nPrefer simple code.");
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: code-review\ndescription: Review diffs\n---\n# Code Review\nCheck bugs.",
      );
      symlinkSync(outsideDir, join(workspaceDir, "escape-link"));

      const ctx = new WorkspaceContext({
        workspaceDir,
        allowedRoots: [workspaceDir],
        reposRoot: null,
        skillsDirs: [join(root, "skills")],
        contextDirs: [contextDir],
        contextFiles: [],
      });

      assert.equal(ctx.snapshot.skills.length, 1);
      assert.equal(ctx.snapshot.skills[0]?.name, "code-review");
      assert.equal(ctx.snapshot.contextEntries.length, 1);
      assert.equal(ctx.snapshot.contextEntries[0]?.label, "profile.md");

      // Resolves valid workspace dir
      const okRes = ctx.resolveRepoDir();
      assert.equal(okRes.ok, true);

      // Blocks parent bridge root, outside dir, symlink escape, and nonexistent path
      assert.equal(ctx.resolveRepoDir(root).ok, false);
      assert.equal(ctx.resolveRepoDir(outsideDir).ok, false);
      assert.equal(ctx.resolveRepoDir(join(workspaceDir, "escape-link")).ok, false);
      assert.equal(ctx.resolveRepoDir(join(workspaceDir, "escape-link/nonexistent")).ok, false);
      assert.equal(isPathWithinRoots(join(workspaceDir, "escape-link"), [workspaceDir]), false);

      // Prompt summary includes repo, skill, and context excerpt
      const prompt = ctx.formatPromptSummary();
      assert.match(prompt, /workspace/);
      assert.match(prompt, /code-review: Review diffs/);
      assert.match(prompt, /Prefer simple code/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("allowlists child agent env and never leaks GEMINI_API_KEY or unrelated tokens", () => {
    const childEnv = buildAgentEnv(["OPENAI_API_KEY"], {
      PATH: "/usr/bin",
      HOME: "/Users/test",
      GEMINI_API_KEY: "gemini-secret",
      ANTHROPIC_API_KEY: "anthropic-secret",
      OPENAI_API_KEY: "openai-secret",
      GITHUB_TOKEN: "gh-secret",
    });
    assert.equal(childEnv.OPENAI_API_KEY, "openai-secret");
    assert.equal(childEnv.HOME, "/Users/test");
    assert.equal(childEnv.GEMINI_API_KEY, undefined);
    assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(childEnv.GITHUB_TOKEN, undefined);
  });

  it("enforces strict localhost Host and non-empty Origin headers", () => {
    assert.equal(isAllowedHost("localhost:3000", 3000), true);
    assert.equal(isAllowedHost("127.0.0.1:3000", 3000), true);
    assert.equal(isAllowedHost("evil.example.com:3000", 3000), false);
    assert.equal(isAllowedHost(undefined, 3000), false);

    assert.equal(isAllowedOrigin("http://localhost:3000", 3000), true);
    assert.equal(isAllowedOrigin("http://127.0.0.1:3000", 3000), true);
    assert.equal(isAllowedOrigin(undefined, 3000), false);
    assert.equal(isAllowedOrigin("https://evil.example.com", 3000), false);
    assert.equal(isAllowedOrigin("http://localhost:9999", 3000), false);
  });
});
