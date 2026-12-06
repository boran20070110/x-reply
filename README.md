# x-reply

> 一个跑在真实浏览器里的 X（Twitter）自动评论 / 点赞机器人，带运营面板。

不调官方 API（太贵、限制多），而是用 Chrome DevTools Protocol 驱动一个独立的 Edge 实例，像真人一样点击、输入、发送。搭配免费或极便宜的视觉 + 文本模型，实现「看图 → 生成评论 → 通过去 AI 味检测 → 发布」的完整链路。

> [!WARNING]
> **这个项目会自动化操作你的 X 账号，明确违反 X 的服务条款。** 轻则限流、影子封禁，重则账号被封。请只用小号试验，风险自负。详见文末[免责声明](#免责声明)。

---

## 想用 AI 帮你部署？

把这个仓库交给你的 AI 助手（WorkBuddy / Claude Code / Cursor / 任何能读写文件跑命令的 Agent），**同时把下面这句话发给它**：

```text
帮我部署这个项目。
1. 先读仓库里的 AGENTS.md
2. 第一步运行 node scripts/doctor.mjs，把输出原样贴给我
3. 按它的提示继续，需要我提供什么就问
```

**为什么要让它先跑 `doctor.mjs`**：这个项目启动后终端不会持续输出（面板是网页），AI 容易误判为「卡住」或「不能用」。体检脚本会给出明确结论：

```
✓ Node.js       v22.x
✓ config.json   已找到
! 配置完整性     缺：deepseek.apiKey, glm.apiKey
✓ 端口 7788     空闲
✓ AI 味检测     内置引擎正常

结论：NEEDS_CONFIG —— 环境没问题，但还缺配置
```

三种结论：`READY` 可以跑、`NEEDS_CONFIG` 缺配置、`BLOCKED` 环境有问题。

> [!IMPORTANT]
> **启动后没有输出是正常的。** `node scripts/server.mjs` 跑起来之后，界面在 `http://127.0.0.1:7788`，不在终端里。看到 `面板已启动 → http://127.0.0.1:7788` 这一行就成功了，去浏览器打开它。

如果你的 AI 不会自动读 `AGENTS.md`（WorkBuddy 这类任务型工具可能不会），**手动把这个文件的内容复制粘贴给它**。

人肉部署的步骤在下面的[快速开始](#快速开始)。

---

## 它解决什么问题

想在自己的推文下维持互动，纯手工太累；用官方 API 又要付高价、且很多操作根本不开放。

这个项目的思路是：**既然人手能做到，就让浏览器替你做**。它跑在你自己的机器上，用你自己的登录态，操作特征和真人无异——鼠标要移动、输入走输入法、发送后有随机停顿。

同时它不是一个「无限刷」的莽夫脚本，内建了几层克制机制：

- **去 AI 味门禁**：每条评论都要过一个启发式检测，分数不过就带着问题回炉重写，最多三轮
- **熔断**：连续失败会停下来，而不是硬怼
- **随机节奏**：间隔按对数正态分布抖动，不是固定的 60 秒一次
- **中英自适应**：中文帖回中文，英文帖回英文，各自有不同的长度和判定标准

---

## 功能一览

| 能力 | 说明 |
|---|---|
| 真实浏览器操作 | CDP 驱动独立 Edge，不污染你日常用的浏览器 |
| 屏幕外运行 | 窗口放在 `(-3200, -3200)`，不抢你的前台，但仍然能正常点击输入 |
| 看图理解 | GLM 视觉模型读图，文字足够长时自动跳过以省时间 |
| 评论生成 | DeepSeek 生成口语化评论，中英双语，长度按语言分别限制 |
| 去 AI 味门禁 | 中文走朱雀启发式脚本，英文走词表 + 句长规则 |
| 运营面板 | `127.0.0.1:7788`，状态灯 / 实时日志 / 处理记录 / 参数热调 |
| 断点续跑 | 记录写 JSONL，重启后不会重复回复同一批推文 |
| 零依赖 | 只用 Node 内置模块，没有 `node_modules` |

---

## 快速开始

### 前置要求

- **Node.js 22+**
- **Windows**（CDP 窗口定位、批处理启动器目前只做了 Windows；核心逻辑跨平台，但没验证过 macOS / Linux）
- **Edge 浏览器**
- 一个**能访问 X 的网络环境**（如果所在地区需要代理，准备好本地代理端口）
- 文本模型 API（本项目用火山引擎的 DeepSeek 端点，任何 OpenAI 兼容接口都行）
- 视觉模型 API（可选，用智谱 GLM，有免费档）

### 三步跑起来

```bash
git clone <your-repo-url>
cd x-reply
cp config.example.json config.json
```

然后编辑 `config.json`，至少填这三项：

```json
{
  "deepseek": { "baseURL": "...", "apiKey": "你的key" },
  "glm":      { "apiKey": "你的key" },
  "account":  { "handle": "你的X用户名（不带@）" }
}
```

> `dryRun` 默认是 `true`，会完整跑一遍流程但不真正发送。建议先这样观察几十条记录，确认评论质量后再改成 `false`。

启动：

```bash
# Windows 直接双击
start.bat

# 或者手动
node scripts/server.mjs
```

面板会自动打开 `http://127.0.0.1:7788`。

### 首次登录 X

浏览器是用独立 profile 启动的，第一次是未登录状态：

```bash
# 用可见模式启动，方便你扫码/输密码
node scripts/browser-launch.mjs --visible

# 登录完成后关掉，之后都用屏幕外模式
node scripts/browser-launch.mjs
```

登录态会保存在 `data/browser-profile`，之后无需重复登录。

---

## 面板

![](docs/panel.png)

- **六个状态灯**：代理出口、浏览器、X 登录态（读 cookie，不是猜标题）、两个模型、今日进度
- **实时日志**：绿色成功、红色失败、灰色跳过原因
- **处理记录**：原文 → 生成的评论 → 门禁分数，带 `EN` 标记区分英文帖
- **参数热调**：改完立即生效，不用重启

面板只监听 `127.0.0.1`，不对外暴露。

---

## 配置说明

| 字段 | 说明 |
|---|---|
| `deepseek.baseURL` | OpenAI 兼容端点。默认给的是 DeepSeek 官方（`https://api.deepseek.com/v1`）+ `deepseek-chat`。**如果你用火山引擎、硅基流动、月之暗面等，这里和 `model` 都要换成你账号对应的值**，模型名必须是你的账号真实存在的 |
| `deepseek.model` | 注意：火山的「推理接入点」是一串 `ep-xxxx` 或自定义别名，不是 `deepseek-chat`，填错会报 model not found |
| `deepseek.model` | 模型名。如果用的是推理模型，注意 `max_tokens` 要给够 |
| `glm.model` + `fallbackModels` | 视觉模型降级链。免费档常 429，会依次换下一个 |
| `proxy.port` | 本地代理端口。注意：**所有 HTTP 请求都走它**，不只是浏览器 |
| `account.handle` | 你的 X 用户名，用于过滤自己的推文（防止自我对话） |
| `dryRun` | `true` 只生成不发送 |
| `deai.threshold` | 去 AI 味阈值，越低越严。短评会自动放宽 `shortTextRelax` |
| `deai.maxAttempts` | 门禁不过时的重写次数 |
| `risk.dailyCap` | 每日上限 |
| `risk.hourlyCap` | 每小时上限，`0` 表示不限制 |
| `risk.minGapSec` / `maxGapSec` | 发送间隔区间，实际用对数正态分布取值 |
| `visionMinTextLen` | 推文文字达到这个长度就不再调视觉模型（省时间） |

---

## 它是怎么工作的

```
                    ┌──────────────────────────────┐
                    │  server.mjs  (127.0.0.1:7788) │
                    │  面板 HTTP 服务 + worker 循环  │
                    └───────────────┬──────────────┘
                                    │
                    ┌───────────────▼──────────────┐
                    │        pipeline.mjs          │
                    │  过滤 → 看图 → 生成 → 门禁    │
                    │  → 合规 → 点赞 → 评论 → 记录  │
                    └───┬────────┬────────┬────────┘
                        │        │        │
              ┌─────────▼──┐ ┌───▼────┐ ┌─▼──────────┐
              │ x-actions  │ │ glm    │ │ deepseek   │
              │ CDP 操作   │ │ 看图为 │ │ 生成评论   │
              └─────────┬──┘ └────────┘ └────────────┘
                        │
              ┌─────────▼──────────────────┐
              │ 独立 Edge 实例（屏幕外）    │
              │ profile 独立，登录态持久化   │
              └────────────────────────────┘
```

核心文件：

| 文件 | 职责 |
|---|---|
| `scripts/server.mjs` | 面板 + API + 内嵌 worker |
| `scripts/lib/worker.mjs` | 常驻循环、限流、熔断、标签页清理 |
| `scripts/lib/pipeline.mjs` | 单条推文的完整处理流程 |
| `scripts/lib/x-actions.mjs` | 抓帖、点赞、回复（含所有选择器与输入技巧） |
| `scripts/lib/deai.mjs` | 中英两套去 AI 味判定 |
| `scripts/lib/net.mjs` | 自实现的 HTTPS-over-CONNECT 客户端 |
| `scripts/lib/store.mjs` | JSONL 记录与统计 |

---

## 踩过的坑（这部分可能比代码更有用）

做这类项目，90% 的时间会花在和浏览器的对抗上。以下都是实测结论，不是从文档抄的。

### 1. X 的编辑器只认输入法事件

X 用的是 Draft.js。用 `Input.insertText` 或 `execCommand('insertText')` 都能让**输入框里出现文字**，但 React 的 EditorState 不会更新——发送按钮始终是 `disabled`。

唯一可靠的方式是走输入法组合：

```js
await cdp.send('Input.imeSetComposition', {
  text, selectionStart: text.length, selectionEnd: text.length,
});
await cdp.send('Input.insertText', { text }); // 提交
```

### 2. 后台标签页的鼠标事件会被吞掉

标签页不在前台时，`Input.dispatchMouseEvent` 会静默失效——点了「回复」但弹窗永远不出现。表现是大量「回复框未能打开」。

解决：`Page.bringToFront` + `Emulation.setFocusEmulationEnabled`。窗口在屏幕外的话用户看不到这个切换。

### 3. 窗口被遮挡会导致页面冻结

Chrome 有个遮挡检测优化，窗口一旦被其他窗口盖住就节流渲染。把窗口移到屏幕外的同时必须加：

```
--disable-features=CalculateNativeWinOcclusion
--disable-backgrounding-occluded-windows
--disable-renderer-backgrounding
--disable-background-timer-throttling
```

否则懒加载不触发，翻页失效，点击也没有反应。

### 4. 发送按钮认错地方

顶部发帖框和回复弹窗的按钮都带 `data-testid="tweetButtonInline"`，但前者永远是禁用的。真正的回复按钮是：

```
[role="dialog"] [data-testid="tweetButton"]
```

### 5. 一个没关掉的弹窗能拖垮整条流水线

发送后如果弹窗没消失，下一条点「回复」会点在这个残留弹窗上，于是连续失败，最后撞上熔断停摆半小时。

必须做到：处理前先清理残留弹窗，失败后也要清，且「界面类失败」不能计入熔断。

### 6. 弹窗没关 ≠ 没发出去

X 偶尔发出去了但 UI 卡住。判断成功要两个条件取或：**弹窗消失 或 编辑器被清空**。

### 7. PATH 是隐藏地雷（Windows）

如果工具链装在非标准位置（比如 IDE 私有目录），从终端跑一切都好，但用户双击 `.bat` 时用的是系统 PATH，会找不到 `node`。表现很迷惑：模型调用全部返回 `-1` 分，看起来像「内容质量不过关」，实际是依赖压根没启动。

（早期版本的去 AI 味检测依赖外部 Python 脚本，踩的就是这个坑。现在已用纯 JS 重写，见 `scripts/lib/zhuque.mjs`，不再需要 Python。）

解决：代码里自己按优先级探测可执行文件路径，别信 PATH。

### 8. cmd 批处理的三个硬性要求

- 必须 **CRLF** 换行，LF 会解析错乱
- `if (...)` 块内的文本**不能有裸括号**，那个 `)` 会被当成块结束符，报错信息还很误导
- `echo.` 在块内不稳，用 `echo(`

### 9. 免费视觉模型限流很紧

单模型硬扛重试基本没用，正确做法是**降级链**：换模型比死等划算。

```json
"fallbackModels": ["glm-4.1v-thinking-flash", "glm-4.6v-flashx"]
```

---

## 已知限制

- **只支持单账号**，多账号需要改 worker 的会话管理
- **Windows only** 的启动器和窗口定位逻辑
- **无法理解纯视频帖**：没有文字也没有图片时直接跳过，因为看不了视频，硬回只能是瞎猜
- **依赖 X 的 DOM 结构**：X 改版就会失效，选择器全在 `x-actions.mjs` 里，方便修
- **去 AI 味是启发式**，不是真的 AI 检测器，只能过滤掉明显的机器腔
- **不会自动处理验证码**，遇到风控会停下并在日志报错

---

## 免责声明

本项目仅用于**技术学习与研究**，包括但不限于：浏览器自动化、CDP 协议、React 受控组件的事件机制、内容生成质量评估。

**使用本项目意味着你理解并接受：**

1. 自动化操作 X 账号**违反其服务条款**，账号可能被限流、影子封禁或永久封禁
2. 用于批量发送重复内容、垃圾信息、骚扰他人，可能违反当地法律
3. 作者不对因使用本项目导致的任何后果负责，包括但不限于账号损失、数据丢失、法律纠纷

**请勿用于：** 商业营销刷量、政治宣传、骚扰特定对象、任何形式的垃圾信息投放。

如果 X 对你采取措施，那是这套机制的正常结果，不是 bug。

---

## License

MIT
