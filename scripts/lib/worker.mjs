/**
 * 常驻执行循环。
 *
 * 每轮只处理一条，处理完按随机间隔等下一轮 —— 不追求快，追求不被风控认出来。
 * 三条刹车：
 *   1. 日/小时上限（来自 config.risk）
 *   2. 连续失败熔断（发送失败是风控最常见的早期信号）
 *   3. 页面上出现验证/登录墙就立刻停
 */
import { createSession, collectTweets, scrollFeed } from './x-actions.mjs';
import { processTweet, detectLang } from './pipeline.mjs';
import { newTab, closeTab, listTargets } from '../cdp.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 对数正态分布的等待，比均匀分布更像人 */
function humanGap(minSec, maxSec) {
  const mu = Math.log((minSec + maxSec) / 2);
  const sigma = 0.55;
  let v;
  do {
    const u1 = Math.random() || 1e-9;
    const u2 = Math.random();
    v = Math.exp(mu + sigma * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2));
  } while (v < minSec * 0.6 || v > maxSec * 1.8);
  return Math.round(v * 1000);
}

export function createWorker({ config, store, onLog = () => {} }) {
  const log = (msg) => onLog(`[${new Date().toLocaleTimeString('zh-CN')}] ${msg}`);

  let running = false;
  let stopRequested = false;
  let session = null;
  let targetId = null;
  let scrollCount = 0;
  let consecutiveFailures = 0;
  /** 连续「界面类」失败次数 —— 太多说明页面卡死，该刷新了 */
  let recoverableStreak = 0;
  /** 单条推文的失败重试次数，别无限怼同一条 */
  const failedRetry = new Map();
  /**
   * 本次运行内已处理过的推文 id。
   * 必须独立于持久层：演练模式不写进 repliedIds，跳过的也不写，
   * 没有这个集合就会对着同一条推文无限重试。
   */
  const processedThisRun = new Set();

  const state = {
    running: false,
    phase: 'idle',
    processed: 0,
    replied: 0,
    skipped: 0,
    failed: 0,
    lastAction: null,
    lastError: null,
    startedAt: null,
    cooldownUntil: null,
  };

  /** 页面上是否出现了风控信号 */
  async function detectBlock() {
    try {
      const t = await session.ev('document.body.innerText');
      if (/验证|Verify|确认你是真人|unusual activity|出错了|Something went wrong|登录|Log in/i.test(t || '')) {
        // 首页也可能出现「登录」字样（侧边栏），所以再看关键特征
        const loggedOut = await session.ev(`!!document.querySelector('a[href="/login"]')`);
        if (loggedOut) return '账号掉登录了';
        if (/unusual activity|确认你是真人|Verify you|出错了|Something went wrong/i.test(t || '')) return '疑似风控验证页';
      }
      return null;
    } catch {
      return null;
    }
  }

  /** 上次运行被强杀时会留下无主的 X 标签页，启动前清一遍，免得越积越多 */
  async function cleanupStaleTabs() {
    try {
      const ts = await listTargets();
      let n = 0;
      for (const t of ts) {
        if (t.type !== 'page') continue;
        if (!/x\.com/.test(t.url)) continue;
        await closeTab(t.id).catch(() => {});
        n++;
      }
      if (n) log(`清理了 ${n} 个残留标签页`);
    } catch { /* 浏览器没起来就算了 */ }
  }

  async function ensureSession() {
    if (session && !stopRequested) return;
    log('打开专用时间线标签页…');
    const t = await newTab();
    targetId = t.id;
    session = await createSession(targetId);
    await session.send('Page.enable').catch(() => {});
    // 关键：后台标签页收不到可信的鼠标事件，点「回复」会静默失效。
    // 必须把 tab 激活；窗口本身在屏幕外，用户看不到，不会被打扰。
    await session.send('Page.bringToFront').catch(() => {});
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await session.send('Page.navigate', { url: 'https://x.com/home' }).catch(() => {});
    await sleep(6000);
    scrollCount = 0;
    log('时间线已就绪');
  }

  async function teardown() {
    if (targetId) await closeTab(targetId).catch(() => {});
    targetId = null;
    session = null;
  }

  async function tick() {
    const st = store.stats();
    const risk = config.risk || {};

    if (st.todayReplied >= (risk.dailyCap ?? 500)) {
      return { wait: 10 * 60_000, note: `已达日上限 ${risk.dailyCap}` };
    }
    // 小时上限设为 0 表示不限制 —— 真正的节奏由下面的随机间隔控制
    const hourlyCap = risk.hourlyCap ?? 0;
    if (hourlyCap > 0 && st.lastHourReplied >= hourlyCap) {
      return { wait: 60_000, note: `已达小时上限 ${hourlyCap}，等一会儿` };
    }

    await ensureSession();

    const block = await detectBlock();
    if (block) {
      state.lastError = block;
      state.phase = 'blocked';
      log(`⚠️ ${block}，停止运行`);
      stopRequested = true;
      return { wait: 0, note: block };
    }

    // 抓当前渲染出来的推文
    const tweets = await collectTweets(session);
    const replied = store.repliedIds();
    const seen = new Set([...replied, ...processedThisRun]);
    const candidates = tweets.filter((t) => !seen.has(t.id) && !t.promoted);

    if (!candidates.length) {
      // 这一屏都处理过了，往下滚；滚太多就回顶部刷新
      scrollCount++;
      if (scrollCount > 12) {
        log('滚到底了，回顶部刷新');
        await session.send('Page.navigate', { url: 'https://x.com/home' }).catch(() => {});
        await sleep(6000);
        scrollCount = 0;
        processedThisRun.clear(); // 刷新后允许重新评估屏幕上出现的旧帖（已被 replied 挡住的不会重发）
      } else {
        await scrollFeed(session, 900 + Math.random() * 700);
      }
      return { wait: 2000 };
    }

    // 只取第一条没处理过的
    state.processed++;
    const tweet = candidates[0];
    log(`看帖 ${tweet.handle}：${(tweet.text || '(无文字)').slice(0, 40).replace(/\n/g, ' ')}`);

    let result;
    try {
      result = await processTweet({ tweet, session, config, log, replied });
    } catch (e) {
      result = { status: 'failed', reason: e.message, recoverable: true };
    }

    // 失败的不立刻标记为已处理，给它一次重来的机会；超过重试上限才放弃
    const retried = failedRetry.get(tweet.id) || 0;
    if (result.status === 'failed' && retried < 2) {
      failedRetry.set(tweet.id, retried + 1);
    } else {
      processedThisRun.add(tweet.id);
    }

    store.append({
      tweetId: tweet.id,
      handle: tweet.handle,
      author: tweet.author,
      text: tweet.text,
      images: tweet.images,
      stats: tweet.stats,
      action: result.status === 'replied' ? 'replied' : result.status,
      comment: result.comment || null,
      score: result.score ?? null,
      attempts: result.attempts ?? null,
      reason: result.reason || null,
      liked: result.liked ?? false,
      recoverable: !!result.recoverable,
      lang: detectLang(tweet.text),
      dryRun: !!config.dryRun,
    });

    if (result.status === 'replied') {
      state.replied++;
      consecutiveFailures = 0;
      recoverableStreak = 0;
      state.lastAction = `回复 ${tweet.handle}：${result.comment}`;
      log(`✅ 已回复 ${tweet.handle}（评分 ${result.score}）：${result.comment}`);
    } else if (result.status === 'skipped') {
      state.skipped++;
      consecutiveFailures = 0;
      recoverableStreak = 0;
      state.lastAction = `跳过 ${tweet.handle}：${result.reason}`;
      log(`跳过 ${tweet.handle} —— ${result.reason}`);
      return { wait: 800 }; // 跳过不需要冷却
    } else {
      state.failed++;
      state.lastError = result.reason;
      state.lastAction = `失败 ${tweet.handle}：${result.reason}`;
      log(`❌ 失败 ${tweet.handle} —— ${result.reason}`);

      // 界面类问题（弹窗没关、按钮没启用、回复框打不开）不是账号出事的信号。
      // 但连续太多次说明页面真的卡死了，刷新一次比继续硬点有用。
      if (result.recoverable) {
        recoverableStreak++;
        consecutiveFailures = 0;
        if (recoverableStreak >= 6) {
          log(`连续 ${recoverableStreak} 次界面异常，刷新页面重置`);
          recoverableStreak = 0;
          await session.send('Page.reload', {}).catch(() => {});
          await sleep(6000);
          return { wait: 3000 };
        }
        return { wait: 4000 };
      }

      consecutiveFailures++;
      recoverableStreak = 0;
      if (consecutiveFailures >= 5) {
        // 真·连续失败（比如发送被拒、账号状态异常）才熔断，冷却 10 分钟够查一次了
        const cool = 10 * 60_000;
        state.cooldownUntil = new Date(Date.now() + cool).toISOString();
        log(`连续失败 ${consecutiveFailures} 次，冷却 10 分钟`);
        consecutiveFailures = 0;
        return { wait: cool };
      }
      return { wait: 5000 };
    }

    return { wait: humanGap(risk.minGapSec ?? 20, risk.maxGapSec ?? 180) };
  }

  async function run() {
    if (running) return;
    running = true;
    stopRequested = false;
    state.running = true;
    state.phase = 'running';
    state.startedAt = new Date().toISOString();
    store.writeState({ running: true, startedAt: state.startedAt });
    log('worker 启动');
    await cleanupStaleTabs();

    try {
      while (!stopRequested) {
        const { wait, note } = await tick();
        if (note) log(`· ${note}`);
        // 把等待切片，保证停止指令能及时响应
        const until = Date.now() + (wait || 0);
        while (Date.now() < until && !stopRequested) {
          await sleep(Math.min(1000, until - Date.now()));
        }
      }
    } catch (e) {
      state.lastError = e.message;
      log(`循环异常终止：${e.message}`);
    } finally {
      state.running = false;
      state.phase = 'stopped';
      running = false;
      await teardown();
      store.writeState({ running: false, stoppedAt: new Date().toISOString() });
      log('worker 已停止');
    }
  }

  return {
    start: () => { run().catch(() => {}); },
    stop: () => {
      stopRequested = true;
      state.phase = 'stopping';
      log('收到停止指令…');
    },
    state,
    get running() { return running; },
  };
}
