/**
 * 去 AI 味门禁 —— 包一层 deai-promax 的启发式脚本。
 *
 * 脚本位置固定在用户级 skill 目录下，输出 JSON 里的 composite（0-100，越高越像 AI）。
 * 注意这是「启发式近似」，不是真朱雀模型；对短评论尤其不准（句长方差算不出来），
 * 所以短文本按 config.deai.shortTextRelax 放宽阈值。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { checkZh } from './zhuque.mjs';

const SCRIPT = path.join(
  os.homedir(),
  '.workbuddy/skills/deai-promax/scripts/zhuque_heuristic_check.py'
);

/**
 * 找可用的 python。
 *
 * 踩过的坑：这台机器的 python 只装在 WorkBuddy 私有目录，系统 PATH 里没有。
 * 从终端跑测试没问题（终端注入了路径），但用户双击 start.bat 启动时，
 * `python` 会落到 WindowsApps 的存根上 —— 那是微软商店的占位程序，执行即失败。
 * 结果就是每条评论都判 -1 分，记录里全是「多次未过门禁」。
 *
 * 所以要自己按优先级找，并真实试跑一次确认能用。
 */
let cachedPython = null;
function findPython() {
  if (cachedPython) return cachedPython;

  const cands = [];
  if (process.env.PYTHON) cands.push(process.env.PYTHON);

  // WorkBuddy 私有目录（本机实际位置）
  for (const base of [
    path.join(os.homedir(), '.workbuddy', 'binaries', 'python', 'versions'),
    path.join(process.env.LOCALAPPDATA || '', '.workbuddy', 'binaries', 'python', 'versions'),
  ]) {
    try {
      if (fs.existsSync(base)) {
        for (const v of fs.readdirSync(base)) {
          const p = path.join(base, v, 'python.exe');
          if (fs.existsSync(p)) cands.push(p);
        }
      }
    } catch { /* 目录读不了就算了 */ }
  }

  // 常见独立安装位置
  cands.push(
    'C:\\Python313\\python.exe',
    'C:\\Python312\\python.exe',
    'C:\\Python311\\python.exe',
  );
  cands.push('python'); // 最后才交给 PATH

  for (const c of cands) {
    try {
      const r = spawnSync(c, ['--version'], { windowsHide: true, timeout: 8000, encoding: 'utf8' });
      if (r.status === 0 && /Python \d/.test(String(r.stdout || '') + String(r.stderr || ''))) {
        cachedPython = c;
        console.log(`[gate] 使用 python: ${c}`);
        return c;
      }
    } catch { /* 试下一个 */ }
  }

  cachedPython = 'python';
  console.error('[gate] 未探测到可用 python，回落为 PATH 查找');
  return cachedPython;
}

/** 跑脚本，返回原始结果 */
export function rawCheck(text) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(SCRIPT)) {
      return reject(new Error(`找不到去AI味脚本: ${SCRIPT}`));
    }
    const py = findPython();
    const child = spawn(py, [SCRIPT, '-', '--json'], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    });

    let out = '';
    let err = '';
    let done = false;
    const finish = (fn, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(val);
    };

    // 卡死比失败更麻烦：会拖住整个循环
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(reject, new Error('检测脚本超时 (15s)'));
    }, 15000);

    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });

    child.on('error', (e) => finish(reject, new Error(`无法启动 python: ${e.message}`)));
    child.on('close', (code) => {
      if (code !== 0 && !out) {
        return finish(reject, new Error(`脚本退出码 ${code}: ${err.slice(0, 160)}`));
      }
      // python 偶尔会在 JSON 前打警告，从最后一个 { 开始取
      let jsonText = out.trim();
      if (!jsonText.startsWith('{')) {
        const i = jsonText.lastIndexOf('{');
        if (i >= 0) jsonText = jsonText.slice(i);
      }
      try {
        finish(resolve, JSON.parse(jsonText));
      } catch {
        finish(reject, new Error(`输出不是 JSON: ${(jsonText || err).slice(0, 160)}`));
      }
    });

    child.stdin.on('error', () => { /* 进程提前退出时忽略写入错误 */ });
    child.stdin.write(text, 'utf8');
    child.stdin.end();
  });
}

/* ── 英文判定 ──
 * 中文那套脚本是朱雀检测，对英文不准（会把正常英文判成高分）。
 * 英文改用规则判定：AI 腔在英文里有很明显的词表特征。
 */
