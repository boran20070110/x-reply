/**
 * 单条推文的处理流水线。
 *
 *   过滤 → 看图 → 生成 → 门禁打分 ─┬─ 过 → 合规复查 → 点赞 → 评论 → 记录
 *                                  └─ 不过 → 带着问题回炉重写（最多 maxAttempts 次）→ 仍不过就放弃
 *
 * 现行规则：
 *   1. 绝不回复自己（否则会形成自我对话链，一眼假）
 *   2. 评论正文里不许出现 @、URL、话题标签
 *   3. 语言跟随原帖：中文帖回中文，英文帖回英文
 *
 * 已经去掉的两条（用户明确要求）：
 *   - 「推文 @ 了他人就跳过」：X 上大量正常帖会 @grok 之类，全跳过等于漏掉一半内容
 *   - 「只评论中文帖」：英文内容同样值得互动
 */
import { lookAtTweetImage } from './glm.mjs';
import { ask } from './deepseek.mjs';
import { gate, buildFeedback } from './deai.mjs';
import { likeTweet, replyToTweet, closeComposer } from './x-actions.mjs';

const CJK = /[\u4e00-\u9fa5]/g;

/** 判断这段文字主要是什么语言，用来决定回复用什么语言写 */
export function detectLang(text) {
  if (!text) return 'other';
  const cjk = (text.match(CJK) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (cjk >= 2 && cjk >= latin * 0.3) return 'zh';
  if (latin >= 8) return 'en';
  return 'other';
}

/**
 * X 上的中文回复习惯：不用逗号断句，直接换行。
 * 模型很难稳定遵守，所以提示词里提一句，代码里再兜一次。
 * 英文不套用这条 —— 英文里逗号本来就是正常标点，全换成换行会很怪。
 */
export function punctuationToNewline(text, lang = 'zh') {
  const s = String(text).trim();
  if (lang === 'en') return s;
  return s
    .replace(/[，,]/g, '\n')
    // 模型有时改用空格代替逗号；中文词间本来不需要空格，当分隔处理
    .replace(/(?<=[\u4e00-\u9fa5])[ \t]+(?=[\u4e00-\u9fa5])/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * 过滤：返回 null 表示可以处理，否则返回跳过原因。
 * @param {{tweet:object, config:object, replied:Set<string>}} o
 */
export function shouldSkip({ tweet, config, replied }) {
  if (replied.has(tweet.id)) return '已回复过';
  if (tweet.promoted) return '推广卡片';

  // 没有文字也没有图片：纯视频帖我们看不懂内容，硬回只能是瞎猜，宁可不发
  const hasText = String(tweet.text || '').trim().length > 0;
  if (!hasText && !tweet.images.length) {
    return tweet.hasVideo ? '纯视频帖（看不到内容）' : '无正文无图';
  }
  if (String(tweet.text || '').length > 800) return '超长推文';

  // 绝不回复自己。否则会形成「回复自己的回复」的自我对话链，一眼假。
  const me = String(config.account?.handle || '').replace(/^@/, '').toLowerCase();
  if (me && String(tweet.handle || '').replace(/^@/, '').toLowerCase() === me) return '自己发的推文';

  // 过滤刷粉/互关这类明显的垃圾广告，它们不是内容
  if (/follow\s*(back|me|4follow)|boost your account|dm\s+(me|for)|涨粉|互关|回关|刷粉/i.test(tweet.text)) {
    return '互粉/引流广告';
  }

  return null;
}

/** 生成一条评论，含门禁重试。语言跟随原帖。 */
async function generateComment({ tweet, vision, config, log, lang = 'zh' }) {
  const maxAttempts = config.deai?.maxAttempts ?? 3;
  const history = [];

  const base = lang === 'en'
    ? [
      "You're a normal person scrolling X, replying to someone's tweet.",
      '',
      `Author: ${tweet.handle}`,
      `Tweet: ${tweet.text || '(no text, just image/video)'}`,
      vision ? `What's in the image: ${vision}` : '',
      '',
      'Write one reply.',
      '- Under 15 words',
      '- Casual, like you typed it fast on your phone',
      '- React to what they actually said, not a summary of it',
      "- Don't start with 'Haha' or 'Wow'",
      "- No generic filler like 'Great post', 'So true', 'This!'",
      '- No hashtags, no @mentions, no links, no emoji spam',
      '- Output only the reply text, no quotes, no explanation',
    ].filter(Boolean).join('\n')
    : [
      `你是 X 上的普通中文用户 @${config.account?.handle || 'me'}，刷到一条推文想回一句。`,
      '',
      `推文作者：${tweet.handle}`,
      `推文正文：${tweet.text || '（无文字，只有图/视频）'}`,
      vision ? `配图内容：${vision}` : '',
      '',
      '写一条评论。要求：',
      '- 25 字以内最好，最多别超 40 字',
      '- 说人话：像随手打的，不是写文案',
      '- 承接对方的内容，别看图说话写成解说',
      '- 不用「哈哈/哈哈哈」开头，不堆感叹号',
      '- 不带 @、链接、话题标签、emoji 连发',
      '- 不要提问式套话（如「你怎么看」「求推荐」）',
      '- 不要用逗号或空格断句，需要停就换行',
      '- 只输出评论正文，不加引号、不加解释',
    ].filter(Boolean).join('\n');

  let lastResult = null;
  let text = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const prompt = attempt === 1
      ? base
      : base + '\n\n' + (lang === 'en'
        ? [
          `Your previous attempt scored ${lastResult?.score}/${lastResult?.threshold} on an AI-likeness check (lower is better).`,
          `It was: ${text}`,
          lastResult?.problems?.length ? `Problems: ${lastResult.problems.join('; ')}` : '',
          '',
          'Rewrite: use plainer words, vary length, drop any formal phrasing. Only output the reply.',
        ].filter(Boolean).join('\n')
        : buildFeedback(text, lastResult));

    // 第一轮求快（关推理），回炉时开推理让它认真想
    const r = await ask({
      prompt,
      config: { ...config.deepseek, proxyPort: config.proxy.port },
      opts: { maxTokens: attempt === 1 ? 200 : 900, thinking: attempt === 1 ? 'disabled' : 'enabled' },
    });

    text = punctuationToNewline(r.text.replace(/^["'「『“”]+|["'」』“”]+$/g, '').trim(), lang);
    if (!text) {
      lastResult = { pass: false, score: -1, threshold: 0, problems: ['模型返回空内容'] };
      log?.(`  ${attempt}/${maxAttempts} 返回空内容`);
      continue;
    }

    const g = await gate(text, config.deai, lang);
    lastResult = g;
    history.push({ attempt, text, score: g.score, pass: g.pass, problems: g.problems });
    log?.(`  ${attempt}/${maxAttempts} 评分 ${g.score}/${g.threshold} ${g.pass ? '通过' : '不过：' + (g.problems[0] || '')}`);

    if (g.pass) return { ok: true, text, score: g.score, attempts: attempt, history };
  }

  return { ok: false, text, score: lastResult?.score ?? -1, attempts: maxAttempts, history, reason: '多次未过门禁' };
}

/** 评论正文的最后一道合规检查（长度按语言分别对待） */
function complianceCheck(text, config, lang = 'zh') {
  const t = text.trim();
  if (lang === 'en') {
    const words = t.split(/\s+/).filter(Boolean).length;
    if (words < 2) return '太短';
    if (t.length > 150 || words > 28) return '太长';
  } else {
    if (t.length < 4) return '太短';
    if (t.length > 80) return '太长';
  }
  if (/https?:\/\/|www\./i.test(t)) return '含链接';
  if (/@[A-Za-z0-9_]/.test(t)) return '含 @ 提及';
  if (/#\S+/.test(t)) return '含话题标签';
  if (/(.)\1{5,}/.test(t)) return '重复字符异常';
  return null;
}

/**
 * 处理一条推文。
 * @returns {{status:'replied'|'skipped'|'failed', reason?:string, comment?:string, score?:number, attempts?:number, liked?:boolean}}
 */
export async function processTweet({ tweet, session, config, log = () => {} }) {
  const skip = shouldSkip({ tweet, config, replied: config.replied || new Set() });
  if (skip) return { status: 'skipped', reason: skip };

  // 回复语言跟随原帖
  const lang = detectLang(tweet.text);
  log(`  语言 ${lang}${lang === 'en' ? '（英文帖，用英文回）' : ''}`);

  // 1. 看图。
  // 看图是整条链路最慢的一环（GLM 免费档 5-18 秒，还常限流），而文字够长的推文
  // 不看图也能写出到位的评论。所以只在「文字很少、必须靠图理解」时才看。
  const visionMinLen = config.visionMinTextLen ?? 20;
  const textLen = String(tweet.text || '').trim().length;
  let vision = null;
  if (tweet.images.length && textLen < visionMinLen) {
    try {
      const v = await lookAtTweetImage({
        image: { url: tweet.images[0] },
        tweetText: tweet.text,
        config: { ...config.glm, proxyPort: config.proxy.port },
      });
      vision = v.text;
      log(`  看图完成 ${v.text.length} 字`);
    } catch (e) {
      log(`  看图失败（继续，只用文字）：${e.message}`);
    }
  } else if (tweet.images.length) {
    log(`  文字已有 ${textLen} 字，跳过看图省时间`);
  }

  // 2. 生成 + 门禁
  let gen;
  try {
    gen = await generateComment({ tweet, vision, config, log, lang });
  } catch (e) {
    const net = /ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|超时|timeout|TLS 错误|代理隧道/i.test(e.message || '');
    return { status: 'failed', reason: `生成失败：${e.message}`, recoverable: net };
  }

  if (!gen.ok) {
    return { status: 'skipped', reason: gen.reason + (gen.text ? `（最后一版：${gen.text}）` : ''), score: gen.score, attempts: gen.attempts };
  }

  // 3. 合规
  const bad = complianceCheck(gen.text, config, lang);
  if (bad) return { status: 'skipped', reason: '合规检查未过：' + bad, comment: gen.text, score: gen.score };

  if (config.dryRun) {
    return { status: 'replied', comment: gen.text, score: gen.score, attempts: gen.attempts, dryRun: true };
  }

  // 4. 点赞（失败不影响评论）
  let liked = false;
  if (config.risk?.likeBeforeReply !== false) {
    try {
      const r = await likeTweet(session, tweet.id);
      liked = r.ok;
      log(`  点赞 ${liked ? 'ok' : '失败'}`);
      await session.sleep(300 + Math.random() * 500);
    } catch (e) {
      log(`  点赞异常：${e.message}`);
    }
  }

  // 5. 发评论
  try {
    const r = await replyToTweet(session, tweet.id, gen.text);
    if (!r.ok) {
      await closeComposer(session).catch(() => {});
      return {
        status: 'failed',
        reason: r.reason || '发送失败',
        comment: gen.text,
        score: gen.score,
        liked,
        recoverable: !!r.recoverable,
      };
    }
    return { status: 'replied', comment: gen.text, score: gen.score, attempts: gen.attempts, liked };
  } catch (e) {
    await closeComposer(session).catch(() => {});
    return { status: 'failed', reason: `发送异常：${e.message}`, comment: gen.text, score: gen.score, liked, recoverable: true };
  }
}
