#!/usr/bin/env node
/**
 * 梯子体检 —— 面板首页状态灯的数据源，也可单独跑。
 *
 *   node scripts/netcheck.mjs          # 人类可读
 *   node scripts/netcheck.mjs --json   # 给面板用
 *
 * 判据不是「端口开着就算通」，而是「走这个代理能不能真的拿到 x.com」。
 * 探测不走 curl（Windows schannel 会被节点误伤），见 lib/net.mjs。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { httpsViaProxy, exitInfo, portListening } from './lib/net.mjs';

const AS_JSON = process.argv.includes('--json');

const PROXY_CANDIDATES = [7897, 7890, 10809, 10808, 2080, 8889];
const ROAMING = path.join(os.homedir(), 'AppData/Roaming/io.github.clash-verge-rev.clash-verge-rev');

/** Clash Verge 的订阅状态与运行模式 */
function clashState() {
  const f = path.join(ROAMING, 'profiles.yaml');
  if (!fs.existsSync(f)) return { installed: false, current: null, profileCount: 0, mode: null };

  const txt = fs.readFileSync(f, 'utf8');
  const m = txt.match(/^current:\s*(.+)$/m);
  const cur = m ? m[1].trim() : '';

  const profileDir = path.join(ROAMING, 'profiles');
  const files = fs.existsSync(profileDir)
    ? fs.readdirSync(profileDir).filter((x) => /\.(ya?ml)$/i.test(x) && !/^(Merge|Script)\./i.test(x))
    : [];

  let mode = null;
  const cfg = path.join(ROAMING, 'config.yaml');
  if (fs.existsSync(cfg)) {
    const cm = fs.readFileSync(cfg, 'utf8').match(/^mode:\s*(\w+)/m);
    if (cm) mode = cm[1];
  }

  return {
    installed: true,
    current: cur === 'null' || cur === '' ? null : cur,
    profileCount: files.length,
    mode,
  };
}

const report = {
  checkedAt: new Date().toISOString(),
  clash: clashState(),
  proxyPort: null,
  x: null,
  google: null,
  exit: null,
  verdict: 'unknown',
  problems: [],
  hints: [],
};

// 1. 找活着的代理端口
for (const p of PROXY_CANDIDATES) {
  if (await portListening(p)) { report.proxyPort = p; break; }
}

// 2. 走代理真实探测（并行）
if (report.proxyPort) {
  const [x, g, e] = await Promise.all([
    httpsViaProxy(report.proxyPort, 'x.com', '/'),
    httpsViaProxy(report.proxyPort, 'www.google.com', '/'),
    exitInfo(report.proxyPort),
  ]);
  report.x = { ok: x.ok, code: x.code, ms: x.ms };
  report.google = { ok: g.ok, code: g.code, ms: g.ms };
  report.exit = e;
}

// 3. 判定
if (!report.clash.installed) {
  report.problems.push('没找到 Clash Verge 配置目录');
} else if (!report.clash.current && report.clash.profileCount === 0) {
  report.problems.push('Clash Verge 里没有任何订阅/节点（current 为空，profiles 目录无配置）');
  report.hints.push('打开 Clash Verge → 订阅 → 导入订阅链接，然后测速选节点');
}
if (report.clash.mode === 'direct') {
  report.problems.push('Clash 处于 direct 模式，等于没开梯子');
  report.hints.push('把 Clash 模式切成「规则」或「全局」');
}
if (!report.proxyPort) {
  report.problems.push('没有可用的本地代理端口（试过 ' + PROXY_CANDIDATES.join('/') + '）');
  report.hints.push('确认 Clash Verge 已启动');
}
if (report.proxyPort && report.x && !report.x.ok) {
  report.problems.push(`走代理打不开 x.com（${report.x.code}）`);
  report.hints.push('节点不通：在 Clash Verge 里测速，全超时就更新订阅');
}
if (report.exit && report.exit.countryCode === 'CN') {
  report.problems.push(`出口 IP 属地为 CN（${report.exit.query}），流量没走节点`);
  report.hints.push('检查 Clash 模式与规则，境外流量不应指向 DIRECT');
}

report.verdict = report.x?.ok && report.exit?.countryCode && report.exit.countryCode !== 'CN' ? 'ok' : 'broken';

if (AS_JSON) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const t = (b) => (b ? '✅' : '❌');
  const line = '─'.repeat(52);
  console.log(line);
  console.log('梯子体检   ' + new Date().toLocaleString('zh-CN'));
  console.log(line);
  console.log(`${t(report.clash.current)} Clash 订阅      ${report.clash.current ? '已启用' : '无（空）'}   配置文件 ${report.clash.profileCount} 个`);
  console.log(`${t(report.clash.mode && report.clash.mode !== 'direct')} Clash 模式      ${report.clash.mode || '未知'}`);
  console.log(`${t(report.proxyPort)} 代理端口        ${report.proxyPort ? '127.0.0.1:' + report.proxyPort : '未发现'}`);
  if (report.x) console.log(`${t(report.x.ok)} x.com           ${report.x.code}   ${report.x.ms}ms`);
  if (report.google) console.log(`${t(report.google.ok)} google.com      ${report.google.code}   ${report.google.ms}ms`);
  if (report.exit) console.log(`${t(report.exit.countryCode !== 'CN')} 出口             ${report.exit.query} · ${report.exit.country}`);
  console.log(line);
  console.log(report.verdict === 'ok' ? '结论：通，可以跑' : '结论：不通');
  if (report.problems.length) {
    console.log('\n问题：');
    report.problems.forEach((p) => console.log('  • ' + p));
  }
  if (report.hints.length) {
    console.log('\n怎么办：');
    report.hints.forEach((h) => console.log('  → ' + h));
  }
  console.log(line);
}
