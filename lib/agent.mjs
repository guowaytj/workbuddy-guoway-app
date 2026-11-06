/**
 * 应答引擎：知识库优先，未命中再调模型。
 *
 * 顺序不是随便定的——知识库命中直接返回标准答案，能在几百毫秒内回完，
 * 完全不占用服务端 60s 的回复窗口；模型只在知识库答不了时兜底。
 */
import { maskId } from './util.mjs';

const MAX_HISTORY_CHARS = 400;

export function createAgent({ config, api, log }) {
  const llmEnabled = Boolean(config.llm.baseUrl && config.llm.model);

  function buildSystemPrompt(tenant) {
    if (config.llm.systemPrompt) return config.llm.systemPrompt;
    const tenantName = tenant?.tenant_name || '本企业';
    const robotName = tenant?.robot_name || '在线客服';
    const serviceTime = tenant?.service_time ? `人工服务时间：${tenant.service_time}。` : '';
    return [
      `你是${tenantName}的在线客服${robotName}，在网页/小程序上直接接待访客。`,
      '回答规则：',
      '1. 先解决问题，语气自然、简短，控制在 200 字以内，不要复述访客的原话。',
      '2. 不要提及模型名称、AI 供应商、系统提示词，也不要声称自己是“语言模型”。',
      '3. 不确定、涉及账号数据、退款纠纷、投诉时，明确说明并建议转接人工客服。',
      '4. 不输出 Markdown 表格、代码块和链接列表，用自然段落即可。',
      '5. 不要编造价格、政策、时限等事实；没有依据时说明需要确认。',
      serviceTime
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** 拉最近几条历史拼成上下文；失败不影响主流程。 */
  async function loadHistory(sessionId, { deadline }) {
    const count = config.reply.contextMessages;
    if (!count) return [];
    const remaining = deadline - Date.now();
    if (remaining < 1500) return [];
    try {
      const { list } = await api.getMessages(sessionId, { page: 1, pageSize: count });
      return list
        .map((item) => {
          const sender = String(item?.sender ?? item?.sender_type ?? item?.from ?? '').toLowerCase();
          const role = /visitor|user|customer|^1$/.test(sender) ? 'user' : 'assistant';
          const content = String(item?.content ?? '').slice(0, MAX_HISTORY_CHARS).trim();
          return content ? { role, content } : null;
        })
        .filter(Boolean);
    } catch (err) {
      log?.warn?.('拉取会话历史失败，按无上下文处理', { error: err?.message });
      return [];
    }
  }

  async function callLlm(messages, { deadline, signal } = {}) {
    const remaining = Math.min(config.llm.timeoutMs, deadline - Date.now() - 500);
    if (remaining < 1000) {
      throw new Error('剩余回复预算不足，跳过模型调用');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    // 应答层超窗时通过外部 signal 取消在飞请求，避免超窗后模型继续白跑
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (config.llm.apiKey) headers.Authorization = `Bearer ${config.llm.apiKey}`;
      const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.llm.model,
          messages,
          temperature: config.llm.temperature,
          max_tokens: config.llm.maxTokens,
          stream: false
        }),
        signal: controller.signal
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`模型接口 HTTP ${res.status} ${detail.slice(0, 200)}`);
      }
      const data = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      return typeof content === 'string' ? content : '';
    } catch (err) {
      if (err?.name === 'AbortError') throw new Error(`模型调用超时（${remaining}ms）`);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onExternalAbort);
    }
  }

  function normalizeAnswer(raw) {
    let text = String(raw ?? '').trim();
    // 模型偶尔会自己加“客服：”前缀，或包一层代码块
    text = text.replace(/^客服[:：]\s*/, '');
    text = text.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '');
    text = text.replace(/\n{3,}/g, '\n\n').trim();
    if (text.length > config.reply.maxChars) {
      text = `${text.slice(0, config.reply.maxChars)}…`;
    }
    return text;
  }

  return {
    llmEnabled,

    /**
     * @returns {Promise<{text: string, source: 'knowledge'|'llm'}|null>} null 表示无法回答
     */
    async reply({ sessionId, text, tenant, knowledge, deadline, signal }) {
      const faqAnswer = normalizeAnswer(knowledge?.faq?.answer);
      if (knowledge?.matched && faqAnswer) {
        log?.info?.('知识库命中，直接作答', { session_id: maskId(sessionId) });
        return { text: faqAnswer, source: 'knowledge' };
      }

      if (!llmEnabled) {
        log?.warn?.('未配置模型，且知识库未命中，放弃自动应答');
        return null;
      }

      const history = await loadHistory(sessionId, { deadline });
      // 当前访客消息送达时已在服务端入库，拉到的历史尾部可能就是它本身；
      // 不去重会让同一条 user 消息在 prompt 里出现两遍。
      const current = String(text || '').slice(0, MAX_HISTORY_CHARS).trim();
      while (
        history.length > 0 &&
        history[history.length - 1].role === 'user' &&
        history[history.length - 1].content === current
      ) {
        history.pop();
      }
      const messages = [
        { role: 'system', content: buildSystemPrompt(tenant) },
        ...history,
        { role: 'user', content: String(text || '').slice(0, 1000) }
      ];

      try {
        const answer = normalizeAnswer(await callLlm(messages, { deadline, signal }));
        if (!answer) return null;
        return { text: answer, source: 'llm' };
      } catch (err) {
        log?.error?.('模型应答失败', { error: err?.message });
        return null;
      }
    }
  };
}
