#!/usr/bin/env node
/**
 * 验证桌面启动器能否被执行（临时脚本）。
 * 通过 spawn 调系统 shell 跑那个 .cmd，捕获 stdout，确认不是「闪退 / 无反应」。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

const target = path.join(os.homedir(), 'Desktop', 'X 自动运营面板.cmd');
const shell = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';

console.log('执行:', target);
console.log('shell:', shell);
console.log('─'.repeat(50));

const child = spawn(shell, ['/c', target], {
  windowsHide: true,
  timeout: 30000,
});

let out = '';
child.stdout.on('data', (d) => { out += d.toString('utf8'); });
child.stderr.on('data', (d) => { out += d.toString('utf8'); });

child.on('error', (e) => {
  console.log('✗ 启动失败:', e.message);
  process.exit(1);
});

child.on('close', (code) => {
  console.log(out.trim() || '(无输出)');
  console.log('─'.repeat(50));
  console.log('退出码:', code);
  if (/not found|不存在|错误/i.test(out) && code !== 0) {
    console.log('✗ 有问题');
  } else {
    console.log('✓ 能正常执行');
  }
});
