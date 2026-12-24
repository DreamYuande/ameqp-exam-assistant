# AMEQP 防切屏屏蔽（保留保活）

AMEQP 全通教学质量监测平台在线考试页的 Tampermonkey 用户脚本，版本 **v2.0.0**，MIT License。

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
| `LICENSE` | MIT License |
| `README.md` | 本说明 |

## 安装

1. 浏览器安装 Tampermonkey 扩展。
2. 打开 Tampermonkey 管理面板 →「添加新脚本」，删除模板。
3. 粘贴 `ameqp-anti-switch.user.js` 的全部内容，按 `Ctrl+S` 保存并启用。
4. 刷新或重新进入考试页面即可生效。

也可以直接打开脚本的 raw 地址，由 Tampermonkey 接管安装：

<https://raw.githubusercontent.com/DreamYuande/ameqp-exam-assistant/main/ameqp-anti-switch.user.js>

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

## 免责声明

本项目仅供学习与技术交流，请遵守所在学校与考试平台的相关规定，使用产生的后果由使用者自行承担。

## License

[MIT](LICENSE) © 2026 DreamYuande
