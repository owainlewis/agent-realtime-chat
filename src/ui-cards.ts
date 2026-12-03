import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type CardKind = "schedule" | "emails" | "checklist" | "metrics" | "note";
export type CardAccent = "cyan" | "emerald" | "amber" | "violet" | "rose";

export interface CardAction {
  label: string;
  prompt: string;
  agent?: string;
  skill?: string;
}

export interface CardItem {
  title?: string;
  subtitle?: string;
  meta?: string;
  time?: string;
  endTime?: string;
  from?: string;
  subject?: string;
  snippet?: string;
  label?: string;
  value?: string;
  delta?: string;
  status?: string;
  urgency?: string;
  tag?: string;
  tone?: string;
  done?: boolean;
}

export interface LiveCard {
  id: string;
  kind: CardKind;
  title: string;
  subtitle?: string;
  source?: string;
  accent: CardAccent;
  body?: string;
  items: CardItem[];
  actions: CardAction[];
  updatedAt: number;
}

const CARD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const VALID_KINDS = new Set<CardKind>(["schedule", "emails", "checklist", "metrics", "note"]);
const VALID_ACCENTS = new Set<CardAccent>(["cyan", "emerald", "amber", "violet", "rose"]);
const MAX_CARD_BYTES = 64_000;
const MAX_CARDS = 24;

function asTrimmedString(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

export function sanitizeCardId(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return CARD_ID_PATTERN.test(cleaned) ? cleaned : null;
}

export function normalizeCard(raw: unknown, fallbackId: string, mtimeMs: number): LiveCard | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  const id =
    (typeof obj.id === "string" && sanitizeCardId(obj.id)) || sanitizeCardId(fallbackId) || null;
  if (!id) return null;

  const rawKind = typeof obj.kind === "string" ? obj.kind.trim().toLowerCase() : "note";
  const kind: CardKind = VALID_KINDS.has(rawKind as CardKind) ? (rawKind as CardKind) : "note";

  const rawAccent = typeof obj.accent === "string" ? obj.accent.trim().toLowerCase() : "";
  const defaultAccent: CardAccent =
    kind === "schedule"
      ? "cyan"
      : kind === "emails"
        ? "amber"
        : kind === "checklist"
          ? "violet"
          : kind === "metrics"
            ? "emerald"
            : "cyan";
  const accent: CardAccent = VALID_ACCENTS.has(rawAccent as CardAccent)
    ? (rawAccent as CardAccent)
    : defaultAccent;

  const title = asTrimmedString(obj.title, 120) ?? id.replace(/[-_]+/g, " ");
  const subtitle = asTrimmedString(obj.subtitle, 160);
  const source = asTrimmedString(obj.source, 60);
  const body = asTrimmedString(obj.body, 2000);

  const items: CardItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items.slice(0, 20)) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      items.push({
        title: asTrimmedString(rec.title, 180),
        subtitle: asTrimmedString(rec.subtitle, 200),
        meta: asTrimmedString(rec.meta, 120),
        time: asTrimmedString(rec.time, 48),
        endTime: asTrimmedString(rec.endTime, 48),
        from: asTrimmedString(rec.from, 100),
        subject: asTrimmedString(rec.subject, 180),
        snippet: asTrimmedString(rec.snippet, 260),
        label: asTrimmedString(rec.label, 80),
        value: asTrimmedString(rec.value, 64),
        delta: asTrimmedString(rec.delta, 48),
        status: asTrimmedString(rec.status, 32),
        urgency: asTrimmedString(rec.urgency, 24),
        tag: asTrimmedString(rec.tag, 40),
        tone: asTrimmedString(rec.tone, 24),
        done: typeof rec.done === "boolean" ? rec.done : undefined,
      });
    }
  }

  const actions: CardAction[] = [];
  if (Array.isArray(obj.actions)) {
    for (const entry of obj.actions.slice(0, 4)) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const label = asTrimmedString(rec.label, 60);
      const prompt = asTrimmedString(rec.prompt, 500);
      if (label && prompt) {
        actions.push({
          label,
          prompt,
          agent: asTrimmedString(rec.agent, 24),
          skill: asTrimmedString(rec.skill, 48),
        });
      }
    }
  }

  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : mtimeMs;

  return {
    id,
    kind,
    title,
    subtitle,
    source,
    accent,
    body,
    items,
    actions,
    updatedAt,
  };
}

export class LiveCardStore {
  public readonly cardsDir: string;
  private watcher: ReturnType<typeof watch> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(uiDir: string) {
    this.cardsDir = join(uiDir, "cards");
    mkdirSync(this.cardsDir, { recursive: true });
  }

  listCards(): LiveCard[] {
    if (!existsSync(this.cardsDir)) return [];
    let entries: string[];
    try {
      entries = readdirSync(this.cardsDir);
    } catch {
      return [];
    }

    const cards: LiveCard[] = [];
    for (const file of entries) {
      if (!file.endsWith(".json")) continue;
      const fullPath = join(this.cardsDir, file);
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size > MAX_CARD_BYTES) continue;
        const raw = JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
        const fallbackId = file.slice(0, -5);
        const card = normalizeCard(raw, fallbackId, st.mtimeMs);
        if (card) cards.push(card);
      } catch {
        // Ignore partially-written or malformed JSON files until complete.
      }
    }

    return cards.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_CARDS);
  }

  upsertCard(raw: unknown): LiveCard | null {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const rawId = typeof obj?.id === "string" ? obj.id : `card-${Date.now()}`;
    const card = normalizeCard(raw, rawId, Date.now());
    if (!card) return null;
    mkdirSync(this.cardsDir, { recursive: true });
    writeFileSync(join(this.cardsDir, `${card.id}.json`), `${JSON.stringify(card, null, 2)}\n`);
    return card;
  }

  removeCard(cardId: string): boolean {
    const safeId = sanitizeCardId(cardId);
    if (!safeId) return false;
    const target = join(this.cardsDir, `${safeId}.json`);
    if (!existsSync(target)) return false;
    try {
      rmSync(target, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  clearCards(): void {
    if (!existsSync(this.cardsDir)) return;
    try {
      for (const file of readdirSync(this.cardsDir)) {
        if (file.endsWith(".json")) {
          rmSync(join(this.cardsDir, file), { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  }

  watch(onChange: (cards: LiveCard[]) => void): void {
    if (this.watcher) return;
    mkdirSync(this.cardsDir, { recursive: true });
    this.watcher = watch(this.cardsDir, (_event, filename) => {
      if (filename && !filename.endsWith(".json")) return;
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        onChange(this.listCards());
      }, 100);
    });
  }

  close(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.watcher?.close();
    this.watcher = null;
  }
}
