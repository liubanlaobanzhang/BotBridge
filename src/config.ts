import fs from 'node:fs';
import path from 'node:path';
import {
  assertPathInsideRoot,
  loadExternalSecrets,
  tightenFilePermissions,
  writeFileSecureAtomic,
  type ExternalSecrets,
} from './securityUtils.js';
import type { BackendKind, ImageGenSettings, Settings, UsageMonitorSettings, WorkbenchSettings } from './types.js';

export function resolveEffectiveUsageMonitorSettings(settings: Settings): UsageMonitorSettings {
  const um = settings.usageMonitor;
  const mode = um?.mode === 'standalone' || um?.mode === 'cli' ? um.mode : 'auto';
  const rawUrl = typeof um?.standaloneUrl === 'string' && um.standaloneUrl.trim()
    ? um.standaloneUrl.trim()
    : 'http://127.0.0.1:8787';
  const timeoutMs = Number.isFinite(um?.timeoutMs)
    ? Math.max(2000, Math.min(60000, Math.floor(Number(um!.timeoutMs))))
    : 12000;
  const cacheTtlSeconds = Number.isFinite(um?.cacheTtlSeconds)
    ? Math.max(3, Math.min(300, Math.floor(Number(um!.cacheTtlSeconds))))
    : 15;
  return {
    enabled: um?.enabled === true,
    mode,
    standaloneUrl: rawUrl,
    standaloneToken: typeof um?.standaloneToken === 'string' ? um.standaloneToken.trim() : undefined,
    pluginDir: typeof um?.pluginDir === 'string' && um.pluginDir.trim() ? um.pluginDir.trim() : undefined,
    timeoutMs,
    cacheTtlSeconds,
    autoIncludeSandboxRoots: um?.autoIncludeSandboxRoots !== false,
    botOnly: um?.botOnly !== false,
  };
}

export function resolveEffectiveImageGenSettings(settings: Settings): ImageGenSettings {
  const ig = settings.imageGen;
  const validEfforts = new Set(['', 'none', 'low', 'medium', 'high', 'xhigh', 'max']);
  const rawEffort = typeof ig?.effortOverride === 'string' ? ig.effortOverride.trim() : '';
  return {
    enabled: ig?.enabled !== false,
    detectThreshold: Number.isFinite(ig?.detectThreshold)
      ? Math.max(0.05, Math.min(0.99, Number(ig!.detectThreshold)))
      : 0.72,
    modelOverride: typeof ig?.modelOverride === 'string' ? ig.modelOverride.trim() : '',
    effortOverride: validEfforts.has(rawEffort)
      ? (rawEffort as ImageGenSettings['effortOverride'])
      : '',
    timeoutSeconds: Number.isFinite(ig?.timeoutSeconds)
      ? Math.max(30, Math.min(600, Math.floor(Number(ig!.timeoutSeconds))))
      : 120,
    maxConcurrent: Number.isFinite(ig?.maxConcurrent)
      ? Math.max(1, Math.min(8, Math.floor(Number(ig!.maxConcurrent))))
      : 2,
    imageQuality: ig?.imageQuality === 'original' ? 'original' : 'standard',
    defaultGroupDailyLimit: Number.isFinite(ig?.defaultGroupDailyLimit)
      ? Math.max(0, Math.floor(Number(ig!.defaultGroupDailyLimit)))
      : 5,
    defaultDirectDailyLimit: Number.isFinite(ig?.defaultDirectDailyLimit)
      ? Math.max(0, Math.floor(Number(ig!.defaultDirectDailyLimit)))
      : 0,
  };
}

