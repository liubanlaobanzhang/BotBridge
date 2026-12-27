import { fetch as undiciFetch, ProxyAgent, WebSocket as UndiciWebSocket } from 'undici';
import type { ConfigManager } from './config.js';
import type { GeminiLiveClient } from './geminiLiveClient.js';
import type { VoiceReplySettings } from './types.js';

const NEGATIVE_VOICE_REQUEST_RE =
  /(别|不要|不用|别用|无需|不需要|勿)\s*(再)?\s*(发|用|回)?\s*语音|文字回|打字回|text\s+only/i;

const EXPLICIT_VOICE_REQUEST_RE =
  /(发|来|回|给|用|说|念)\s*(一|个|条|段|下)?\s*语音|语音\s*(回复|说|念|发|消息|读)|说给我听|念给我听|读给我听|听你(说|念|读|声音)|voice\s*(reply|note|message)|send\s+(a\s+)?voice/i;

const LIVE_READER_SYSTEM_INSTRUCTION =
  '你是专职语音朗读器。请将收到的每条文本一字不差、自然流畅地朗读成语音，严禁添加开场白、评论、解释或改写。';

export function buildLiveConnectEvent(interactionId: string): {
  event_type: 'interaction.connect';
  id: string;
} {
  return {
    event_type: 'interaction.connect',
    id: interactionId,
  };
}

export async function decodeLiveWsFrameEvents(
  data: unknown,
): Promise<Array<Record<string, unknown>>> {
  let raw = '';
  if (typeof data === 'string') {
    raw = data;
  } else if (data instanceof ArrayBuffer) {
    raw = Buffer.from(data).toString('utf8');
  } else if (ArrayBuffer.isView(data)) {
    raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  } else if (
    data &&
    typeof data === 'object' &&
    typeof (data as { text?: unknown }).text === 'function'
  ) {
    raw = await (data as { text: () => Promise<string> }).text();
  } else {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { events?: unknown }).events)
    ) {
      return (parsed as { events: unknown[] }).events.filter(
        (ev): ev is Record<string, unknown> => Boolean(ev && typeof ev === 'object'),
      );
    }
    if (parsed && typeof parsed === 'object') {
      return [parsed as Record<string, unknown>];
    }
  } catch {
    return [];
  }
  return [];
}

