#!/usr/bin/env node
/**
 * GLM 看图测试
 *
 *   node scripts/glm-test.mjs                         # 用官方示例图跑一遍
 *   node scripts/glm-test.mjs <图片URL>               # 测指定网络图
 *   node scripts/glm-test.mjs <本地图片路径>          # 测本地文件
 *   node scripts/glm-test.mjs <图> --raw              # 不要项目提示词，直接问「描述这张图」
 *   node scripts/glm-test.mjs <图> --text "推文原文"   # 带上推文文字，模拟真实场景
 */
import fs from 'node:fs';
import { loadConfig } from './lib/config.mjs';
import { describeImage, lookAtTweetImage } from './lib/glm.mjs';

const args = process.argv.slice(2);
const raw = args.includes('--raw');
const textIdx = args.indexOf('--text');
const tweetText = textIdx >= 0 ? (args[textIdx + 1] || '') : '';
const target = args.find((a) => !a.startsWith('--') && a !== tweetText);

const SAMPLE = 'https://cloudcovert-1305175928.cos.ap-guangzhou.myqcloud.com/%E5%9B%BE%E7%89%87grounding.PNG';
const src = target || SAMPLE;

const cfg = loadConfig();

if (!cfg.glm.apiKey) {
  console.error('✗ 缺 GLM API Key');
  console.error('');
  console.error('  两种填法，任选其一：');
  console.error('  1) 复制 config.example.json 为 config.json，在 glm.apiKey 填上');
  console.error('  2) 临时用环境变量：set ZHIPU_API_KEY=你的key');
  console.error('');
  console.error('  Key 在 https://bigmodel.cn/usercenter/proj-mgmt/apikeys 拿');
  process.exit(1);
}

const image = /^https?:\/\//i.test(src) ? { url: src } : { file: src };
if (image.file && !fs.existsSync(image.file)) {
  console.error(`✗ 文件不存在: ${src}`);
  process.exit(1);
}

console.log(`模型   ${cfg.glm.model}`);
console.log(`图片   ${src.length > 90 ? src.slice(0, 90) + '…' : src}`);
console.log(`模式   ${raw ? '原始描述' : '推文配图观察'}`);
console.log('─'.repeat(56));

const t0 = Date.now();
const glmCfg = { ...cfg.glm, proxyPort: cfg.proxy.port };
try {
  const r = raw
    ? await describeImage({ image, prompt: '详细描述这张图片的内容。', config: glmCfg })
    : await lookAtTweetImage({ image, tweetText, config: glmCfg });

  const ms = Date.now() - t0;
  console.log(r.text || '(空返回)');
  console.log('─'.repeat(56));
  console.log(`耗时 ${ms}ms   模型 ${r.model}   重试 ${r.attempts - 1} 次`);
  if (r.usage) {
    console.log(`tokens  prompt=${r.usage.prompt_tokens ?? '?'} completion=${r.usage.completion_tokens ?? '?'} total=${r.usage.total_tokens ?? '?'}`);
  }
} catch (e) {
  console.log('─'.repeat(56));
  console.error('✗ 失败：' + e.message);
  process.exit(1);
}
