/**
 * 中文「AI 味」启发式评分 —— 纯 JS 实现，零依赖。
 *
 * 移植自 zhuque_heuristic_check.py（朱雀风格的五个检测维度近似）。
 * 为什么要移植：
 *   1. 原实现依赖外部 Python 脚本，别人 clone 仓库后根本没有那个文件，
 *      结果就是每条评论都判 -1 分、全部发不出去（真实踩过的坑）
 *   2. 每条评论 spawn 一个 Python 进程要 200-400ms，纯 JS 省掉这一步
 *   3. 少一个跨平台的 PATH 依赖
 *
 * 五个维度（0-100，越高越像 AI）：
 *   1. 突发性 Burstiness —— 句长是否过于均匀
 *   2. 困惑度 Perplexity —— 是否有可预测的重复串
 *   3. 词汇分布 Vocab    —— AI 偏好词命中密度
 *   4. 标点痕迹 Punct    —— 破折号 / 提示语冒号 / 英文引号
 *   5. 逻辑明线 Logic    —— 显性逻辑连词密度 + 段落同构
 *
 * 注意：这是启发式近似，不是真实检测模型。它只擅长指出「像 AI 的地方」。
 */

const AI_PREF_WORDS = [
  '此外', '然而', '因此', '与此同时', '总而言之', '事实上', '值得注意',
  '更关键', '更要命', '换句话说', '首先', '其次', '最后', '在这个过程中',
  '在此基础上', '至关重要', '关键性的', '不可或缺的', '深远影响', '标志着',
  '见证了', '彰显了', '充分体现了', '举足轻重', '里程碑', '深远意义',
  '行业报告显示', '观察者指出', '专家认为', '研究表明', '业内人士认为',
  '未来可期', '前景广阔', '充满希望', '毫无疑问', '综上所述', '本质上',
  '归根结底', '简单来说', '赋能', '闭环', '抓手', '落地', '重塑', '深耕',
  '洞察', '剖析', '解构', '聚焦', '驱动', '构建', '打造', '助力', '践行',
  '不由得', '霎时间', '殊不知', '良久', '恍然大悟', '稳稳', '猛地', '死死',
  '狠狠', '如同', '仿佛', '不仅', '而且',
];

// 去重（原脚本里有重复项）
const AI_WORDS = [...new Set(AI_PREF_WORDS)];

const PROMPT_COLON_HINTS = [
  '核心是', '关键在于', '原因在于', '原因如下', '结论是', '本质上',
  '换句话说', '一句话总结', '答案是', '问题是',
];

const LOGIC_WORDS = [
  '因此', '然而', '此外', '与此同时', '首先', '其次', '最后', '所以',
  '于是', '并且', '而且', '但是', '不过', '由此可见', '总而言之', '总之',
  '换言之', '换句话说',
];

const SENT_SPLIT = /[。！？!?；;\n]+/;
const NON_CN = /[^\u4e00-\u9fff]/g;

const cnLen = (s) => s.replace(NON_CN, '').length;

function splitSentences(text) {
  return text.split(SENT_SPLIT).map((s) => s.trim()).filter(Boolean);
}

function variance(xs) {
  const n = xs.length;
  if (n < 2) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  return xs.reduce((a, x) => a + (x - mean) ** 2, 0) / n;
}

/** 长度 >= n 的重复子串（出现 >= 2 次）的个数 */
function countSubstrRepeats(text, n = 12) {
  const t = text.replace(NON_CN, '');
  if (t.length < n * 2) return 0;
  const counter = new Map();
  for (let i = 0; i <= t.length - n; i++) {
    const k = t.slice(i, i + n);
    counter.set(k, (counter.get(k) || 0) + 1);
  }
  let hit = 0;
  for (const v of counter.values()) if (v >= 2) hit++;
  return hit;
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const i = haystack.indexOf(needle, idx);
    if (i === -1) break;
    count++;
    idx = i + needle.length;
  }
  return count;
}

/**
 * 给一段中文文本打分。
 * @returns 与 Python 版同构的结果对象
 */
