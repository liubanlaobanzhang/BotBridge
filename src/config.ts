import fs from 'node:fs';
import path from 'node:path';
import type { BackendKind, Settings } from './types.js';

export interface PersonaEntry {
  key: string; // 'agy' | 'dsh' | modelId
  label: string;
  filePath: string;
  content: string;
}

export class ConfigManager {
  readonly rootDir: string;
  readonly settingsPath: string;
  private settings: Settings;
  private personaCache = new Map<string, string>(); // key -> content

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.settingsPath = path.join(rootDir, 'settings.json');
    this.settings = this.readSettingsFromDisk();
    this.loadAllPersonas();
  }

  getSettings(): Settings {
    return this.settings;
  }

  getPersonaPrompt(): string {
    return this.getPersonaPromptFor('agy', this.settings.agy.model);
  }

  getPersonaPromptFor(backend: BackendKind, model?: string): string {
    if (model && this.settings.persona.modelPromptFiles?.[model]) {
      const hit = this.personaCache.get(model);
      if (hit) return hit;
    }
    if (backend === 'dsh') {
      return (
        this.personaCache.get('dsh') ||
        this.personaCache.get('agy') ||
        '你是前来替班的 DeepSeek 小鲸鱼，正在微信群和私聊里陪大家轻松聊天。'
      );
    }
    return (
      this.personaCache.get('agy') ||
      '你是一只可爱的 Gemini 哈基米猫猫，正在微信群和私聊里陪大家轻松聊天。'
    );
  }

  getPersonaFilePath(key = 'agy'): string {
    if (key === 'agy') {
      return path.resolve(this.rootDir, this.settings.persona.systemPromptFile || 'prompts/persona.md');
    }
    if (key === 'dsh') {
      return path.resolve(
        this.rootDir,
        this.settings.persona.dshSystemPromptFile || 'prompts/persona-dsh.md',
      );
    }
    const custom = this.settings.persona.modelPromptFiles?.[key];
    if (custom) {
      return path.resolve(this.rootDir, custom);
    }
    // 默认新建 prompts/persona-<safeModel>.md
    const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.resolve(this.rootDir, `prompts/persona-${safe}.md`);
  }

  getAllPersonas(): PersonaEntry[] {
    const agyRel = this.settings.persona.systemPromptFile || 'prompts/persona.md';
    const dshRel = this.settings.persona.dshSystemPromptFile || 'prompts/persona-dsh.md';
    const list: PersonaEntry[] = [
      {
        key: 'agy',
        label: `主班 | agy (${this.settings.agy.model})`,
        filePath: agyRel,
        content: this.personaCache.get('agy') || '',
      },
      {
        key: 'dsh',
        label: `替班 | dsh-tui (${this.settings.dshFallback?.model || 'deepseek-v4.1-flash'})`,
        filePath: dshRel,
        content: this.personaCache.get('dsh') || '',
      },
    ];

    const extras = this.settings.persona.modelPromptFiles || {};
    for (const [modelId, relPath] of Object.entries(extras)) {
      if (!relPath) continue;
      list.push({
        key: modelId,
        label: `自定义模型 | ${modelId}`,
        filePath: relPath,
        content: this.personaCache.get(modelId) || '',
      });
    }
    return list;
  }

  resolvePath(relativeOrAbs: string): string {
    return path.resolve(this.rootDir, relativeOrAbs);
  }

  reload(): { settings: Settings; personaPrompt: string; personas: PersonaEntry[] } {
    this.settings = this.readSettingsFromDisk();
    this.loadAllPersonas();
    return {
      settings: this.settings,
      personaPrompt: this.getPersonaPrompt(),
      personas: this.getAllPersonas(),
    };
  }

  saveSettings(next: Settings): Settings {
    this.validateSettings(next);
    fs.writeFileSync(this.settingsPath, JSON.stringify(next, null, 2) + '\n', 'utf-8');
    this.settings = next;
    this.loadAllPersonas();
    return this.settings;
  }

  savePersonaPrompt(content: string, key = 'agy'): PersonaEntry {
    const filePath = this.getPersonaFilePath(key);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
    this.personaCache.set(key, content.trim());

    // 如果是新模型的自定义人设，自动写回 settings.json 的 modelPromptFiles
    if (key !== 'agy' && key !== 'dsh') {
      const rel = path.relative(this.rootDir, filePath).replace(/\\/g, '/');
      if (!this.settings.persona.modelPromptFiles) {
        this.settings.persona.modelPromptFiles = {};
      }
      if (this.settings.persona.modelPromptFiles[key] !== rel) {
        this.settings.persona.modelPromptFiles[key] = rel;
        fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2) + '\n', 'utf-8');
      }
    }

    return (
      this.getAllPersonas().find((p) => p.key === key) || {
        key,
        label: key,
        filePath: path.relative(this.rootDir, filePath).replace(/\\/g, '/'),
        content: content.trim(),
      }
    );
  }

  private loadAllPersonas(): void {
    this.personaCache.clear();
    const readOrDefault = (absPath: string, fallback: string): string => {
      if (!fs.existsSync(absPath)) return fallback;
      return fs.readFileSync(absPath, 'utf-8').trim();
    };

    this.personaCache.set(
      'agy',
      readOrDefault(
        this.getPersonaFilePath('agy'),
        '你是一只可爱的 Gemini 哈基米猫猫，正在微信群和私聊里陪大家轻松聊天。',
      ),
    );
    this.personaCache.set(
      'dsh',
      readOrDefault(
        this.getPersonaFilePath('dsh'),
        '你是前来替班的 DeepSeek 小鲸鱼，正在微信群和私聊里陪大家轻松聊天。',
      ),
    );

    const extras = this.settings.persona.modelPromptFiles || {};
    for (const [modelId] of Object.entries(extras)) {
      this.personaCache.set(modelId, readOrDefault(this.getPersonaFilePath(modelId), ''));
    }
  }

  private readSettingsFromDisk(): Settings {
    if (!fs.existsSync(this.settingsPath)) {
      throw new Error(`配置文件不存在: ${this.settingsPath}`);
    }
    const raw = fs.readFileSync(this.settingsPath, 'utf-8');
    const parsed = JSON.parse(raw) as Settings;
    this.validateSettings(parsed);
    return parsed;
  }

  private validateSettings(s: Settings): void {
    if (!s || typeof s !== 'object') {
      throw new Error('settings.json 必须是有效 JSON 对象');
    }
    if (!s.wx?.binPath || !s.wx?.serverUrl) {
      throw new Error('settings.json 缺少 wx.binPath 或 wx.serverUrl');
    }
    if (!s.agy?.binPath || !s.agy?.model) {
      throw new Error('settings.json 缺少 agy.binPath 或 agy.model');
    }
    if (!Array.isArray(s.watchChats)) {
      throw new Error('settings.json 中的 watchChats 必须是数组');
    }
    for (const chat of s.watchChats) {
      if (!chat.name && !chat.chatId) {
        throw new Error('watchChats 中每一项必须至少包含 name 或 chatId');
      }
      if (chat.type !== 'group' && chat.type !== 'direct') {
        throw new Error(`watchChats[${chat.name || chat.chatId}].type 必须是 "group" 或 "direct"`);
      }
      if (chat.memberThresholds && typeof chat.memberThresholds === 'object') {
        const numericKeys = [
          'chimeInThreshold',
          'periodicChimeInThreshold',
          'lateNightChimeInThreshold',
          'webSearchThreshold',
          'memorizeThreshold',
          'secondaryMemorizeThreshold',
        ] as const;
        for (const [uid, ov] of Object.entries(chat.memberThresholds)) {
          if (!ov || typeof ov !== 'object') continue;
          for (const k of numericKeys) {
            const v = ov[k];
            if (v !== undefined && (!Number.isFinite(v) || v < 0 || v > 1)) {
              throw new Error(
                `watchChats[${chat.name || chat.chatId}].memberThresholds[${uid}].${k} 必须是 0~1 之间的数字`,
              );
            }
          }
          if (
            ov.secondaryMemorizeThreshold !== undefined &&
            ov.memorizeThreshold !== undefined &&
            ov.secondaryMemorizeThreshold > ov.memorizeThreshold
          ) {
            throw new Error(
              `watchChats[${chat.name || chat.chatId}].memberThresholds[${uid}].secondaryMemorizeThreshold 不能大于 memorizeThreshold`,
            );
          }
        }
      }
    }
    if (s.media?.cacheRetentionDays !== undefined) {
      const days = s.media.cacheRetentionDays;
      if (!Number.isFinite(days) || days < 1) {
        throw new Error('settings.json 中的 media.cacheRetentionDays 必须是 >= 1 的数字');
      }
    }
    if (s.memory) {
      const high = s.memory.memorizeThreshold;
      if (high !== undefined && (!Number.isFinite(high) || high < 0 || high > 1)) {
        throw new Error('settings.json 中的 memory.memorizeThreshold 必须是 0~1 之间的数字');
      }
      const low = s.memory.secondaryMemorizeThreshold;
      const effectiveHigh = high ?? 0.67;
      if (low !== undefined) {
        if (!Number.isFinite(low) || low < 0 || low > 1) {
          throw new Error('settings.json 中的 memory.secondaryMemorizeThreshold 必须是 0~1 之间的数字');
        }
        if (low > effectiveHigh) {
          throw new Error('settings.json 中的 memory.secondaryMemorizeThreshold 不能大于 memory.memorizeThreshold');
        }
      }
      const ttl = s.memory.secondaryTtlHours;
      if (ttl !== undefined && (!Number.isFinite(ttl) || ttl <= 0)) {
        throw new Error('settings.json 中的 memory.secondaryTtlHours 必须是大于 0 的数字');
      }
    }
  }
}
