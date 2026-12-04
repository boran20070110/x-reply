/**
 * X（Twitter）页面操作层 —— 抓帖、点赞、回复。
 *
 * 选择器和输入方式都是在这台机器上实测出来的，别照抄网上的旧教程：
 *   - 回复按钮：article 内 [data-testid="reply"]
 *   - 编辑器：  [data-testid="tweetTextarea_0"]（Draft.js）
 *   - 发送按钮：[role="dialog"] [data-testid="tweetButton"]（文本「回复」）
 *     注意：顶部的发帖框按钮也叫 tweetButtonInline，永远是 disabled，别拿它判断
 *   - 输入文本：必须用 IME 组合（imeSetComposition + insertText）。
 *     insertText 单独用、execCommand 都会出现「DOM 有字但按钮仍禁用」——Draft.js 状态没同步。
 */
import { connect } from '../cdp.mjs';

/** 建一个可复用的页面会话（一条 WebSocket 干多件事，比每次重连稳） */
export async function createSession(targetId) {
  const c = await connect(targetId);

  const ev = async (expression) => {
    const r = await c.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval error');
    }
    return r.result?.value;
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 轮询直到表达式为真 */
  const waitFor = async (expression, { timeout = 10000, interval = 300, label = '' } = {}) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try {
        if (await ev(expression)) return true;
      } catch { /* 页面跳转中，继续等 */ }
      await sleep(interval);
    }
    throw new Error(`等待超时${label ? '：' + label : ''}`);
  };

  /** 真实鼠标点击（比 el.click() 更容易触发 X 的手势校验） */
  const clickAt = async (selector, { index = 0 } = {}) => {
    const box = await ev(`(()=>{
      const els=[...document.querySelectorAll(${JSON.stringify(selector)})];
      const el=els[${index}];
      if(!el)return null;
      el.scrollIntoView({block:'center'});
      const r=el.getBoundingClientRect();
      if(r.width===0||r.height===0)return {hidden:true};
      return {x:r.x+r.width/2, y:r.y+r.height/2};
    })()`);
    if (!box) throw new Error(`元素不存在: ${selector}[${index}]`);
    if (box.hidden) throw new Error(`元素不可见: ${selector}[${index}]`);
    await sleep(120);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await c.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
    }
    return true;
  };

  /** IME 组合输入 —— 唯一能让 Draft.js 正确同步状态的方式 */
  const typeIntoDraft = async (text) => {
    await ev(`(()=>{const e=document.querySelector('[data-testid="tweetTextarea_0"]');if(!e)return null;e.focus();return true})()`);
    await sleep(250);
    await c.send('Input.imeSetComposition', {
      text, selectionStart: text.length, selectionEnd: text.length,
      replacementStart: 0, replacementEnd: 0,
    });
    await sleep(450);
    await c.send('Input.insertText', { text });
    await sleep(700);
  };

  const pressKey = async (combo) => {
    const map = {
      'ctrl+a': { modifiers: 2, key: 'a', code: 'KeyA', vk: 65 },
      esc: { modifiers: 0, key: 'Escape', code: 'Escape', vk: 27 },
      backspace: { modifiers: 0, key: 'Backspace', code: 'Backspace', vk: 8 },
    };
    const k = map[combo];
    if (!k) throw new Error('未支持按键 ' + combo);
    for (const type of ['keyDown', 'keyUp']) {
      await c.send('Input.dispatchKeyEvent', {
        type, modifiers: k.modifiers, key: k.key, code: k.code,
        windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
      });
    }
  };

  return { send: c.send, ev, sleep, waitFor, clickAt, typeIntoDraft, pressKey, close: () => c.close() };
}

