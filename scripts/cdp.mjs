#!/usr/bin/env node
/**
 * 极简 CDP 客户端 —— 直连独立 Edge 实例（默认 9333），零依赖。
 * 不碰用户日常浏览器，只跟 --user-data-dir 指定的那个 isolate 实例说话。
 *
 * CLI:
 *   node cdp.mjs targets
 *   node cdp.mjs new <url>                  → 打印 targetId
 *   node cdp.mjs nav <targetId> <url>
 *   node cdp.mjs eval <targetId> <js>       → 打印返回值（JSON）
 *   node cdp.mjs evalf <targetId> <file>    → 从文件读 JS 执行
 *   node cdp.mjs shot <targetId> <outfile>
 *   node cdp.mjs close <targetId>
 */

const PORT = process.env.CDP_PORT || 9333;
const BASE = `http://127.0.0.1:${PORT}`;

export async function listTargets() {
  const r = await fetch(`${BASE}/json/list`);
  return r.json();
}

export async function newTab() {
  // 新版 Chromium 要求 PUT；不带 url 参数，随后用 Page.navigate 导航，避免 query 被切碎
  const r = await fetch(`${BASE}/json/new`, { method: 'PUT' });
  if (!r.ok) throw new Error(`new tab failed: ${r.status} ${await r.text()}`);
  return r.json();
}

export async function closeTab(id) {
  const r = await fetch(`${BASE}/json/close/${id}`);
  return r.text();
}

/** 建立到某个 page target 的 CDP 会话 */
export async function connect(targetId) {
  const targets = await listTargets();
  const t = targets.find((x) => x.id === targetId);
  if (!t) throw new Error(`target ${targetId} not found`);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('ws connect failed')), { once: true });
  });

  let seq = 0;
  const pending = new Map();

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`timeout: ${method}`));
        }
      }, 30000);
    });

  return { send, close: () => ws.close(), ws };
}

/** 在页面里求值，返回 JS 值 */
export async function evaluate(targetId, expression, { awaitPromise = true } = {}) {
  const c = await connect(targetId);
  try {
    const res = await c.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true, // 让部分需要用户手势的 API 也能过
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'eval error');
    }
    return res.result?.value;
  } finally {
    c.close();
  }
}

export async function navigate(targetId, url, { wait = 1500 } = {}) {
  const c = await connect(targetId);
  try {
    await c.send('Page.enable');
    await c.send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, wait));
  } finally {
    c.close();
  }
}

/** 把某个 tag 切到最前，并把浏览器窗口提到前台（登录/人工接管时用） */
export async function bringToFront(targetId) {
  const c = await connect(targetId);
  try {
    const { windowId } = await c.send('Browser.getWindowForTarget', { targetId });
    // 先恢复 normal 再激活，否则最小化状态下 bringToFront 不生效
    await c.send('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'normal', left: 60, top: 40, width: 1440, height: 960 },
    });
    await c.send('Page.bringToFront');
    return windowId;
  } finally {
    c.close();
  }
}

const KEYMAP = {
  'ctrl+v': { modifiers: 2, key: 'v', code: 'KeyV', vk: 86 },
  'ctrl+a': { modifiers: 2, key: 'a', code: 'KeyA', vk: 65 },
  'ctrl+enter': { modifiers: 2, key: 'Enter', code: 'Enter', vk: 13 },
  enter: { modifiers: 0, key: 'Enter', code: 'Enter', vk: 13 },
  esc: { modifiers: 0, key: 'Escape', code: 'Escape', vk: 27 },
  backspace: { modifiers: 0, key: 'Backspace', code: 'Backspace', vk: 8 },
  tab: { modifiers: 0, key: 'Tab', code: 'Tab', vk: 9 },
};

/** 发真实键盘事件（isTrusted = true），Draft.js 只认这种 */
export async function pressKey(targetId, combo) {
  const k = KEYMAP[combo];
  if (!k) throw new Error(`未支持按键: ${combo}`);
  const c = await connect(targetId);
  try {
    await c.send('Input.dispatchKeyEvent', {
      type: 'keyDown', modifiers: k.modifiers, key: k.key, code: k.code,
      windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
    });
    await c.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: k.modifiers, key: k.key, code: k.code,
      windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
    });
    return true;
  } finally {
    c.close();
  }
}

/** 像真人一样敲字（Input.insertText），React 受控组件也吃这一套 */
export async function insertText(targetId, text) {
  const c = await connect(targetId);
  try {
    await c.send('Input.insertText', { text });
    return true;
  } finally {
    c.close();
  }
}

/** 真实鼠标点击某个坐标或元素中心（比 el.click() 更像人） */
export async function realClick(targetId, selector) {
  const c = await connect(targetId);
  try {
    const box = await c.send('Runtime.evaluate', {
      expression: `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`,
      returnByValue: true,
    });
    const p = box.result?.value;
    if (!p) throw new Error('元素不存在: ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await c.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    }
    return true;
  } finally {
    c.close();
  }
}

export async function screenshot(targetId, outFile) {
  const c = await connect(targetId);
  try {
    const res = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    const fs = await import('node:fs');
    fs.writeFileSync(outFile, Buffer.from(res.data, 'base64'));
    return outFile;
  } finally {
    c.close();
  }
}

/* ───────────── CLI ───────────── */
const isMain = process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`;
if (isMain) {
  const [cmd, ...args] = process.argv.slice(2);
  const die = (m) => { console.error(m); process.exit(1); };
  try {
    if (cmd === 'targets') {
      const ts = await listTargets();
      console.log(JSON.stringify(ts.filter(t => t.type === 'page').map(t => ({ id: t.id, title: t.title, url: t.url })), null, 2));
    } else if (cmd === 'new') {
      const t = await newTab();
      if (args[0]) await navigate(t.id, args[0]);
      console.log(t.id);
    } else if (cmd === 'nav') {
      await navigate(args[0], args[1]);
      console.log('ok');
    } else if (cmd === 'eval') {
      const v = await evaluate(args[0], args.slice(1).join(' '));
      console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    } else if (cmd === 'evalf') {
      const fs = await import('node:fs');
      const v = await evaluate(args[0], fs.readFileSync(args[1], 'utf8'));
      console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
    } else if (cmd === 'type') {
      await insertText(args[0], args.slice(1).join(' '));
      console.log('typed');
    } else if (cmd === 'key') {
      await pressKey(args[0], args[1]);
      console.log('key ' + args[1]);
    } else if (cmd === 'click') {
      await realClick(args[0], args[1]);
      console.log('clicked');
    } else if (cmd === 'front') {
      const wid = await bringToFront(args[0]);
      console.log(`front ok, windowId=${wid}`);
    } else if (cmd === 'shot') {
      console.log(await screenshot(args[0], args[1]));
    } else if (cmd === 'close') {
      console.log(await closeTab(args[0]));
    } else {
      die('usage: cdp.mjs <targets|new|nav|eval|evalf|shot|close> ...');
    }
  } catch (e) {
    die(`ERROR: ${e.message}`);
  }
}
