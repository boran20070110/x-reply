/**
 * 往 Draft.js 编辑器里输入文本 —— 这一层是整个项目最容易踩坑的地方，单独立个实验脚本。
 *
 * 实测结论：
 *   Input.insertText        → DOM 有字，但 Draft.js 的 EditorState 不同步，发送按钮始终 disabled
 *   execCommand('insertText') → 同上
 *   系统剪贴板 + Ctrl+V      → 有效（Draft.js 有专门的 onPaste）
 *   IME 组合输入             → 待验证
 *
 * 系统剪贴板这条路在 Node 里走不通：clip.exe 只吃 GBK（中文必乱码），
 * PowerShell 被安全策略拦。所以这里验证 IME 方案。
 *
 *   node scripts/experiment-ime.mjs
 */
import { connect } from './cdp.mjs';

const TID = process.argv[2];
if (!TID) { console.error('用法: node scripts/experiment-ime.mjs <targetId>'); process.exit(1); }

const TEXT = '米撒成这样，扫把都比你有主意';

const c = await connect(TID);
const { send } = c;
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result?.value;
};

try {
  // 1. 打开回复框
  await ev(`(()=>{const b=document.querySelector('article [data-testid="reply"]');if(!b)return 'no';b.click();return 'ok'})()`);
  await new Promise((r) => setTimeout(r, 2500));

  // 2. 聚焦
  const focused = await ev(`(()=>{const e=document.querySelector('[data-testid="tweetTextarea_0"]');if(!e)return false;e.focus();return document.activeElement===e})()`);
  console.log('聚焦编辑器:', focused);

  // 3. IME 组合输入
  await send('Input.imeSetComposition', {
    text: TEXT, selectionStart: TEXT.length, selectionEnd: TEXT.length,
    replacementStart: 0, replacementEnd: 0,
  });
  console.log('已发 imeSetComposition');

  await new Promise((r) => setTimeout(r, 500));
  console.log('组合中内容:', JSON.stringify(await ev(`document.querySelector('[data-testid="tweetTextarea_0"]')?.innerText`)));

  // 4. 提交组合（IME 选词上屏）
  await send('Input.insertText', { text: TEXT });
  await new Promise((r) => setTimeout(r, 1200));

  const state = await ev(`(()=>{
    const e=document.querySelector('[data-testid="tweetTextarea_0"]');
    const b=document.querySelector('[role="dialog"] [data-testid="tweetButton"]');
    return {content:e?e.innerText:null, replyDisabled:b?b.disabled:null};
  })()`);
  console.log('提交后:', JSON.stringify(state));

  if (state.replyDisabled === false) {
    console.log('✅ IME 方案可用，回复按钮已启用');
  } else {
    console.log('❌ IME 方案无效，按钮仍禁用');
  }
} finally {
  c.close();
}