/** 抓取当前时间线上已渲染的推文（不滚动，滚动交给调用方） */
export async function collectTweets(s) {
  return s.ev(`(()=>{
    const out=[];
    const seen=new Set();
    document.querySelectorAll('article').forEach(a=>{
      // 引用推文会嵌套 article，取最外层那条
      if(a.parentElement && a.parentElement.closest('article')) return;
      const links=[...a.querySelectorAll('a[href*="/status/"]')];
      if(!links.length) return;
      // 不用正则拆分：表达式要经模板字符串传到页面，\\/ 会被吞掉，split 更稳
      const seg=(links[0].getAttribute('href')||'').split('?')[0].split('/').filter(Boolean);
      if(seg.length<3) return;
      const id=seg[2];
      if(seen.has(id)) return;
      seen.add(id);

      const userName=a.querySelector('[data-testid="User-Name"]');
      let author='', handle='';
      if(userName){
        const txt=userName.innerText.split('\\n').map(x=>x.trim()).filter(Boolean);
        author=txt[0]||'';
        handle=txt.find(x=>x.startsWith('@'))||('');
      }
      if(!handle) handle='@'+seg[0];

      const textEl=a.querySelector('[data-testid="tweetText"]');
      const imgs=[...a.querySelectorAll('img')]
        .filter(i=>i.src&&i.src.includes('pbs.twimg.com/media'))
        .map(i=>i.src);
      const time=a.querySelector('time');
      const group=a.querySelector('[role="group"]');
      const blob=a.innerText||'';

      out.push({
        id,
        author,
        handle,
        text:textEl?textEl.innerText:'',
        images:[...new Set(imgs)],
        hasVideo:!!a.querySelector('video'),
        createdAt:time?time.getAttribute('datetime'):null,
        stats:group?group.getAttribute('aria-label'):'',
        liked:!!a.querySelector('[data-testid="unlike"]'),
        // 广告/推荐卡片：X 会在卡片里塞「推广」或 Promoted
        promoted:/\\bPromoted\\b|推广/.test(blob),
        isReply:/回复\\s*@|Replying to/.test(blob) && !!a.querySelector('div[dir="ltr"] span'),
      });
    });
    return out;
  })()`);
}

/** 在页面上按 id 找到那条推文的 article 索引 */
async function locateTweet(s, tweetId) {
  const idx = await s.ev(`(()=>{
    const arts=[...document.querySelectorAll('article')];
    for(let i=0;i<arts.length;i++){
      if(arts[i].querySelector('a[href*="/status/${tweetId}"]')) return i;
    }
    return -1;
  })()`);
  return idx;
}

/** 滚一下，让更多推文进 DOM */
export async function scrollFeed(s, px = 1200) {
  await s.ev(`(()=>{window.scrollBy(0,${px});return 1})()`);
  await s.sleep(1200);
}

