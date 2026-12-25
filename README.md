# AMEQP 考试助手（防切屏 + AI 作答）

AMEQP 全通教学质量监测平台在线考试页的 Tampermonkey 用户脚本，版本 **v2.3.0**，MIT License。

`ameqp-ai-assistant.user.js` 单个脚本同时包含两部分：

- **防切屏**：拦截 `AiMarkHandler.ashx?type=switchEvent` 的 XHR / fetch 上报，保留 `ExamKeepAlive` 保活。
- **AI 作答**：读题、调用 DeepSeek / OpenAI 兼容接口作答，支持作答、下一题、自动作答、设置与日志面板。
- **主页预配置**：脚本同时匹配门户主页 `Default.aspx`，进入考试前即可在面板的「设置」页签配置 API（保存在同源存储，进入考试页后自动沿用）；主页上作答相关按钮禁用，作答页签提示“非考试页”。

原独立的 `ameqp-anti-switch.user.js` 已合并进本脚本并从仓库移除。安装本脚本后无需再安装旧防切屏脚本；如 Tampermonkey 里还留着旧脚本，建议删除，避免重复的面板/状态提示。

## 功能

### 防切屏（原 `ameqp-anti-switch.user.js` 合并而来）

- 只在页面层（`unsafeWindow`）包装 `XMLHttpRequest.prototype.open/send` 与 `window.fetch`，丢弃 `AiMarkHandler.ashx?type=switchEvent` 上报，服务器切屏计数不会增加。
- 其余请求（包括 `ExamTaskHandler.ashx?type=keepalive`）一律原样放行；不拦截 `visibilitychange`、`blur`、`fullscreenchange` 等任何事件监听，切回标签页保活正常。
- 切屏上报被丢弃后，`online_exam_guard.js` 收不到 `exceeded` 成功回调，不会触发切屏超限自动交卷；fetch 路径返回 `exceeded:false` 的伪造成功响应。
- URL 识别解析 `pathname` + `type` 参数（大小写不敏感，兼容相对路径/参数顺序）；解析失败时退回正则。
- 不修改原页面界面、不注入右下角徽标；是否检测到切屏限制直接显示在插件面板头部的状态栏里：检测到 `online_exam_guard` 或拦截到切屏上报时显示绿色“已屏蔽切屏限制”，否则显示灰色“无切屏限制”。
- 纯防切屏部分不修改、不提交考试答案。

### AI 作答

