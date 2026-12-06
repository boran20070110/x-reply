#!/usr/bin/env node
/**
 * 一键体检 —— 人和 AI 都能用。
 *
 * 为什么需要这个：服务启动后不打印任何持续性输出（面板是网页，跑在后台），
 * AI 执行 `npm start` 之后看到"没有报错也没有结果"，会判断为卡住或失败。
 * 这个脚本给一个明确的结论：READY / NEEDS_CONFIG / BLOCKED。
 *
 * 用法：
 *   node scripts/doctor.mjs
 *
 * 退出码：
 *   0 = 可以运行
 *   1 = 缺配置（用户需要填 API Key）
 *   2 = 环境有问题（缺 Node / 缺 Edge / 端口被占）
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { loadConfig, PROJECT_ROOT, checkConfig } from './lib/config.mjs';
import { checkZh } from './lib/zhuque.mjs';

const PORT = 7788;
const results = [];
const add = (level, name, detail) => results.push({ level, name, detail });

/* 0. 平台检查 —— 这个项目是 Windows 桌面软件，跑在容器里会静默空转 */
if (process.platform === 'win32') {
  add('ok', '运行平台', 'Windows');
} else {
  add('bad', '运行平台', `${process.platform} —— 本项目需要 Windows 桌面，浏览器自动化在此环境无法真正工作`);
}

/* 1. Node 版本 */
const major = Number(process.versions.node.split('.')[0]);
if (major >= 22) add('ok', 'Node.js', `v${process.versions.node}`);
else add('bad', 'Node.js', `v${process.versions.node}，需要 22 或更高`);

/* 2. 配置文件 */
const cfgPath = path.join(PROJECT_ROOT, 'config.json');
let cfg = null;
if (!fs.existsSync(cfgPath)) {
  add('warn', 'config.json', '不存在，需要从 config.example.json 复制');
} else {
  try {
    cfg = loadConfig();
    add('ok', 'config.json', '已找到');
  } catch (e) {
    add('bad', 'config.json', `格式错误：${e.message}`);
  }
}

/* 3. 必填字段 */
if (cfg) {
  const missing = checkConfig(cfg);
  if (!missing.length) add('ok', '配置完整性', '所有必填项已填');
  else add('warn', '配置完整性', `缺：${missing.join(', ')}`);
}

/* 4. 端口 */
await new Promise((resolve) => {
  const s = net.connect({ port: PORT, host: '127.0.0.1' });
  let done = false;
  const finish = (busy) => {
    if (done) return;
    done = true;
    try { s.destroy(); } catch {}
    add('ok', `端口 ${PORT}`, busy ? '已在监听 —— 面板可能已经启动了' : '空闲，可以启动');
    resolve();
  };
  s.setTimeout(1200, () => finish(false));
  s.on('connect', () => finish(true));
  s.on('error', () => finish(false));
});

/* 5. Edge */
if (cfg?.browser?.edgePath) {
  if (fs.existsSync(cfg.browser.edgePath)) {
    add('ok', 'Edge 浏览器', cfg.browser.edgePath);
  } else {
    const alts = [
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ];
    const found = alts.find((p) => fs.existsSync(p));
    if (found) add('warn', 'Edge 浏览器', `配置的路径不存在，但找到了 ${found}，改一下 browser.edgePath`);
    else add('bad', 'Edge 浏览器', '没找到，需要安装 Edge 或 Chrome');
  }
} else {
  add('warn', 'Edge 浏览器', '未配置路径');
}

/* 6. 去 AI 味引擎自测 */
try {
  const r = checkZh('今天试了个新菜谱，炖了两个小时，味道还行');
  if (typeof r.composite === 'number' && r.composite >= 0) {
    add('ok', 'AI 味检测', `内置引擎正常（测试样本 ${r.composite} 分）`);
  } else {
    add('bad', 'AI 味检测', '返回结果异常');
  }
} catch (e) {
  add('bad', 'AI 味检测', `报错：${e.message}`);
}

/* ── 输出 ── */
const icon = { ok: '✓', warn: '!', bad: '✗' };
const color = { ok: '\x1b[32m', warn: '\x1b[33m', bad: '\x1b[31m' };
const reset = '\x1b[0m';

console.log('\n  x-reply 环境体检\n');
for (const r of results) {
  console.log(`  ${color[r.level]}${icon[r.level]}${reset}  ${r.name}    ${r.detail}`);
}

const bad = results.filter((r) => r.level === 'bad');
const warn = results.filter((r) => r.level === 'warn');

console.log('\n  ' + '─'.repeat(56) + '\n');

if (bad.length) {
  const wrongPlatform = results.some((r) => r.name === '运行平台' && r.level === 'bad');
  if (wrongPlatform) {
    console.log('  结论：BLOCKED —— 当前不是 Windows 桌面环境\n');
    console.log('  这个项目是本地桌面软件，需要真实图形界面和你本机的浏览器登录态。');
    console.log('  在容器 / 服务器 / 沙箱里硬跑，面板能开但抓不到帖子、发不出评论。\n');
    console.log('  请到用户自己的 Windows 电脑上再运行一次本脚本。\n');
  } else {
    console.log('  结论：BLOCKED —— 环境有问题，先修上面标 ✗ 的项\n');
  }
  process.exit(2);
} else if (warn.length) {
  console.log('  结论：NEEDS_CONFIG —— 环境没问题，但还缺配置\n');
  console.log('  下一步：');
  if (!fs.existsSync(cfgPath)) console.log('    1. cp config.example.json config.json');
  console.log('    2. 填入 deepseek / glm 的 API Key，以及你的 X 用户名');
  console.log('    3. 再跑一次 node scripts/doctor.mjs 确认');
  console.log('    4. node scripts/server.mjs 启动，浏览器打开 http://127.0.0.1:7788\n');
  process.exit(1);
} else {
  console.log('  结论：READY —— 可以启动\n');
  console.log('  执行：node scripts/server.mjs');
  console.log('  然后浏览器打开 http://127.0.0.1:7788\n');
  process.exit(0);
}