export function buildWavFromPcm24kMono(pcm: Buffer): Buffer {
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM audio format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function detectExplicitVoiceRequest(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (NEGATIVE_VOICE_REQUEST_RE.test(clean)) return false;
  return EXPLICIT_VOICE_REQUEST_RE.test(clean);
}

export function sanitizeTextForSpeech(text: string): string {
  if (!text) return '';
  // 长代码块不适合转语音，直接返回空字符串触发文字回退
  if (/```[\s\S]{40,}?```/.test(text)) return '';
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_~>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function shouldReplyWithVoice(
  batch: Array<{ mediaKind?: string; formattedText?: string; message?: { type?: number; body?: string | null } }>,
  speechText: string,
  cfg?: Partial<VoiceReplySettings> | null,
  chatOverride?: boolean,
): boolean {
  const enabled = cfg?.enabled === true && chatOverride !== false;
  if (!enabled) return false;
  const maxChars = Math.max(20, Math.min(600, Math.floor(cfg?.maxChars ?? 180)));
  if (!speechText || speechText.length > maxChars) return false;

  const hasInboundVoice = batch.some(
    (b) => b.mediaKind === 'voice' || b.message?.type === 34,
  );
  if (hasInboundVoice) return true;

  const joined = batch
    .map((b) => String(b.formattedText || b.message?.body || ''))
    .join('\n');
  return detectExplicitVoiceRequest(joined);
}

interface LiveSessionState {
  interactionId: string;
  ws: UndiciWebSocket;
  lastUsedAt: number;
  apiKey: string;
  voice: string;
  language: string;
  proxyUrl: string;
  idleTimer: NodeJS.Timeout | null;
}

export class VoiceTtsClient {
  private readonly config: ConfigManager;
  private readonly geminiLive?: GeminiLiveClient;
  private proxyAgentCache: { url: string; agent: ProxyAgent } | null = null;
  private liveSession: LiveSessionState | null = null;
  private liveQueue: Promise<unknown> = Promise.resolve();

  constructor(config: ConfigManager, geminiLive?: GeminiLiveClient) {
    this.config = config;
    this.geminiLive = geminiLive;
  }

  private getEffectiveSettings(): VoiceReplySettings {
    const cur = this.config.getSettings().voiceReply;
    return {
      enabled: cur?.enabled === true,
      provider: cur?.provider === 'gemini_tts' ? 'gemini_tts' : 'gemini_live',
      ttsModel:
        cur?.ttsModel === 'gemini-3.8-flash-tts'
          ? 'gemini-3.8-flash-tts'
          : 'gemini-3.8-flash-lite-tts',
      ttsVoice: (cur?.ttsVoice || 'Kore').trim(),
      ttsStyle: (cur?.ttsStyle ?? '自然亲切、轻松活泼的中文女声，语速适中').trim(),
      maxChars: Math.max(20, Math.min(600, Math.floor(cur?.maxChars ?? 180))),
      sendTranscriptText: cur?.sendTranscriptText === true,
      keepAliveMinutes: Math.max(1, Math.min(55, Math.floor(cur?.keepAliveMinutes ?? 30))),
    };
  }

  private resolveApiKey(): string {
    if (this.geminiLive) {
      const k = this.geminiLive.getApiKey();
      if (k) return k;
    }
    const sec = this.config.getEffectiveSecrets();
    return (
      sec.geminiLiveApiKey ||
      sec.aiStudioApiKey ||
      sec.decisionApiKey ||
      process.env.GEMINI_API_KEY ||
      ''
    ).trim();
  }

  private resolveProxyUrl(): string {
    if (this.geminiLive) {
      return this.geminiLive.getProxyUrl();
    }
    const s = this.config.getSettings();
    return (
      s.geminiLive?.proxyUrl ||
      s.aiStudio?.proxyUrl ||
      s.decision?.proxyUrl ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      ''
    ).trim();
  }

  private getDispatcher(proxyUrl: string): ProxyAgent | undefined {
    if (!proxyUrl) return undefined;
    if (this.proxyAgentCache?.url === proxyUrl) return this.proxyAgentCache.agent;
    const agent = new ProxyAgent(proxyUrl);
    this.proxyAgentCache = { url: proxyUrl, agent };
    return agent;
  }

  async synthesize(text: string): Promise<{ wavBuffer: Buffer; provider: 'gemini_live' | 'gemini_tts'; durationMs: number }> {
    const clean = sanitizeTextForSpeech(text);
    if (!clean) {
      throw new Error('文本为空或包含不适合语音播报的内容');
    }
    const cfg = this.getEffectiveSettings();
    const started = Date.now();
    if (cfg.provider === 'gemini_tts') {
      const wavBuffer = await this.synthesizeWithGeminiTts(clean, cfg);
      return { wavBuffer, provider: 'gemini_tts', durationMs: Date.now() - started };
    }
    const wavBuffer = await this.synthesizeWithGeminiLive(clean, cfg);
    return { wavBuffer, provider: 'gemini_live', durationMs: Date.now() - started };
  }

  private async synthesizeWithGeminiTts(text: string, cfg: VoiceReplySettings): Promise<Buffer> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new Error('未配置 Gemini API Key（请在 Gemini Live / AI Studio / Decision 中配置）');
    }
    const proxyUrl = this.resolveProxyUrl();
    const dispatcher = this.getDispatcher(proxyUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35000);

    try {
      const textContent: Record<string, unknown> = { type: 'text', text };
      if (cfg.ttsStyle) {
        textContent.annotations = [{ type: 'speech_metadata', style: cfg.ttsStyle }];
      }
      const resp = await undiciFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          model: cfg.ttsModel,
          input: [{ type: 'user_input', content: [textContent] }],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [{ voice: cfg.ttsVoice || 'Kore' }],
          },
        }),
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });

      const raw = await resp.text();
      if (!resp.ok) {
        throw new Error(`Gemini 3.8 TTS 失败 (HTTP ${resp.status}): ${raw.slice(0, 260)}`);
      }
      const parsed = JSON.parse(raw) as {
        steps?: Array<{ type?: string; content?: Array<{ type?: string; data?: string }> }>;
      };
      let lastAudioB64 = '';
      for (const step of parsed.steps || []) {
        if (step.type !== 'model_output') continue;
        for (const item of step.content || []) {
          if (item.type === 'audio' && item.data) {
            lastAudioB64 = item.data;
          }
        }
      }
      if (!lastAudioB64) {
        throw new Error('Gemini 3.8 TTS 未返回音频数据');
      }
      return Buffer.from(lastAudioB64, 'base64');
    } finally {
      clearTimeout(timer);
    }
  }

  private scheduleLiveIdleClose(sess: LiveSessionState, keepAliveMinutes: number): void {
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    sess.idleTimer = setTimeout(() => {
      if (this.liveSession === sess) {
        this.destroyLiveSession();
      }
    }, keepAliveMinutes * 60 * 1000);
    sess.idleTimer.unref?.();
  }

  private destroyLiveSession(): void {
    const sess = this.liveSession;
    this.liveSession = null;
    if (!sess) return;
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }
    try {
      if (sess.ws.readyState === UndiciWebSocket.OPEN) {
        sess.ws.send(JSON.stringify({ event_type: 'interaction.complete' }));
      }
    } catch {
      // ignore
    }
    try {
      sess.ws.close();
    } catch {
      // ignore
    }
  }

  private async ensureLiveSession(cfg: VoiceReplySettings): Promise<LiveSessionState> {
    const apiKey = this.resolveApiKey();
    if (!apiKey) {
      throw new Error('未配置 Gemini Live API Key');
    }
    const glCfg = this.config.getSettings().geminiLive;
    const voice = (glCfg?.voice || 'Fola').trim();
    const language = (glCfg?.language || 'zh-CN').trim();
    const proxyUrl = this.resolveProxyUrl();
    const maxIdleMs = cfg.keepAliveMinutes * 60 * 1000;

    if (
      this.liveSession &&
      this.liveSession.ws.readyState === UndiciWebSocket.OPEN &&
      this.liveSession.apiKey === apiKey &&
      this.liveSession.voice === voice &&
      this.liveSession.language === language &&
      this.liveSession.proxyUrl === proxyUrl &&
      Date.now() - this.liveSession.lastUsedAt < maxIdleMs
    ) {
      return this.liveSession;
    }

    this.destroyLiveSession();
    const dispatcher = this.getDispatcher(proxyUrl);

    const createResp = await undiciFetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model: 'gemini-live-1',
        store: false,
        system_instruction: LIVE_READER_SYSTEM_INSTRUCTION,
        generation_config: {
          thinking_level: 'minimal',
          speech_config: [{ voice, language }],
        },
      }),
      ...(dispatcher ? { dispatcher } : {}),
    });

    const rawCreate = await createResp.text();
    if (!createResp.ok) {
      throw new Error(`创建 Gemini Live 语音会话失败 (HTTP ${createResp.status}): ${rawCreate.slice(0, 260)}`);
    }
    const created = JSON.parse(rawCreate) as { id?: string };
    const interactionId = String(created?.id || '').trim();
    if (!interactionId) {
      throw new Error('Gemini Live 创建成功但未返回 interaction id');
    }

    const wsOpts: Record<string, unknown> = {
      headers: { 'x-goog-api-key': apiKey },
    };
    if (dispatcher) wsOpts.dispatcher = dispatcher;
    const ws = new UndiciWebSocket(
      'wss://generativelanguage.googleapis.com/v1beta/interactions/live',
      wsOpts as ConstructorParameters<typeof UndiciWebSocket>[1],
    );
    ws.binaryType = 'arraybuffer';

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        if (err) {
          try { ws.close(); } catch { /* ignore */ }
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finish(new Error('Gemini Live WebSocket 建连超时 (15s)'));
      }, 15000);

      const onOpen = () => {
        try {
          ws.send(JSON.stringify(buildLiveConnectEvent(interactionId)));
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      };
      const onMessage = (evt: { data: unknown }) => {
        void (async () => {
          const events = await decodeLiveWsFrameEvents(evt.data);
          for (const msg of events) {
            const eventType = typeof msg.event_type === 'string' ? msg.event_type : '';
            if (eventType === 'interaction.connected') {
              finish();
              return;
            }
            if (eventType === 'error') {
              const errObj = msg.error as { message?: string; code?: string } | undefined;
              const detail = errObj?.message || errObj?.code || 'Gemini Live 建连返回错误';
              finish(new Error(detail));
              return;
            }
          }
        })();
      };
      const onClose = (evt: { code?: number; reason?: string }) => {
        const code = typeof evt?.code === 'number' ? evt.code : 1006;
        const reason = typeof evt?.reason === 'string' && evt.reason.trim() ? `: ${evt.reason.trim()}` : '';
        finish(new Error(`Gemini Live WebSocket 建连被关闭 (code=${code}${reason})`));
      };
      const onError = (err: unknown) => {
        const errEvt = err as { message?: string; error?: unknown } | undefined;
        const msg =
          errEvt?.message ||
          (errEvt?.error instanceof Error ? errEvt.error.message : undefined) ||
          (err instanceof Error ? err.message : String(err));
        finish(new Error(msg || 'Gemini Live WebSocket 连接异常'));
      };
      const cleanup = () => {
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('close', onClose);
        ws.removeEventListener('error', onError);
      };
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', onError);
    });

    const sess: LiveSessionState = {
      interactionId,
      ws,
      lastUsedAt: Date.now(),
      apiKey,
      voice,
      language,
      proxyUrl,
      idleTimer: null,
    };
    this.liveSession = sess;
    this.scheduleLiveIdleClose(sess, cfg.keepAliveMinutes);
    return sess;
  }

  private async runLiveTurnOnce(text: string, cfg: VoiceReplySettings): Promise<Buffer> {
    const sess = await this.ensureLiveSession(cfg);
    sess.lastUsedAt = Date.now();
    this.scheduleLiveIdleClose(sess, cfg.keepAliveMinutes);

    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error('Gemini Live 语音合成超时 (30s)'));
        }
      }, 30000);

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        if (err) reject(err);
        else resolve();
      };

      const onMessage = (evt: { data: unknown }) => {
        void (async () => {
          const events = await decodeLiveWsFrameEvents(evt.data);
          for (const msg of events) {
            const eventType = typeof msg.event_type === 'string' ? msg.event_type : '';
            if (eventType === 'output.audio.append' && typeof msg.data === 'string' && msg.data) {
              chunks.push(Buffer.from(msg.data, 'base64'));
            } else if (eventType === 'output.audio.stop') {
              if (chunks.length > 0) {
                finish();
                return;
              }
            } else if (eventType === 'interaction.status_update' && msg.status === 'idle') {
              if (chunks.length > 0) {
                finish();
                return;
              }
            } else if (eventType === 'interaction.requires_reconnection') {
              this.destroyLiveSession();
              finish(new Error('REQUIRE_RECONNECT'));
              return;
            } else if (eventType === 'error') {
              const errObj = msg.error as { message?: string; code?: string } | undefined;
              finish(new Error(errObj?.message || errObj?.code || 'Gemini Live 返回错误'));
              return;
            }
          }
        })();
      };

      const onClose = (evt: { code?: number; reason?: string }) => {
        this.destroyLiveSession();
        if (chunks.length > 0) {
          finish();
        } else {
          const code = typeof evt?.code === 'number' ? evt.code : 1006;
          const reason = typeof evt?.reason === 'string' && evt.reason.trim() ? `: ${evt.reason.trim()}` : '';
          finish(new Error(`Gemini Live WebSocket 连接提前关闭 (code=${code}${reason})`));
        }
      };

      const onError = (err: unknown) => {
        this.destroyLiveSession();
        finish(err instanceof Error ? err : new Error(String(err)));
      };

      const cleanup = () => {
        sess.ws.removeEventListener('message', onMessage);
        sess.ws.removeEventListener('close', onClose);
        sess.ws.removeEventListener('error', onError);
      };

      sess.ws.addEventListener('message', onMessage);
      sess.ws.addEventListener('close', onClose);
      sess.ws.addEventListener('error', onError);

      try {
        sess.ws.send(
          JSON.stringify({
            event_type: 'input',
            content: [{ type: 'text', text }],
          }),
        );
      } catch (err) {
        this.destroyLiveSession();
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

    if (chunks.length === 0) {
      throw new Error('Gemini Live 未返回任何 PCM 音频块');
    }
    sess.lastUsedAt = Date.now();
    return buildWavFromPcm24kMono(Buffer.concat(chunks));
  }

  private synthesizeWithGeminiLive(text: string, cfg: VoiceReplySettings): Promise<Buffer> {
    const task = this.liveQueue.then(async () => {
      try {
        return await this.runLiveTurnOnce(text, cfg);
      } catch (firstErr) {
        // 断线或 requires_reconnection 自动重建连接重试一次
        this.destroyLiveSession();
        return await this.runLiveTurnOnce(text, cfg);
      }
    });
    this.liveQueue = task.catch(() => undefined);
    return task;
  }

  close(): void {
    this.destroyLiveSession();
  }
}
