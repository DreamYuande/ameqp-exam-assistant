// ==UserScript==
// @name         AMEQP 防切屏屏蔽（保留保活）
// @namespace    local.ameqp.antiguard
// @version      2.0.0
// @description  只拦截 switchEvent 上报，不拦截任何事件监听，保留 ExamKeepAlive 保活
// @match        http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Info.aspx*
// @match        http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Enter.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Info.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Enter.aspx*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  var RX_SWITCH = /AiMarkHandler\.ashx\?[^#]*type=switchEvent/i;

  // 1) 只拦截 XHR 里的 switchEvent 上报。
  //    其余请求（包括 ExamTaskHandler.ashx?type=keepalive）一律原样放行。
  var origOpen = XMLHttpRequest.prototype.open;
  var origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url) {
    this.__ameqpBlockSwitch = typeof url === 'string' && RX_SWITCH.test(url);
    return origOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    if (this.__ameqpBlockSwitch) {
      // 不发请求、不回调：服务器不增加切屏计数，guard 也拿不到 exceeded 自动交卷
      return;
    }
    return origSend.apply(this, arguments);
  };

  // 2) fetch 兜底（当前页面用 $.ajax，即 XHR；这里只防止其他上报路径）
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function (input) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (RX_SWITCH.test(url)) {
        return Promise.resolve(new Response(
          '{"State":"OK","switchCount":0,"switchLimit":3,"exceeded":false}',
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ));
      }
      return origFetch.apply(this, arguments);
    };
  }

  // 3) 只改右下角徽标文字，纯视觉；不改监听、不碰 visibilitychange / blur
  setInterval(function () {
    var txt = document.getElementById('examGuardBadgeText');
    if (txt && txt.textContent !== '切屏已屏蔽 · 保活正常') {
      txt.textContent = '切屏已屏蔽 · 保活正常';
    }
  }, 1000);
})();
