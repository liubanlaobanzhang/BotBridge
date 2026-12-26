import { GoogleGenAI, type Decisions } from '@google/genai';
import fs from 'node:fs';
import path from 'node:path';
import { ProxyAgent } from 'undici';
import type { ConfigManager } from './config.js';

export interface DecisionImageAttachment {
  absolutePath: string;
  mimeType: string;
}

export interface DecisionEvalRequest {
  contextText: string;
  images?: DecisionImageAttachment[];
  askChimeIn: boolean;
  askWebSearch: boolean;
  askMemorize?: boolean;
  askSecondaryTtl?: boolean;
  askWorkbench?: boolean;
  askWorkbenchNetwork?: boolean;
  timeoutMs?: number;
  overrideApiKey?: string;
  overrideProxyUrl?: string;
  overrideModel?: string;
  overrideChimeInThreshold?: number;
  overrideWebSearchThreshold?: number;
  overrideMemorizeThreshold?: number;
  overrideSecondaryMemorizeThreshold?: number;
  overrideSecondaryMaxTtlHours?: number;
  overrideWorkbenchThreshold?: number;
  overrideWorkbenchNetworkThreshold?: number;
  disableRetries?: boolean;
}

export interface DecisionEvalResult {
  provider: 'gemini-decision';
  model: string;
  shouldReply?: boolean;
  chimeInProb?: number;
  needWebSearch?: boolean;
  webSearchProb?: number;
  shouldMemorize?: boolean;
  memoryTier?: 'none' | 'secondary' | 'long_term';
  secondaryTtlProb?: number;
  secondaryTtlHours?: number;
  memorizeProb?: number;
  longTermMemorizeProb?: number;
  needWorkbench?: boolean;
  workbenchProb?: number;
  workbenchNeedNetwork?: boolean;
  workbenchNetworkProb?: number;
  durationMs: number;
  inputTokens?: number;
}

export function classifyMemoryDecisionTier(opts: {
  longTermProb?: number;
  memorizeProb?: number;
  longTermThreshold: number;
  secondaryThreshold: number;
}): { shouldMemorize: boolean; memoryTier: 'none' | 'secondary' | 'long_term' } {
  if (opts.longTermProb !== undefined && opts.longTermProb >= opts.longTermThreshold) {
    return { shouldMemorize: true, memoryTier: 'long_term' };
  }
  if (opts.memorizeProb !== undefined && opts.memorizeProb >= opts.secondaryThreshold) {
    return { shouldMemorize: true, memoryTier: 'secondary' };
  }
  return { shouldMemorize: false, memoryTier: 'none' };
}

