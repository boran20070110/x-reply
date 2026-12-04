#!/usr/bin/env node
/**
 * 模拟「双击」环境验证启动器：故意把 PATH 里的 node 去掉，
 * 看 start.bat 能不能自己从 WorkBuddy 私有目录找到 node。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cleanPath = 'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem';

console.log('PATH 已剥离 node，模拟系统默认环境');
console.log('PATH =', cleanPath);
console.log('─'.repeat(56));

const child = spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'start.bat'], {
  cwd: ROOT,
  env: { ...process.env, PATH: cleanPath, Path: cleanPath },
  windowsHide: true,
});

let out = '';
child.stdout.on('data', (d) => { out += d.toString('utf8'); });
child.stderr.on('data', (d) => { out += d.toString('utf8'); });

// 给足时间走到 node 探测那一步，然后掐掉（后面会真的起服务）
setTimeout(() => {
  try { child.kill(); } catch {}
  const lines = out.split('\n').map((l) => l.trimEnd()).filter(Boolean);
  console.log(lines.slice(0, 14).join('\n'));
  console.log('─'.repeat(56));
  const nodeLine = lines.find((l) => /node:/.test(l));
  if (nodeLine) {
    console.log('✓ 找到了 node：' + nodeLine.trim());
  } else if (/Node\.js not found/i.test(out)) {
    console.log('✗ 仍然找不到 node');
  } else {
    console.log('? 输出里没有 node 相关行，可能卡在更早的步骤');
  }
  process.exit(0);
}, 6000);
