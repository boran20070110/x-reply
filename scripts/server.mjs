#!/usr/bin/env node
/**
 * 运营面板服务端 —— 一个进程同时托管面板页面和 worker 循环。
 *
 *   node scripts/server.mjs            默认 http://127.0.0.1:7788
 *   node scripts/server.mjs --port 8899
 *
 * 面板只监听 127.0.0.1，不对外暴露。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, checkConfig, PROJECT_ROOT } from './lib/config.mjs';
import { createStore } from './lib/store.mjs';
import { createWorker } from './lib/worker.mjs';
import { listTargets, connect } from './cdp.mjs';
import { httpsViaProxy, exitInfo, portListening } from './lib/net.mjs';
import { gate } from './lib/deai.mjs';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const PORT = portIdx >= 0 ? Number(args[portIdx + 1]) : 7788;

const ROOT = PROJECT_ROOT;
const WEB = path.join(ROOT, 'web');

let config = loadConfig();
const store = createStore(path.join(ROOT, 'data'));

/* ── 日志环形缓冲 ── */
const LOG_MAX = 500;
const logs = [];
function pushLog(line) {
  logs.push(line);
  if (logs.length > LOG_MAX) logs.shift();
  process.stdout.write(line + '\n');
}

/* ── worker ── */
const worker = createWorker({ config, store, onLog: pushLog });

/* ── 状态探测（带缓存，避免面板 1 秒刷一次就把接口打满） ── */
const cache = { net: { at: 0, data: null }, browser: { at: 0, data: null } };

async function probeNet(force = false) {
  if (!force && Date.now() - cache.net.at < 15000 && cache.net.data) return cache.net.data;
  const p = config.proxy.port;
  const up = await portListening(p);
  let x = null, exit = null;
  if (up) {
    const [xr, er] = await Promise.all([
      httpsViaProxy(p, 'x.com', '/').catch(() => null),
      exitInfo(p).catch(() => null),
    ]);
    x = xr ? { ok: xr.ok, code: xr.code, ms: xr.ms } : null;
    exit = er;
  }
  const data = { port: p, listening: up, x, exit, ok: !!(x && x.ok) };
  cache.net = { at: Date.now(), data };
  return data;
}

async function probeBrowser(force = false) {
  if (!force && Date.now() - cache.browser.at < 5000 && cache.browser.data) return cache.browser.data;
  let data = { running: false, loggedIn: null, tabs: 0 };
  try {
    const ts = await listTargets();
    const pages = ts.filter((t) => t.type === 'page');
    data.running = true;
    data.tabs = pages.length;
    const xTab = pages.find((t) => /(^|\.)x\.com/.test(new URL(t.url).hostname || ''));
    data.xTab = xTab ? { id: xTab.id, url: xTab.url, title: xTab.title } : null;

    // 登录态看 cookie 里的 auth_token，比看标题靠谱 —— 未登录时 X 也会把标题设成 "X"
    if (xTab) {
      try {
        const c = await connect(xTab.id);
        const r = await c.send('Network.getCookies', { urls: ['https://x.com', 'https://x.com/home'] });
        c.close();
        const auth = (r.cookies || []).find((k) => k.name === 'auth_token' && k.value);
        data.loggedIn = !!auth;
        data.accountId = auth?.value ? String(auth.value).slice(0, 6) + '…' : null;
      } catch {
        data.loggedIn = null;
      }
    }
  } catch {
    data.running = false;
  }
  cache.browser = { at: Date.now(), data };
  return data;
}

/* ── HTTP ── */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); }
    });
  });
}

/**
 * 确保浏览器在线，没在线就自己拉起来（屏幕外运行，不抢用户前台）。
 * 返回 {ok, msg}
 */