export function checkZh(rawInput) {
  const raw = String(rawInput || '');
  const text = raw.replace(/\r/g, '');
  const sents = splitSentences(text);
  const paras = text.split('\n').filter((p) => p.trim());

  const totalCn = cnLen(text);
  const nSent = sents.length;
  const nPara = paras.length;

  // 1) 突发性：句长方差。>=25 接近人类，<=5 高度可疑
  const sentLens = sents.map(cnLen);
  const varVal = variance(sentLens);
  let burstScore;
  if (varVal >= 25) burstScore = 5;
  else if (varVal <= 5) burstScore = 95;
  else burstScore = Math.max(0, Math.min(100, Math.trunc(((25 - varVal) / 25) * 100)));

  // 2) 困惑度：重复串
  const repeat12 = countSubstrRepeats(text, 12);
  const repeat8 = countSubstrRepeats(text, 8);
  const pplScore = Math.min(100, repeat12 * 25 + Math.max(0, repeat8 - repeat12) * 6);

  // 3) 词汇分布
  const hits = [];
  for (const w of AI_WORDS) {
    const c = countOccurrences(raw, w);
    if (c) hits.push([w, c]);
  }
  const hitTotal = hits.reduce((a, [, c]) => a + c, 0);
  const density = totalCn ? (hitTotal / totalCn) * 1000 : 0;
  const vocabScore = Math.min(100, Math.trunc(density * 10));

  // 4) 标点痕迹
  const emdash = countOccurrences(raw, '——');
  const emdashDensity = totalCn ? emdash / totalCn * 1000 : 0;

  let promptColon = 0;
  for (const h of PROMPT_COLON_HINTS) {
    let idx = 0;
    while (true) {
      const i = raw.indexOf(h, idx);
      if (i === -1) break;
      const next = raw.slice(i + h.length, i + h.length + 5);
      if (next.includes('：') || next.includes(':')) promptColon++;
      idx = i + h.length;
    }
  }

  // 原脚本只统计 ASCII 直引号，权重是 3×双引号 + 2×单引号（源码里重复写了三次）
  // 中文弯引号「“”」不计入 —— 这个细节影响 punct 分，实测差 16 分
  const engQuote = 3 * countOccurrences(raw, '"') + 2 * countOccurrences(raw, "'");
  const punctScore = Math.min(
    100,
    Math.trunc(emdashDensity * 25 + promptColon * 12 + (engQuote / Math.max(1, totalCn / 1000)) * 4)
  );

  // 5) 逻辑明线 + 段落同构
  const logicHits = LOGIC_WORDS.reduce((a, w) => a + countOccurrences(raw, w), 0);
  const logicDensity = totalCn ? logicHits / totalCn * 1000 : 0;

  let iso = 0;
  for (const p of paras) {
    const ps = splitSentences(p);
    if (ps.length < 2) continue;
    for (let i = 0; i < ps.length - 1; i++) {
      const a = ps[i];
      const b = ps[i + 1];
      const ca = countOccurrences(a, '，') + countOccurrences(a, ',');
      const cb = countOccurrences(b, '，') + countOccurrences(b, ',');
      const la = cnLen(a);
      const lb = cnLen(b);
      if (ca === cb && ca >= 2 && Math.abs(la - lb) <= 4) iso++;
    }
  }
  const logicScore = Math.min(100, Math.trunc(logicDensity * 12 + iso * 8));

  const composite = Math.trunc(
    burstScore * 0.28 + pplScore * 0.24 + vocabScore * 0.22 + punctScore * 0.13 + logicScore * 0.13
  );

  return {
    total_cn: totalCn,
    n_sent: nSent,
    n_para: nPara,
    sent_var: Math.round(varVal * 100) / 100,
    sent_max: sentLens.length ? Math.max(...sentLens) : 0,
    sent_min: sentLens.length ? Math.min(...sentLens) : 0,
    repeat12,
    repeat8,
    ai_word_hits: hits,
    ai_word_density: Math.round(density * 100) / 100,
    emdash,
    emdash_density: Math.round(emdashDensity * 100) / 100,
    prompt_colon: promptColon,
    eng_quote: engQuote,
    logic_hits: logicHits,
    logic_density: Math.round(logicDensity * 100) / 100,
    para_iso: iso,
    scores: {
      burstiness: burstScore,
      perplexity: pplScore,
      vocab: vocabScore,
      punct: punctScore,
      logic: logicScore,
    },
    composite,
    engine: 'builtin-js',
  };
}
