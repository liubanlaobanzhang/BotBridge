import fs from 'node:fs';
import path from 'node:path';

export interface IdentityRecord {
  id: string;
  currentName: string;
  aliases: string[];
  updatedAt: string;
}

interface IdentityStoreFile {
  version: 1;
  records: Record<string, IdentityRecord>;
}

const MAX_ALIASES = 12;

export class IdentityStore {
  private readonly filePath: string;
  private cache: Record<string, IdentityRecord> = {};
  private lastMtimeMs = -1;

  constructor(rootDir: string) {
    this.filePath = path.join(rootDir, 'data', 'identities.json');
    this.reloadIfChanged();
  }

  private reloadIfChanged(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.cache = {};
        this.lastMtimeMs = -1;
        return;
      }
      const stat = fs.statSync(this.filePath);
      if (stat.mtimeMs === this.lastMtimeMs) return;
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<IdentityStoreFile>;
      if (parsed && typeof parsed.records === 'object' && parsed.records) {
        this.cache = parsed.records;
      } else {
        this.cache = {};
      }
      this.lastMtimeMs = stat.mtimeMs;
    } catch {
      // ignore transient parse/read errors
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const payload: IdentityStoreFile = {
        version: 1,
        records: this.cache,
      };
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
      fs.renameSync(tmp, this.filePath);
      try {
        this.lastMtimeMs = fs.statSync(this.filePath).mtimeMs;
      } catch {
        this.lastMtimeMs = Date.now();
      }
    } catch {
      // ignore write errors
    }
  }

  record(
    senderId: string,
    displayName: string,
  ): { changed: boolean; prevName?: string; record?: IdentityRecord } {
    const id = (senderId || '').trim();
    const cleanName = (displayName || '').trim();
    if (!id || id === 'self' || !cleanName || cleanName === id) {
      return { changed: false };
    }

    this.reloadIfChanged();
    const now = new Date().toISOString();
    const existing = this.cache[id];

    if (!existing) {
      const rec: IdentityRecord = {
        id,
        currentName: cleanName,
        aliases: [],
        updatedAt: now,
      };
      this.cache[id] = rec;
      this.save();
      return { changed: false, record: rec };
    }

    if (existing.currentName === cleanName) {
      return { changed: false, record: existing };
    }

    const prevName = existing.currentName;
    const nextAliases = Array.from(
      new Set([prevName, ...(existing.aliases || [])].filter((a) => a && a !== cleanName)),
    ).slice(0, MAX_ALIASES);

    const updated: IdentityRecord = {
      id,
      currentName: cleanName,
      aliases: nextAliases,
      updatedAt: now,
    };
    this.cache[id] = updated;
    this.save();
    return { changed: true, prevName, record: updated };
  }

  get(senderId: string): IdentityRecord | undefined {
    const id = (senderId || '').trim();
    if (!id || id === 'self') return undefined;
    this.reloadIfChanged();
    return this.cache[id];
  }

  getKnownNames(senderId?: string, currentName?: string): string[] {
    const rec = senderId ? this.get(senderId) : undefined;
    const all = [currentName, rec?.currentName, ...(rec?.aliases || [])];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of all) {
      const s = (raw || '').trim();
      if (!s) continue;
      const key = s.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
    return out;
  }

  formatDisplayName(senderId?: string, fallbackName?: string): string {
    const rec = senderId ? this.get(senderId) : undefined;
    const name = (fallbackName || rec?.currentName || senderId || '').trim();
    if (!name) return '';
    const oldNames = (rec?.aliases || [])
      .map((a) => a.trim())
      .filter((a) => a && a !== name)
      .slice(0, 3);
    if (oldNames.length > 0) {
      return `${name}(曾用名: ${oldNames.join('/')})`;
    }
    return name;
  }

  formatSubjectLabel(subject?: string, subjectId?: string): string | undefined {
    const cleanSubj = (subject || '').trim();
    if (subjectId) {
      const rec = this.get(subjectId);
      if (rec?.currentName) {
        if (cleanSubj && cleanSubj !== rec.currentName) {
          return `${rec.currentName}(原:${cleanSubj})`;
        }
        return rec.currentName;
      }
    }
    return cleanSubj || undefined;
  }

  resolveIdByName(
    name?: string,
    candidates?: Array<{ senderId: string; senderName: string }>,
  ): string | undefined {
    const target = (name || '').trim().toLowerCase();
    if (!target) return undefined;

    if (candidates && candidates.length > 0) {
      for (const c of candidates) {
        const id = (c.senderId || '').trim();
        if (!id || id === 'self') continue;
        const names = this.getKnownNames(id, c.senderName);
        if (names.some((n) => n.toLowerCase() === target)) {
          return id;
        }
      }
    }

    this.reloadIfChanged();
    const matchedIds: string[] = [];
    for (const rec of Object.values(this.cache)) {
      const names = [rec.currentName, ...(rec.aliases || [])];
      if (names.some((n) => n && n.trim().toLowerCase() === target)) {
        matchedIds.push(rec.id);
      }
    }
    if (matchedIds.length === 1) {
      return matchedIds[0];
    }
    return undefined;
  }
}
