import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { expandHome } from "./config.js";

export interface RepoInfo {
  name: string;
  path: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  path: string;
}

export interface ContextSnippet {
  label: string;
  path: string;
  excerpt: string;
}

export interface WorkspaceContextSnapshot {
  workspaceDir: string;
  allowedRoots: string[];
  reposRoot: string | null;
  repos: RepoInfo[];
  skills: SkillInfo[];
  contextSnippets: ContextSnippet[];
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".venv",
  "__pycache__",
  "target",
]);

const SENSITIVE_NAME_PATTERN =
  /(^\.env(\..+)?$|\.pem$|\.key$|^id_rsa|^id_ed25519|credentials\.json|secrets?\.json)/i;

export function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): { name: string; description: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  let name = fallbackName;
  let description = "";

  if (match?.[1]) {
    for (const line of match[1].split(/\r?\n/)) {
      const colonIdx = line.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim();
      let value = line.slice(colonIdx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key === "name" && value) name = value;
      if (key === "description" && value) description = value;
    }
  }

  if (!description) {
    const body = match ? content.slice(match[0].length) : content;
    const firstLine = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    description = firstLine ? firstLine.slice(0, 140) : "Skill instructions";
  }

  return { name, description: description.slice(0, 160) };
}

export function discoverRepos(reposRoot: string | null, workspaceDir: string): RepoInfo[] {
  const repos = new Map<string, RepoInfo>();

  // Always register the workspace itself as a repo target.
  const workspaceName = basename(workspaceDir);
  repos.set(workspaceName.toLowerCase(), { name: workspaceName, path: resolve(workspaceDir) });

  if (reposRoot && existsSync(reposRoot)) {
    try {
      const entries = readdirSync(reposRoot, { withFileTypes: true, encoding: "utf8" });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const fullPath = join(reposRoot, entry.name);
        if (existsSync(join(fullPath, ".git")) || existsSync(join(fullPath, "package.json"))) {
          repos.set(entry.name.toLowerCase(), { name: entry.name, path: fullPath });
        }
      }
    } catch {
      // Ignore unreadable reposRoot.
    }
  }

  return Array.from(repos.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverSkills(skillsDirs: string[]): SkillInfo[] {
  const seen = new Map<string, SkillInfo>();

  for (const dir of skillsDirs) {
    if (!existsSync(dir)) continue;
    let entries: { name: string; isDirectory: () => boolean }[];
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const skillFile = join(dir, entry.name, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      try {
        const content = readFileSync(skillFile, "utf8");
        const parsed = parseSkillFrontmatter(content, entry.name);
        if (!seen.has(parsed.name)) {
          seen.set(parsed.name, {
            name: parsed.name,
            description: parsed.description,
            path: skillFile,
          });
        }
      } catch {
        // Skip unreadable skill files.
      }
    }
  }

  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverContextFiles(contextDirs: string[], explicitFiles: string[]): string[] {
  const files: string[] = [];

  for (const dir of contextDirs) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".md") || entry.name.toLowerCase() === "readme.md") continue;
        const fullPath = join(dir, entry.name);
        if (!isSensitiveFile(fullPath)) {
          files.push(fullPath);
        }
      }
    } catch {
      // Ignore unreadable context dir.
    }
  }

  for (const file of explicitFiles) {
    if (existsSync(file) && !isSensitiveFile(file)) {
      files.push(resolve(file));
    }
  }

  return Array.from(new Set(files));
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

export class WorkspaceContext {
  private readonly allowedRoots: string[];
  public readonly snapshot: WorkspaceContextSnapshot;
  private readonly repoByName = new Map<string, RepoInfo>();
  private readonly skillByName = new Map<string, SkillInfo>();

  constructor(options: {
    workspaceDir: string;
    allowedRoots?: string[];
    reposRoot: string | null;
    skillsDirs: string[];
    contextDirs?: string[];
    contextFiles: string[];
  }) {
    const repos = discoverRepos(options.reposRoot, options.workspaceDir);
    const skills = discoverSkills(options.skillsDirs);
    const allContextFiles = discoverContextFiles(options.contextDirs ?? [], options.contextFiles);

    const contextSnippets: ContextSnippet[] = [];
    for (const filePath of allContextFiles.slice(0, 6)) {
      try {
        const raw = readFileSync(filePath, "utf8").trim();
        const excerpt = raw.length > 750 ? `${raw.slice(0, 750)}\n...` : raw;
        contextSnippets.push({
          label: basename(filePath),
          path: filePath,
          excerpt,
        });
      } catch {
        // Skip unreadable context files.
      }
    }

    const baseAllowed = options.allowedRoots ?? [
      options.workspaceDir,
      ...(options.reposRoot ? [options.reposRoot] : []),
    ];

    this.allowedRoots = Array.from(
      new Set([
        ...baseAllowed.map(safeRealpath),
        ...options.skillsDirs.map(safeRealpath),
        ...(options.contextDirs ?? []).map(safeRealpath),
        ...options.contextFiles.map((f) => safeRealpath(resolve(f, ".."))),
      ]),
    );

    this.snapshot = {
      workspaceDir: resolve(options.workspaceDir),
      allowedRoots: this.allowedRoots,
      reposRoot: options.reposRoot,
      repos,
      skills,
      contextSnippets,
    };

    for (const repo of repos) {
      this.repoByName.set(repo.name.toLowerCase(), repo);
    }
    for (const skill of skills) {
      this.skillByName.set(skill.name.toLowerCase(), skill);
    }
  }