export function resolveEffectiveWorkbenchSettings(settings: Settings): WorkbenchSettings {
  const wb = settings.workbench;
  return {
    enabled: wb?.enabled !== false,
    systemPromptEnabled: wb?.systemPromptEnabled !== false,
    detectThreshold: Number.isFinite(wb?.detectThreshold) ? Number(wb!.detectThreshold) : 0.65,
    networkRecommendThreshold: Number.isFinite(wb?.networkRecommendThreshold)
      ? Number(wb!.networkRecommendThreshold)
      : 0.6,
    directAttachmentDebounceMs: Number.isFinite(wb?.directAttachmentDebounceMs)
      ? Math.max(0, Math.floor(Number(wb!.directAttachmentDebounceMs)))
      : 3000,
    allowAdminAutoApprove: wb?.allowAdminAutoApprove === true,
    defaultModel: wb?.defaultModel?.trim() || settings.agy.model || 'gemini-helium-low',
    defaultEffort: wb?.defaultEffort || 'medium',
    defaultDurationMinutes: Number.isFinite(wb?.defaultDurationMinutes)
      ? Math.max(1, Math.floor(Number(wb!.defaultDurationMinutes)))
      : 30,
    defaultMaxTurns: Number.isFinite(wb?.defaultMaxTurns) ? Math.max(1, Math.floor(Number(wb!.defaultMaxTurns))) : 5,
    pendingExpireMinutes: Number.isFinite(wb?.pendingExpireMinutes)
      ? Math.max(1, Math.floor(Number(wb!.pendingExpireMinutes)))
      : 30,
    sandboxRetentionHours: Number.isFinite(wb?.sandboxRetentionHours)
      ? Math.max(0.5, Number(wb!.sandboxRetentionHours))
      : 6,
    expiryGraceMinutes: Number.isFinite(wb?.expiryGraceMinutes)
      ? Math.max(5, Math.floor(Number(wb!.expiryGraceMinutes)))
      : 30,
    turnTimeoutSeconds: Number.isFinite(wb?.turnTimeoutSeconds)
      ? Math.max(30, Math.floor(Number(wb!.turnTimeoutSeconds)))
      : 300,
    commandTimeoutSeconds: Number.isFinite(wb?.commandTimeoutSeconds)
      ? Math.max(5, Math.floor(Number(wb!.commandTimeoutSeconds)))
      : 60,
    maxMemoryMb: Number.isFinite(wb?.maxMemoryMb) ? Math.max(128, Math.floor(Number(wb!.maxMemoryMb))) : 1024,
    maxProcesses: Number.isFinite(wb?.maxProcesses) ? Math.max(8, Math.floor(Number(wb!.maxProcesses))) : 64,
    maxSingleFileMb: Number.isFinite(wb?.maxSingleFileMb) ? Math.max(1, Math.floor(Number(wb!.maxSingleFileMb))) : 50,
    maxSandboxMb: Number.isFinite(wb?.maxSandboxMb) ? Math.max(32, Math.floor(Number(wb!.maxSandboxMb))) : 300,
    networkMode: wb?.networkMode === 'allowlist' ? 'allowlist' : 'public_only',
    allowedDomains: Array.isArray(wb?.allowedDomains)
      ? wb!.allowedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
      : [],
    toolchainVenvPath: wb?.toolchainVenvPath?.trim() || undefined,
    toolchainFontsPath: wb?.toolchainFontsPath?.trim() || undefined,
    notify: wb?.notify || {},
  };
}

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
    tightenFilePermissions(this.settingsPath, 0o600);
    this.settings = this.readSettingsFromDisk();
    this.loadAllPersonas();
  }

  getEffectiveSecrets(): ExternalSecrets {
    const ext = loadExternalSecrets(this.rootDir);
    return {
      decisionApiKey: ext.decisionApiKey || this.settings.decision?.apiKey?.trim() || undefined,
      aiStudioApiKey:
        ext.aiStudioApiKey ||
        this.settings.aiStudio?.apiKey?.trim() ||
        this.settings.decision?.apiKey?.trim() ||
        undefined,
      geminiLiveApiKey:
        ext.geminiLiveApiKey ||
        this.settings.geminiLive?.apiKey?.trim() ||
        ext.aiStudioApiKey ||
        this.settings.aiStudio?.apiKey?.trim() ||
        this.settings.decision?.apiKey?.trim() ||
        undefined,
      googleSafeBrowsingApiKey:
        ext.googleSafeBrowsingApiKey || this.settings.linkSafety?.googleSafeBrowsingApiKey?.trim() || undefined,
      cloudflareApiToken:
        ext.cloudflareApiToken || this.settings.linkSafety?.cloudflareApiToken?.trim() || undefined,
      workbenchTelegramBotToken:
        ext.workbenchTelegramBotToken || this.settings.workbench?.notify?.telegramBotToken?.trim() || undefined,
      workbenchServerChanKey:
        ext.workbenchServerChanKey || this.settings.workbench?.notify?.serverChanKey?.trim() || undefined,
      usageMonitorToken:
        ext.usageMonitorToken || this.settings.usageMonitor?.standaloneToken?.trim() || undefined,
    };
  }

  getUsageMonitorSettings(): UsageMonitorSettings {
    return resolveEffectiveUsageMonitorSettings(this.settings);
  }

  getWorkbenchSettings(): WorkbenchSettings {
    return resolveEffectiveWorkbenchSettings(this.settings);
  }

  getImageGenSettings(): ImageGenSettings {
    return resolveEffectiveImageGenSettings(this.settings);
  }

  getSettings(): Settings {
    return this.settings;
  }

  getPersonaPrompt(): string {
    return this.getPersonaPromptFor('agy', this.settings.agy.model);
  }

  getWorkbenchSystemPrompt(): string {
    return this.personaCache.get('workbench') || '';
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

  private getPromptsRoot(): string {
    return path.join(this.rootDir, 'prompts');
  }

  private assertPersonaRelPath(relOrTarget: string, label: string): string {
    if (!relOrTarget || typeof relOrTarget !== 'string') {
      throw new Error(`非法的人设路径 (${label})`);
    }
    if (path.isAbsolute(relOrTarget)) {
      throw new Error(`安全策略禁止人设路径使用绝对路径 (${label}): ${relOrTarget}`);
    }
    const promptsDir = this.getPromptsRoot();
    const insideRoot = assertPathInsideRoot(this.rootDir, relOrTarget);
    // 同时约束必须在 prompts/ 目录内，防止写项目根下的代码或配置文件
    const insidePrompts = assertPathInsideRoot(promptsDir, insideRoot);
    return insidePrompts;
  }

  getPersonaFilePath(key = 'agy'): string {
    if (key === 'agy') {
      return this.assertPersonaRelPath(
        this.settings.persona.systemPromptFile || 'prompts/persona.md',
        'agy',
      );
    }
    if (key === 'dsh') {
      return this.assertPersonaRelPath(
        this.settings.persona.dshSystemPromptFile || 'prompts/persona-dsh.md',
        'dsh',
      );
    }
    if (key === 'workbench') {
      return this.assertPersonaRelPath(
        this.settings.persona.workbenchSystemPromptFile || 'prompts/workbench-system.md',
        'workbench',
      );
    }
    const trimmedKey = String(key || '').trim();
    if (!trimmedKey || trimmedKey === '.' || trimmedKey === '..' || trimmedKey.includes('/') || trimmedKey.includes('\\') || trimmedKey.includes('..')) {
      throw new Error(`非法的人设键名: ${key}`);
    }
    const custom = this.settings.persona.modelPromptFiles?.[trimmedKey];
    if (custom) {
      return this.assertPersonaRelPath(custom, `modelPromptFiles.${trimmedKey}`);
    }
    // 默认新建 prompts/persona-<safeModel>.md，严格限制在 prompts/ 目录内
    const safe = trimmedKey.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
    if (!safe) {
      throw new Error(`非法的人设键名: ${key}`);
    }
    return this.assertPersonaRelPath(`prompts/persona-${safe}.md`, `custom.${trimmedKey}`);
  }

  getAllPersonas(): PersonaEntry[] {
    const agyRel = this.settings.persona.systemPromptFile || 'prompts/persona.md';
    const dshRel = this.settings.persona.dshSystemPromptFile || 'prompts/persona-dsh.md';
    const wbRel = this.settings.persona.workbenchSystemPromptFile || 'prompts/workbench-system.md';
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
      {
        key: 'workbench',
        label: `工作台 | agy 系统提示词`,
        filePath: wbRel,
        content: this.personaCache.get('workbench') || '',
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
    writeFileSecureAtomic(this.settingsPath, JSON.stringify(next, null, 2) + '\n', 0o600);
    this.settings = next;
    this.loadAllPersonas();
    return this.settings;
  }

  savePersonaPrompt(content: string, key = 'agy'): PersonaEntry {
    const filePath = this.getPersonaFilePath(key);
    // 写前二次校验目录与路径边界
    assertPathInsideRoot(this.rootDir, filePath);
    assertPathInsideRoot(this.getPromptsRoot(), filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSecureAtomic(filePath, content, 0o600);
    this.personaCache.set(key, content.trim());

    // 如果是新模型的自定义人设，自动写回 settings.json 的 modelPromptFiles
    if (key !== 'agy' && key !== 'dsh' && key !== 'workbench') {
      const rel = path.relative(this.rootDir, filePath).replace(/\\/g, '/');
      if (!this.settings.persona.modelPromptFiles) {
        this.settings.persona.modelPromptFiles = {};
      }
      if (this.settings.persona.modelPromptFiles[key] !== rel) {
        this.settings.persona.modelPromptFiles[key] = rel;
        writeFileSecureAtomic(this.settingsPath, JSON.stringify(this.settings, null, 2) + '\n', 0o600);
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
    this.personaCache.set(
      'workbench',
      readOrDefault(this.getPersonaFilePath('workbench'), ''),
    );

    const extras = this.settings.persona.modelPromptFiles || {};
    for (const [modelId] of Object.entries(extras)) {
      try {
        this.personaCache.set(modelId, readOrDefault(this.getPersonaFilePath(modelId), ''));
      } catch {
        // 忽略越界或非法自定义人设路径
      }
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
    // 校验人设文件路径不能越界项目根或 prompts/ 目录 (F-07)
    if (s.persona?.systemPromptFile) {
      this.assertPersonaRelPath(s.persona.systemPromptFile, 'persona.systemPromptFile');
    }
    if (s.persona?.dshSystemPromptFile) {
      this.assertPersonaRelPath(s.persona.dshSystemPromptFile, 'persona.dshSystemPromptFile');
    }
    if (s.persona?.workbenchSystemPromptFile) {
      this.assertPersonaRelPath(s.persona.workbenchSystemPromptFile, 'persona.workbenchSystemPromptFile');
    }
    if (s.persona?.modelPromptFiles && typeof s.persona.modelPromptFiles === 'object') {
      for (const [modelKey, relPath] of Object.entries(s.persona.modelPromptFiles)) {
        if (!relPath) continue;
        this.assertPersonaRelPath(relPath, `persona.modelPromptFiles.${modelKey}`);
      }
    }
    if (s.context?.emptyMentionContextMessages !== undefined) {
      const n = s.context.emptyMentionContextMessages;
      if (!Number.isFinite(n) || n < 0) {
        throw new Error('settings.json 中的 context.emptyMentionContextMessages 必须是 >= 0 的数字');
      }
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
      if (chat.emptyMentionContextMessages !== undefined) {
        const n = chat.emptyMentionContextMessages;
        if (!Number.isFinite(n) || n < 0) {
          throw new Error(
            `watchChats[${chat.name || chat.chatId}].emptyMentionContextMessages 必须是 >= 0 的数字`,
          );
        }
      }
      if (chat.imageGenDailyLimit !== undefined) {
        const n = chat.imageGenDailyLimit;
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
          throw new Error(
            `watchChats[${chat.name || chat.chatId}].imageGenDailyLimit 必须是 >= 0 的整数`,
          );
        }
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
    if (s.imageGen) {
      const ig = s.imageGen;
      if (ig.detectThreshold !== undefined && (!Number.isFinite(ig.detectThreshold) || ig.detectThreshold < 0 || ig.detectThreshold > 1)) {
        throw new Error('settings.json 中的 imageGen.detectThreshold 必须是 0~1 之间的数字');
      }
      if (
        ig.defaultGroupDailyLimit !== undefined &&
        (!Number.isFinite(ig.defaultGroupDailyLimit) ||
          !Number.isInteger(ig.defaultGroupDailyLimit) ||
          ig.defaultGroupDailyLimit < 0)
      ) {
        throw new Error('settings.json 中的 imageGen.defaultGroupDailyLimit 必须是 >= 0 的整数');
      }
      if (
        ig.defaultDirectDailyLimit !== undefined &&
        (!Number.isFinite(ig.defaultDirectDailyLimit) ||
          !Number.isInteger(ig.defaultDirectDailyLimit) ||
          ig.defaultDirectDailyLimit < 0)
      ) {
        throw new Error('settings.json 中的 imageGen.defaultDirectDailyLimit 必须是 >= 0 的整数');
      }
    }
    if (s.geminiLive) {
      const gl = s.geminiLive;
      const validSurfaces = new Set(['auto', 'live_interactions', 'bidi_generate_content']);
      if (gl.surface !== undefined && !validSurfaces.has(gl.surface)) {
        throw new Error(`settings.json 中的 geminiLive.surface 非法: ${String(gl.surface)}`);
      }
      const validThinking = new Set(['minimal', 'low', 'medium', 'high']);
      if (gl.thinkingLevel !== undefined && !validThinking.has(gl.thinkingLevel)) {
        throw new Error(`settings.json 中的 geminiLive.thinkingLevel 非法: ${String(gl.thinkingLevel)}`);
      }
      const validModalities = new Set(['AUDIO', 'TEXT']);
      if (gl.responseModality !== undefined && !validModalities.has(gl.responseModality)) {
        throw new Error(`settings.json 中的 geminiLive.responseModality 非法: ${String(gl.responseModality)}`);
      }
      const validVad = new Set(['auto', 'manual']);
      if (gl.vadMode !== undefined && !validVad.has(gl.vadMode)) {
        throw new Error(`settings.json 中的 geminiLive.vadMode 非法: ${String(gl.vadMode)}`);
      }
      if (gl.timeoutSeconds !== undefined && (!Number.isFinite(gl.timeoutSeconds) || gl.timeoutSeconds <= 0)) {
        throw new Error('settings.json 中的 geminiLive.timeoutSeconds 必须是大于 0 的数字');
      }
      if (
        gl.ephemeralTokenTtlSeconds !== undefined &&
        (!Number.isFinite(gl.ephemeralTokenTtlSeconds) ||
          gl.ephemeralTokenTtlSeconds < 60 ||
          gl.ephemeralTokenTtlSeconds > 72000)
      ) {
        throw new Error('settings.json 中的 geminiLive.ephemeralTokenTtlSeconds 必须是 60~72000 之间的数字');
      }
      const effectiveModel = (gl.customModel?.trim() || gl.model?.trim() || 'gemini-live-1').toLowerCase();
      const bidiOnlyModels = new Set(['gemini-4-live', 'gemini-4-live-translate', 'gemini-transcribe-live-1']);
      if (bidiOnlyModels.has(effectiveModel) && gl.surface === 'live_interactions') {
        throw new Error(`${effectiveModel} 仅支持 bidi_generate_content (WebSocket)，不支持 live_interactions`);
      }
      if (effectiveModel === 'gemini-live-duplex-1' && gl.surface === 'bidi_generate_content') {
        throw new Error('gemini-live-duplex-1 仅支持 live_interactions，不支持 bidi_generate_content');
      }
      if (effectiveModel === 'gemini-live-duplex-1' && gl.thinkingLevel === 'minimal') {
        throw new Error('gemini-live-duplex-1 不支持 thinkingLevel="minimal"，请改用 low / medium / high');
      }
    }
  }
}
