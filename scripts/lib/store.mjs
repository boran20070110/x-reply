/**
 * 记录存储 —— JSONL 追加写，够用且能直接 cat 出来看。
 * 同时负责限流计数（今日/本小时已发多少），这是防封号的第一道闸。
 */
import fs from 'node:fs';
import path from 'node:path';

export function createStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'records.jsonl');
  const stateFile = path.join(dataDir, 'state.json');

  function append(record) {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n';
    fs.appendFileSync(file, line, 'utf8');
    return record;
  }

  function loadAll() {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  }

  function todayRecords() {
    const today = new Date().toISOString().slice(0, 10);
    return loadAll().filter((r) => (r.ts || '').slice(0, 10) === today);
  }

  /** 已成功回复过的推文 id */
  function repliedIds() {
    const s = new Set();
    for (const r of loadAll()) {
      if (r.action === 'replied' && r.tweetId && !r.dryRun) s.add(r.tweetId);
    }
    return s;
  }

  function stats() {
    const today = todayRecords();
    const replied = today.filter((r) => r.action === 'replied' && !r.dryRun);
    const dryRun = today.filter((r) => r.action === 'replied' && r.dryRun);
    const failed = today.filter((r) => r.action === 'failed');
    const skipped = today.filter((r) => r.action === 'skipped');
    const hourAgo = Date.now() - 3600_000;
    const lastHour = replied.filter((r) => new Date(r.ts).getTime() > hourAgo);
    return {
      todayReplied: replied.length,
      todayDryRun: dryRun.length,
      todayFailed: failed.length,
      todaySkipped: skipped.length,
      lastHourReplied: lastHour.length,
      totalRecords: loadAll().length,
    };
  }

  /** 最近 N 条，倒序 */
  function recent(n = 50) {
    return loadAll().slice(-n).reverse();
  }

  /** 运行时状态（启停标记、上次错误等），面板会读 */
  function readState() {
    if (!fs.existsSync(stateFile)) return {};
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; }
  }

  function writeState(patch) {
    const cur = readState();
    const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
    fs.writeFileSync(stateFile, JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  return { append, loadAll, repliedIds, stats, recent, readState, writeState, file };
}
