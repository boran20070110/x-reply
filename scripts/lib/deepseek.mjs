/**
 * DeepSeek 客户端（火山方舟 OpenAI 兼容端点）
 *
 * baseURL: https://ark.cn-beijing.volces.com/api/plan/v3
 * 请求走本地代理端口 —— 不是因为要翻墙，而是这台机器的系统 DNS 在热点环境下解析不稳，
 * 交给 Clash 解析更可靠（国内域名它照样走直连）。
 */
import { proxyRequest } from './net.mjs';

const DEFAULTS = { timeoutMs: 90000, maxRetries: 4, temperature: 0.95 };

/** 网络层抖动（节点瞬断）——重试有用，不是账号出事 */
export function isNetworkError(e) {
  return /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|socket hang up|超时|timeout|TLS 错误|代理隧道/i
    .test(String(e?.message || e));
}

/**
 * @param {object} o
 * @param {Array<{role:string, content:string}>} o.messages
 * @param {object} o.config  { baseURL, apiKey, model, temperature, proxyPort }
 * @param {object} [o.opts]  { temperature, maxTokens, model, json }
 */
export async function chat({ messages, config, opts = {} }) {
  const baseURL = (config.baseURL || '').replace(/\/+$/, '');
  const apiKey = config.apiKey || process.env.DEEPSEEK_API_KEY;
  const model = opts.model || config.model;
  if (!baseURL) throw new Error('缺少 deepseek.baseURL');
  if (!apiKey) throw new Error('缺少 deepseek.apiKey');
  if (!model) throw new Error('缺少 deepseek.model');

  const body = {
    model,
    messages,
    temperature: opts.temperature ?? config.temperature ?? DEFAULTS.temperature,
    // 实测：thinking disabled 时 1.3s 出稿；不关推理则 3-6s，且推理会吃掉 max_tokens，
    // 配额给小了正文直接空掉。所以默认关，需要它认真斟酌时（如门禁重试）再开。
    thinking: { type: opts.thinking === 'enabled' ? 'enabled' : 'disabled' },
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (opts.json) body.response_format = { type: 'json_object' };

  const url = `${baseURL}/chat/completions`;
  const proxyPort = config.proxyPort || 7897;
  const maxRetries = config.maxRetries ?? DEFAULTS.maxRetries;

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const r = await proxyRequest(proxyPort, {
        url,
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: config.timeoutMs || DEFAULTS.timeoutMs,
      });

      let json;
      try { json = JSON.parse(r.text); } catch { json = null; }

      if (r.status !== 200) {
        const msg = json?.error?.message || json?.message || r.text.slice(0, 200);
        // 429 / 5xx 退避重试
        if ((r.status === 429 || r.status >= 500) && attempt < maxRetries) {
          lastErr = new Error(`DeepSeek ${r.status}: ${msg}`);
          await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
          continue;
        }
        throw new Error(`DeepSeek ${r.status}: ${msg}`);
      }

      const choice = json?.choices?.[0];
      return {
        ok: true,
        model: json?.model || model,
        text: (choice?.message?.content || '').trim(),
        reasoning: choice?.message?.reasoning_content || null,
        finishReason: choice?.finish_reason || null,
        usage: json?.usage || null,
        attempts: attempt + 1,
      };
    } catch (e) {
      lastErr = e;
      if (attempt >= maxRetries) break;
      // 指数退避：网络抖动通常几秒就恢复，退太少等于白重试
      const backoff = Math.min(9000, 1200 * Math.pow(2, attempt)) + Math.random() * 600;
      await new Promise((res) => setTimeout(res, backoff));
    }
  }
  throw lastErr;
}

/** 单轮便捷方法 */
export async function ask({ prompt, system, config, opts }) {
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });
  return chat({ messages, config, opts });
}
