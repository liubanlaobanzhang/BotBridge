import { GoogleGenAI, type Interactions } from '@google/genai';
import fs from 'node:fs';
import path from 'node:path';
import { ProxyAgent } from 'undici';
import type { ConfigManager } from './config.js';

export interface AiStudioImageAttachment {
  absolutePath: string;
  mimeType: string;
}

export interface AiStudioPromptOptions {
  prompt: string;
  systemInstruction?: string;
  previousInteractionId?: string | null;
  images?: AiStudioImageAttachment[];
  enableWebSearch?: boolean;
  timeoutSeconds?: number;
  overrideApiKey?: string;
  overrideProxyUrl?: string;
  overrideModel?: string;
  overrideThinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
}

export interface AiStudioPromptResult {
  interactionId: string;
  response: string;
  durationSeconds: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/heic' | 'image/heif';

function normalizeImageMime(mimeType: string, filePath: string): SupportedImageMime {
  const m = (mimeType || '').toLowerCase();
  if (m === 'image/png' || filePath.endsWith('.png')) return 'image/png';
  if (m === 'image/webp' || filePath.endsWith('.webp')) return 'image/webp';
  if (m === 'image/heic') return 'image/heic';
  if (m === 'image/heif') return 'image/heif';
  return 'image/jpeg';
}

export class AiStudioClient {
  private readonly config: ConfigManager;
  private proxyAgentCache: { url: string; agent: ProxyAgent } | null = null;

  constructor(config: ConfigManager) {
    this.config = config;
  }

  getApiKey(override?: string): string {
    if (override && override.trim()) return override.trim();
    const s = this.config.getSettings();
    const own = s.aiStudio?.apiKey?.trim();
    if (own) return own;
    const dec = s.decision?.apiKey?.trim();
    if (dec) return dec;
    return (process.env.GEMINI_API_KEY || '').trim();
  }

  getProxyUrl(override?: string): string {
    if (override !== undefined) return override.trim();
    const s = this.config.getSettings();
    const own = s.aiStudio?.proxyUrl?.trim();
    if (own) return own;
    const dec = s.decision?.proxyUrl?.trim();
    if (dec) return dec;
    return (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim();
  }

  isReady(): boolean {
    const cfg = this.config.getSettings().aiStudio;
    if (cfg && cfg.enabled === false) return false;
    return this.getApiKey().length > 0;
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

  async runPrompt(options: AiStudioPromptOptions): Promise<AiStudioPromptResult> {
    const apiKey = this.getApiKey(options.overrideApiKey);
    if (!apiKey) {
      throw new Error('未配置 AI Studio API Key（可在 settings.json 的 aiStudio.apiKey 或 decision.apiKey 中填写）');
    }

    const cfg = this.config.getSettings().aiStudio;
    const model = options.overrideModel?.trim() || cfg?.model?.trim() || 'gemini-4-hydrogen';
    const proxyUrl = this.getProxyUrl(options.overrideProxyUrl);
    const timeoutMs = (options.timeoutSeconds ?? cfg?.timeoutSeconds ?? 60) * 1000;

    const ai = new GoogleGenAI({ apiKey });

    let input: string | Array<Interactions.Content>;
    if (options.images && options.images.length > 0) {
      const parts: Array<Interactions.Content> = [{ type: 'text', text: options.prompt }];
      for (const img of options.images.slice(0, 3)) {
        if (!fs.existsSync(img.absolutePath)) continue;
        try {
          const buf = fs.readFileSync(img.absolutePath);
          parts.push({
            type: 'image',
            data: buf.toString('base64'),
            mime_type: normalizeImageMime(img.mimeType, path.basename(img.absolutePath)),
          });
        } catch {
          // ignore unreadable image
        }
      }
      input = parts;
    } else {
      input = options.prompt;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const fetchOptions: Record<string, unknown> = { signal: controller.signal };
    const dispatcher = this.getProxyAgent(proxyUrl);
    if (dispatcher) {
      fetchOptions.dispatcher = dispatcher;
    }

    const params: Interactions.CreateModelInteractionParamsNonStreaming = {
      model,
      input,
      store: true,
      stream: false,
    };

    if (options.systemInstruction) {
      params.system_instruction = options.systemInstruction;
    }
    if (options.previousInteractionId) {
      params.previous_interaction_id = options.previousInteractionId;
    }
    if (options.enableWebSearch) {
      params.tools = [{ type: 'google_search' }];
    }
    const thinkingLevel = options.overrideThinkingLevel || cfg?.thinkingLevel;
    if (thinkingLevel) {
      params.generation_config = {
        thinking_level: thinkingLevel,
      };
    }

    const started = Date.now();
    try {
      const interaction = await ai.interactions.create(params, {
        timeout_ms: timeoutMs,
        fetchOptions: fetchOptions as RequestInit,
      });
      if (!('id' in interaction)) {
        throw new Error('AI Studio 返回了非预期的流式响应');
      }
      const durationSeconds = (Date.now() - started) / 1000;
      const responseText = (interaction.output_text ?? '').trim();
      const inputTokens = interaction.usage?.total_input_tokens ?? 0;
      const outputTokens = interaction.usage?.total_output_tokens ?? 0;
      const totalTokens = interaction.usage?.total_tokens ?? inputTokens + outputTokens;

      return {
        interactionId: interaction.id,
        response: responseText,
        durationSeconds,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens,
        },
      };
    } catch (err) {
      const elapsed = Date.now() - started;
      const msg = (err as Error)?.message || String(err);
      if (controller.signal.aborted || /abort|timeout|timed out/i.test(msg)) {
        throw new Error(
          `AI Studio 请求超时 (${timeoutMs}ms，已耗时 ${elapsed}ms)${proxyUrl ? `，请检查代理 ${proxyUrl}` : ''}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection(overrides?: {
    apiKey?: string;
    proxyUrl?: string;
    model?: string;
  }): Promise<{ model: string; durationMs: number; reply: string; proxyUsed: string }> {
    const proxyUsed = this.getProxyUrl(overrides?.proxyUrl);
    const model = overrides?.model?.trim() || this.config.getSettings().aiStudio?.model || 'gemini-4-hydrogen';
    const res = await this.runPrompt({
      prompt: '只回复两个字：喵喵',
      timeoutSeconds: 10,
      overrideApiKey: overrides?.apiKey,
      overrideProxyUrl: overrides?.proxyUrl,
      overrideModel: model,
    });
    return {
      model,
      durationMs: Math.round(res.durationSeconds * 1000),
      reply: res.response,
      proxyUsed,
    };
  }
}
