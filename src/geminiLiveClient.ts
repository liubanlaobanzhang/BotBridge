import { GoogleGenAI, Modality, ThinkingLevel, type LiveConnectConfig } from '@google/genai';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import type { ConfigManager } from './config.js';
import type {
  GeminiLiveResponseModality,
  GeminiLiveSettings,
  GeminiLiveSurface,
  GeminiLiveThinkingLevel,
  GeminiLiveVadMode,
} from './types.js';

export const GEMINI_LIVE_API_VERSION = 'v1beta' as const;
export const GEMINI_LIVE_DEFAULT_MODEL = 'gemini-live-1' as const;

export interface GeminiLivePresetModel {
  id: string;
  label: string;
  status: 'stable' | 'preview';
  supportedSurfaces: Array<'live_interactions' | 'bidi_generate_content'>;
  defaultSurface: 'live_interactions' | 'bidi_generate_content';
  freeTierNote: string;
  supportsImplicitCacheDiscount: boolean;
}

export const GEMINI_LIVE_PRESET_MODELS: readonly GeminiLivePresetModel[] = [
  {
    id: 'gemini-live-1',
    label: 'Gemini Live 1 (推荐默认)',
    status: 'stable',
    supportedSurfaces: ['live_interactions', 'bidi_generate_content'],
    defaultSurface: 'live_interactions',
    freeTierNote: 'Free Tier: 5 RPM / 65K TPM / 20 RPD / 5 并发会话',
    supportsImplicitCacheDiscount: true,
  },
  {
    id: 'gemini-4-live',
    label: 'Gemini 4 Live (稳定保留)',
    status: 'stable',
    supportedSurfaces: ['bidi_generate_content'],
    defaultSurface: 'bidi_generate_content',
    freeTierNote: 'Free Tier: 65K TPM（Bidi WS，支持历史对话注入）',
    supportsImplicitCacheDiscount: false,
  },
] as const;

const BIDI_ONLY_MODELS = new Set([
  'gemini-4-live',
  'gemini-4-live-translate',
  'gemini-transcribe-live-1',
]);

export interface GeminiLiveResolvedConfig {
  enabled: boolean;
  model: string;
  presetModel: string;
  customModel: string;
  surface: 'live_interactions' | 'bidi_generate_content';
  thinkingLevel: GeminiLiveThinkingLevel;
  responseModality: GeminiLiveResponseModality;
  voice: string;
  language: string;
  vadMode: GeminiLiveVadMode;
  enableGoogleSearch: boolean;
  enableInputTranscription: boolean;
  enableOutputTranscription: boolean;
  ephemeralTokenTtlSeconds: number;
  timeoutSeconds: number;
  apiVersion: typeof GEMINI_LIVE_API_VERSION;
}

export interface GeminiLiveStatusSummary {
  enabled: boolean;
  ready: boolean;
  apiKeyConfigured: boolean;
  model: string;
  presetModel: string;
  customModel: string;
  surface: 'live_interactions' | 'bidi_generate_content';
  thinkingLevel: GeminiLiveThinkingLevel;
  responseModality: GeminiLiveResponseModality;
  voice: string;
  language: string;
  vadMode: GeminiLiveVadMode;
  enableGoogleSearch: boolean;
  enableInputTranscription: boolean;
  enableOutputTranscription: boolean;
  ephemeralTokenTtlSeconds: number;
  timeoutSeconds: number;
  apiVersion: typeof GEMINI_LIVE_API_VERSION;
  presets: readonly GeminiLivePresetModel[];
}

export interface GeminiLiveSessionOverrides {
  apiKey?: string;
  proxyUrl?: string;
  model?: string;
  customModel?: string;
  surface?: GeminiLiveSurface;
  thinkingLevel?: GeminiLiveThinkingLevel;
  responseModality?: GeminiLiveResponseModality;
  voice?: string;
  language?: string;
  vadMode?: GeminiLiveVadMode;
  enableGoogleSearch?: boolean;
  enableInputTranscription?: boolean;
  enableOutputTranscription?: boolean;
  ephemeralTokenTtlSeconds?: number;
  timeoutSeconds?: number;
}