/** 点赞。已赞则跳过。返回 {ok, already, verified} */
export async function likeTweet(s, tweetId) {
  const idx = await locateTweet(s, tweetId);
  if (idx < 0) throw new Error(`找不到推文 ${tweetId}`);

  const state = await s.ev(`(()=>{
    const a=[...document.querySelectorAll('article')][${idx}];
    return {liked:!!a.querySelector('[data-testid="unlike"]'), canLike:!!a.querySelector('[data-testid="like"]')};
  })()`);

  if (state.liked) return { ok: true, already: true, verified: true };
  if (!state.canLike) throw new Error('找不到点赞按钮');

  const box = await s.ev(`(()=>{
    const a=[...document.querySelectorAll('article')][${idx}];
    const b=a.querySelector('[data-testid="like"]');
    if(!b)return null;
    b.scrollIntoView({block:'center'});
    const r=b.getBoundingClientRect();
    return {x:r.x+r.width/2,y:r.y+r.height/2};
  })()`);
  if (!box) throw new Error('点赞按钮不可见');

  await s.sleep(200 + Math.random() * 400);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await s.send('Input.dispatchMouseEvent', { type, x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }

  // 点赞是本地即时反馈，但要给 React 一点时间
  let verified = false;
  try {
    await s.waitFor(
      `(()=>{const a=[...document.querySelectorAll('article')][${idx}];return !!(a&&a.querySelector('[data-testid="unlike"]'))})()`,
      { timeout: 5000, label: '点赞状态未变' }
    );
    verified = true;
  } catch { verified = false; }

  return { ok: true, already: false, verified };
}

/**
 * 打开回复框 —— 这一步最容易翻车，所以单独抽出来狠狠重试。
 *
 * 实测的失败模式：
 *   - 坐标点击点空了（元素刚滚动完，getBoundingClientRect 拿到的是旧位置）
 *   - 后台标签页吞掉鼠标事件
 *   - 点太快，X 的手势识别没跟上
 *   - 点到了推文本身，跳去了详情页
 *
 * 所以先补 mouseMoved 让浏览器认为鼠标真移过去了，坐标点击失败就退化成 DOM click，
 * 两轮都不行就把页面滚一下再来。全部失败才报错。
 */
async function openReplyComposer(s, tweetId) {
  const IS_OPEN = `!!document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]')`;

  const waitOpen = async (ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await s.ev(IS_OPEN)) return true; } catch { /* 页面跳转中 */ }
      await s.sleep(220);
    }
    return false;
  };

  const boxOf = async () => {
    const idx = await locateTweet(s, tweetId);
    if (idx < 0) return null;
    return s.ev(`(()=>{
      const a=[...document.querySelectorAll('article')][${idx}];
      const b=a.querySelector('[data-testid="reply"]');
      if(!b)return null;
      b.scrollIntoView({block:'center'});
      const r=b.getBoundingClientRect();
      if(r.width<2||r.height<2)return null;
      return {x:r.x+r.width/2, y:r.y+r.height/2, idx:${idx}};
    })()`);
  };

  for (let round = 1; round <= 3; round++) {
    const p = await boxOf();
    if (!p) {
      // 可能被滚出视口或页面变了，滚一下再看
      await s.ev('window.scrollBy(0,-200)').catch(() => {});
      await s.sleep(700);
      continue;
    }

    // 滚动会改变坐标，等布局稳定后重新取一次
    await s.sleep(260);
    const p2 = (await boxOf()) || p;

    // 1) 真实鼠标：先移过去，再按下抬起 —— X 对手势顺序敏感
    await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p2.x, y: p2.y }).catch(() => {});
    await s.sleep(90);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await s.send('Input.dispatchMouseEvent', {
        type, x: p2.x, y: p2.y, button: 'left', clickCount: 1,
      }).catch(() => {});
    }
    if (await waitOpen(4500)) return true;

    // 2) 退化成 DOM 点击（不依赖焦点和坐标）
    await s.ev(`(()=>{
      const a=[...document.querySelectorAll('article')][${p2.idx}];
      const b=a&&a.querySelector('[data-testid="reply"]');
      if(b){b.click();return 1}
      return 0
    })()`).catch(() => {});
    if (await waitOpen(4500)) return true;

    // 3) 下一轮前给它一点时间，顺便滚一下重置状态
    await s.ev('window.scrollBy(0, 60)').catch(() => {});
    await s.sleep(900);
  }
  return false;
}

/**
 * 清掉残留的回复弹窗。
 * 这是熔断事故的元凶：上一次发送后弹窗没关，下一次点「回复」就点在这个弹窗上，
 * 于是连续三条都报同一个错，最后触发熔断停摆半小时。
 */
export async function clearStaleDialogs(s) {
  try {
    const n = await s.ev(`document.querySelectorAll('[role="dialog"]').length`);
    if (!n) return 0;
    // 先试 Esc，不行就点遮罩，再不行刷新页面
    await s.pressKey('esc').catch(() => {});
    await s.sleep(600);
    let left = await s.ev(`document.querySelectorAll('[role="dialog"]').length`);
    if (left) {
      await s.ev(`(()=>{const m=document.querySelector('[data-testid="mask"]');if(m){m.click();return 1}return 0})()`).catch(() => {});
      await s.sleep(600);
      left = await s.ev(`document.querySelectorAll('[role="dialog"]').length`);
    }
    if (left) {
      await s.send('Page.reload', {}).catch(() => {});
      await s.sleep(3500);
      left = await s.ev(`document.querySelectorAll('[role="dialog"]').length`).catch(() => 0);
    }
    return left;
  } catch {
    return -1;
  }
}

