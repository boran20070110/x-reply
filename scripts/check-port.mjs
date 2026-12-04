#!/usr/bin/env node
/**
 * 端口占用检测。退出码 0 = 有人监听，1 = 空闲。
 *
 * 为什么不用 netstat + findstr：那段管道命令在 cmd 里很脆，
 * 尤其 PATH 被精简时容易冒出 ". was unexpected at this time" 这种莫名其妙的语法错误。
 */
import net from 'node:net';

const port = Number(process.argv[2] || 7788);
const host = process.argv[3] || '127.0.0.1';

const sock = net.connect({ port, host });
let done = false;
const finish = (code) => {
  if (done) return;
  done = true;
  try { sock.destroy(); } catch {}
  process.exit(code);
};

sock.setTimeout(1200, () => finish(1));
sock.on('connect', () => finish(0));
sock.on('error', () => finish(1));