- **读题**：从页面可见文本解析题型、题号、题干与选项，兼容题干多行、“A B C D” 选项字母行、题干与选项挤在同一行。
- **实测题型适配**：当前平台题号与题型并非一一对应——T11 是 `多选题1、`、T21 是 `判断题35、`、T22 是 `解答题36、`。解析以页面里的题型文字为准，不按导航格数字推断：T11 无空格行内选项能拆出 A/B/C/D；T21 的 `正确 / 错误` 识别为选项并支持模型回答“对 / 错 / 正确 / 错误 / A / B”；T22 的 `解答题` 识别为问答，并向 iframe 内的富文本编辑器写入答案（同源 iframe、`contenteditable` / `designMode`）。
- **AI 作答**：调用 `POST {接口地址}/chat/completions`，支持 DeepSeek 官方和自定义 OpenAI 兼容接口；要求模型返回 `{"answer":"...","explain":"..."}` JSON，带“答案：X”文本兜底解析。
- **联网搜索（可选，默认关闭）**：设置里勾选“启用联网搜索”后，请求在 `tools` 中声明 DeepSeek 服务端工具 `deepseek_web_search`，是否搜索由模型判断（文档要求使用 `deepseek-flash` 等支持该工具的模型）。作答页答案卡片底部显示“本次已联网搜索（N 个来源）/ 本次未联网：模型未发起搜索 / 本次未联网：未开启联网搜索”；搜索词在状态行的悬停提示里。接口返回与工具相关的 400/404/422 错误时，自动关闭联网开关并重试不联网请求，状态显示“本次未联网：接口不支持，已回退为不联网”。
- **题型填答**：单选、多选、判断（点击对应 radio / checkbox）；填空、简答、解答题、论述（写入可见输入框 / textarea，多个空用 `|||` 分隔）。
- **面板 UI**：页面右上角悬浮的小型卡片（宽 244px），视觉风格参考同作者的 [njxzc-handbook-2026-exam-helper](https://github.com/DreamYuande/njxzc-handbook-2026-exam-helper)（淡紫标题栏、浅色描边卡片、圆角主按钮、页签白色滑块、细滚动条、页脚版权与 GitHub 图标链接）。标题栏可拖动，`−` 按钮折叠为只保留标题栏；位置和折叠状态存在 `sessionStorage`。`作答 / 日志 / 设置` 三个页签：
  - 作答页：AI 答案与解析、`作答` 按钮、`下一题` 按钮、`自动作答` 按钮（下面是当前题目预览和自动状态提示）；
  - 日志页：记录作答、点击下一题、接口错误、每题停留时长等事件（浅色日志框）；
  - 设置页：提供商（DeepSeek / 自定义 OpenAI 兼容）、接口地址、API Key（可切换显示）、模型下拉框（`拉取模型` 后从 `/models` 结果选择，也可选“手动输入模型…”）、思考等级（默认不传 / low / medium / high → 请求参数 `reasoning_effort`）、联网搜索开关、`作答后停留（秒）`、`随机停留时间`（勾选后出现最小值 ~ 最大值）、`测试接口`、`保存配置`。
- **自动模式**：`自动作答` 按钮合并了“自动答题 + 答完自动下一题”：
  - 开启后，题目切换时**立即**读题并调用 AI 作答；
  - **作答完成后**按设置的停留时间等待，再点击“下一题”，按钮同时变为红色的 `■ 停止自动作答`；
  - 停留时间：默认 **3 秒**，可改为其他整数或 **0 关闭停留**（作答后立即进入下一题，仅保留约 300ms 的点击过渡）；开启“随机停留时间”后，每题在最小 ~ 最大秒之间随机取整数，实际值会显示在提示/日志里（如“作答完成，随机停留 5 秒后进入下一题”）；
  - 点击停止、手动 `作答` 或手动 `下一题` 会退出自动模式；最后一题不会自动交卷，交卷始终需要手动；
  - 自动状态（是否开启）存在 `sessionStorage`，下一题导致整页刷新后仍会继续；每 500ms 检查题目并读题。
- **固定模型参数**：`max_tokens` 固定为 `8192`（留足思考/输出空间），`temperature` 固定为 `0.2`，`stream` 固定 `false`，不在界面显示；`reasoning_effort` 仅在思考等级非“默认”时发送。
- **页面角色识别**：按 URL 区分考试页（`Lib_Online_Test_Info/Enter.aspx`）与门户主页（`Webroot/Default.aspx`）；其他页面（如测试 fixture）按能否读到题目判断。非考试页不会读题、不会自动作答，面板默认打开「设置」页签。

## 文件

| 文件 | 说明 |
| --- | --- |
| `ameqp-ai-assistant.user.js` | 合并版 Tampermonkey 用户脚本（v2.3.0）：防切屏 + AI 作答 + 主页预配置 |
| `tests/ai-assistant.test.js` | 纯逻辑单元测试（Node 内置测试运行器） |
| `tests/fixture.html` | 无头浏览器验证：面板、作答、停留后自动下一题等 |
| `tests/fixture-types.html` | 多选题、判断题（正确/错误）、解答题（iframe 编辑器）集成验证 |
| `tests/fixture-ui.html` | 面板尺寸、折叠、拖动、页脚、模型下拉、思考等级、停留/随机设置 |
| `tests/fixture-random.html` | 随机停留：作答后立即作答、显示随机值、停留结束才下一题 |
| `tests/fixture-block.html` | 防切屏：XHR / fetch 的 switchEvent 拦截、keepalive 放行、面板内切屏状态 |
| `tests/fixture-websearch.html` | 联网搜索：请求声明工具、首页显示已搜索/未搜索、接口不支持时自动回退为不联网 |
| `licenses/octicons-LICENSE` | 页脚 GitHub 图标使用的 Primer Octicons MIT 许可 |
| `LICENSE` | MIT License |
| `README.md` | 本说明 |

## 安装

1. 浏览器安装 Tampermonkey。
2. 打开 Tampermonkey 管理面板 →「添加新脚本」，删除模板，粘贴 `ameqp-ai-assistant.user.js` 的全部内容，`Ctrl+S` 保存并启用；也可以直接打开 raw 地址由 Tampermonkey 接管安装：

   <https://raw.githubusercontent.com/DreamYuande/ameqp-exam-assistant/main/ameqp-ai-assistant.user.js>

   脚本的 `@name` 已改为 **AMEQP 考试助手（防切屏 + AI 作答）**。如果之前装过 `ameqp-anti-switch.user.js` 或旧版“AMEQP AI 作答助手”，请删除旧脚本后再启用本脚本。
3. 刷新或重新进入考试页，右上角出现 “AMEQP AI 助手” 面板；在门户主页 `http://192.168.180.153/ameqp/Webroot/Default.aspx` 也会出现面板并直接停留在「设置」页签。面板头部状态栏左侧显示 API 状态：未配置时显示琥珀色“配置 API”（点击可切到设置页），已配置显示“已就绪”，请求中显示“思考中…”，失败显示“请求失败”；右侧显示切屏状态：检测到切屏限制时为绿色“已屏蔽切屏限制”，否则为灰色“无切屏限制”。

## 使用

1. 拖动标题栏可以移动面板位置，`−` 可以折叠/展开。
2. 切到 `设置`：选择 DeepSeek 官方或自定义接口，填接口地址、API Key，点 `拉取模型` 后从 `模型` 下拉框选择模型（如列表里没有可点“手动输入模型…”），按需选择 `思考等级`，需要联网时勾选“启用联网搜索”（建议选 `deepseek-flash` 模型），设置 `作答后停留（秒）`（默认 3，填 0 关闭），需要随机停留时勾选并填最小/最大秒数，点 `测试接口` 确认可用后 `保存配置`。这些设置也可以提前在门户主页的面板里完成，进入考试页后自动生效。
3. 切回 `作答`：点 `作答` 只做当前题；`下一题` 会点击考试页自身的 “下一题” 按钮（当前题号未变化时 8 秒后提示）；点 `自动作答` 后在题目切换时立即作答，作答完成后按停留设置等待再自动下一题，按钮变为 `■ 停止自动作答`，再点一次即停止。
4. 防切屏部分在页面加载时自动生效，无需额外操作；服务器切屏计数不会因切屏上报增加，但请大家遵守考试纪律。

## 测试

```bash
node --test tests/ai-assistant.test.js
```

需要 Node.js 18+，无第三方依赖。测试覆盖：题面解析（单选、多选、多行题干、行内选项、正确/错误、解答题）、AI 返回解析、答案到选项下标的映射、prompt 构造、联网请求体构造与搜索状态识别、接口不支持联网时的错误判定与状态文案、`pageRole` 对考试页/门户主页的识别、`<think>` 清理、`isSwitchReport` 对 switchEvent/keepalive 的识别。

浏览器层验证（Chrome 无头模式，示例）：

```bash
chrome --headless=new --disable-gpu --allow-file-access-from-files \
  --virtual-time-budget=16000 --dump-dom tests/fixture.html
```

- `tests/fixture.html`：面板挂载、题面预览、手动作答、请求参数（`reasoning_effort`、`max_tokens: 8192`）、自动按钮变停止、作答后 3 秒停留内不点下一题、停留结束自动点下一题。
- `tests/fixture-types.html`：多选题选 AC、请求带选项文本、判断题选“正确”、解答题写入 iframe 编辑器。
- `tests/fixture-ui.html`：面板宽度 ≤320px、折叠后只保留标题栏、拖动、页脚链接、模型下拉填充与保存、思考等级保存、停留填 0 关闭、随机停留开关与范围保存。
- `tests/fixture-random.html`：随机停留开启且最小=最大=2 秒时，作答立即完成、提示/日志显示“随机停留 2 秒”、停留内不点下一题、停留结束才点下一题。
- `tests/fixture-block.html`：初始无切屏限制显示“无切屏限制”、未注入页面徽标、XHR/fetch 的 switchEvent 被拦并返回伪造成功响应、拦截后变为“已屏蔽切屏限制”、fetch 大小写兼容、keepalive 放行。
- `tests/fixture-websearch.html`：开启联网后请求带 `tools`、首页显示“本次未联网：模型未发起搜索”和“本次已联网搜索（1 个来源）”、接口返回工具相关 400 时自动去掉 `tools` 重试、开关自动关闭并保存、首页显示回退状态。

把命令里的 `fixture.html` 换成其他 fixture 文件名即可运行对应验证；结果输出在页面 `<pre id="results">`。

## 限制与注意

- 当前读题只解析页面可见文本：图片题、听力音频题、以图片形式给出的特殊题型无法识别，需要手动处理；解答题的 iframe 编辑器只有在与主页面同源时才能写入，跨域 iframe 无法访问。
- AI 答案不保证正确，请自行核对；脚本不会自动 `交卷`。
- 若页面结构或题型文案变化（例如不使用 `单选题1、` / `A.xxx` 文本格式），读题可能失效，需要调整 `QUESTION_RE` / `OPTION_RE`。
- 防切屏只拦截 `AiMarkHandler.ashx` 的 `switchEvent` 上报，不覆盖平台未来可能新增的其他上报方式。
- 联网搜索依赖接口支持 DeepSeek 服务端工具 `deepseek_web_search`，当前按 Chat Completions 扩展字段 `message.server_tool_calls` / `message.annotations` 判断是否搜索；OpenAI 兼容接口若静默忽略 `tools` 或使用其他搜索协议，只会显示“模型未发起搜索”，无法识别为已联网。
- 使用本脚本请遵守所在学校与考试平台规定，使用后果由使用者自行承担。

## 界面参考与许可

- 面板配色、卡片、页签、页脚布局参考同作者的 [njxzc-handbook-2026-exam-helper](https://github.com/DreamYuande/njxzc-handbook-2026-exam-helper)。
- 页脚 GitHub 图标来自 [Primer Octicons](https://github.com/primer/octicons)，MIT 许可见 [licenses/octicons-LICENSE](licenses/octicons-LICENSE)。

## 版本说明

- **v2.3.0**：支持在门户主页 `Default.aspx` 提前配置 API：新增该页面的 `@match`；新增 `pageRole()` 区分考试页与主页；非考试页默认打开「设置」页签、禁用作答/下一题/自动作答按钮、作答页显示“非考试页”提示，不读题也不自动作答；配置保存在同源存储，进入考试页后自动沿用。
- **v2.2.0**：新增可选联网搜索：设置页可开关（默认关闭），开启后请求声明 `deepseek_web_search` 服务端工具；作答页显示本次是否真正发起搜索及来源数量；接口不支持联网工具时自动关闭开关并回退为不联网请求，显示回退状态。
- **v2.1.0（合并版）**：将原 `ameqp-anti-switch.user.js` 的防切屏逻辑（`switchEvent` 的 XHR/fetch 拦截、keepalive 放行）合并进 AI 作答脚本，并移除独立防切屏文件；切屏状态改为面板头部状态栏内的“已屏蔽切屏限制 / 无切屏限制”，不修改原页面显示；API 未配置时提示“配置 API”；自动作答的停留改为“作答完成后停留”，支持固定秒数、填 0 关闭、随机区间，随机停留值会显示在提示和日志；题目预览移到自动作答按钮下方；面板 UI 参考 `njxzc-handbook-2026-exam-helper` 风格（244px、淡紫标题栏、圆角主按钮、滑动页签、页脚版权与 GitHub 图标）。
- 历史：原防切屏脚本 v1.0.0（已废弃，直接拦截事件监听导致保活失效）→ v2.0.0（只拦 switchEvent 上报，保留保活）；AI 作答助手 v1.0.0（读题、AI 作答、下一题、自动作答面板）→ v1.1.0（合并自动开关、模型拉取下拉、思考等级、固定 max_tokens 8192）→ v1.2.0（暂停秒数移入设置、面板 UI 参考改造）。

## License

[MIT](LICENSE) © 2026 DreamYuande
