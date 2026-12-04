#!/usr/bin/env node
/**
 * 独立 Edge 实例的启动器 —— 面板「一键启动」调的就是这个。
 *
 *   node scripts/browser-launch.mjs            # 默认：屏幕外运行（不抢前台）
 *   node scripts/browser-launch.mjs --visible  # 屏幕内可见（首次登录 X 用）
 *   node scripts/browser-launch.mjs --status   # 只看状态，不启动
 *   node scripts/browser-launch.mjs --stop     # 只关掉这个实例
 *
 * 三条硬要求体现在参数里：
 *   1. 独立 user-data-dir → 绝不碰用户日常浏览器
 *   2. --proxy-server 显式指端口 → 不依赖系统代理开关
 *   3. 一组 disable-* 防节流开关 → 窗口在屏幕外时，页面照常渲染和懒加载
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './lib/config.mjs';
import { listTargets } from './cdp.mjs';

const args = process.argv.slice(2);
const mode = args.includes('--visible') ? 'visible' : args.includes('--stop') ? 'stop' : args.includes('--status') ? 'status' : 'hidden';

const cfg = loadConfig();
const PORT = cfg.browser.debugPort;
const PROFILE = cfg.browser.profileAbs;
const EDGE = cfg.browser.edgePath;

fs.mkdirSync(PROFILE, { recursive: true });

async function isUp() {
  try {
    const ts = await listTargets();
    return Array.isArray(ts);
  } catch {
    return false;
  }
}

async function stopAll() {
  const { execSync } = await import('node:child_process');
  try {
    // 只杀属于本项目 profile 的进程，别碰用户日常 Edge
    execSync(
      `powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"Name='msedge.exe'\\" | Where-Object { $_.CommandLine -like '*${path.basename(PROFILE)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`,
      { windowsHide: true, timeout: 20000 }
    );
  } catch (e) {
    // 忽略：没有进程可杀时返回非零
  }
}

if (mode === 'status') {
  const up = await isUp();
  console.log(JSON.stringify({ running: up, port: PORT, profile: PROFILE }, null, 2));
  process.exit(up ? 0 : 1);
}

if (mode === 'stop') {
  await stopAll();
  console.log('已停止本项目浏览器实例');
  process.exit(0);
}

if (await isUp()) {
  console.log(`已经在运行（CDP ${PORT}）`);
  process.exit(0);
}

const WINDOW = mode === 'visible'
  ? ['--window-position=120,60', '--window-size=1400,950']
  : ['--window-position=-3200,-3200', '--window-size=1280,900'];

const browserArgs = [
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${PROFILE}`,
  `--proxy-server=http://127.0.0.1:${cfg.proxy.port}`,
  '--proxy-bypass-list=127.0.0.1;localhost',
  ...WINDOW,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--mute-audio',
  // 窗口不可见/被遮挡时，别把渲染和定时器降频，否则懒加载和 DOM 更新会卡住
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-features=CalculateNativeWinOcclusion',
  'about:blank',
];

// 注意：不能 detached + unref 后就退出。Windows 上父进程消失时整个进程树可能被回收，
// 所以这里保持守候 —— 由面板（或 run_in_background 的任务）作为父进程常驻。
const child = spawn(EDGE, browserArgs, { stdio: 'ignore', windowsHide: false });

// 等端口起来
const deadline = Date.now() + 25000;
let up = false;
while (Date.now() < deadline) {
  if (await isUp()) { up = true; break; }
  if (child.exitCode !== null) break;
  await new Promise((r) => setTimeout(r, 700));
}

if (!up) {
  console.error('启动失败：25 秒内没等到 CDP 端口。检查 Edge 路径或安全软件拦截。');
  try { child.kill(); } catch {}
  process.exit(1);
}

console.log(`启动成功  CDP 127.0.0.1:${PORT}  窗口=${mode === 'visible' ? '屏幕内' : '屏幕外'}  pid=${child.pid}`);

// 守候到浏览器关闭；stdout 上用 END 标记，方便调用方判断已就绪
child.on('exit', (code) => {
  console.log(`浏览器已退出 code=${code}`);
  process.exit(0);
});
