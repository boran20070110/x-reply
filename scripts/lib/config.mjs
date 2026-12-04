/**
 * 配置加载 —— 一处读取，全项目共用。
 * 优先级：环境变量 > config.json > 内置默认值
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PROJECT_ROOT = ROOT;

const DEFAULTS = {
  deepseek: {
    baseURL: '',
    apiKey: '',
    model: '',
    temperature: 0.95,
    timeoutMs: 60000,
  },
  glm: {
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    apiKey: '',
    model: 'glm-4.6v-flash',
    thinking: false,
    timeoutMs: 60000,
    maxRetries: 3,
  },
  proxy: { port: 7897 },
  account: { handle: '', lang: 'zh' },
  dryRun: false,
  browser: {
    debugPort: 9333,
    profileDir: 'data/browser-profile',
    edgePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: false,
  },
  deai: {
    threshold: 30,
    maxAttempts: 3,
    // 短评论句长方差算不出来，分数会被抬高，低于这个字数时放宽
    shortTextLen: 40,
    shortTextRelax: 10,
  },
  risk: {
    dailyCap: 500,
    hourlyCap: 0, // 0 = 不限制，节奏交给随机间隔
    minGapSec: 8,
    maxGapSec: 35,
    restWindows: [],
  },
};

function deepMerge(base, over) {
  if (!over || typeof over !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

export function loadConfig() {
  let file = {};
  const p = path.join(ROOT, 'config.json');
  if (fs.existsSync(p)) {
    try { file = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { throw new Error(`config.json 解析失败：${e.message}`); }
  }
  const cfg = deepMerge(DEFAULTS, file);

  // 环境变量兜底，方便临时测试不落盘
  if (process.env.DEEPSEEK_API_KEY) cfg.deepseek.apiKey = process.env.DEEPSEEK_API_KEY;
  if (process.env.DEEPSEEK_BASE_URL) cfg.deepseek.baseURL = process.env.DEEPSEEK_BASE_URL;
  if (process.env.ZHIPU_API_KEY) cfg.glm.apiKey = process.env.ZHIPU_API_KEY;

  cfg.browser.profileAbs = path.isAbsolute(cfg.browser.profileDir)
    ? cfg.browser.profileDir
    : path.join(ROOT, cfg.browser.profileDir);
  cfg.dataDir = path.join(ROOT, 'data');

  return cfg;
}

/** 检查必需项是否齐了，返回缺失清单（面板启动前的门禁） */
export function checkConfig(cfg) {
  const missing = [];
  if (!cfg.deepseek.baseURL) missing.push('deepseek.baseURL');
  if (!cfg.deepseek.apiKey) missing.push('deepseek.apiKey');
  if (!cfg.deepseek.model) missing.push('deepseek.model');
  if (!cfg.glm.apiKey) missing.push('glm.apiKey');
  return missing;
}