export function computeSecondaryTtlHours(prob: number, maxHours = 84): number {
  const p = Math.max(0, Math.min(1, Number.isFinite(prob) ? prob : 0.5));
  const cap = Math.max(1, Number.isFinite(maxHours) && maxHours > 0 ? maxHours : 84);
  const x = (p - 0.5) * 5;
  const sigmoid = 1 / (1 + Math.exp(-x));
  return Math.max(1, Math.round(sigmoid * cap));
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

export class GeminiDecisionClient {
  private readonly config: ConfigManager;
  private proxyAgentCache: { url: string; agent: ProxyAgent } | null = null;
  private aiClientCache: { apiKey: string; client: GoogleGenAI } | null = null;

  constructor(config: ConfigManager) {
    this.config = config;
  }

  private getAiClient(apiKey: string): GoogleGenAI {
    if (this.aiClientCache && this.aiClientCache.apiKey === apiKey) {
      return this.aiClientCache.client;
    }
    const client = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
    this.aiClientCache = { apiKey, client };
    return client;
  }

  getApiKey(override?: string): string {
    if (override && override.trim()) return override.trim();
    const fromEffective = this.config.getEffectiveSecrets().decisionApiKey;
    if (fromEffective) return fromEffective;
    return (process.env.GEMINI_API_KEY || '').trim();
  }

  getProxyUrl(override?: string): string {
    if (override !== undefined) return override.trim();
    const fromSettings = this.config.getSettings().decision?.proxyUrl?.trim();
    if (fromSettings) return fromSettings;
    return (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '').trim();
  }

  isReady(): boolean {
    const d = this.config.getSettings().decision;
    if (d?.provider !== 'gemini-decision') return false;
    return this.getApiKey().length > 0;
  }

  private getModelName(override?: string): string {
    if (override && override.trim()) return override.trim();
    return this.config.getSettings().decision?.model?.trim() || 'gemini-decision-1';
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

  async evaluate(req: DecisionEvalRequest): Promise<DecisionEvalResult> {
    const apiKey = this.getApiKey(req.overrideApiKey);
    if (!apiKey) {
      throw new Error('未配置 Gemini API Key');
    }

    const dCfg = this.config.getSettings().decision;
    const model = this.getModelName(req.overrideModel);
    const proxyUrl = this.getProxyUrl(req.overrideProxyUrl);
    const chimeInThreshold = req.overrideChimeInThreshold ?? dCfg?.chimeInThreshold ?? 0.6;
    const webSearchThreshold = req.overrideWebSearchThreshold ?? dCfg?.webSearchThreshold ?? 0.65;
    const longTermThreshold = Math.max(
      0,
      Math.min(
        1,
        Number(
          req.overrideMemorizeThreshold ??
            this.config.getSettings().memory?.memorizeThreshold ??
            0.67,
        ),
      ),
    );
    const secondaryThreshold = Math.max(
      0,
      Math.min(
        longTermThreshold,
        Number(
          req.overrideSecondaryMemorizeThreshold ??
            this.config.getSettings().memory?.secondaryMemorizeThreshold ??
            0.43,
        ),
      ),
    );
    const wbCfg = this.config.getWorkbenchSettings();
    const workbenchThreshold = Math.max(
      0,
      Math.min(1, Number(req.overrideWorkbenchThreshold ?? wbCfg.detectThreshold ?? 0.65)),
    );
    const workbenchNetworkThreshold = Math.max(
      0,
      Math.min(1, Number(req.overrideWorkbenchNetworkThreshold ?? wbCfg.networkRecommendThreshold ?? 0.6)),
    );
    const timeoutMs = req.timeoutMs ?? 12000;

    const ai = this.getAiClient(apiKey);

    const input: Array<Decisions.DecisionInputContent> = [
      { type: 'text', text: req.contextText },
    ];

    if (req.images && req.images.length > 0) {
      for (const img of req.images) {
        if (!fs.existsSync(img.absolutePath)) continue;
        try {
          const buf = fs.readFileSync(img.absolutePath);
          input.push({
            type: 'image',
            data: buf.toString('base64'),
            mime_type: normalizeImageMime(img.mimeType, path.basename(img.absolutePath)),
          });
        } catch {
          // ignore unreadable attachment
        }
      }
    }

    const questions: Record<string, Decisions.Question> = {};

    if (req.askChimeIn) {
      questions.should_reply = {
        type: 'noul',
        instructions:
          '判断现在是否适合由微信群里的「Gemini 哈基米猫猫」自然插话回复刚刚收到的新消息。尤其关注群友是否流露出负面情绪需要安慰与陪伴；即使未 @ 猫猫也倾向于判定为真。',
        criteria: {
          true_description:
            '群友表现出了负面情绪需要猫猫安慰（如抱怨、吐槽糟心事、焦虑、难过、委屈、受挫、累了/崩溃、自嘲求安慰），或群友正在顺着猫猫刚说的话聊、回应或调侃猫猫、对猫猫发了表情包/图片、或者抛出了很适合猫猫轻松接梗或解答的问题。',
          false_description:
            '群友已经转向彼此私聊或无关话题（不包括群友流露负面情绪、需要安慰或情绪支持的情况）、只是刷屏/无意义敷衍、或者此时插话会显得突兀打扰。',
        },
      };
    }

    if (req.askWebSearch) {
      questions.need_web_search = {
        type: 'noul',
        instructions:
          '判断要准确回答用户刚刚发送的消息，是否需要联网搜索外部或最新实时信息。',
        criteria: {
          true_description:
            '消息涉及近期新闻、实时事件、天气/股价/比分、最新版本/价格/发布信息、不确定的冷门事实查证，或用户明确要求搜索查询。',
          false_description:
            '消息属于日常闲聊、情绪互动、玩梗、表情包斗图、通用常识、代码/概念问答或仅依赖当前聊天上下文即可回答的内容。',
        },
      };
    }

    if (req.askMemorize) {
      questions.should_memorize_long_term = {
        type: 'noul',
        instructions:
          '判断这段微信聊天消息中，是否包含值得永久保存的「长期记忆」（稳定的人物身份/昵称/偏好/习惯/技能/宠物/长期目标/长期约定或明确要求永久记住的事实），而非仅短期有效的近期计划或临时状态。',
        criteria: {
          true_description:
            '明确包含某人长期稳定的身份/职业/昵称/长期偏好/生活习惯/技能/宠物/家庭关系/长期目标/长期约定、群内长期常驻背景，或用户明确要求长期记住的稳定事实。',
          false_description:
            '仅是一次性近期计划、几天内的行程/出差/面试/爬山/聚餐/加班、临时状态、短期情绪波动、阶段性琐事，或无信息量的日常闲聊/寒暄/表情包斗图。',
        },
      };
      questions.should_memorize = {
        type: 'noul',
        instructions:
          '判断这段微信聊天消息中，是否包含值得写入机器人记忆日记（长期记忆或限时保存的近期二级记忆）的有效信息。',
        criteria: {
          true_description:
            '包含某人的稳定身份/偏好/习惯/目标/长期约定，或者包含近期计划、即将发生的行程/面试/出差/活动、临时状态、正在进行的事项、阶段性话题背景。',
          false_description:
            '仅是一次性寒暄、表情包斗图、纯情绪感叹、无信息量的即时刷屏闲聊。',
        },
      };
    }

    if (req.askSecondaryTtl) {
      questions.secondary_ttl = {
        type: 'noul',
        instructions:
          '判断这段聊天中涉及的近期信息/临时状态（若作为二级记忆保存）需要保留多长时间（概率越高代表需要保留越久，接近 1 表示需保留数天，接近 0 表示仅需短时保留几小时）。',
        criteria: {
          true_description:
            '涉及持续数日的阶段性进展/活动/项目背景、或几天内仍可能再次提及的重要近期信息与跨天安排，需要较长保留时间。',
          false_description:
            '仅限当天或次日内有效的临时计划/短期安排、几小时内有效的临时状态、即时动态/行程/琐事、或很快就会过时的短暂话题背景，只需短时保留。',
        },
      };
    }

    if (req.askWorkbench) {
      questions.need_workbench = {
        type: 'noul',
        instructions:
          '判断微信私聊中的用户请求，是否需要启动独立沙箱「工作台」（具备文档生成/排版脚本、办公文件处理、长文稿件制作等能力）来完成。',
        criteria: {
          true_description:
            '用户明确要求处理、修改、排版、美化或转换办公文件（如 Word/docx、PPT/pptx、Excel/xlsx、PDF、Markdown 稿件），要求撰写并输出成文件/正式稿件/方案/报告/表格/PPT，或者发来文档附件要求加工整理。',
          false_description:
            '普通日常闲聊、情绪交流、简单问答、简短文案回复、看图聊天、或仅通过普通文字对话即可轻松满足的轻度咨询，以及仅询问已发送附件的内容是什么、要求阅读/总结/解释附件文字而无需编辑修改或生成新文件的请求。',
        },
      };
    }

    if (req.askWorkbenchNetwork) {
      questions.workbench_need_network = {
        type: 'noul',
        instructions:
          '假设即将为该私聊任务启用沙箱工作台，判断沙箱内的脚本/命令在执行过程中是否需要访问外部公网（如抓取网页素材、下载外部公开资源或最新数据）。',
        criteria: {
          true_description:
            '任务明确需要从公网下载图片/模板/资料、查询最新实时数据写入文档、或请求指定 URL 的外部网页内容作为稿件素材。',
          false_description:
            '任务仅基于用户已上传的本地附件与对话内容即可离线完成（如本地 Word/PPT 排版美化、数据整理、润色改稿、纯文稿撰写）。',
        },
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const fetchOptions: Record<string, unknown> = {
      signal: controller.signal,
    };
    const dispatcher = this.getProxyAgent(proxyUrl);
    if (dispatcher) {
      fetchOptions.dispatcher = dispatcher;
    }

    const started = Date.now();
    let response: Decisions.CreateDecisionResponse;
    try {
      response = await ai.decisions.create(
        {
          model,
          input,
          questions,
        },
        {
          timeout_ms: timeoutMs,
          retries: req.disableRetries ? { strategy: 'none' } : undefined,
          fetchOptions: fetchOptions as RequestInit,
        },
      );
    } catch (err) {
      const elapsed = Date.now() - started;
      const msg = (err as Error)?.message || String(err);
      if (controller.signal.aborted || /abort|timeout|timed out/i.test(msg)) {
        throw new Error(
          `请求超时 (${timeoutMs}ms，已耗时 ${elapsed}ms)${proxyUrl ? `，请检查代理 ${proxyUrl}` : '，请检查网络或配置代理'}`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const durationMs = Date.now() - started;

    const result: DecisionEvalResult = {
      provider: 'gemini-decision',
      model,
      durationMs,
      inputTokens: response.usage?.total_input_tokens,
    };

    const chimeAns = response.answers?.should_reply;
    if (chimeAns && chimeAns.type === 'noul') {
      result.chimeInProb = chimeAns.noul;
      result.shouldReply = chimeAns.noul >= chimeInThreshold;
    }

    const searchAns = response.answers?.need_web_search;
    if (searchAns && searchAns.type === 'noul') {
      result.webSearchProb = searchAns.noul;
      result.needWebSearch = searchAns.noul >= webSearchThreshold;
    }

    const ltAns = response.answers?.should_memorize_long_term;
    const memAns = response.answers?.should_memorize;
    if ((memAns && memAns.type === 'noul') || (ltAns && ltAns.type === 'noul')) {
      const longTermProb = ltAns && ltAns.type === 'noul' ? ltAns.noul : undefined;
      const generalProb = memAns && memAns.type === 'noul' ? memAns.noul : longTermProb;
      result.longTermMemorizeProb = longTermProb;
      result.memorizeProb = generalProb;
      const classified = classifyMemoryDecisionTier({
        longTermProb,
        memorizeProb: generalProb,
        longTermThreshold,
        secondaryThreshold,
      });
      result.memoryTier = classified.memoryTier;
      result.shouldMemorize = classified.shouldMemorize;
    }

    const ttlAns = response.answers?.secondary_ttl;
    if (ttlAns && ttlAns.type === 'noul') {
      const maxTtl =
        req.overrideSecondaryMaxTtlHours ??
        this.config.getSettings().memory?.secondaryTtlHours ??
        84;
      result.secondaryTtlProb = ttlAns.noul;
      result.secondaryTtlHours = computeSecondaryTtlHours(ttlAns.noul, maxTtl);
    }

    const wbAns = response.answers?.need_workbench;
    if (wbAns && wbAns.type === 'noul') {
      result.workbenchProb = wbAns.noul;
      result.needWorkbench = wbAns.noul >= workbenchThreshold;
    }

    const wbNetAns = response.answers?.workbench_need_network;
    if (wbNetAns && wbNetAns.type === 'noul') {
      result.workbenchNetworkProb = wbNetAns.noul;
      result.workbenchNeedNetwork = wbNetAns.noul >= workbenchNetworkThreshold;
    }

    return result;
  }

  async testConnection(overrides?: {
    apiKey?: string;
    proxyUrl?: string;
    model?: string;
  }): Promise<{ model: string; durationMs: number; sampleProb: number; proxyUsed: string }> {
    const testTimeoutMs = this.config.getSettings().decision?.testTimeoutMs ?? 5000;
    const proxyUsed = this.getProxyUrl(overrides?.proxyUrl);
    const res = await this.evaluate({
      contextText: '用户问：今天北京的天气怎么样？',
      askChimeIn: false,
      askWebSearch: true,
      timeoutMs: testTimeoutMs,
      overrideApiKey: overrides?.apiKey,
      overrideProxyUrl: overrides?.proxyUrl,
      overrideModel: overrides?.model,
      disableRetries: true,
    });
    return {
      model: res.model,
      durationMs: res.durationMs,
      sampleProb: res.webSearchProb ?? 0,
      proxyUsed,
    };
  }
}