  resolveRepoDir(repoOrPath?: string): { ok: true; path: string } | { ok: false; error: string } {
    if (!repoOrPath?.trim()) {
      return { ok: true, path: this.snapshot.workspaceDir };
    }
    const trimmed = repoOrPath.trim();
    const byName = this.repoByName.get(trimmed.toLowerCase());
    if (byName && this.isAllowed(byName.path)) {
      return { ok: true, path: byName.path };
    }

    const candidate = this.resolveScopedPath(trimmed);
    if (!candidate) {
      return {
        ok: false,
        error: `Directory '${trimmed}' is outside allowed workspace roots.`,
      };
    }
    return { ok: true, path: candidate };
  }

  getSkill(name: string): SkillInfo | undefined {
    return this.skillByName.get(name.trim().toLowerCase());
  }

  readSkill(
    name: string,
  ): { ok: true; skill: SkillInfo; content: string } | { ok: false; error: string } {
    const skill = this.getSkill(name);
    if (!skill) {
      const available = this.snapshot.skills
        .map((s) => s.name)
        .slice(0, 20)
        .join(", ");
      return {
        ok: false,
        error: `Skill '${name}' not found. Available skills: ${available || "none"}`,
      };
    }
    if (!this.isAllowed(skill.path)) {
      return { ok: false, error: `Skill path for '${name}' is outside allowed roots.` };
    }
    try {
      const content = readFileSync(skill.path, "utf8");
      return {
        ok: true,
        skill,
        content: content.length > 8000 ? `${content.slice(0, 8000)}\n... (truncated)` : content,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  listFiles(
    targetPath?: string,
    maxEntries = 60,
  ): { ok: true; path: string; entries: string[] } | { ok: false; error: string } {
    const resolved = targetPath?.trim()
      ? this.resolveScopedPath(targetPath)
      : this.snapshot.workspaceDir;

    if (!resolved) {
      return { ok: false, error: `Path '${targetPath}' is outside allowed workspace roots.` };
    }
    if (!existsSync(resolved)) {
      return { ok: false, error: `Path not found: ${resolved}` };
    }

    try {
      const stat = statSync(resolved);
      if (!stat.isDirectory()) {
        return { ok: false, error: `Not a directory: ${resolved}` };
      }

      const items = readdirSync(resolved, { withFileTypes: true, encoding: "utf8" })
        .filter((e) => !IGNORED_DIRS.has(e.name) && !isSensitiveFile(e.name))
        .slice(0, maxEntries)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));

      return { ok: true, path: resolved, entries: items };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  readFile(
    targetPath: string,
    maxChars = 6000,
  ): { ok: true; path: string; content: string } | { ok: false; error: string } {
    const resolved = this.resolveScopedPath(targetPath);
    if (!resolved) {
      return { ok: false, error: `Path '${targetPath}' is outside allowed workspace roots.` };
    }
    if (isSensitiveFile(resolved)) {
      return { ok: false, error: "Blocked reading sensitive file (.env, key, or credentials)." };
    }
    if (!existsSync(resolved)) {
      return { ok: false, error: `File not found: ${resolved}` };
    }

    try {
      const stat = statSync(resolved);
      if (stat.isDirectory()) {
        return { ok: false, error: `Path is a directory; use list_files instead: ${resolved}` };
      }
      const raw = readFileSync(resolved, "utf8");
      const content = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n... (truncated)` : raw;
      return { ok: true, path: resolved, content };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  formatPromptSummary(): string {
    const lines: string[] = [];

    if (this.snapshot.repos.length > 0) {
      const repoNames = this.snapshot.repos.map((r) => r.name).join(", ");
      lines.push(`Known local repositories: ${repoNames}.`);
    }

    if (this.snapshot.skills.length > 0) {
      lines.push(
        "Available skills (pass skill name to dispatch_agent or inspect with read_skill):",
      );
      for (const skill of this.snapshot.skills.slice(0, 30)) {
        lines.push(`- ${skill.name}: ${skill.description}`);
      }
    }

    if (this.snapshot.contextSnippets.length > 0) {
      lines.push("Workspace context (use read_file for full files):");
      for (const snippet of this.snapshot.contextSnippets) {
        lines.push(`[${snippet.label}]\n${snippet.excerpt}`);
      }
    }

    return lines.join("\n");
  }

  private resolveScopedPath(inputPath: string): string | null {
    const trimmed = inputPath.trim();
    if (!trimmed) return null;

    // Support "<repoName>/<subpath>" shorthand.
    const slashIdx = trimmed.indexOf("/");
    if (!trimmed.startsWith("/") && !trimmed.startsWith("~") && !trimmed.startsWith(".")) {
      const head = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
      const repo = this.repoByName.get(head.toLowerCase());
      if (repo) {
        const rest = slashIdx === -1 ? "" : trimmed.slice(slashIdx + 1);
        const candidate = resolve(repo.path, rest);
        return this.isAllowed(candidate) ? candidate : null;
      }
    }

    const expanded = expandHome(trimmed);
    const candidates = [
      resolve(this.snapshot.workspaceDir, expanded),
      ...(this.snapshot.reposRoot ? [resolve(this.snapshot.reposRoot, expanded)] : []),
    ];

    for (const candidate of candidates) {
      if (this.isAllowed(candidate) && existsSync(candidate)) {
        return candidate;
      }
    }

    const fallback = resolve(this.snapshot.workspaceDir, expanded);
    return this.isAllowed(fallback) ? fallback : null;
  }

  private isAllowed(candidate: string): boolean {
    const normalized = safeRealpath(candidate);
    return this.allowedRoots.some((root) => {
      const rel = relative(root, normalized);
      return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
    });
  }
}

function isSensitiveFile(filePath: string): boolean {
  return SENSITIVE_NAME_PATTERN.test(basename(filePath));
}
