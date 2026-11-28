import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildChildEnv } from "../src/config.js";
import { WorkspaceContext, parseSkillFrontmatter } from "../src/context.js";
import { isAllowedOrigin } from "../src/server.js";

describe("WorkspaceContext and security", () => {
  it("parses skill YAML frontmatter cleanly", () => {
    const parsed = parseSkillFrontmatter(
      [
        "---",
        "name: yt-title",
        'description: "Write or review YouTube video titles"',
        "---",
        "# YouTube title",
      ].join("\n"),
      "fallback",
    );
    assert.equal(parsed.name, "yt-title");
    assert.equal(parsed.description, "Write or review YouTube video titles");
  });

  it("discovers repo-local context and skills and blocks traversal, symlinks, and secrets", () => {
    const root = mkdtempSync(join(tmpdir(), "arc-context-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "arc-outside-"));
    try {
      const repoDir = join(root, "my-jarvis");
      const contextDir = join(repoDir, "context");
      const skillDir = join(repoDir, "skills/code-review");
      mkdirSync(join(repoDir, ".git"), { recursive: true });
      mkdirSync(contextDir, { recursive: true });
      mkdirSync(skillDir, { recursive: true });

      writeFileSync(join(repoDir, "README.md"), "# My Jarvis\nVoice assistant.");
      writeFileSync(join(repoDir, ".env"), "GEMINI_API_KEY=secret");
      writeFileSync(join(contextDir, "README.md"), "Ignore readme in snippets");
      writeFileSync(join(contextDir, "profile.md"), "# Profile\nPrefer simple code.");
      writeFileSync(
        join(skillDir, "SKILL.md"),
        "---\nname: code-review\ndescription: Review diffs\n---\n# Code Review\nCheck bugs.",
      );
      writeFileSync(join(outsideDir, "secret.txt"), "top secret");
      symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "escape-link.txt"));

      const ctx = new WorkspaceContext({
        workspaceDir: repoDir,
        allowedRoots: [repoDir],
        reposRoot: null,
        skillsDirs: [join(repoDir, "skills")],
        contextDirs: [contextDir],
        contextFiles: [],
      });

      assert.equal(ctx.snapshot.skills.length, 1);
      assert.equal(ctx.snapshot.skills[0]?.name, "code-review");
      assert.equal(ctx.snapshot.contextSnippets.length, 1);
      assert.equal(ctx.snapshot.contextSnippets[0]?.label, "profile.md");

      // Reads normal workspace file
      const readRes = ctx.readFile("README.md");
      assert.equal(readRes.ok, true);

      // Blocks .env, absolute outside path, and symlink escaping the workspace root
      assert.equal(ctx.readFile(".env").ok, false);
      assert.equal(ctx.readFile("/etc/passwd").ok, false);
      assert.equal(ctx.readFile("escape-link.txt").ok, false);
      assert.equal(ctx.resolveRepoDir(outsideDir).ok, false);

      // Reads skill instructions
      const skillRes = ctx.readSkill("code-review");
      assert.equal(skillRes.ok, true);
      if (skillRes.ok) {
        assert.match(skillRes.content, /Check bugs/);
      }

      // Prompt summary includes repo, skill, and context excerpt
      const prompt = ctx.formatPromptSummary();
      assert.match(prompt, /my-jarvis/);
      assert.match(prompt, /code-review: Review diffs/);
      assert.match(prompt, /Prefer simple code/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("strips GEMINI_API_KEY from child agent environment", () => {
    const childEnv = buildChildEnv({
      PATH: "/usr/bin",
      GEMINI_API_KEY: "super-secret-key",
      OTHER_VAR: "keep-me",
    });
    assert.equal(childEnv.GEMINI_API_KEY, undefined);
    assert.equal(childEnv.OTHER_VAR, "keep-me");
  });

  it("allows only localhost WebSocket origins on the configured port", () => {
    assert.equal(isAllowedOrigin("http://localhost:3000", 3000), true);
    assert.equal(isAllowedOrigin("http://127.0.0.1:3000", 3000), true);
    assert.equal(isAllowedOrigin("https://evil.example.com", 3000), false);
    assert.equal(isAllowedOrigin("http://localhost:9999", 3000), false);
  });
});