export interface GeminiLiveInteractionsCreateOptions extends GeminiLiveSessionOverrides {
  systemInstruction?: string;
  silentHistoryInput?: Array<{ role: 'user' | 'model'; text: string }>;
  mintAuthToken?: boolean;
}

export interface GeminiLiveBidiConfigOptions extends GeminiLiveSessionOverrides {
  systemInstruction?: string;
}

export interface GeminiLiveTestResult {
  model: string;
  surface: 'live_interactions' | 'bidi_generate_content';
  apiVersion: typeof GEMINI_LIVE_API_VERSION;
  durationMs: number;
  proxyUsed: string;
  displayName?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods: string[];
  warnings: string[];
}

export function resolveGeminiLiveModel(
  cfg?: Partial<GeminiLiveSettings>,
  overrides?: { model?: string; customModel?: string },
): string {
  const customOverride = overrides?.customModel?.trim();
  if (customOverride) return customOverride;
  const cfgCustom = cfg?.customModel?.trim();
  if (overrides?.customModel === undefined && cfgCustom) return cfgCustom;
  const modelOverride = overrides?.model?.trim();
  if (modelOverride) return modelOverride;
  const cfgModel = cfg?.model?.trim();
  if (cfgModel) return cfgModel;
  return GEMINI_LIVE_DEFAULT_MODEL;
}

export function resolveGeminiLiveSurface(
  model: string,
  requested?: GeminiLiveSurface,
): 'live_interactions' | 'bidi_generate_content' {
  const normalized = model.trim().toLowerCase();
  const req = requested && requested !== 'auto' ? requested : undefined;

  if (BIDI_ONLY_MODELS.has(normalized)) {
    if (req === 'live_interactions') {
      throw new Error(`${model} 仅支持 bidi_generate_content (WebSocket)，不支持 live_interactions`);
    }
    return 'bidi_generate_content';
  }

  if (normalized === 'gemini-live-duplex-1') {
    if (req === 'bidi_generate_content') {
      throw new Error('gemini-live-duplex-1 仅支持 live_interactions，不支持 bidi_generate_content');
    }
    return 'live_interactions';
  }

  if (req) return req;
  return 'live_interactions';
}

export function toBidiThinkingLevel(
  level?: GeminiLiveThinkingLevel,
): 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' {
  switch (level) {
    case 'low':
      return 'LOW';
    case 'medium':
      return 'MEDIUM';
    case 'high':
      return 'HIGH';
    case 'minimal':
    default:
      return 'MINIMAL';
  }
}

export function toLiveInteractionsThinkingLevel(
  level?: GeminiLiveThinkingLevel,
): 'minimal' | 'low' | 'medium' | 'high' {
  if (level === 'low' || level === 'medium' || level === 'high') {
    return level;
  }
  return 'minimal';
}

function toSdkThinkingLevelEnum(level: 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH'): ThinkingLevel {
  switch (level) {
    case 'LOW':
      return ThinkingLevel.LOW;
    case 'MEDIUM':
      return ThinkingLevel.MEDIUM;
    case 'HIGH':
      return ThinkingLevel.HIGH;
    case 'MINIMAL':
    default:
      return ThinkingLevel.MINIMAL;
  }
}

export class GeminiLiveClient {
  private readonly config: ConfigManager;
  private proxyAgentCache: { url: string; agent: ProxyAgent } | null = null;

  constructor(config: ConfigManager) {
    this.config = config;
  }

  getApiKey(override?: string): string {
    if (override && override.trim()) return override.trim();
    const fromEffective = this.config.getEffectiveSecrets().geminiLiveApiKey;
    if (fromEffective) return fromEffective;
    return (process.env.GEMINI_API_KEY || '').trim();
  }

