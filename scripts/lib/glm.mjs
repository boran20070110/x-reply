/**
 * GLM 视觉模型客户端 —— 零依赖，走 OpenAI 兼容协议。
 *
 * 默认模型 glm-4.6v-flash：输入/输出/缓存全免费，128K 上下文，32K 输出。
 * 官方文档：https://docs.bigmodel.cn/cn/guide/models/free/glm-4.6v-flash
 *
 * 用法：
 *   const { describeImage } = await import('./lib/glm.mjs');
 *   const r = await describeImage({ image: { url: 'https://pbs.twimg.com/...' }, prompt: '...', config });
 */
import fs from 'node:fs';
import { proxyGet, proxyRequest } from './net.mjs';

const DEFAULTS = {
  baseURL: 'https://open.bigmodel.cn/api/paas/v4',
  model: 'glm-4.6v-flash',
  // 免费视觉模型常被限流，按顺序兜底；最后一个是付费但极便宜（0.15 元/M 输入）
  fallbackModels: ['glm-4.1v-thinking-flash', 'glm-4.6v-flashx'],
  timeoutMs: 60000,
  maxRetries: 3,
};

/** 把本地文件或远程图片转成 base64（data URI 形式，智谱两种都收） */
export async function toDataUri(image, { proxyPort } = {}) {
  if (image.dataUri) return image.dataUri;
  if (image.base64) {
    const mime = image.mime || 'image/jpeg';
    return image.base64.startsWith('data:') ? image.base64 : `data:${mime};base64,${image.base64}`;
  }
  if (image.file) {
    const buf = fs.readFileSync(image.file);
    const ext = (image.file.split('.').pop() || 'jpg').toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return `data:${mime};base64,${buf.toString('base64')}`;
  }
  if (image.url) {
    // X 的图床在国内直连不通，必须走浏览器同款代理
    const { buffer, contentType } = await proxyGet(proxyPort || 7897, image.url);
    const mime = (contentType || 'image/jpeg').split(';')[0];
    return `data:${mime};base64,${buffer.toString('base64')}`;
  }
  throw new Error('image 需要 url / base64 / file 之一');
}

/**
 * 看图。
 * @param {object} o
 * @param {object} o.image      { url } | { base64, mime } | { file }
 * @param {string} o.prompt     想让它看图干什么
 * @param {object} o.config     { baseURL, apiKey, model, thinking }
 * @param {string} [o.model]
 */
export async function describeImage({ image, prompt, config = {}, model }) {
  const baseURL = (config.baseURL || DEFAULTS.baseURL).replace(/\/+$/, '');
  const apiKey = config.apiKey || process.env.ZHIPU_API_KEY;
  if (!apiKey) throw new Error('缺少 GLM apiKey（config.glm.apiKey 或环境变量 ZHIPU_API_KEY）');

  const useModel = model || config.model || DEFAULTS.model;
  const dataUri = await toDataUri(image, { proxyPort: config.proxyPort });

  const body = {
    model: useModel,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUri } },
          { type: 'text', text: prompt },
        ],
      },
    ],
    temperature: 0.7,
  };
  // 看图不需要深度思考，默认关掉：快得多，也不影响描述质量
  if (config.thinking) body.thinking = { type: 'enabled' };

  // 免费视觉模型并发很紧，常常 429。按顺序换模型比死等同一个更划算。
  const chain = [useModel, ...(config.fallbackModels || DEFAULTS.fallbackModels)]
    .filter(Boolean)
    .filter((m, i, a) => a.indexOf(m) === i);

  // 每个模型只打一次就换 —— 免费模型 429 时重试基本无用，换模型比死等划算
  const retriesPerModel = config.retriesPerModel ?? 0;
  let lastErr;

  for (const m of chain) {
    for (let attempt = 0; attempt <= retriesPerModel; attempt++) {
      try {
        const r = await proxyRequest(config.proxyPort || 7897, {
          url: `${baseURL}/chat/completions`,
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...body, model: m }),
          timeoutMs: config.timeoutMs || DEFAULTS.timeoutMs,
        });

        let json = null;
        try { json = JSON.parse(r.text); } catch { /* 非 JSON，下面统一报错 */ }

        if (r.status !== 200) {
          const code = json?.error?.code;
          const msg = json?.error?.message || r.text.slice(0, 200);
          const throttled = code === 1302 || code === 1305 || r.status === 429;
          lastErr = new Error(`[${code || r.status}] ${msg}`);
          if (throttled) {
            if (attempt < retriesPerModel) {
              await new Promise((res) => setTimeout(res, 3000 + Math.random() * 2000));
              continue;
            }
            break; // 这个模型放弃，换下一个
          }
          throw new Error(`GLM ${r.status}: ${msg}`);
        }

        const msg = json?.choices?.[0]?.message;
        const text = (msg?.content || '').trim();
        if (!text) {
          lastErr = new Error('模型返回空内容');
          if (attempt < retriesPerModel) continue;
          break;
        }
        return {
          ok: true,
          model: m,
          fellBack: m !== useModel,
          text,
          reasoning: msg?.reasoning_content || null,
          usage: json?.usage || null,
          attempts: attempt + 1,
        };
      } catch (e) {
        lastErr = e;
        // 网络抖动和模型无关，换模型没用，同一模型退避重试才对
        const netIssue = /ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|超时|TLS 错误|代理隧道/i.test(e.message || '');
        if (netIssue && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1800 * (attempt + 1) + Math.random() * 500));
          continue;
        }
        if (attempt >= retriesPerModel) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }
  throw lastErr || new Error('GLM 全部模型不可用');
}

/**
 * 项目专用：读一条推文的配图，产出「可用来写评论」的观察。
 * 输出刻意压得很短，因为最终要喂给 DeepSeek 写一句评论，长了反而稀释重点。
 */
export async function lookAtTweetImage({ image, tweetText = '', config, model }) {
  const prompt = [
    '你在帮一个人看懂推文配图，好让他能接话评论。',
    tweetText ? `推文文字：${tweetText.slice(0, 300)}` : '',
    '',
    '看图后输出三行，不要客套、不要总结评价：',
    '1. 图里是什么（具体物体/人物/界面/数据，别写「一张图片」这种废话）',
    '2. 关键信息（数字、图表趋势、界面上的文字、梗或反差）',
    '3. 值得接话的点（一句话，指出哪里可以吐槽/共鸣/追问）',
    '',
    '如果图里有文字，原样引出来。如果看不出重点，直接说「信息不足」。',
  ].filter(Boolean).join('\n');

  return describeImage({ image, prompt, config, model });
}