let launching = null; // 防止并发点击重复拉起
async function ensureBrowser() {
  if ((await probeBrowser(true)).running) return { ok: true };

  if (!launching) {
    launching = (async () => {
      pushLog('浏览器未运行，正在自动启动（屏幕外，不占你的前台）…');
      const child = spawn(process.execPath, [path.join(ROOT, 'scripts/browser-launch.mjs')], {
        cwd: ROOT, stdio: 'ignore', windowsHide: false,
      });
      child.unref();
      for (let i = 0; i < 32; i++) {
        await new Promise((r) => setTimeout(r, 800));
        if ((await probeBrowser(true)).running) {
          pushLog('浏览器已就绪');
          return { ok: true };
        }
      }
      pushLog('浏览器启动超时');
      return { ok: false, msg: '浏览器启动超时，检查 Edge 是否被安全软件拦截' };
    })().finally(() => { launching = null; });
  }
  return launching;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    /* ---- API ---- */
    if (p === '/api/status') {
      const [net, browser] = await Promise.all([probeNet(), probeBrowser()]);
      const missing = checkConfig(config);
      // 前端版本号 = index.html 的修改时间。改了面板就让它自动刷新，免得用户一直看旧界面
      let webVersion = 0;
      try { webVersion = fs.statSync(path.join(WEB, 'index.html')).mtimeMs; } catch { /* 文件没了就算了 */ }
      return sendJson(res, 200, {
        now: new Date().toISOString(),
        webVersion,
        worker: worker.state,
        net,
        browser,
        account: config.account || {},
        models: {
          deepseek: { model: config.deepseek.model, ready: !!(config.deepseek.baseURL && config.deepseek.apiKey) },
          glm: { model: config.glm.model, ready: !!config.glm.apiKey },
        },
        configMissing: missing,
        deai: { threshold: config.deai.threshold, maxAttempts: config.deai.maxAttempts },
        risk: config.risk,
        dryRun: !!config.dryRun,
        stats: store.stats(),
      });
    }

    if (p === '/api/browser/start' && req.method === 'POST') {
      const r = await ensureBrowser();
      return sendJson(res, r.ok ? 200 : 500, r);
    }

    if (p === '/api/worker/start' && req.method === 'POST') {
      if (worker.running) return sendJson(res, 200, { ok: false, msg: '已在运行' });
      const missing = checkConfig(config);
      if (missing.length) return sendJson(res, 400, { ok: false, msg: '配置不全：' + missing.join(', ') });

      // 一键启动：浏览器没开就自己开，不用用户单独点
      const b = await ensureBrowser();
      if (!b.ok) return sendJson(res, 500, { ok: false, msg: b.msg });

      worker.start();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/worker/stop' && req.method === 'POST') {
      worker.stop();
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/records') {
      const n = Number(url.searchParams.get('n') || 50);
      return sendJson(res, 200, { records: store.recent(n) });
    }

    if (p === '/api/logs') {
      const since = Number(url.searchParams.get('since') || 0);
      return sendJson(res, 200, { logs: since > 0 ? logs.slice(since) : logs, total: logs.length });
    }

    if (p === '/api/netcheck' && req.method === 'POST') {
      const d = await probeNet(true);
      return sendJson(res, 200, d);
    }

    if (p === '/api/config' && req.method === 'GET') {
      // 回给前端时把 key 打码
      const safe = JSON.parse(JSON.stringify(config));
      for (const k of ['deepseek', 'glm']) {
        if (safe[k]?.apiKey) safe[k].apiKey = safe[k].apiKey.slice(0, 6) + '***' + safe[k].apiKey.slice(-4);
      }
      delete safe.browser?.profileAbs;
      return sendJson(res, 200, safe);
    }

    if (p === '/api/config' && req.method === 'POST') {
      const patch = await readBody(req);
      // 只允许改这些运行参数，不动 key 和路径
      const allowed = ['deai', 'risk', 'account', 'dryRun'];
      for (const [k, v] of Object.entries(patch)) {
        if (!allowed.includes(k)) continue;
        config[k] = (v && typeof v === 'object' && !Array.isArray(v)) ? { ...config[k], ...v } : v;
      }
      // 落盘：合并回 config.json（保留原有 key）
      const fileCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
      for (const k of allowed) if (config[k] !== undefined && fileCfg[k] !== undefined) fileCfg[k] = config[k];
      else if (config[k] !== undefined) fileCfg[k] = config[k];
      fs.writeFileSync(path.join(ROOT, 'config.json'), JSON.stringify(fileCfg, null, 2), 'utf8');
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/deai/test' && req.method === 'POST') {
      const { text } = await readBody(req);
      const r = await gate(String(text || ''), config.deai);
      return sendJson(res, 200, r);
    }

    /* ---- 静态 ---- */
    let filePath = p === '/' ? path.join(WEB, 'index.html') : path.join(WEB, p.replace(/^\/+/, ''));
    if (!filePath.startsWith(WEB)) return sendJson(res, 403, { error: 'forbidden' });
    if (!fs.existsSync(filePath)) {
      // 允许只写 /index.html 的单页
      filePath = path.join(WEB, 'index.html');
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'no web/index.html' });
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(filePath));
  } catch (e) {
    sendJson(res, 500, { error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const msg = `\n  面板已启动  →  http://127.0.0.1:${PORT}\n`;
  process.stdout.write(msg);
  pushLog(`面板启动 端口 ${PORT}`);

  // 新用户第一次跑最常见的情况：连配置文件都没建
  const cfgFile = path.join(ROOT, 'config.json');
  if (!fs.existsSync(cfgFile)) {
    pushLog('⚠️ 未找到 config.json');
    pushLog('   先执行：cp config.example.json config.json  然后填入 API Key');
    return;
  }
  const missing = checkConfig(config);
  if (missing.length) pushLog(`⚠️ 配置缺项：${missing.join(', ')}`);
});
