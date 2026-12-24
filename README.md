# AMEQP 防切屏屏蔽（保留保活）

AMEQP 全通教学质量监测平台在线考试页的 Tampermonkey 用户脚本，版本 **v2.0.0**，MIT License。
仓库另含独立的 AI 作答助手用户脚本 `ameqp-ai-assistant.user.js`（v1.2.0），见下文。

## 功能

- 只拦截 `AiMarkHandler.ashx?type=switchEvent` 的 XHR / fetch 上报，服务器切屏计数不会增加。
- 不拦截 `visibilitychange`、`blur`、`fullscreenchange` 等任何事件监听，不修改 `EventTarget.prototype.addEventListener`。
- `ExamTaskHandler.ashx?type=keepalive` 保活请求原样放行，切回标签页时页面自身的 `ExamKeepAlive` 回调正常触发，不会出现“登录状态提醒/掉线”。
- 切屏上报被丢弃后，`online_exam_guard.js` 收不到 `exceeded` 成功回调，因此不会触发切屏超限自动交卷。
- 纯防切屏脚本：不修改、不提交考试答案，不含题目提取、自动答题或 AI 搜题功能。

## 文件

| 文件 | 说明 |
| --- | --- |
| `ameqp-anti-switch.user.js` | Tampermonkey 用户脚本（v2.0.0） |
| `ameqp-ai-assistant.user.js` | 独立的 AI 作答用户脚本（v1.2.0）：读题、调用大模型作答、下一题、自动作答 |
| `tests/ai-assistant.test.js` | AI 作答脚本的纯逻辑单元测试（Node 内置测试运行器） |
| `tests/fixture.html` | 模拟考试页，用于无头浏览器验证 UI、作答与切题 |
| `tests/fixture-types.html` | 模拟多选题、判断题（正确/错误）、解答题（iframe 富文本编辑器）的集成验证 |
| `tests/fixture-ui.html` | 验证面板尺寸、最小化、拖动、拉取模型后下拉选择、思考等级保存 |
| `licenses/octicons-LICENSE` | 页脚 GitHub 图标使用的 Primer Octicons MIT 许可 |
| `LICENSE` | MIT License |
| `README.md` | 本说明 |

## 安装

1. 浏览器安装 Tampermonkey 扩展。
2. 打开 Tampermonkey 管理面板 →「添加新脚本」，删除模板。
3. 粘贴 `ameqp-anti-switch.user.js` 的全部内容，按 `Ctrl+S` 保存并启用。
4. 刷新或重新进入考试页面即可生效。

也可以直接打开脚本的 raw 地址，由 Tampermonkey 接管安装：

<https://raw.githubusercontent.com/DreamYuande/ameqp-exam-assistant/main/ameqp-anti-switch.user.js>

## AI 作答助手（独立脚本）

`ameqp-ai-assistant.user.js` 是独立的新脚本，不依赖防切屏脚本，也不修改防切屏脚本的任何逻辑。它只读取考试页当前显示的一道题，调用 DeepSeek 或任意 OpenAI 兼容接口作答，并把答案填回页面。

### 功能

