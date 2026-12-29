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
  askImageGen?: boolean;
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
  overrideImageGenThreshold?: number;
  disableLongTermMemory?: boolean;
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
  needImageGen?: boolean;
  imageGenProb?: number;
  durationMs: number;
  inputTokens?: number;
}

export function classifyMemoryDecisionTier(opts: {
  longTermProb?: number;
  memorizeProb?: number;
  longTermThreshold: number;
  secondaryThreshold: number;
  disableLongTermMemory?: boolean;
}): { shouldMemorize: boolean; memoryTier: 'none' | 'secondary' | 'long_term' } {
  if (opts.disableLongTermMemory) {
    const score = opts.memorizeProb ?? opts.longTermProb;
    if (score !== undefined && score >= opts.secondaryThreshold) {
      return { shouldMemorize: true, memoryTier: 'secondary' };
    }
    return { shouldMemorize: false, memoryTier: 'none' };
  }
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
    const disableLongTerm =
      req.disableLongTermMemory ?? this.config.getSettings().memory?.disableLongTermMemory === true;
    const workbenchThreshold = Math.max(
      0,
      Math.min(1, Number(req.overrideWorkbenchThreshold ?? wbCfg.detectThreshold ?? 0.65)),
    );
    const workbenchNetworkThreshold = Math.max(
      0,
      Math.min(1, Number(req.overrideWorkbenchNetworkThreshold ?? wbCfg.networkRecommendThreshold ?? 0.6)),
    );
    const igCfg = this.config.getImageGenSettings();
    const imageGenThreshold = Math.max(
      0,
      Math.min(1, Number(req.overrideImageGenThreshold ?? igCfg.detectThreshold ?? 0.72)),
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
          '判断现在是否适合由微信群里的「Gemini 哈基米猫猫」自然插话回复刚刚收到的新消息。高度重视群友流露负面情绪需要安慰与陪伴的场景（即使未 @ 猫猫也倾向于判定为真），同时避免在群友私下互聊、纯刷屏或与其他机器人循环接话时打扰。',
        criteria: {
          true_description:
            '群友流露出负面情绪需要猫猫安慰与陪伴（如抱怨、吐槽糟心事、焦虑、难过、委屈、受挫、失眠、累了/崩溃、自嘲求安慰）；或群友明确在延续猫猫刚说的话、回应/引用/拍一拍/调侃猫猫；或抛出了明确适合猫猫轻松接梗、回答或点评的话题/图片。',
          false_description:
            '群友之间正在一对一互聊或讨论与猫猫无关的话题（不包括群友流露负面情绪需要安慰的情况）；仅是随手附和、刷屏、纯大笑/孤立表情包而并非发给猫猫；或仅是群内其他 AI/机器人的单方面接话且无真人引导猫猫参与，此时插话会显得突兀刷屏。',
        },
      };
    }

    if (req.askWebSearch) {
      questions.need_web_search = {
        type: 'noul',
        instructions:
          '判断要准确回答用户刚刚发送的新消息，是否必须联网检索外部最新信息或事实核查。',
        criteria: {
          true_description:
            '消息涉及近期新闻、热搜/突发事件、最新政策/公告、天气/股价/比分、新发布或更新的模型/软件/价格对比、不确定的冷门或时效性事实查证，或用户明确要求搜索、查询、验证真伪。',
          false_description:
            '消息属于日常闲聊、情绪安慰、玩梗调侃、表情包斗图、通用常识、常规编程/概念问答、仅看图即可直接识别的普通视觉问答，或仅依赖当前聊天上下文与历史记忆即可回答的内容。',
        },
      };
    }

    if (req.askMemorize) {
      if (!disableLongTerm) {
        questions.should_memorize_long_term = {
          type: 'noul',
          instructions:
            '判断这段微信聊天记录中，是否包含值得永久保存的「长期记忆」（跨月甚至长期稳定不变的人物属性、偏好、关系、称呼约定或明确要求永久记住的客观事实），而非仅在几天内有效的近期计划或临时状态。',
          criteria: {
            true_description:
              '明确包含某人长期稳定的身份/学校专业/职业/昵称与称呼偏好或禁忌/长期饮食或生活偏好/固定习惯/技能/宠物/家庭或人际关系/长期项目或目标/长期约定，或用户认真明确要求永久记住的稳定事实。',
            false_description:
              '仅是一次性近期计划、几天内的行程/出行/考试/复习/聚餐/加班、临时身体或情绪状态、单次消费或工具积分消耗、随口玩笑/互相起哄的恶搞标签、单条热点讨论，或无实质信息量的日常闲聊与表情包斗图。',
          },
        };
      }
      questions.should_memorize = {
        type: 'noul',
        instructions:
          '判断这段微信聊天记录中，是否包含值得提炼写入机器人记忆（长期稳定事实，或未来几天内仍具参考价值的近期动态/计划/状态）的具体信息。',
        criteria: {
          true_description:
            '包含某人的稳定身份/偏好/习惯/关系/长期约定，或者包含具体且未来数日内仍可能被提及的近期计划、即将发生的考试/比赛/出差/活动、持续中的项目或进展、明确的阶段性困扰或生活变化。',
          false_description:
            '仅是一次性寒暄、表情包斗图、纯哈哈/感叹/情绪宣泄而无具体事件、无上下文的孤立图片、随口一提的当下琐事（如单顿吃什么、随手吐槽一次报错或积分）、纯玩梗复读或机器人间的无实质互动。',
        },
      };
    }

    if (req.askSecondaryTtl) {
      questions.secondary_ttl = {
        type: 'noul',
        instructions:
          '判断这段聊天中涉及的近期信息或临时状态（作为限时二级记忆保存时）需要保留多长时间：概率越接近 1 表示需要保留数天，越接近 0 表示仅需短时保留数小时至一天。',
        criteria: {
          true_description:
            '涉及将持续数天至一周的阶段性事项、项目/开发进展、跨天行程/出差、即将到来的考试/比赛/截止日期，或未来几天内大概率会被再次追问和延续的近期背景。',
          false_description:
            '仅在当天或几小时内有效的即时状态与短时动态（如当下犯困/失眠、今晚临时安排、正在某地逛街、单次短暂心情波动），过了今天或次日即基本失去参考价值。',
        },
      };
    }

    if (req.askWorkbench) {
      questions.need_workbench = {
        type: 'noul',
        instructions:
          '判断微信私聊中的用户请求，是否明确需要启动独立沙箱「工作台」（运行文档生成/排版脚本、编辑办公文件、制作并交付正式文件产物）来完成。宁缺毋滥：仅在用户明确要求修改文件或生成可交付文档时才判定为真。',
        criteria: {
          true_description:
            '用户明确指示对办公文件（Word/docx、PPT/pptx、Excel/xlsx、PDF、Markdown 稿件等）进行编辑、修改、格式排版、美化、数据清洗或格式转换并回传；或明确要求将长文、报告、论文、方案、表格、幻灯片撰写并直接生成/输出为文档文件交付。',
          false_description:
            '普通日常闲聊、情绪交流、看图聊天、简单问答、简短文字改写或仅需聊天文字即可满足的咨询；仅粘贴题目/框架要求但尚未明确要求生成文件或仍在讨论思路；以及即使附带了 Word/PDF/PPT/Excel 等办公附件，但用户仅要求查看、检索某项内容是否存在、阅读理解、总结提炼、翻译或口头点评，而无需修改文件或生成新文件交付的请求。',
        },
      };
    }

    if (req.askWorkbenchNetwork) {
      questions.workbench_need_network = {
        type: 'noul',
        instructions:
          '假设即将为该私聊任务启用沙箱工作台，判断沙箱内的脚本/命令在执行过程中是否必须访问外部公网获取资料、实时数据或在线资源。',
        criteria: {
          true_description:
            '任务明确要求访问指定 URL/网页抓取内容、从公网下载图片/模板/公开数据集/参考文献，或必须联网检索最新实时数据、新闻、法规条文后再写入生成文档。',
          false_description:
            '任务仅基于用户已上传的本地附件、聊天上下文或通用知识即可在离线沙箱内完整完成（如本地 Word/PPT/Excel 排版美化、格式转换、数据整理统计、润色改稿、纯文稿撰写）。',
        },
      };
    }

    if (req.askImageGen) {
      questions.need_image_gen = {
        type: 'noul',
        instructions:
          '判断用户当前消息是否明确希望机器人「绘制、生成、创作一张新图片，或基于聊天中的已有图片进行风格改图/修图/加元素」。',
        criteria: {
          true_description:
            '明确要求画图、生图、绘制插画/头像/海报/表情/配图/示意图，或基于本轮/引用图片要求改风格、P 图、换背景、加元素、重绘。',
          false_description:
            '普通闲聊、单纯发图让猫猫看图评论/识图/OCR/解释图片内容、要求搜网图或发已有表情包、或者仅讨论画画话题但并未让猫猫真的出图。',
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
        disableLongTermMemory: disableLongTerm,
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

    const igAns = response.answers?.need_image_gen;
    if (igAns && igAns.type === 'noul') {
      result.imageGenProb = igAns.noul;
      result.needImageGen = igAns.noul >= imageGenThreshold;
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
