#!/usr/bin/env node
/**
 * 生成启动器 —— 桌面快捷方式 + start.bat。
 *
 * 为什么要有这个脚本，而不是直接手写文件：
 *   1. Windows 批处理必须是 CRLF 换行，用普通编辑器/写文件工具很容易写成 LF，
 *      双击会解析失败（表现为「打不开」或闪退）。这里统一强制 CRLF。
 *   2. 内容全部用 ASCII，避免 cmd 代码页在 chcp 生效前把中文解析成乱码。
 *   3. 项目路径变了重跑一次即可。
 *
 *   node scripts/make-launchers.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const crlf = (s) => s.replace(/\r?\n/g, '\r\n');
const write = (file, lines) => {
  fs.writeFileSync(file, crlf(lines.join('\n')), 'utf8');
  return file;
};

/* ── start.bat ── */
const startBat = [
  '@echo off',
  'chcp 65001 >nul',
  'setlocal',
  'set "SYS=%SystemRoot%\\System32"',
  'title X Reply Panel',
  'cd /d "%~dp0"',
  '',
  'echo(',
  'echo   ==========================================',
  'echo     X Reply Panel',
  'echo   ==========================================',
  'echo(',
  '',
  // Node 可能只在 WorkBuddy 的私有目录里，不在系统 PATH 上 —— 双击时 where node 会失败。
  // 实际位置是 %USERPROFILE%\.workbuddy\binaries\node\versions\<版本>\node.exe
  'set "NODE="',
  'where node >nul 2>nul',
  'if not errorlevel 1 set "NODE=node"',
  'if defined NODE goto :nodeReady',
  'for /d %%D in ("%USERPROFILE%\\.workbuddy\\binaries\\node\\versions\\*" "%LOCALAPPDATA%\\.workbuddy\\binaries\\node\\versions\\*") do (',
  '  if exist "%%~fD\\node.exe" set "NODE=%%~fD\\node.exe"',
  ')',
  ':nodeReady',
  'if not defined NODE (',
  '  echo   ERROR: Node.js not found',
  '  echo       Install Node 22+ from https://nodejs.org',
  '  pause',
  '  exit /b 1',
  ')',
  'echo         node: %NODE%',
  'if not exist "scripts\\server.mjs" (',
  '  echo   ERROR: scripts server.mjs missing',
  '  pause',
  '  exit /b 1',
  ')',
  '',
  'echo   Step 1 of 3 - port check',
  '"%NODE%" scripts/check-port.mjs 7788',
  'if not errorlevel 1 (',
  '  echo         Panel is already running.',
  '  echo         Opening http://127.0.0.1:7788 in your browser...',
  '  start "" "http://127.0.0.1:7788"',
  '  echo(',
  '  echo   ----------------------------------------------',
  '  echo    Panel was already running, so this window has',
  '  echo    nothing left to do. If no browser tab appeared,',
  '  echo    open this address manually:',
  '  echo(',
  '  echo        http://127.0.0.1:7788',
  '  echo(',
  '  echo    To stop the panel, close the OTHER window that',
  '  echo    is running it, the one titled X Reply Panel.',
  '  echo   ----------------------------------------------',
  '  echo(',
  '  pause',
  '  exit /b 0',
  ')',
  '',
  'echo   Step 2 of 3 - browser check',
  '"%NODE%" scripts/browser-launch.mjs --status >nul 2>nul',
  'if errorlevel 1 (',
  '  echo         launching isolated Edge - your daily browser stays untouched',
  '  start "X-ops browser" /min "%NODE%" scripts/browser-launch.mjs --visible',
  '  "%SYS%\\ping.exe" -n 10 127.0.0.1 >nul',
  ') else (',
  '  echo         already running',
  ')',
  '',
  'echo   Step 3 of 3 - proxy check, then start panel',
  '"%NODE%" scripts/netcheck.mjs',
  'echo(',
  'start "" "http://127.0.0.1:7788"',
  '"%NODE%" scripts/server.mjs',
  '',
  'echo(',
  'echo   Panel stopped.',
  'pause',
];

/* ── 桌面启动器 ── */
const desktopCmd = [
  '@echo off',
  'chcp 65001 >nul',
  'title X Reply Panel',
  `cd /d "${ROOT}"`,
  'if not exist "start.bat" (',
  '  echo(',
  '  echo   ERROR: start.bat not found',
  `  echo       Expected: ${ROOT}`,
  '  pause',
  '  exit /b 1',
  ')',
  'call "start.bat"',
];

const batPath = write(path.join(ROOT, 'start.bat'), startBat);
console.log('已生成 start.bat           ' + batPath);

// 桌面路径（兼容 OneDrive 重定向）
let desktop = path.join(os.homedir(), 'Desktop');
try {
  // 中文系统可能叫「桌面」，先试英文名，不存在再找
  if (!fs.existsSync(desktop)) {
    const alt = path.join(os.homedir(), '桌面');
    if (fs.existsSync(alt)) desktop = alt;
  }
} catch { /* 用默认 */ }

if (fs.existsSync(desktop)) {
  const cmdPath = write(path.join(desktop, 'x-reply 面板.cmd'), desktopCmd);
  console.log('已生成桌面启动器         ' + cmdPath);
} else {
  console.log('跳过桌面启动器：没找到桌面目录 ' + desktop);
}

console.log('\n验证：');
for (const f of [batPath, path.join(desktop, 'x-reply 面板.cmd')]) {
  if (!fs.existsSync(f)) continue;
  const buf = fs.readFileSync(f);
  const crlfCount = (buf.toString('binary').match(/\r\n/g) || []).length;
  const loneLf = (buf.toString('binary').match(/(?<!\r)\n/g) || []).length;
  console.log(`  ${path.basename(f)}  CRLF=${crlfCount}  裸LF=${loneLf}  ${loneLf === 0 ? 'OK' : '仍有问题'}`);
}