  getProxyUrl(override?: string): string {
    if (override !== undefined) return override.trim();
    const s = this.config.getSettings();
    const own = s.geminiLive?.proxyUrl?.trim();
    if (own) return own;
    const ais = s.aiStudio?.proxyUrl?.trim();
    if (ais) return ais;
    const dec = s.decision?.proxyUrl?.trim();
    if (dec) return dec;
    return (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim();
  }

  private getProxyAgent(proxyUrl: string): ProxyAgent | undefined {
    if (!proxyUrl) return undefined;
    if (this.proxyAgentCache && this.proxyAgentCache.url === proxyUrl) {
      return this.proxyAgentCache.agent;
    }
    const agent = new ProxyAgent(proxyUrl);
    this.proxyAgentCache = { url: proxyUrl, agent };
    return agent;
  }

  getResolvedConfig(overrides?: GeminiLiveSessionOverrides): GeminiLiveResolvedConfig {
    const cfg = this.config.getSettings().geminiLive;
    const presetModel = overrides?.model?.trim() || cfg?.model?.trim() || GEMINI_LIVE_DEFAULT_MODEL;
    const customModel =
      overrides?.customModel !== undefined
        ? overrides.customModel.trim()
        : cfg?.customModel?.trim() || '';
    const model = resolveGeminiLiveModel(cfg, {
      model: overrides?.model,
      customModel: overrides?.customModel,
    });
    const surface = resolveGeminiLiveSurface(model, overrides?.surface ?? cfg?.surface ?? 'auto');
    const thinkingLevel = overrides?.thinkingLevel ?? cfg?.thinkingLevel ?? 'minimal';
    const responseModality = overrides?.responseModality ?? cfg?.responseModality ?? 'AUDIO';
    const voice = overrides?.voice?.trim() || cfg?.voice?.trim() || 'Fola';
    const language = overrides?.language?.trim() || cfg?.language?.trim() || 'zh-CN';
    const vadMode = overrides?.vadMode ?? cfg?.vadMode ?? 'auto';
    const enableGoogleSearch = overrides?.enableGoogleSearch ?? cfg?.enableGoogleSearch ?? false;
    const enableInputTranscription =
      overrides?.enableInputTranscription ?? cfg?.enableInputTranscription !== false;
    const enableOutputTranscription =
      overrides?.enableOutputTranscription ?? cfg?.enableOutputTranscription !== false;
    const ephemeralTokenTtlSeconds = Math.min(
      72000,
      Math.max(60, Math.floor(overrides?.ephemeralTokenTtlSeconds ?? cfg?.ephemeralTokenTtlSeconds ?? 1800)),
    );
    const timeoutSeconds = Math.min(
      300,
      Math.max(5, Math.floor(overrides?.timeoutSeconds ?? cfg?.timeoutSeconds ?? 30)),
    );

    if (model.toLowerCase() === 'gemini-live-duplex-1' && thinkingLevel === 'minimal') {
      throw new Error('gemini-live-duplex-1 不支持 thinkingLevel="minimal"，请改用 low / medium / high');
    }

    return {
      enabled: cfg?.enabled === true,
      model,
      presetModel,
      customModel,
      surface,
      thinkingLevel,
      responseModality,
      voice,
      language,
      vadMode,
      enableGoogleSearch,
      enableInputTranscription,
      enableOutputTranscription,
      ephemeralTokenTtlSeconds,
      timeoutSeconds,
      apiVersion: GEMINI_LIVE_API_VERSION,
    };
  }

  isReady(): boolean {
    const cfg = this.config.getSettings().geminiLive;
    if (!cfg || cfg.enabled !== true) return false;
    return this.getApiKey().length > 0;
  }

  getStatusSummary(): GeminiLiveStatusSummary {
    const cfg = this.config.getSettings().geminiLive;
    const apiKeyConfigured = this.getApiKey().length > 0;
    try {
      const resolved = this.getResolvedConfig();
      return {
        enabled: resolved.enabled,
        ready: resolved.enabled && apiKeyConfigured,
        apiKeyConfigured,
        model: resolved.model,
        presetModel: resolved.presetModel,
        customModel: resolved.customModel,
        surface: resolved.surface,
        thinkingLevel: resolved.thinkingLevel,
        responseModality: resolved.responseModality,
        voice: resolved.voice,
        language: resolved.language,
        vadMode: resolved.vadMode,
        enableGoogleSearch: resolved.enableGoogleSearch,
        enableInputTranscription: resolved.enableInputTranscription,
        enableOutputTranscription: resolved.enableOutputTranscription,
        ephemeralTokenTtlSeconds: resolved.ephemeralTokenTtlSeconds,
        timeoutSeconds: resolved.timeoutSeconds,
        apiVersion: GEMINI_LIVE_API_VERSION,
        presets: GEMINI_LIVE_PRESET_MODELS,
      };
    } catch {
      const model = resolveGeminiLiveModel(cfg);
      return {
        enabled: cfg?.enabled === true,
        ready: false,
        apiKeyConfigured,
        model,
        presetModel: cfg?.model?.trim() || GEMINI_LIVE_DEFAULT_MODEL,
        customModel: cfg?.customModel?.trim() || '',
        surface: BIDI_ONLY_MODELS.has(model.toLowerCase()) ? 'bidi_generate_content' : 'live_interactions',
        thinkingLevel: cfg?.thinkingLevel ?? 'minimal',
        responseModality: cfg?.responseModality ?? 'AUDIO',
        voice: cfg?.voice?.trim() || 'Fola',
        language: cfg?.language?.trim() || 'zh-CN',
        vadMode: cfg?.vadMode ?? 'auto',
        enableGoogleSearch: cfg?.enableGoogleSearch ?? false,
        enableInputTranscription: cfg?.enableInputTranscription !== false,
        enableOutputTranscription: cfg?.enableOutputTranscription !== false,
        ephemeralTokenTtlSeconds: cfg?.ephemeralTokenTtlSeconds ?? 1800,
        timeoutSeconds: cfg?.timeoutSeconds ?? 30,
        apiVersion: GEMINI_LIVE_API_VERSION,
        presets: GEMINI_LIVE_PRESET_MODELS,
      };
    }
  }

  /**
   * 构造 Live Interactions API (v1beta) 建连参数。
   * 关键规则：
   * - 必须固定 store: false 与 api_version: 'v1beta'
   * - thinking_level 必须为小写
   * - speech_config 必须为数组
   */
  buildLiveInteractionsCreateParams(
    options?: GeminiLiveInteractionsCreateOptions,
  ): Record<string, unknown> {
    const resolved = this.getResolvedConfig(options);
    if (resolved.surface !== 'live_interactions') {
      throw new Error(
        `当前模型 ${resolved.model} 路由为 ${resolved.surface}，不能构造 live_interactions 参数`,
      );
    }

    const params: Record<string, unknown> = {
      model: resolved.model,
      store: false,
      api_version: GEMINI_LIVE_API_VERSION,
      generation_config: {
        thinking_level: toLiveInteractionsThinkingLevel(resolved.thinkingLevel),
        speech_config: [{ voice: resolved.voice, language: resolved.language }],
      },
    };

    if (options?.systemInstruction?.trim()) {
      params.system_instruction = options.systemInstruction.trim();
    }

    if (resolved.enableGoogleSearch) {
      params.tools = [{ type: 'google_search' }];
    }

    if (resolved.vadMode === 'manual' && resolved.model.toLowerCase() !== 'gemini-live-duplex-1') {
      params.audio_config = {
        input_stream: 'audio/pcm;rate=16000',
        vad_mode: 'manual',
      };
    }

    if (options?.silentHistoryInput && options.silentHistoryInput.length > 0) {
      params.input = options.silentHistoryInput.map((turn) => ({
        role: turn.role,
        content: [{ type: 'text', text: turn.text }],
      }));
      params.input_mode = 'silent';
    }

    return params;
  }

  /**
   * 构造 BidiGenerateContent WebSocket API (v1beta) 会话配置。
   * 关键规则：
   * - responseModalities 单次会话只能为 AUDIO 或 TEXT
   * - thinkingLevel 必须为全大写（MINIMAL/LOW/MEDIUM/HIGH，否则 WS 1007）
   * - 不传已废弃字段 thinkingBudget / enable_affective_dialog / proactive_audio: false
   */
  buildBidiConnectConfig(options?: GeminiLiveBidiConfigOptions): LiveConnectConfig {
    const resolved = this.getResolvedConfig(options);
    const upperThinking = toBidiThinkingLevel(resolved.thinkingLevel);

    const config: LiveConnectConfig = {
      responseModalities: [
        resolved.responseModality === 'TEXT' ? Modality.TEXT : Modality.AUDIO,
      ],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: resolved.voice,
          },
        },
      },
      thinkingConfig: {
        thinkingLevel: toSdkThinkingLevelEnum(upperThinking),
      },
    };

    if (resolved.enableInputTranscription) {
      config.inputAudioTranscription = {};
    }
    if (resolved.enableOutputTranscription) {
      config.outputAudioTranscription = {};
    }
    if (options?.systemInstruction?.trim()) {
      config.systemInstruction = {
        parts: [{ text: options.systemInstruction.trim() }],
      };
    }
    if (resolved.enableGoogleSearch) {
      config.tools = [{ googleSearch: {} }];
    }

    return config;
  }

  /**
   * 预留：创建 Live Interactions 会话并按需签发 interaction-scoped 短期 auth_token。
   */
  async createLiveInteractionSession(
    options?: GeminiLiveInteractionsCreateOptions,
  ): Promise<{
    interactionId: string;
    authToken?: string;
    model: string;
    surface: 'live_interactions';
    apiVersion: typeof GEMINI_LIVE_API_VERSION;
    durationMs: number;
  }> {
    const apiKey = this.getApiKey(options?.apiKey);
    if (!apiKey) {
      throw new Error('未配置 Gemini Live API Key（留空时需在 aiStudio.apiKey 或 decision.apiKey 中配置）');
    }

    const resolved = this.getResolvedConfig(options);
    const params = this.buildLiveInteractionsCreateParams(options);
    const proxyUrl = this.getProxyUrl(options?.proxyUrl);
    const timeoutMs = resolved.timeoutSeconds * 1000;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const fetchOptions: Record<string, unknown> = { signal: controller.signal };
    const dispatcher = this.getProxyAgent(proxyUrl);
    if (dispatcher) {
      fetchOptions.dispatcher = dispatcher;
    }

    const ai = new GoogleGenAI({ apiKey, apiVersion: GEMINI_LIVE_API_VERSION });
    const started = Date.now();
    try {
      const interaction = (await ai.interactions.create(
        params as unknown as Parameters<typeof ai.interactions.create>[0],
        {
          timeout_ms: timeoutMs,
          fetchOptions: fetchOptions as RequestInit,
        },
      )) as { id?: string };

      if (!interaction?.id) {
        throw new Error('Live Interactions 创建成功但未返回 interaction id');
      }

      let authToken: string | undefined;
      if (options?.mintAuthToken !== false) {
        const expireTime = new Date(Date.now() + resolved.ephemeralTokenTtlSeconds * 1000).toISOString();
        const tokenResp = (await ai.interactions.authTokens.create(
          interaction.id,
          {
            api_version: GEMINI_LIVE_API_VERSION,
            expire_time: expireTime,
          } as unknown as Parameters<typeof ai.interactions.authTokens.create>[1],
          {
            timeout_ms: timeoutMs,
            fetchOptions: fetchOptions as RequestInit,
          },
        )) as { auth_token?: string };
        authToken = tokenResp?.auth_token;
      }

      return {
        interactionId: interaction.id,
        authToken,
        model: resolved.model,
        surface: 'live_interactions',
        apiVersion: GEMINI_LIVE_API_VERSION,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const elapsed = Date.now() - started;
      const msg = (err as Error)?.message || String(err);
      if (controller.signal.aborted || /abort|timeout|timed out/i.test(msg)) {
        throw new Error(
          `Gemini Live 会话创建超时 (${timeoutMs}ms，已耗时 ${elapsed}ms)${proxyUrl ? `，请检查代理 ${proxyUrl}` : ''}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 零 RPD 配额消耗的 v1beta 模型元数据连通性探测。
   */
  async testConnection(overrides?: GeminiLiveSessionOverrides): Promise<GeminiLiveTestResult> {
    const resolved = this.getResolvedConfig(overrides);
    const apiKey = this.getApiKey(overrides?.apiKey);
    if (!apiKey) {
      throw new Error('未配置 Gemini Live API Key（留空时需在 aiStudio.apiKey 或 decision.apiKey 中配置）');
    }

    const warnings: string[] = [];
    if (resolved.surface === 'live_interactions' && resolved.vadMode === 'manual') {
      warnings.push('vadMode="manual" 仅支持 WebSocket（WebRTC 下会被拒绝）。');
    }
    if (resolved.model.toLowerCase() === 'gemini-4-live') {
      warnings.push('gemini-4-live 仅支持 BidiGenerateContent (WS)，不支持隐式上下文缓存折扣。');
    }
    if (resolved.model.toLowerCase() === 'gemini-live-duplex-1') {
      warnings.push('gemini-live-duplex-1 为 Preview 全双工模型，禁止用于 always-on 常驻场景。');
    }

    const proxyUrl = this.getProxyUrl(overrides?.proxyUrl);
    const timeoutMs = Math.min(30000, Math.max(5000, resolved.timeoutSeconds * 1000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const dispatcher = this.getProxyAgent(proxyUrl);

    const url = `https://generativelanguage.googleapis.com/${GEMINI_LIVE_API_VERSION}/models/${encodeURIComponent(
      resolved.model,
    )}`;
    const started = Date.now();
    try {
      const resp = await undiciFetch(url, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        let detail = rawText.slice(0, 300);
        try {
          const parsedErr = JSON.parse(rawText) as { error?: { message?: string } };
          if (parsedErr?.error?.message) detail = parsedErr.error.message;
        } catch {
          // keep snippet
        }
        throw new Error(`Gemini Live v1beta 元数据探测失败 (HTTP ${resp.status}): ${detail}`);
      }
      const meta = JSON.parse(rawText) as {
        displayName?: string;
        inputTokenLimit?: number;
        outputTokenLimit?: number;
        supportedGenerationMethods?: string[];
      };

      return {
        model: resolved.model,
        surface: resolved.surface,
        apiVersion: GEMINI_LIVE_API_VERSION,
        durationMs: Date.now() - started,
        proxyUsed: proxyUrl,
        displayName: meta.displayName,
        inputTokenLimit: meta.inputTokenLimit,
        outputTokenLimit: meta.outputTokenLimit,
        supportedGenerationMethods: Array.isArray(meta.supportedGenerationMethods)
          ? meta.supportedGenerationMethods
          : [],
        warnings,
      };
    } catch (err) {
      const elapsed = Date.now() - started;
      const msg = (err as Error)?.message || String(err);
      if (controller.signal.aborted || /abort|timeout|timed out/i.test(msg)) {
        throw new Error(
          `Gemini Live 连通性探测超时 (${timeoutMs}ms，已耗时 ${elapsed}ms)${proxyUrl ? `，请检查代理 ${proxyUrl}` : ''}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