/**
 * 回复一条推文。
 * @returns {{ok:boolean, submitted:boolean, reason?:string, recoverable?:boolean}}
 */
export async function replyToTweet(s, tweetId, text, { timeout = 15000 } = {}) {
  // 开干之前先把上一次遗留的弹窗清掉
  const stale = await clearStaleDialogs(s);
  if (stale > 0) {
    await s.sleep(800);
  }

  const opened = await openReplyComposer(s, tweetId);
  if (!opened) {
    return { ok: false, submitted: false, reason: '回复框未能打开（已重试 3 轮）', recoverable: true };
  }
  await s.sleep(600);

  // 输入（IME 组合，Draft.js 才认）
  await s.typeIntoDraft(text);

  // 确认按钮已启用，且内容和预期一致
  const ready = await s.ev(`(()=>{
    const e=document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
    const b=document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
    return {content:e?e.innerText:null, disabled:b?b.disabled:null};
  })()`);

  if (!ready || ready.disabled !== false) {
    // 有时是输入没进状态，重输一次
    await s.ev(`(()=>{const e=document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');if(e)e.focus();return 1})()`).catch(() => {});
    await s.typeIntoDraft(text);
    const again = await s.ev(`(()=>{
      const e=document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
      const b=document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
      return {content:e?e.innerText:null, disabled:b?b.disabled:null};
    })()`);
    if (!again || again.disabled !== false) {
      await s.pressKey('esc').catch(() => {});
      return { ok: false, submitted: false, reason: `发送按钮未启用（内容=${JSON.stringify(again?.content)}）`, recoverable: true };
    }
  }

  // 点发送
  const btn = await s.ev(`(()=>{
    const b=document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
    if(!b)return null;
    const r=b.getBoundingClientRect();
    return {x:r.x+r.width/2,y:r.y+r.height/2};
  })()`);
  if (!btn) return { ok: false, submitted: false, reason: '发送按钮不可见', recoverable: true };

  await s.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btn.x, y: btn.y }).catch(() => {});
  await s.sleep(300 + Math.random() * 500);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await s.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 }).catch(() => {});
  }

  // 判定是否真的发出去了。
  // 关键：弹窗没关 ≠ 没发出去。X 偶尔发出去了但 UI 卡住，此时编辑器已经清空。
  let submitted = false;
  const t0 = Date.now();
  while (Date.now() - t0 < 7000) {
    const st = await s.ev(`(()=>{
      const ed=document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');
      return {dialogs:document.querySelectorAll('[role="dialog"]').length, editor:(ed?ed.innerText:'').trim()};
    })()`).catch(() => null);
    if (!st) { await s.sleep(500); continue; }
    if (st.dialogs === 0) { submitted = true; break; }
    if (st.editor === '') { submitted = true; break; } // 编辑器清空 = 已提交
    await s.sleep(500);
  }

  if (!submitted) {
    // 没能确认，先把弹窗清干净，别拖累下一条
    await clearStaleDialogs(s).catch(() => {});
  }

  return {
    ok: submitted,
    submitted,
    reason: submitted ? undefined : '点击发送后未能确认发布成功',
    recoverable: true, // 界面类问题，不计入熔断
  };
}

/** 兜底：关闭可能残留的回复框并清掉内容 */
export async function closeComposer(s) {
  try {
    await s.ev(`(()=>{const e=document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]');if(e)e.focus();return 1})()`);
    await s.pressKey('ctrl+a');
    await s.pressKey('backspace');
    await s.sleep(300);
    await s.pressKey('esc');
    await s.sleep(500);
  } catch { /* 没有弹窗就算了 */ }
}
