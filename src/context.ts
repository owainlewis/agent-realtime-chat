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

export interface ContextEntry {
  label: string;
  path: string;
  excerpt: string;
}

export interface WorkspaceContextOptions {
  workspaceDir: string;
  allowedRoots: string[];
  reposRoot: string | null;
  skillsDirs: string[];
  contextDirs: string[];
  contextFiles: string[];
}

export interface WorkspaceContextSnapshot {
  workspaceDir: string;
  allowedRoots: string[];
  reposRoot: string | null;
  repos: RepoInfo[];
  skills: SkillInfo[];
  contextEntries: ContextEntry[];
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

export function isPathWithinRoots(targetPath: string, allowedRoots: string[]): boolean {
  if (!existsSync(targetPath)) return false;
  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(targetPath);
  } catch {
    return false;
  }

  return allowedRoots.some((root) => {
    if (!existsSync(root)) return false;
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(root);
    } catch {
      return false;
    }
    const rel = relative(canonicalRoot, canonicalTarget);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
  });
}

function isSensitiveFile(filePath: string): boolean {
  return SENSITIVE_NAME_PATTERN.test(basename(filePath));
}

export function discoverRepos(reposRoot: string | null, workspaceDir: string): RepoInfo[] {
  const repos = new Map<string, RepoInfo>();

  const workspaceName = basename(workspaceDir);
  if (existsSync(workspaceDir)) {
    repos.set(workspaceName.toLowerCase(), {
      name: workspaceName,
      path: realpathSync(workspaceDir),
    });
  }

  if (reposRoot && existsSync(reposRoot)) {
    try {
      const entries = readdirSync(reposRoot, { withFileTypes: true, encoding: "utf8" });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        const fullPath = join(reposRoot, entry.name);
        if (existsSync(join(fullPath, ".git")) || existsSync(join(fullPath, "package.json"))) {
          repos.set(entry.name.toLowerCase(), {
            name: entry.name,
            path: realpathSync(fullPath),
          });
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
            path: realpathSync(skillFile),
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
          files.push(realpathSync(fullPath));
        }
      }
    } catch {
      // Ignore unreadable context dir.
    }
  }

  for (const file of explicitFiles) {
    if (existsSync(file) && !isSensitiveFile(file)) {
      files.push(realpathSync(file));
    }
  }

  return Array.from(new Set(files));
}

export class WorkspaceContext {
  public snapshot!: WorkspaceContextSnapshot;
  private repoByName = new Map<string, RepoInfo>();
  private skillByName = new Map<string, SkillInfo>();

  constructor(private readonly options: WorkspaceContextOptions) {
    this.refresh();
  }

  /**
   * Re-scan context files, skills, and repos so newly synced briefings
   * (such as a refreshed Linear snapshot in context/) load on the next voice session.
   */
  refresh(): void {
    const allowedRoots = Array.from(
      new Set(this.options.allowedRoots.filter(existsSync).map((root) => realpathSync(root))),
    );

    const repos = discoverRepos(this.options.reposRoot, this.options.workspaceDir).filter((r) =>
      isPathWithinRoots(r.path, allowedRoots),
    );
    const skills = discoverSkills(this.options.skillsDirs);
    const allContextFiles = discoverContextFiles(
      this.options.contextDirs,
      this.options.contextFiles,
    );

    const contextEntries: ContextEntry[] = [];
    let totalBudget = 2400;
    for (const filePath of allContextFiles.slice(0, 6)) {
      if (totalBudget <= 0) break;
      try {
        const raw = readFileSync(filePath, "utf8").trim();
        const cap = Math.min(600, totalBudget);
        const excerpt = raw.length > cap ? `${raw.slice(0, cap)}\n...` : raw;
        totalBudget -= excerpt.length;
        contextEntries.push({
          label: basename(filePath),
          path: filePath,
          excerpt,
        });
      } catch {
        // Skip unreadable context files.
      }
    }

    this.snapshot = {
      workspaceDir: existsSync(this.options.workspaceDir)
        ? realpathSync(this.options.workspaceDir)
        : resolve(this.options.workspaceDir),
      allowedRoots,
      reposRoot: this.options.reposRoot,
      repos,
      skills,
      contextEntries,
    };

    this.repoByName = new Map(repos.map((r) => [r.name.toLowerCase(), r]));
    this.skillByName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  }

  resolveRepoDir(repoOrPath?: string): { ok: true; path: string } | { ok: false; error: string } {
    if (!repoOrPath?.trim()) {
      if (!isPathWithinRoots(this.snapshot.workspaceDir, this.snapshot.allowedRoots)) {
        return {
          ok: false,
          error: `Default workspace is unavailable: ${this.snapshot.workspaceDir}`,
        };
      }
      return { ok: true, path: this.snapshot.workspaceDir };
    }

    const trimmed = repoOrPath.trim();
    const byName = this.repoByName.get(trimmed.toLowerCase());
    if (byName && isPathWithinRoots(byName.path, this.snapshot.allowedRoots)) {
      return { ok: true, path: byName.path };
    }

    const expanded = expandHome(trimmed);
    const candidates = [
      resolve(this.snapshot.workspaceDir, expanded),
      ...(this.snapshot.reposRoot ? [resolve(this.snapshot.reposRoot, expanded)] : []),
    ];

    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        if (!statSync(candidate).isDirectory()) continue;
        const canonical = realpathSync(candidate);
        if (isPathWithinRoots(canonical, this.snapshot.allowedRoots)) {
          return { ok: true, path: canonical };
        }
      } catch {
        // Ignore stat/realpath errors.
      }
    }

    return {
      ok: false,
      error: `Directory '${trimmed}' does not exist or is outside allowed workspace roots.`,
    };
  }

  getSkill(name: string): SkillInfo | undefined {
    return this.skillByName.get(name.trim().toLowerCase());
  }

  /**
   * Read a discovered skill file so its instructions can be inlined into the
   * backend agent's prompt (works even when the agent is sandboxed inside workspace/).
   */
  readSkillContent(name: string, maxChars = 6000): string | undefined {
    const skill = this.getSkill(name);
    if (!skill) return undefined;
    try {
      const raw = readFileSync(skill.path, "utf8").trim();
      return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n... (truncated)` : raw;
    } catch {
      return undefined;
    }
  }

  formatPromptSummary(): string {
    const lines: string[] = [];

    if (this.snapshot.repos.length > 0) {
      const repoNames = this.snapshot.repos.map((r) => r.name).join(", ");
      lines.push(`Allowed repositories: ${repoNames}.`);
    }

    if (this.snapshot.skills.length > 0) {
      lines.push("Available skills (pass skill name to dispatch_agent):");
      for (const skill of this.snapshot.skills.slice(0, 30)) {
        lines.push(`- ${skill.name}: ${skill.description}`);
      }
    }

    if (this.snapshot.contextEntries.length > 0) {
      lines.push("Briefing context (loaded from context/ at session start):");
      for (const entry of this.snapshot.contextEntries) {
        lines.push(`[${entry.label}]\n${entry.excerpt}`);
      }
    }

    return lines.join("\n");
  }
}
