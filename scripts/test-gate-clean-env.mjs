#!/usr/bin/env node
/**
 * 在「系统默认 PATH」（没有 .workbuddy 注入）下验证门禁能否工作。
 * 这是复现用户双击 start.bat 启动时的真实环境。
 */
import { spawn } from 'node:child_process';

const cleanPath = 'C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\Wbem';
const code = `
import('./scripts/lib/deai.mjs').then(async (m) => {
  const r = await m.gate('这个真不错我也想试试', { threshold: 30 }, 'zh');
  console.log('RESULT_JSON=' + JSON.stringify({ pass: r.pass, score: r.score, problems: r.problems }));
}).catch(e => console.log('RESULT_JSON=' + JSON.stringify({ error: e.message })));
`;

const child = spawn(process.execPath, ['-e', code], {
  cwd: process.cwd(),
  env: { ...process.env, PATH: cleanPath, Path: cleanPath },
  windowsHide: true,
});

let out = '';
child.stdout.on('data', (d) => { out += d.toString('utf8'); });
child.stderr.on('data', (d) => { out += d.toString('utf8'); });

child.on('close', () => {
  const line = out.split('\n').find((l) => l.startsWith('RESULT_JSON='));
  const pyLine = out.split('\n').find((l) => l.includes('使用 python'));
  if (pyLine) console.log(pyLine.trim());
  if (!line) {
    console.log('没有拿到结果，原始输出：');
    console.log(out.slice(0, 500));
    process.exit(1);
  }
  const r = JSON.parse(line.slice('RESULT_JSON='.length));
  if (r.error) {
    console.log('✗ 失败:', r.error);
    process.exit(1);
  }
  console.log(`✓ 门禁可用：${r.pass ? '通过' : '不过'}，得分 ${r.score}`);
});