- **读题**：从页面可见文本解析题型、题号、题干与选项（如 `单选题1、`、`A.奇正`…`D.任势`），兼容题干多行和 “A B C D” 选项字母行。
- **AI 作答**：调用 `POST {接口地址}/chat/completions`，支持 DeepSeek 官方和自定义 OpenAI 兼容接口；要求模型返回 `{"answer":"...","explain":"..."}` JSON，带文本兜底解析。
- **题型支持**：单选、多选（点击对应 radio / checkbox）、判断（“正确 / 错误” 选项或 A/B 选项）；填空、简答、解答题、论述（写入页面可见的输入框 / textarea，多个空用 `|||` 分隔；解答题的 iframe 富文本编辑器也会写入）。
- **实测题型适配**：当前平台题号与题型并非一一对应，例如导航格 T11 是 `多选题1、`、T21 是 `判断题35、`、T22 是 `解答题36、`。解析以页面里的题型文字为准，而不是按导航格数字推断：T11 题干与 A/B/C/D 选项在同一行且无空格时仍会拆出选项；T21 的 `正确 / 错误` 作为选项并支持模型回答“对 / 错 / 正确 / 错误 / A / B”；T22 的 `解答题` 会被识别为问答并写入 iframe 中的可编辑区域。
- **面板 UI**：页面右上角悬浮的小型卡片（宽 244px），浅色描边卡片、淡紫标题栏、圆角主按钮与页脚版权/GitHub 链接的视觉风格参考了同作者的 [njxzc-handbook-2026-exam-helper](https://github.com/DreamYuande/njxzc-handbook-2026-exam-helper)。标题栏可拖动，`−` 按钮折叠为只保留标题栏，位置和折叠状态保存在 `sessionStorage`；`作答 / 日志 / 设置` 三个页签（带滑动白色选中块）：
  - 作答页：当前题面预览、AI 答案与解析、`作答` 按钮、`下一题` 按钮、一个 `自动作答` 按钮；
  - 日志页：记录作答、点击下一题、接口错误等事件；
-  - 设置页：提供商（DeepSeek / 自定义 OpenAI 兼容）、接口地址、API Key（可切换显示）、模型下拉框（`拉取模型` 后从 `/models` 结果选择，也可选“手动输入模型…”）、思考等级（默认不传 / low / medium / high，对应请求参数 `reasoning_effort`）、`每题暂停（秒）`（默认 3，填 0 关闭暂停，范围 0–120）、`测试接口`、`保存配置`。
- **自动模式与续跑**：`自动作答` 按钮合并了两个开关——开启后每道题先等待设置里的暂停秒数（默认 3 秒；0 为关闭），再读题、调用 AI 作答，作答成功后自动点击“下一题”，按钮同时变为红色的 `■ 停止自动作答`。点击停止、手动 `作答` 或 `下一题` 会退出自动模式。自动状态保存在 `sessionStorage`（`running/pendingKey/readyAt`），下一题导致整页刷新后仍会继续冷却并作答；每 500ms 检查题目并读题。最后一题不会自动交卷，交卷始终需要手动。
- **固定模型参数**：`max_tokens` 固定为 `8192`（留足思考/输出空间），`temperature` 固定为 `0.2`，不在界面显示；`reasoning_effort` 仅在思考等级非“默认”时随请求发送。
- **配置存储**：优先使用 Tampermonkey 的 `GM_getValue` / `GM_setValue`，不可用时回退 `localStorage`；跨域请求使用 `GM_xmlhttpRequest`（`@connect *`），不依赖页面 XHR。

### 使用

1. 浏览器安装 Tampermonkey，按上面安装步骤新建脚本，把 `ameqp-ai-assistant.user.js` 全部内容粘贴保存并启用；也可以打开它的 raw 地址安装：

   <https://raw.githubusercontent.com/DreamYuande/ameqp-exam-assistant/main/ameqp-ai-assistant.user.js>

2. 刷新或重新进入考试页，右上角出现 “AMEQP AI 助手” 面板；拖动标题栏可以移动位置，`−` 可以折叠/展开。
3. 切到 `设置`：选择 DeepSeek 官方或自定义接口，填接口地址、API Key，点 `拉取模型` 后从 `模型` 下拉框选择模型（如列表里没有可点“手动输入模型…”），按需选择 `思考等级`、`每题暂停（秒）`（填 0 关闭暂停），点 `测试接口` 确认可用后 `保存配置`。
4. 切回 `作答`：点 `作答` 只做当前题；`下一题` 会点击考试页自身的 “下一题” 按钮（当前题号未变化时 8 秒后提示）；点 `自动作答` 按钮后按设置的暂停秒数冷却后自动作答并进入下一题，按钮变为 `■ 停止自动作答`，再点一次即停止。

### 测试

```bash
node --test tests/ai-assistant.test.js
```

需要 Node.js 18+，无第三方依赖。测试覆盖：题面解析（单选、多选、多行题干、行内选项）、AI 返回解析（JSON / 代码块 / 数组 / 文本兜底）、答案到选项下标的映射（字母、带文本字母、判断题对错、无选项兜底）、prompt 构造、`<think>` 清理。

另可用无头浏览器验证真实 DOM 与 UI：

```bash
chrome --headless=new --disable-gpu --allow-file-access-from-files \
  --virtual-time-budget=8000 --dump-dom tests/fixture.html
```

`tests/fixture.html` 会模拟一道单选题，检查面板挂载、题面预览、手动作答选 D、请求 URL/参数（`reasoning_effort`、`max_tokens: 8192`）、手动下一题、自动按钮变停止、3 秒冷却内不应答、冷却后自动作答选 A 并自动点击下一题等结果，输出在页面 `<pre id="results">`。把命令里的 `fixture.html` 换成 `fixture-types.html`，会依次验证：多选题选中 AC、请求里带选项文本、判断题选中“正确”、解答题写入 iframe 编辑器。换成 `fixture-ui.html` 会验证：面板宽度 ≤320px、折叠后只保留标题栏、拖动、页脚链接、拉取模型后填充下拉框、切换模型/思考等级/暂停秒数保存、暂停填 0 可关闭。

### 限制与注意

- 当前读题只解析页面可见文本：图片题、听力音频题、以图片形式给出的特殊题型无法识别，需要手动处理；解答题的 iframe 编辑器只有在与主页面同源时才能写入，跨域 iframe 无法访问。
- AI 答案不保证正确，请自行核对；脚本不会自动 `交卷`。
- 若页面结构或题型文案变化（例如不使用 `单选题1、` / `A.xxx` 文本格式），读题可能失效，需要调整 `QUESTION_RE` / `OPTION_RE`。
- 使用本脚本请遵守所在学校与考试平台规定，使用后果由使用者自行承担。

## 工作原理

考试页加载的 `online_exam_guard.js` 会监听 `visibilitychange`、`window blur` 和 `fullscreenchange`，发生切屏时向服务器 POST：

```text
../lib_ashx/AiMarkHandler.ashx?type=switchEvent&traSN=...&kind=...
```

服务器累加切屏次数（本场限制 3 次），返回 `exceeded: true` 后 guard 调用 `MarkSaveTruth` 自动交卷。同时，页面 `lib_online_test_info.js` 中的 `ExamKeepAlive` 每 60 秒请求一次 `ExamTaskHandler.ashx?type=keepalive`，并在标签页重新可见时立即补发一次，用于维持登录会话。

本脚本只在 `XMLHttpRequest.prototype.open/send` 与 `window.fetch` 层拦截 `type=switchEvent` 的请求：

- 切屏事件仍会触发 guard 的本地逻辑，但上报请求被静默丢弃，服务器计数不变；
- guard 的 AJAX 成功回调不会执行，拿不到 `exceeded`，不会自动交卷；
- 其余请求（包括 keepalive）完全不拦截，避免 v1 直接屏蔽事件监听导致会话过期的问题。

## 版本说明

- **v1.0.0（已废弃）**：直接拦截切屏事件的监听注册与事件传播，会影响页面自身的 `visibilitychange` 保活回调，切回标签页后可能显示登录会话已过期。
- **v2.0.0**：改为只拦截 `switchEvent` 上报，不碰事件监听，保活保持正常。
- **AI 作答助手 v1.0.0**：新增独立的 `ameqp-ai-assistant.user.js`（读题、AI 作答、下一题、自动作答、设置与日志面板）。
- **AI 作答助手 v1.1.0**：合并自动开关（单选题自动作答 + 答完自动下一题），每题 3 秒冷却，自动按钮变停止；模型改为拉取后下拉选择，新增思考等级；`max_tokens` 固定 8192、`temperature` 固定 0.2 且隐藏；面板缩小到 300px，支持拖动与最小化。
- **AI 作答助手 v1.2.0**：每题暂停秒数移入设置（默认 3，可修改为 0 关闭）；面板 UI 参考同作者 `njxzc-handbook-2026-exam-helper` 的浅色卡片风格（淡紫标题栏、圆角主按钮、滑动页签、页脚版权与 GitHub 图标链接），宽度 244px。

## 免责声明

本项目仅供学习与技术交流，请遵守所在学校与考试平台的相关规定，使用产生的后果由使用者自行承担。

## License

[MIT](LICENSE) © 2026 DreamYuande