const EN_AI_WORDS = /\b(delve|moreover|furthermore|notably|arguably|leverage|leveraging|robust|seamless|multifaceted|underscore|underscores|pivotal|crucial|foster|garner|utilize|facilitate|comprehensive|paradigm|holistic)\b/gi;
const EN_AI_PHRASES = /\b(it'?s worth noting|in conclusion|that being said|at the end of the day|a testament to|plays a (vital|crucial|key) role|navigating the)\b/gi;
const EN_FILLER_OPEN = /^(Great post|So true|This is amazing|Absolutely|Couldn'?t agree more|Love this|Amazing|Wow)[\s!.,]/i;

export function gateEnglish(text, deaiCfg = {}) {
  const t = String(text).trim();
  const words = t.split(/\s+/).filter(Boolean);
  const problems = [];
  let score = 0;

  const aiWords = [...new Set((t.match(EN_AI_WORDS) || []).map((w) => w.toLowerCase()))];
  if (aiWords.length) {
    problems.push(`AI 常用词：${aiWords.slice(0, 3).join(', ')}`);
    score += Math.min(50, aiWords.length * 22);
  }

  const aiPhrases = [...new Set((t.match(EN_AI_PHRASES) || []).map((w) => w.toLowerCase()))];
  if (aiPhrases.length) {
    problems.push(`AI 套话：${aiPhrases[0]}`);
    score += 30;
  }

  if (EN_FILLER_OPEN.test(t)) {
    problems.push('套话式开头');
    score += 30;
  }

  // 句长过于均匀（真人在手机上打字不会每句都差不多长）
  const sentences = t.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
  if (sentences.length >= 2) {
    const lens = sentences.map((s) => s.split(/\s+/).length);
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
    const variance = lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length;
    if (variance < 2.5 && mean >= 5) {
      problems.push('句长过于均匀');
      score += 18;
    }
  }

  // 过于完整的句子结构（大写开头 + 句号结尾 + 较长）
  if (/^[A-Z][^.!?]*\.$/.test(t) && words.length >= 8) score += 10;

  // 长度：真人短评很少超过 18 词
  if (words.length > 20) {
    problems.push(`偏长（${words.length} 词）`);
    score += 12;
  }

  // 全小写、无标点、很短的，基本是真人随手打的
  if (t === t.toLowerCase() && !/[.!?]$/.test(t) && words.length <= 10) score -= 15;

  score = Math.max(0, Math.min(100, score));
  const threshold = deaiCfg.englishThreshold ?? 40;

  return {
    pass: score <= threshold,
    score,
    threshold,
    relaxed: false,
    len: t.length,
    problems,
    detail: { lang: 'en', engine: 'heuristic', words: words.length },
  };
}

/**
 * 门禁判定。
 * @param {string} text
 * @param {object} deaiCfg
 * @param {'zh'|'en'|'other'} lang
 * @returns {{pass:boolean, score:number, threshold:number, problems:string[], detail:object}}
 */
export async function gate(text, deaiCfg = {}, lang = 'zh') {
  if (lang === 'en') return gateEnglish(text, deaiCfg);

  const threshold = deaiCfg.threshold ?? 30;
  const shortLen = deaiCfg.shortTextLen ?? 40;
  const relax = deaiCfg.shortTextRelax ?? 10;

  let raw;
  const engine = deaiCfg.engine || 'builtin';

  if (engine === 'builtin') {
    // 默认走内置 JS 实现：零依赖、无进程启动开销、跨平台
    raw = checkZh(text);
  } else {
    // engine = 'python'：用外部脚本（需要 deai-promax skill），失败自动回落
    try {
      raw = await rawCheck(text);
    } catch (e) {
      console.error(`[gate] 外部脚本不可用，回落到内置实现：${e.message}`);
      raw = checkZh(text);
    }
  }

  const len = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  // 短评论句长分布不成立，burstiness 分会虚高，所以整体放宽
  const effective = len < shortLen ? threshold + relax : threshold;
  const score = raw.composite ?? 100;

  const problems = [];
  const s = raw.scores || {};
  if ((s.vocab ?? 0) >= 50) problems.push(`AI 偏好词偏多（vocab ${s.vocab}）`);
  if ((s.punct ?? 0) >= 50) problems.push(`标点痕迹明显（punct ${s.punct}）`);
  if ((s.logic ?? 0) >= 50) problems.push(`显性逻辑词/段落同构（logic ${s.logic}）`);
  if ((s.burstiness ?? 0) >= 60 && len >= shortLen) problems.push(`句长过于均匀（burstiness ${s.burstiness}）`);
  if ((s.perplexity ?? 0) >= 60) problems.push(`用词可预测（perplexity ${s.perplexity}）`);

  return {
    pass: score <= effective,
    score,
    threshold: effective,
    relaxed: len < shortLen,
    len,
    problems,
    detail: raw,
  };
}

/** 把检测结果压缩成一段能给模型看的改进提示 */
export function buildFeedback(text, result) {
  const lines = [
    `你上一版写的评论被判为「太像 AI」：${result.score}/100（阈值 ${result.threshold}）`,
    `原文：${text}`,
  ];
  if (result.problems.length) {
    lines.push('问题：' + result.problems.join('；'));
  }
  const s = result.detail?.scores;
  if (s) {
    lines.push(`分项：突发性 ${s.burstiness}/困惑度 ${s.perplexity}/词汇 ${s.vocab}/标点 ${s.punct}/逻辑 ${s.logic}`);
  }
  lines.push('');
  lines.push('重写要求：');
  lines.push('- 换掉那几个书面词，用口语里真会说的词');
  lines.push('- 句子长短拉开，加一个很短的分句');
  lines.push('- 去掉「此外/值得/标志着/无疑」这类词');
  lines.push('- 保持意思不变，长度别超过原来太多');
  lines.push('- 只给评论正文');
  return lines.join('\n');
}
