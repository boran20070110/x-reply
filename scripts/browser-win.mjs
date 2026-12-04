#!/usr/bin/env node
/**
 * 独立 Edge 实例的窗口管理 —— 面板「一键启动」和「隐蔽模式」都走这里。
 *
 * 用法:
 *   node scripts/browser-win.mjs show      # 窗口移到屏幕内（首次登录 X 用）
 *   node scripts/browser-win.mjs hide      # 窗口移到屏幕外（日常运行，不抢前台焦点）
 *   node scripts/browser-win.mjs bounds    # 只打印当前窗口位置
 */
import { connect, listTargets } from './cdp.mjs';

const VISIBLE = { left: 120, top: 60, width: 1400, height: 950 };
// 屏幕外：Windows 多显示器常见负坐标，单屏也会被系统钳回，所以配合 minimized 更稳
const HIDDEN = { left: -3200, top: -3200, width: 1280, height: 900 };

const mode = process.argv[2] || 'bounds';

const ts = await listTargets();
const page = ts.find((t) => t.type === 'page');
if (!page) {
  console.error('没有可用的页面 target，浏览器可能没起');
  process.exit(1);
}

const c = await connect(page.id);
try {
  const { windowId, bounds } = await c.send('Browser.getWindowForTarget', { targetId: page.id });
  if (mode === 'bounds') {
    console.log(JSON.stringify(bounds, null, 2));
  } else {
    const target = mode === 'show' ? VISIBLE : HIDDEN;
    await c.send('Browser.setWindowBounds', {
      windowId,
      bounds: { ...target, windowState: 'normal' },
    });
    // 挪完再收一次实际值，Windows 可能把窗口钳回可视区
    const after = await c.send('Browser.getWindowBounds', { windowId });
    console.log(`${mode} ->`, JSON.stringify(after.bounds));
  }
} finally {
  c.close();
}
