// ==UserScript==
// @name         AMEQP 考试助手（防切屏 + AI 作答）
// @namespace    local.ameqp.ai
// @version      2.3.0
// @description  拦截 switchEvent 上报保留保活；读取当前题目并调用 DeepSeek / OpenAI 兼容接口作答，支持联网搜索回退、手动作答、下一题与自动作答；门户主页可提前配置 API
// @match        http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Info.aspx*
// @match        http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Enter.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Info.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Enter.aspx*
// @match        http://192.168.180.153/ameqp/Webroot/Default.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/Default.aspx*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      *
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  var VERSION = '2.3.0';
  var STORE_KEY = 'ameqp_ai_settings_v1';
  var RUNTIME_KEY = 'ameqp_ai_runtime_v1';
  var PANEL_KEY = 'ameqp_ai_panel_v1';
  var FIXED_MAX_TOKENS = 8192;
  var FIXED_TEMPERATURE = 0.2;
  var REASONING_LEVELS = ['default', 'low', 'medium', 'high'];

  var DEFAULT_SETTINGS = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    reasoningEffort: 'default',
    webSearch: false,
    dwellSeconds: 3,
    randomDwell: false,
    dwellMinSeconds: 3,
    dwellMaxSeconds: 8
  };

  // 自定义接口使用通用 OpenAI 兼容默认值，可在设置里改成自己的服务地址与模型。
  var PROVIDERS = {
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    custom: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }
  };

  // ---------------------------------------------------------------------------
  // 纯逻辑（可在 Node 中 require 本文件做单测，不依赖 DOM）
  // ---------------------------------------------------------------------------

  var QUESTION_RE = /^(不定项选择题|单选题|多选题|判断题|填空题|简答题|解答题|论述题|名词解释|计算题|材料题|案例分析题|综合题)\s*(\d+)\s*[、.．:：)）]?\s*(.*)$/;
  var OPTION_RE = /^([A-H])\s*[.、．:：)）]\s*(.*)$/;
  // 底部按钮行在 innerText 里可能是 "上一题 交卷 下一题" 这样的一整行。
  var STOP_RE = /^(?:(?:上一题|下一题|交卷|提交|保存|返回)[\s|/·,，]*){1,4}$/;
  var LETTER_NOISE_RE = /^[A-H](?:[\s,，、]*[A-H])*$/i;
  var JUDGE_OPTION_RE = /^(正确|错误|对|错|√|×|T|F|TRUE|FALSE)$/i;
  var STEM_STOP_RE = /^(我的答案|答案|作答|请作答|请输入答案|参考答案)[：:]?$/;

  function normSpace(s) {
    return String(s == null ? '' : s).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function questionKind(q) {
    if (/多选|不定项/.test(q.type)) return 'multi';
    if (/判断/.test(q.type)) return 'single';
    if (/单选/.test(q.type)) return 'single';
    if (q.options && q.options.length >= 2) return 'single';
    return 'fill';
  }

  function questionKey(q) {
    return [
      q.type,
      q.number,
      normSpace(q.stem),
      (q.options || []).map(function (o) { return o.letter + ':' + normSpace(o.text); }).join('|')
    ].join('#');
  }

  // 识别切屏上报 URL：解析 pathname + type 参数，兼容相对路径、参数顺序与大小写。
  function isSwitchReport(input) {
    var url = '';
    if (typeof input === 'string') {
      url = input;
    } else if (input && typeof input.url === 'string') { // fetch(Request)
      url = input.url;
    } else if (input && typeof input.href === 'string') { // fetch(URL)
      url = input.href;
    } else {
      return false;
    }
    try {
      var parsed = new URL(url, location.href);
      if (!/\/AiMarkHandler\.ashx$/i.test(parsed.pathname)) return false;
      var type = parsed.searchParams.get('type');
      return !!type && type.toLowerCase() === 'switchevent';
    } catch (e) {
      return /AiMarkHandler\.ashx\?[^#]*type=switchEvent(?:&|#|$)/i.test(url);
    }
  }

  // 页面角色：exam=考试页；portal=门户主页（只提供设置/日志，不启用作答）；other=其他（按是否有题目判断）。
  function pageRole() {
    var path = '';
    try { path = String(location.pathname || ''); } catch (e) { path = ''; }
    if (/\/lib\/Lib_Online_Test_(?:Info|Enter)\.aspx$/i.test(path)) return 'exam';
    if (/\/Webroot\/Default\.aspx$/i.test(path)) return 'portal';
    return 'other';
  }

  // 把 document.body.innerText 解析为题目；兼容题干多行、选项换行、选项与题干同一行。
  function parseVisibleText(text) {
    var lines = String(text || '')
      .split(/\r?\n/)
      .map(function (s) { return s.replace(/\u00a0/g, ' ').replace(/\t/g, ' ').trim(); })
      .filter(Boolean);

    var start = -1;
    var m = null;
    for (var i = 0; i < lines.length; i++) {
      m = lines[i].match(QUESTION_RE);
      if (m) { start = i; break; }
    }
    if (start < 0) return null;

    var type = m[1];
    var number = parseInt(m[2], 10);
    var stemParts = [];
    var options = [];
    if (m[3]) stemParts.push(m[3]);

    var k = start + 1;
    for (; k < lines.length; k++) {
      var line = lines[k];
      if (STOP_RE.test(line)) break;
      if (STEM_STOP_RE.test(line)) break;
      if (OPTION_RE.test(line)) break;
      // 判断题的选项在页面里常是单独一行的 “正确 / 错误”，题干之后再出现时才当选项。
      if (JUDGE_OPTION_RE.test(line) && (stemParts.length > 0 || m[3])) break;
      if (QUESTION_RE.test(line)) break;
      if (LETTER_NOISE_RE.test(line)) continue; // 单选按钮旁的 "A B C D" 字母行
      stemParts.push(line);
    }
    for (; k < lines.length; k++) {
      var line2 = lines[k];
      if (STOP_RE.test(line2)) break;
      if (STEM_STOP_RE.test(line2)) break;
      if (QUESTION_RE.test(line2)) break;
      var om = line2.match(OPTION_RE);
      if (om) {
        options.push({ letter: om[1].toUpperCase(), text: om[2].trim() });
        if (options.length >= 8) { k++; break; }
        continue;
      }
      if (JUDGE_OPTION_RE.test(line2)) {
        var judgeExists = options.some(function (o) { return o.text === line2; });
        if (!judgeExists) options.push({ letter: String.fromCharCode(65 + options.length), text: line2 });
        if (options.length >= 8) { k++; break; }
        continue;
      }
      if (LETTER_NOISE_RE.test(line2)) continue; // 单选按钮旁的 "A B C D" 字母行
      // 选项文字换行时，续接到上一个选项中
      if (options.length) {
        // 单选/判断按钮旁重复出现的选项文字（如 "正确 错误"）不续接成选项内容
        var known = options.map(function (o) { return o.text; });
        var tokens = line2.split(/[\s,，、/|]+/).filter(Boolean);
        if (tokens.length && tokens.every(function (t) { return known.indexOf(t) >= 0; })) continue;
        var last = options[options.length - 1];
        last.text = (last.text ? last.text + ' ' : '') + line2;
      }
    }

    var stem = normSpace(stemParts.join('\n'));

    // 兜底：整行都是 “题干 A.xx B.xx C.xx D.xx” 且前面没拆出选项时，按行内选项再拆一次。
    if (!options.length && stem) {
      // 允许选项字母紧跟在中文或标点后（如 “（ ）。A.xxxB.xxxC.xxx”）。
      var inlineRe = /(^|[^A-Za-z0-9])([A-H])\s*[.、．:：)）]\s*/g;
      var hits = [];
      var im;
      while ((im = inlineRe.exec(stem))) {
        hits.push({
          letter: im[2].toUpperCase(),
          index: im.index + im[1].length,
          end: inlineRe.lastIndex
        });
      }
      if (hits.length >= 2) {
        var newStem = stem.slice(0, hits[0].index).trim();
        var inlineOptions = hits.map(function (h, idx) {
          var end = idx + 1 < hits.length ? hits[idx + 1].index : stem.length;
          return { letter: h.letter, text: stem.slice(h.end, end).trim() };
        });
        stem = newStem;
        options = inlineOptions;
      }
    }

    if (!stem && !options.length) return null;

    var q = { type: type, number: number, stem: stem, options: options };
    q.kind = questionKind(q);
    q.key = questionKey(q);
    return q;
  }

  // 解析大模型返回：优先严格 JSON，其次 “答案：X” 文本兜底。
  function parseAiContent(content) {
    var raw = String(content == null ? '' : content).trim();
    if (!raw) throw new Error('AI 返回为空');

    var text = raw
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    var m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        var obj = JSON.parse(m[0]);
        if (obj && typeof obj === 'object') {
          var ans = obj.answer;
          if (ans === undefined || ans === null) ans = obj.answers;
          if (ans === undefined || ans === null) ans = obj.result;
          if (ans === undefined || ans === null) ans = obj.答案;
          if (Array.isArray(ans)) ans = ans.join('');
          if (ans !== undefined && ans !== null) {
            return {
              answer: String(ans).trim(),
              explain: String(obj.explain || obj.explanation || obj.解析 || '').trim()
            };
          }
        }
      } catch (e) { /* 继续走文本兜底 */ }
    }

    var mm = raw.match(/(?:答案|answer)\s*[:：]\s*([^\r\n]+)/i);
    if (mm) return { answer: mm[1].trim().replace(/^["'“”]|["'“”]$/g, ''), explain: '' };

    return { answer: raw.split(/\r?\n/)[0].trim().replace(/^["'“”]|["'“”]$/g, ''), explain: '' };
  }

  // 把模型答案对应到选项下标（0 开始）。
  function resolveChoiceIndices(q, rawAnswer) {
    var opts = q.options || [];
    var raw = String(rawAnswer == null ? '' : rawAnswer).trim();
    if (!raw) return [];

    var letters = [];
    raw.toUpperCase().replace(/[A-H]/g, function (c) {
      if (letters.indexOf(c) < 0) letters.push(c);
      return c;
    });

    var indices = [];
    function add(i) { if (i >= 0 && i < opts.length && indices.indexOf(i) < 0) indices.push(i); }

    if (!opts.length) {
      return letters
        .map(function (l) { return l.charCodeAt(0) - 65; })
        .sort(function (a, b) { return a - b; });
    }

    letters.forEach(function (l) {
      for (var i = 0; i < opts.length; i++) {
        if (opts[i].letter === l) { add(i); break; }
      }
    });

    if (!indices.length) {
      for (var i = 0; i < opts.length; i++) {
        var ot = normSpace(opts[i].text);
        if (!ot) continue;
        if (raw.indexOf(ot) >= 0 || ot.indexOf(raw) >= 0) add(i);
      }
    }

    if (!indices.length && q.type && q.type.indexOf('判断') >= 0) {
      if (/^(对|正确|是|√|T|true|yes)$/i.test(raw)) {
        for (var a = 0; a < opts.length; a++) {
          if (/^(对|正确|是|√|T|true|yes)$/i.test(normSpace(opts[a].text))) add(a);
        }
      } else if (/^(错|错误|否|×|X|F|false|no)$/i.test(raw)) {
        for (var b = 0; b < opts.length; b++) {
          if (/^(错|错误|否|×|X|F|false|no)$/i.test(normSpace(opts[b].text))) add(b);
        }
      }
    }

    if (!indices.length) {
      // 选项没有按 A-H 标注时的兜底
      letters.forEach(function (l) { add(l.charCodeAt(0) - 65); });
    }

    return indices.sort(function (x, y) { return x - y; });
  }

  function buildMessages(q) {
    var kind = q.kind || questionKind(q);
    var typeLabel = kind === 'multi' ? '多选题' : kind === 'single' ? (q.type || '单选题') : (q.type || '填空题/简答题');

    var system = [
      '你是在线考试答题助手。请根据题目与选项给出最准确的答案。',
      '要求：',
      '1. 单选题：从选项中选择唯一正确项，answer 填选项字母（如 "D"）。',
      '2. 多选题：选出所有正确项，answer 填连续字母（如 "ACD"）。',
      '3. 判断题：answer 填 "对" 或 "错"（若选项是字母，也可以填对应字母）。',
      '4. 填空题/简答题/论述题：answer 填答案正文；若有多个空，按顺序用 ||| 分隔。',
      '5. 只输出一个 JSON 对象，不要输出 Markdown 代码块或其它文字，格式：{"answer":"...","explain":"不超过80字的简要解析"}'
    ].join('\n');

    var lines = ['题型：' + typeLabel, '题目：' + q.stem];
    if (q.options && q.options.length) {
      lines.push('选项：');
      q.options.forEach(function (o) { lines.push(o.letter + '. ' + o.text); });
    }

    return [
      { role: 'system', content: system },
      { role: 'user', content: lines.join('\n') }
    ];
  }

  // 构造 /chat/completions 请求体；开启联网搜索时声明 DeepSeek 服务端联网工具。
  function buildChatPayload(settings, q, useWebSearch) {
    var payload = {
      model: settings.model,
      messages: buildMessages(q),
      temperature: FIXED_TEMPERATURE,
      max_tokens: FIXED_MAX_TOKENS,
      stream: false
    };
    if (settings.reasoningEffort && settings.reasoningEffort !== 'default') {
      payload.reasoning_effort = settings.reasoningEffort;
    }
    if (useWebSearch) {
      payload.tools = [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }];
    }
    return payload;
  }

  // 从响应里判断模型这一步是否真的发起了联网搜索，并收集搜索词与来源。
  function detectWebSearchInfo(data) {
    var info = { used: false, queries: [], sources: [], citations: 0 };
    var message = data && data.choices && data.choices[0] && data.choices[0].message;
    if (!message) return info;
    var seen = {};
    function addSource(title, url) {
      var u = String(url || '').trim();
      if (!u || seen[u]) return;
      seen[u] = true;
      info.sources.push({ title: String(title || '').trim(), url: u });
    }
    if (Array.isArray(message.server_tool_calls)) {
      message.server_tool_calls.forEach(function (step) {
        var calls = step && Array.isArray(step.calls) ? step.calls : [];
        calls.forEach(function (c) {
          if (!c || (c.type !== 'deepseek_web_search' && c.type !== 'deepseek_read_url')) return;
          info.used = true;
          if (c.action && Array.isArray(c.action.queries)) {
            c.action.queries.forEach(function (q) {
              var qs = String(q == null ? '' : q).trim();
              if (qs && info.queries.indexOf(qs) < 0) info.queries.push(qs);
            });
          }
          if (Array.isArray(c.sources)) {
            c.sources.forEach(function (s) { if (s) addSource(s.title, s.url); });
          }
        });
      });
    }
    if (Array.isArray(message.annotations)) {
      message.annotations.forEach(function (a) {
        if (!a || a.type !== 'url_citation') return;
        info.used = true;
        info.citations += 1;
        var uc = a.url_citation || {};
        addSource(uc.title, uc.url);
      });
    }
    return info;
  }

  // 判断错误是否因为接口/模型不支持服务端联网工具，用于回退到不联网请求。
  function isWebSearchUnsupportedError(status, text) {
    if (status !== 400 && status !== 404 && status !== 422) return false;
    var raw = String(text == null ? '' : text);
    var msg = '';
    try {
      var j = JSON.parse(raw);
      if (j && j.error) msg = j.error.message || j.error.msg || (typeof j.error === 'string' ? j.error : JSON.stringify(j.error));
      else if (j && j.message) msg = j.message;
    } catch (e) { /* 非 JSON 时用原文匹配 */ }
    if (!msg) msg = raw;
    if (/deepseek_web_search|deepseek_read_url|web_search/i.test(msg)) return true;
    return /\btools?\b/i.test(msg) && /(unsupported|not\s+support|not\s+allowed|unknown|unrecognized|invalid|unexpected|not\s+available|不支持|无法识别|未知)/i.test(msg);
  }

  // 首页“本次是否联网”的展示文案；info 为 null 表示当前还没有作答结果。
  function searchStatusView(info, enabled, unsupported) {
    if (info) {
      if (info.fallback || (unsupported && !info.used && !info.requested)) {
        return { text: '本次未联网：接口不支持，已回退为不联网', cls: 'warn', title: info.error || '' };
      }
      if (info.used) {
        var n = (info.sources || []).length;
        return {
          text: '本次已联网搜索' + (n ? '（' + n + ' 个来源）' : ''),
          cls: 'used',
          title: info.queries && info.queries.length ? '搜索词：' + info.queries.join('；') : ''
        };
      }
      if (info.requested) return { text: '本次未联网：模型未发起搜索', cls: 'none', title: '' };
      return { text: '本次未联网：未开启联网搜索', cls: 'none', title: '' };
    }
    if (unsupported) return { text: '联网搜索：接口不支持，已回退为不联网', cls: 'warn', title: '' };
    return enabled
      ? { text: '联网搜索：已开启，等待作答', cls: 'none', title: '' }
      : { text: '联网搜索：未开启', cls: 'none', title: '' };
  }

  // ---------------------------------------------------------------------------
  // 存储与网络
  // ---------------------------------------------------------------------------

  var runtimeMem = null;

  function loadSettings() {
    var raw = null;
    try { if (typeof GM_getValue === 'function') raw = GM_getValue(STORE_KEY, null); } catch (e) { /* ignore */ }
    if (raw == null) {
      try { if (typeof localStorage !== 'undefined') raw = localStorage.getItem(STORE_KEY); } catch (e2) { /* ignore */ }
    }
    var obj = {};
    if (raw) {
      try { obj = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e3) { obj = {}; }
    }
    return normalizeSettings(obj);
  }

  function saveSettings(s) {
    var raw = JSON.stringify(s);
    try { if (typeof GM_setValue === 'function') GM_setValue(STORE_KEY, raw); } catch (e) { /* ignore */ }
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(STORE_KEY, raw); } catch (e2) { /* ignore */ }
  }

  function normalizeSettings(o) {
    var s = Object.assign({}, DEFAULT_SETTINGS, o || {});
    if (!PROVIDERS[s.provider]) s.provider = 'custom';
    s.baseUrl = String(s.baseUrl || '').trim()
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/i, '');
    s.apiKey = String(s.apiKey || '').trim();
    s.model = String(s.model || '').trim();
    s.reasoningEffort = REASONING_LEVELS.indexOf(String(s.reasoningEffort || 'default')) >= 0
      ? String(s.reasoningEffort || 'default')
      : 'default';
    s.webSearch = !!s.webSearch;
    // 旧版 cooldownSeconds 是“作答前等待”，迁移为“作答后停留”。
    var src = o || {};
    var dwellRaw = src.dwellSeconds != null ? src.dwellSeconds : src.cooldownSeconds;
    s.dwellSeconds = clampSeconds(dwellRaw, 3);
    s.randomDwell = !!src.randomDwell;
    s.dwellMinSeconds = clampSeconds(src.dwellMinSeconds, s.dwellSeconds);
    s.dwellMaxSeconds = clampSeconds(src.dwellMaxSeconds, s.dwellSeconds + 5);
    if (s.dwellMinSeconds > s.dwellMaxSeconds) {
      var tmp = s.dwellMinSeconds;
      s.dwellMinSeconds = s.dwellMaxSeconds;
      s.dwellMaxSeconds = tmp;
    }
    return s;
  }

  function clampSeconds(value, fallback) {
    var n = parseInt(value, 10);
    if (isNaN(n)) n = fallback;
    return Math.max(0, Math.min(120, n));
  }

  function getDwellConfig() {
    var s = state.settings || {};
    var fixed = clampSeconds(s.dwellSeconds, 3);
    var random = !!s.randomDwell;
    var min = clampSeconds(s.dwellMinSeconds, fixed);
    var max = clampSeconds(s.dwellMaxSeconds, fixed);
    if (min > max) {
      var tmp = min;
      min = max;
      max = tmp;
    }
    return { fixed: fixed, random: random, min: min, max: max };
  }

  function chooseDwellSeconds() {
    var c = getDwellConfig();
    if (!c.random) return c.fixed;
    return Math.floor(c.min + Math.random() * (c.max - c.min + 1));
  }

  function loadRuntime() {
    var def = { running: false, lastAttemptKey: '', dwellUntil: 0, dwellKey: '', dwellSeconds: 0 };
    var raw = runtimeMem;
    try { if (raw == null && typeof sessionStorage !== 'undefined') raw = sessionStorage.getItem(RUNTIME_KEY); } catch (e) { /* ignore */ }
    if (!raw) return def;
    try {
      var o = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return {
        running: !!o.running,
        lastAttemptKey: '',
        dwellUntil: 0,
        dwellKey: '',
        dwellSeconds: 0
      };
    } catch (e2) { return def; }
  }

  function saveRuntime() {
    var raw = JSON.stringify({
      running: !!state.auto.running
    });
    runtimeMem = raw;
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(RUNTIME_KEY, raw); } catch (e) { /* ignore */ }
  }

  function loadPanelState() {
    var def = { minimized: false, left: null, top: null };
    try {
      if (typeof sessionStorage !== 'undefined') {
        var raw = sessionStorage.getItem(PANEL_KEY);
        if (raw) {
          var o = JSON.parse(raw);
          return {
            minimized: !!o.minimized,
            left: typeof o.left === 'number' ? o.left : null,
            top: typeof o.top === 'number' ? o.top : null
          };
        }
      }
    } catch (e) { /* ignore */ }
    return def;
  }

  function savePanelState() {
    if (!ui.host || !state.panel) return;
    try {
      var rect = ui.host.getBoundingClientRect();
      state.panel.minimized = ui.panel.classList.contains('collapsed');
      state.panel.left = Math.round(rect.left);
      state.panel.top = Math.round(rect.top);
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(PANEL_KEY, JSON.stringify(state.panel));
      }
    } catch (e) { /* ignore */ }
  }

  function joinUrl(base, path) {
    return String(base || '').replace(/\/+$/, '') + path;
  }

  function gmRequest(opts) {
    return new Promise(function (resolve, reject) {
      var fn = null;
      if (typeof GM_xmlhttpRequest === 'function') fn = GM_xmlhttpRequest;
      else if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') fn = GM.xmlHttpRequest.bind(GM);

      if (fn) {
        fn({
          method: opts.method || 'GET',
          url: opts.url,
          headers: opts.headers || {},
          data: opts.data,
          timeout: opts.timeout || 60000,
          onload: function (res) { resolve({ status: res.status, text: res.responseText }); },
          onerror: function (err) { reject(new Error('网络请求失败' + (err && err.error ? '：' + err.error : ''))); },
          ontimeout: function () { reject(new Error('请求超时')); }
        });
        return;
      }

      fetch(opts.url, {
        method: opts.method || 'GET',
        headers: opts.headers || {},
        body: opts.data
      }).then(function (r) {
        return r.text().then(function (t) { resolve({ status: r.status, text: t }); });
      }).catch(function (e) { reject(e); });
    });
  }

  function apiError(res) {
    var msg = '';
    try {
      var j = JSON.parse(res.text);
      if (j && j.error) msg = j.error.message || j.error.msg || JSON.stringify(j.error);
      else if (j && j.message) msg = j.message;
    } catch (e) { /* ignore */ }
    if (!msg) msg = String(res.text || '').slice(0, 200);
    return 'HTTP ' + res.status + (msg ? '：' + msg : '');
  }

  function webSupportKey(settings) {
    return String(settings.baseUrl || '').replace(/\/+$/, '') + '|' + String(settings.model || '');
  }

  function sendChatRequest(settings, q, useWebSearch) {
    var payload = buildChatPayload(settings, q, useWebSearch);
    return gmRequest({
      method: 'POST',
      url: joinUrl(settings.baseUrl, '/chat/completions'),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + settings.apiKey
      },
      data: JSON.stringify(payload),
      timeout: 60000
    });
  }

  function readChatContent(data) {
    var msg = data && data.choices && data.choices[0] && data.choices[0].message;
    var content = msg && msg.content;
    if (Array.isArray(content)) {
      content = content.map(function (p) { return p && p.text ? p.text : ''; }).join('');
    }
    return content;
  }

  // 当前接口/模型不支持联网工具：关闭开关并记住该接口，后续回退为不联网请求。
  function markWebSearchUnsupported(settings, reason) {
    state.searchUnsupportedKey = webSupportKey(settings);
    state.searchUnsupportedMessage = reason || '';
    if (state.settings) state.settings.webSearch = false;
    saveSettings(state.settings || settings);
    if (ui.webSearch) ui.webSearch.checked = false;
    if (ui.searchStatus) renderSearchStatus();
  }

  async function callChat(settings, q) {
    var key = webSupportKey(settings);
    var wantSearch = !!settings.webSearch;
    var rememberedUnsupported = wantSearch && state.searchUnsupportedKey === key;
    if (rememberedUnsupported) wantSearch = false;

    var res = await sendChatRequest(settings, q, wantSearch);
    var fallback = rememberedUnsupported;
    var fallbackReason = rememberedUnsupported ? (state.searchUnsupportedMessage || '') : '';
    if (wantSearch && isWebSearchUnsupportedError(res.status, res.text)) {
      fallbackReason = apiError(res);
      log('接口不支持联网搜索，已回退为不联网：' + fallbackReason);
      markWebSearchUnsupported(settings, fallbackReason);
      res = await sendChatRequest(settings, q, false);
      wantSearch = false;
      fallback = true;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(apiError(res));
    var data = null;
    try { data = JSON.parse(res.text); } catch (e) { throw new Error('接口返回不是合法 JSON'); }
    var content = readChatContent(data);
    if (!content) throw new Error('接口返回中没有 choices[0].message.content');

    var parsed = parseAiContent(content);
    var info = wantSearch
      ? detectWebSearchInfo(data)
      : { used: false, queries: [], sources: [], citations: 0 };
    parsed.search = {
      requested: wantSearch,
      used: info.used,
      fallback: fallback,
      error: fallback ? fallbackReason : '',
      queries: info.queries,
      sources: info.sources,
      citations: info.citations
    };
    return parsed;
  }

  // ---------------------------------------------------------------------------
  // 页面读取 / 填答 / 切题
  // ---------------------------------------------------------------------------

  function fire(el, type) {
    var doc = el.ownerDocument || document;
    var win = doc.defaultView || window;
    var Evt = (win && win.Event) || Event;
    el.dispatchEvent(new Evt(type, { bubbles: true }));
  }

  function isVisible(el) {
    if (!el || !el.getClientRects) return false;
    try {
      var doc = el.ownerDocument || document;
      var win = doc.defaultView || window;
      var style = win.getComputedStyle(el);
      return el.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    } catch (e) { return false; }
  }

  function getChoiceInputs() {
    var all = document.querySelectorAll('input[type="radio"], input[type="checkbox"]');
    var list = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.disabled) continue;
      if (!isVisible(el)) continue;
      list.push(el);
    }
    return list;
  }

  function getInputLabel(inp) {
    var text = '';
    try {
      if (inp.labels && inp.labels.length) {
        for (var i = 0; i < inp.labels.length; i++) {
          text += ' ' + (inp.labels[i].innerText || inp.labels[i].textContent || '');
        }
      }
    } catch (e) { /* ignore */ }
    if (!text) text = inp.getAttribute ? (inp.getAttribute('aria-label') || '') : '';
    if (!text && inp.parentElement) text = inp.parentElement.innerText || '';
    return normSpace(text);
  }

  function getDocuments() {
    var docs = [document];
    var frames = document.querySelectorAll('iframe');
    for (var i = 0; i < frames.length; i++) {
      try {
        var d = frames[i].contentDocument;
        if (d && d.body) docs.push(d);
      } catch (e) { /* 跨域 iframe 跳过 */ }
    }
    return docs;
  }

  function getTextInputs() {
    var docs = getDocuments();
    var list = [];
    var selector = 'textarea, input[type="text"], input:not([type]), [contenteditable="true"], [contenteditable=""], body[contenteditable="true"]';
    for (var d = 0; d < docs.length; d++) {
      var doc = docs[d];
      var all = [];
      try { all = doc.querySelectorAll(selector); } catch (e) { all = []; }
      var arr = [];
      for (var j = 0; j < all.length; j++) arr.push(all[j]);
      // designMode='on' 的编辑器 iframe 不一定有 contenteditable 属性
      if (doc !== document && doc.body && doc.designMode === 'on' && arr.indexOf(doc.body) < 0) {
        arr.push(doc.body);
      }
      for (var i = 0; i < arr.length; i++) {
        var el = arr[i];
        if (el.disabled || el.readOnly) continue;
        if (!isVisible(el)) continue;
        if (el.isContentEditable) {
          var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
          if (!r || r.height > 500) continue;
        }
        if (list.indexOf(el) < 0) list.push(el);
      }
    }
    // 去掉被其它可编辑元素包含的祖先，避免同一编辑器重复填充
    list = list.filter(function (el) {
      return !list.some(function (other) { return other !== el && other.contains && other.contains(el); });
    });
    return list;
  }

  function readQuestion() {
    if (!document.body) return null;
    var q = null;
    try { q = parseVisibleText(document.body.innerText); } catch (e) { q = null; }
    if (!q) return null;

    var inputs = getChoiceInputs();
    if (inputs.length) {
      if (inputs[0].type === 'checkbox' && q.kind !== 'multi') q.kind = 'multi';
      if (q.kind === 'fill') q.kind = inputs[0].type === 'checkbox' ? 'multi' : 'single';
      if (q.type.indexOf('判断') >= 0) q.kind = 'single';

      if (q.options.length < 2) {
        var letters = 'ABCDEFGH';
        q.options = inputs.map(function (inp, i) {
          var label = getInputLabel(inp);
          return { letter: letters[i] || String(i + 1), text: label || letters[i] || String(i + 1) };
        });
      } else if (q.options.length > inputs.length) {
        q.options = q.options.slice(0, inputs.length);
      }
      q.key = questionKey(q);
    }
    return q;
  }

  function setNativeValue(el, value) {
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      fire(el, 'input');
      fire(el, 'change');
      try { el.blur(); } catch (e) { /* ignore */ }
      return;
    }
    var win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    var proto = el.tagName === 'TEXTAREA'
      ? (win.HTMLTextAreaElement || HTMLTextAreaElement).prototype
      : (win.HTMLInputElement || HTMLInputElement).prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    fire(el, 'input');
    fire(el, 'change');
  }

  function fillTextAnswer(q, raw) {
    var text = String(raw == null ? '' : raw).trim();
    if (!text) return { ok: false, message: 'AI 返回的答案为空' };

    var fields = getTextInputs();
    if (!fields.length) return { ok: false, message: '页面中未找到可填写的输入框（可能是图片/听力或特殊题型）' };

    var parts = text.split(/\s*\|\|\|\s*/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!parts.length) parts = [text];

    fields.forEach(function (f, i) {
      var v = parts.length === 1 ? parts[0] : (parts[i] !== undefined ? parts[i] : '');
      setNativeValue(f, v);
    });

    var filled = fields.some(function (f) {
      var v = f.isContentEditable ? (f.textContent || '') : (f.value || '');
      return normSpace(v).length > 0;
    });
    if (!filled) return { ok: false, message: '填写后输入框仍为空，可能被页面编辑器拦截' };

    return { ok: true, label: text.length > 80 ? text.slice(0, 80) + '…' : text };
  }

  function applyAnswer(q, raw) {
    var kind = q.kind || questionKind(q);
    if (kind === 'fill') return fillTextAnswer(q, raw);

    var inputs = getChoiceInputs();
    if (!inputs.length) return { ok: false, message: '页面中未找到单选/多选控件' };

    var indices = resolveChoiceIndices(q, raw);
    if (!indices.length) return { ok: false, message: '无法把答案“' + raw + '”对应到选项' };

    if (kind !== 'multi') {
      indices = indices.slice(0, 1);
      var target = inputs[indices[0]];
      if (!target) return { ok: false, message: '答案选项超出页面选项范围' };
      if (!target.checked) target.click();
      if (!target.checked) {
        target.checked = true;
        fire(target, 'change');
        fire(target, 'input');
      }
    } else {
      indices.forEach(function (idx) {
        var inp = inputs[idx];
        if (!inp) return;
        if (!inp.checked) inp.click();
        if (!inp.checked) {
          inp.checked = true;
          fire(inp, 'change');
          fire(inp, 'input');
        }
      });
      // 多选：取消未在答案里的选项
      inputs.forEach(function (inp, i) {
        if (indices.indexOf(i) < 0 && inp.checked) inp.click();
      });
    }

    var selected = [];
    inputs.forEach(function (inp, i) { if (inp.checked) selected.push(i); });
    if (!selected.length) return { ok: false, message: '点击选项后未生效，请手动选择' };

    var labels = selected.map(function (i) {
      var o = q.options[i];
      if (o && o.text && o.text !== o.letter) return o.letter + '.' + o.text;
      return o ? o.letter : String.fromCharCode(65 + i);
    });
    return { ok: true, label: labels.join(' / ') };
  }

  function findNextButton() {
    var nodes = document.querySelectorAll('a, button, input[type="button"], input[type="submit"], [role="button"]');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var text = (n.innerText || n.value || '').replace(/\s+/g, '').trim();
      if (text === '下一题' && isVisible(n)) return n;
    }
    return null;
  }

  function isDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    var cls = typeof el.className === 'string' ? el.className : '';
    return /(^|[\s_-])disabled($|[\s_-])/i.test(cls);
  }

  // ---------------------------------------------------------------------------
  // 防切屏：只拦截 switchEvent 上报，keepalive 等其余请求全部放行
  // ---------------------------------------------------------------------------

  function noteSwitchBlocked() {
    state.shieldSeen = true;
    try { updateShieldStatus(); } catch (e) { /* UI 可能尚未挂载 */ }
  }

  function hasSwitchGuard() {
    if (state.shieldSeen || state.shieldGuard) return true;
    try {
      var scripts = document.scripts || [];
      for (var i = 0; i < scripts.length; i++) {
        var src = scripts[i].src || '';
        if (/online_exam_guard/i.test(src)) { state.shieldGuard = true; return true; }
        var txt = scripts[i].textContent || '';
        if (txt.indexOf('switchEvent') >= 0) { state.shieldGuard = true; return true; }
      }
    } catch (e) { /* ignore */ }
    try {
      var pw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
      if (pw && (pw.ExamGuard || pw.online_exam_guard)) { state.shieldGuard = true; return true; }
    } catch (e2) { /* ignore */ }
    return false;
  }

  function installSwitchBlock() {
    var pageWindow = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

    try {
      var proto = pageWindow.XMLHttpRequest && pageWindow.XMLHttpRequest.prototype;
      if (proto && !proto.__ameqpBlockSwitchPatched) {
        var origOpen = proto.open;
        var origSend = proto.send;
        proto.open = function (method, url) {
          this.__ameqpBlockSwitch = isSwitchReport(url);
          return origOpen.apply(this, arguments);
        };
        proto.send = function () {
          if (this.__ameqpBlockSwitch) {
            noteSwitchBlocked();
            return;
          }
          return origSend.apply(this, arguments);
        };
        proto.__ameqpBlockSwitchPatched = true;
      }
    } catch (e) { /* ignore */ }

    try {
      if (pageWindow && typeof pageWindow.fetch === 'function' && !pageWindow.fetch.__ameqpBlockSwitchPatched) {
        var origFetch = pageWindow.fetch;
        var wrappedFetch = function (input) {
          if (isSwitchReport(input)) {
            noteSwitchBlocked();
            var Resp = pageWindow.Response || Response;
            return Promise.resolve(new Resp(
              '{"State":"OK","switchCount":0,"switchLimit":3,"exceeded":false}',
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            ));
          }
          return origFetch.apply(this, arguments);
        };
        wrappedFetch.__ameqpBlockSwitchPatched = true;
        pageWindow.fetch = wrappedFetch;
      }
    } catch (e2) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // UI 与业务状态
  // ---------------------------------------------------------------------------

  var state = {
    settings: null,
    busy: false,
    lastError: '',
    currentKey: '',
    lastAnswer: null,
    lastSearch: null,
    searchUnsupportedKey: '',
    searchUnsupportedMessage: '',
    auto: null,
    models: [],
    panel: null,
    shieldSeen: false,
    shieldGuard: false,
    mounting: false,
    examMode: false
  };

  var ui = {};
  var logs = [];
  var nextWaiting = false;

  function log(msg, cls) {
    logs.push({ t: new Date().toLocaleTimeString('zh-CN', { hour12: false }), msg: String(msg), cls: cls || '' });
    if (logs.length > 200) logs.shift();
    renderLogs();
  }

  function truncate(s, n) {
    s = normSpace(s);
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function $(id) { return ui.root.getElementById(id); }

  function css() {
    return `
:host { all: initial; font: 12px/1.55 -apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif; color: #263249; }
* { box-sizing: border-box; }
.panel { display: flex; flex-direction: column; width: 244px; max-width: calc(100vw - 16px); max-height: calc(100dvh - 16px); background: #fff; border: 1px solid #dce2ee; border-radius: 13px; box-shadow: 0 5px 24px #25365424; overflow: hidden; }
.panel.collapsed .statusbar, .panel.collapsed .tabs, .panel.collapsed .body, .panel.collapsed footer { display: none; }
.hdr { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 12px; background: #f3f5ff; cursor: move; touch-action: none; user-select: none; }
.head-text { min-width: 0; }
.title { font-size: 13.5px; font-weight: 700; line-height: 1.35; color: #263249; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ver { display: block; font-size: 10.5px; color: #6a7588; line-height: 1.4; }
.icon-btn { border: 0; background: transparent; color: #263249; padding: 1px 7px; border-radius: 7px; cursor: pointer; font-size: 19px; line-height: 1; flex: none; }
.icon-btn:hover { background: #e8ecf8; }
.statusbar { display: flex; flex-shrink: 0; align-items: center; gap: 5px; padding: 6px 12px 0; font-size: 11px; color: #6a7588; white-space: nowrap; }
.status-text.warn { color: #b45309; font-weight: 600; cursor: pointer; text-decoration: underline; }
.status-text.error { color: #d92d20; }
.shield-status { margin-left: auto; font-size: 11px; font-weight: 600; white-space: nowrap; }
.shield-status.blocked { color: #15803d; }
.shield-status.none { color: #6a7588; font-weight: 500; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: #f59e0b; flex: none; }
.dot.ok { background: #10b981; } .dot.busy { background: #5965da; } .dot.error { background: #d92d20; }
.tabs { position: relative; display: grid; grid-template-columns: 1fr 1fr 1fr; flex-shrink: 0; margin: 6px 10px 0; padding: 3px; border-radius: 9px; background: #eef1f7; }
.tab { position: relative; z-index: 1; border: 0; background: transparent; padding: 5px 0; border-radius: 6px; cursor: pointer; font: inherit; font-size: 12px; color: #6a7588; }
.tab.active { color: #4e59c5; font-weight: 700; }
.tab-thumb { position: absolute; left: 3px; top: 3px; bottom: 3px; width: calc((100% - 6px) / 3); background: #fff; border-radius: 6px; box-shadow: 0 1px 4px #26324918; transition: transform .18s ease; }
.tabs[data-tab="logs"] .tab-thumb { transform: translateX(100%); }
.tabs[data-tab="settings"] .tab-thumb { transform: translateX(200%); }
.body { min-height: 0; padding: 8px 10px 6px; overflow-y: auto; overscroll-behavior: contain; }
.body::-webkit-scrollbar, .logbox::-webkit-scrollbar { width: 6px; height: 6px; }
.body::-webkit-scrollbar-track, .logbox::-webkit-scrollbar-track { background: transparent; }
.body::-webkit-scrollbar-thumb, .logbox::-webkit-scrollbar-thumb { background: #cdd3e2; border-radius: 6px; }
.body:hover::-webkit-scrollbar-thumb, .body:focus-within::-webkit-scrollbar-thumb, .logbox:hover::-webkit-scrollbar-thumb { background: #a6afc5; }
.body::-webkit-scrollbar-button, .logbox::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
@supports not selector(::-webkit-scrollbar) { .body, .logbox { scrollbar-width: thin; scrollbar-color: #cdd3e2 transparent; } .body:hover, .body:focus-within, .logbox:hover { scrollbar-color: #a6afc5 transparent; } }
.pane[hidden] { display: none; }
.card { margin-bottom: 8px; padding: 0; border: 0; background: transparent; }
.cap { display: flex; justify-content: space-between; gap: 6px; margin-bottom: 3px; font-size: 11px; font-weight: 500; color: #6a7588; }
#qStem { font-size: 12px; color: #263249; white-space: pre-wrap; word-break: break-word; max-height: 84px; overflow-y: auto; }
.answer-card { padding: 6px 8px; background: #f5f6ff; border: 1px solid #e3e7fa; border-radius: 8px; }
#ansMain { font-size: 14px; font-weight: 700; color: #4e59c5; white-space: pre-wrap; word-break: break-word; max-height: 64px; overflow-y: auto; }
#ansExplain { margin-top: 2px; font-size: 11px; color: #6a7588; white-space: pre-wrap; word-break: break-word; max-height: 48px; overflow-y: auto; }
.search-status { margin-top: 4px; padding-top: 4px; border-top: 1px dashed #dfe4f5; font-size: 10.5px; line-height: 1.45; color: #6a7588; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.search-status.used { color: #15803d; font-weight: 600; }
.search-status.warn { color: #b45309; font-weight: 600; }
.btn-row { display: flex; gap: 7px; margin: 8px 0 6px; }
.btn { flex: 1; border: 0; border-radius: 7px; padding: 6px 10px; font: inherit; font-weight: 500; cursor: pointer; background: #eef1f7; color: #263249; }
.btn:hover { background: #e5e9f5; }
.btn.primary { flex: 1.3; background: #5965da; color: #fff; }
.btn.primary:hover { background: #4d59c9; }
.btn.auto { width: 100%; margin-bottom: 5px; }
.btn.auto.running { background: #fff1f0; color: #c62828; }
.btn.auto.running:hover { background: #ffe4e1; }
.btn:disabled { opacity: .5; cursor: default; }
#autoHint { margin: 1px 2px 6px; font-size: 10.5px; color: #6a7588; min-height: 14px; }
.hint { margin-top: 2px; font-size: 10.5px; color: #6a7588; }
.field { margin-bottom: 7px; }
.field > label.cap { display: block; margin-bottom: 3px; }
.field input[type=text], .field input[type=password], .field input[type=number], .field select { display: block; width: 100%; font: inherit; padding: 5px 7px; border: 1px solid #dce2ee; border-radius: 6px; color: #263249; background: #fff; outline: none; }
.field input:focus, .field select:focus { border-color: #5965da; box-shadow: 0 0 0 2px rgba(89,101,218,.15); }
.row2 { display: flex; gap: 6px; align-items: center; }
.row2 > * { flex: 1; min-width: 0; }
.row2 > .key-eye, .row2 > .linkbtn, .row2 > .tilde { flex: none; }
.tilde { color: #6a7588; }
.random-row { display: flex; align-items: center; gap: 5px; margin-top: 6px; font-size: 11px; color: #263249; cursor: pointer; }
.key-eye { display: flex; align-items: center; gap: 3px; font-size: 11px; color: #5965da; white-space: nowrap; cursor: pointer; }
.linkbtn { border: 0; background: #eef1f7; color: #263249; border-radius: 7px; padding: 5px 8px; font: inherit; cursor: pointer; white-space: nowrap; }
.linkbtn:hover { background: #e5e9f5; }
.linkbtn:disabled { opacity: .5; cursor: default; }
.test-status { margin-top: 4px; min-height: 16px; font-size: 11px; color: #6a7588; }
.test-status.ok { color: #15803d; } .test-status.err { color: #d92d20; } .test-status.busy { color: #5965da; }
.logbox { height: 150px; overflow-y: auto; background: #f7f8fc; border: 1px solid #eef0f6; color: #334155; border-radius: 8px; padding: 6px 8px; font: 10.5px/1.5 ui-monospace,Consolas,monospace; white-space: pre-wrap; word-break: break-all; }
.logline { margin-bottom: 1px; }
.logline.err { color: #c62828; } .logline.ok { color: #15803d; }
.muted { color: #6a7588; font-size: 11px; }
footer { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-top: 1px solid #edf0f5; color: #6a7588; font-size: 11px; }
footer a { display: inline-flex; align-items: center; gap: 4px; color: #5965da; text-decoration: none; min-height: 28px; }
footer a:hover { text-decoration: underline; }
footer svg { fill: currentColor; flex-shrink: 0; }
[hidden] { display: none !important; }
`;
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v == null) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'html') node.innerHTML = v;
        else if (k === 'style') node.style.cssText = v;
        else if (k === 'list') node.setAttribute('list', v);
        else node.setAttribute(k, v);
      });
    }
    (children || []).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function buildUI() {
    var host = document.createElement('div');
    host.id = 'ameqp-ai-root';
    var pos = state.panel || { minimized: false, left: null, top: null };
    var hostStyle = 'position:fixed;z-index:2147483646;';
    if (typeof pos.left === 'number' && typeof pos.top === 'number') {
      var maxLeft = Math.max(0, window.innerWidth - 60);
      var maxTop = Math.max(0, window.innerHeight - 36);
      pos.left = Math.min(Math.max(0, pos.left), maxLeft);
      pos.top = Math.min(Math.max(0, pos.top), maxTop);
      hostStyle += 'left:' + pos.left + 'px;top:' + pos.top + 'px;';
    } else {
      hostStyle += 'top:62px;right:10px;';
    }
    host.style.cssText = hostStyle;
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    ui.host = host;
    ui.root = root;
    ui.shadow = root;

    root.appendChild(el('style', { text: css() }));
    var panel = el('div', { class: 'panel' + (pos.minimized ? ' collapsed' : '') });

    // 头部
    var btnMin = el('button', { class: 'icon-btn', id: 'fold', title: pos.minimized ? '展开' : '最小化', text: '−' });
    var statusDot = el('span', { class: 'dot' });
    var statusText = el('span', { id: 'statusText', class: 'status-text warn', text: '配置 API' });
    var shieldStatus = el('span', { id: 'shieldStatus', class: 'shield-status none', text: '无切屏限制' });
    var header = el('div', { class: 'hdr' }, [
      el('div', { class: 'head-text' }, [
        el('div', { class: 'title', text: 'AMEQP AI 助手' }),
        el('span', { class: 'ver', text: 'v' + VERSION })
      ]),
      btnMin
    ]);
    var statusbar = el('div', { class: 'statusbar' }, [statusDot, statusText, shieldStatus]);

    // 标签页
    var tabDefs = [['answer', '作答'], ['logs', '日志'], ['settings', '设置']];
    var tabBar = el('div', { class: 'tabs', 'data-tab': 'answer' });
    tabBar.appendChild(el('span', { class: 'tab-thumb', 'aria-hidden': 'true' }));
    var tabBtns = {};
    tabDefs.forEach(function (d, i) {
      var b = el('button', { class: 'tab' + (i === 0 ? ' active' : ''), 'data-tab': d[0], text: d[1] });
      tabBtns[d[0]] = b;
      tabBar.appendChild(b);
    });

    // ---- 作答 pane ----
    var qTypeText = el('span', { id: 'qType', text: '未检测到题目' });
    var qNumText = el('span', { id: 'qNum', text: '' });
    var qStem = el('div', { id: 'qStem', text: '正在读取当前页面…' });
    var ansMain = el('div', { id: 'ansMain', text: '—' });
    var ansExplain = el('div', { id: 'ansExplain', text: '' });
    var searchStatus = el('div', { id: 'searchStatus', class: 'search-status none', text: '联网搜索：未开启' });
    var btnAnswer = el('button', { class: 'btn primary', id: 'btnAnswer', text: '作答' });
    var btnNext = el('button', { class: 'btn', id: 'btnNext', text: '下一题' });
    var btnAuto = el('button', { class: 'btn auto', id: 'btnAuto', text: '▶ 自动作答' });
    var autoHint = el('div', { id: 'autoHint' });
    var hint = el('div', { class: 'hint', text: '提示：AI 答案请自行核对；交卷始终需要手动。' });

    var answerPane = el('section', { class: 'pane', 'data-pane': 'answer' }, [
      el('div', { class: 'card answer-card' }, [
        el('div', { class: 'cap' }, ['AI 答案', el('span', { class: 'muted', text: '由当前题目生成' })]),
        ansMain,
        ansExplain,
        searchStatus
      ]),
      el('div', { class: 'btn-row' }, [btnAnswer, btnNext]),
      btnAuto,
      el('div', { class: 'card' }, [
        el('div', { class: 'cap' }, [qTypeText, qNumText]),
        qStem
      ]),
      autoHint,
      hint
    ]);

    // ---- 日志 pane ----
    var logBox = el('div', { class: 'logbox', id: 'logBox' });
    var btnClearLog = el('button', { class: 'linkbtn', text: '清空日志', style: 'margin-bottom:6px;' });
    var logsPane = el('section', { class: 'pane', 'data-pane': 'logs', hidden: true }, [btnClearLog, logBox]);

    // ---- 设置 pane ----
    var providerSel = el('select', { id: 'setProvider' }, [
      el('option', { value: 'deepseek', text: 'DeepSeek 官方' }),
      el('option', { value: 'custom', text: '自定义 OpenAI 兼容接口' })
    ]);
    var baseInput = el('input', { type: 'text', id: 'setBaseUrl', placeholder: 'https://api.deepseek.com/v1' });
    var keyInput = el('input', { type: 'password', id: 'setApiKey', placeholder: 'sk-...' });
    var keyEye = el('input', { type: 'checkbox', id: 'setKeyEye' });
    var modelSelect = el('select', { id: 'setModel' });
    var modelCustom = el('input', { type: 'text', id: 'setModelCustom', placeholder: '输入模型名称', hidden: true });
    var reasoningSel = el('select', { id: 'setReasoning' }, [
      el('option', { value: 'default', text: '默认（不传）' }),
      el('option', { value: 'low', text: '低 (low)' }),
      el('option', { value: 'medium', text: '中 (medium)' }),
      el('option', { value: 'high', text: '高 (high)' })
    ]);
    var webSearchCheckbox = el('input', { type: 'checkbox', id: 'setWebSearch' });
    var dwellInput = el('input', { type: 'number', id: 'setDwell', min: '0', max: '120', step: '1', inputmode: 'numeric' });
    var randomDwellCheckbox = el('input', { type: 'checkbox', id: 'setRandomDwell' });
    var dwellMinInput = el('input', { type: 'number', id: 'setDwellMin', min: '0', max: '120', step: '1', inputmode: 'numeric', placeholder: '最小秒' });
    var dwellMaxInput = el('input', { type: 'number', id: 'setDwellMax', min: '0', max: '120', step: '1', inputmode: 'numeric', placeholder: '最大秒' });
    var randomDwellRow = el('div', { class: 'row2', id: 'randomDwellRow', hidden: true, style: 'margin-top:5px;' }, [
      dwellMinInput,
      el('span', { class: 'tilde', text: '~' }),
      dwellMaxInput
    ]);
    var randomDwellHint = el('div', { class: 'hint', id: 'randomDwellHint', hidden: true, text: '每次随机取最小~最大之间的整数秒' });
    var btnTest = el('button', { class: 'linkbtn', id: 'btnTest', text: '测试接口' });
    var btnModels = el('button', { class: 'linkbtn', id: 'btnModels', text: '拉取模型' });
    var testStatus = el('div', { class: 'test-status', id: 'testStatus', text: '未检测' });
    var btnSave = el('button', { class: 'btn primary', id: 'btnSave', text: '保存配置' });

    var settingsPane = el('section', { class: 'pane', 'data-pane': 'settings', hidden: true }, [
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '选择提供商' }),
        providerSel
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '接口地址' }),
        baseInput
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: 'API Key' }),
        el('div', { class: 'row2' }, [
          keyInput,
          el('label', { class: 'key-eye' }, [keyEye, '显示'])
        ])
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '模型' }),
        el('div', { class: 'row2' }, [modelSelect, btnModels]),
        modelCustom
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '思考等级' }),
        reasoningSel
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '联网搜索' }),
        el('label', { class: 'random-row' }, [webSearchCheckbox, '启用联网搜索']),
        el('div', { class: 'hint', text: '需接口支持 DeepSeek 联网工具（如 deepseek-flash 模型）；模型自行决定是否搜索，接口不支持时自动回退为不联网' })
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '作答后停留（秒）' }),
        dwellInput,
        el('div', { class: 'hint', text: '默认 3；填 0 关闭停留，作答后直接下一题' }),
        el('label', { class: 'random-row' }, [randomDwellCheckbox, '随机停留时间']),
        randomDwellRow,
        randomDwellHint
      ]),
      el('div', { class: 'field' }, [
        btnTest,
        testStatus
      ]),
      btnSave
    ]);

    var GH_ICON = '<svg aria-hidden="true" focusable="false" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 16 16"><path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656"/></svg>';
    var footer = el('footer', {}, [
      el('span', { text: '© 2026 DreamYuande' }),
      el('a', {
        href: 'https://github.com/DreamYuande/ameqp-exam-assistant',
        target: '_blank',
        rel: 'noopener noreferrer',
        title: '在新标签页打开 GitHub 项目主页',
        html: GH_ICON + '<span>GitHub</span>'
      })
    ]);
    var body = el('div', { class: 'body' }, [answerPane, logsPane, settingsPane]);
    panel.appendChild(header);
    panel.appendChild(statusbar);
    panel.appendChild(tabBar);
    panel.appendChild(body);
    panel.appendChild(footer);
    root.appendChild(panel);
    document.body.appendChild(host);

    ui.panel = panel;
    ui.header = header;
    ui.btnMin = btnMin;
    ui.statusDot = statusDot;
    ui.statusText = statusText;
    ui.shieldStatus = shieldStatus;
    ui.tabBar = tabBar;
    ui.tabBtns = tabBtns;
    ui.panes = { answer: answerPane, logs: logsPane, settings: settingsPane };
    ui.qType = qTypeText;
    ui.qNum = qNumText;
    ui.qStem = qStem;
    ui.ansMain = ansMain;
    ui.ansExplain = ansExplain;
    ui.searchStatus = searchStatus;
    ui.btnAnswer = btnAnswer;
    ui.btnNext = btnNext;
    ui.btnAuto = btnAuto;
    ui.autoHint = autoHint;
    ui.logBox = logBox;
    ui.provider = providerSel;
    ui.baseUrl = baseInput;
    ui.apiKey = keyInput;
    ui.keyEye = keyEye;
    ui.modelSelect = modelSelect;
    ui.modelCustom = modelCustom;
    ui.reasoning = reasoningSel;
    ui.webSearch = webSearchCheckbox;
    ui.dwell = dwellInput;
    ui.randomDwell = randomDwellCheckbox;
    ui.dwellMin = dwellMinInput;
    ui.dwellMax = dwellMaxInput;
    ui.randomDwellRow = randomDwellRow;
    ui.randomDwellHint = randomDwellHint;
    ui.testStatus = testStatus;
    ui.btnTest = btnTest;
    ui.btnModels = btnModels;
    ui.btnSave = btnSave;
    ui.btnClearLog = btnClearLog;

    bindUI();
    fillForm();
    renderAnswer();
    renderLogs();
    updateAutoButton();
    updateHeaderStatus();
    setBusyUI(false);
  }

  function enableDrag(handle) {
    var drag = null;

    handle.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('.icon-btn')) return;
      var rect = ui.host.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top };
      ui.host.style.left = rect.left + 'px';
      ui.host.style.top = rect.top + 'px';
      ui.host.style.right = 'auto';
      try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      e.preventDefault();
    });

    handle.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var x = drag.left + (e.clientX - drag.x);
      var y = drag.top + (e.clientY - drag.y);
      var width = ui.panel.getBoundingClientRect().width || 300;
      var maxX = Math.max(0, window.innerWidth - Math.min(width, window.innerWidth));
      var maxY = Math.max(0, window.innerHeight - 36);
      ui.host.style.left = Math.min(Math.max(0, x), maxX) + 'px';
      ui.host.style.top = Math.min(Math.max(0, y), maxY) + 'px';
      e.preventDefault();
    });

    function end(e) {
      if (!drag) return;
      drag = null;
      try { handle.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      savePanelState();
    }

    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }

  function switchTab(tab) {
    if (!ui.panes) return;
    Object.keys(ui.panes).forEach(function (k) { ui.panes[k].hidden = k !== tab; });
    Object.keys(ui.tabBtns).forEach(function (k) { ui.tabBtns[k].classList.toggle('active', k === tab); });
    if (ui.tabBar) ui.tabBar.setAttribute('data-tab', tab);
  }

  function bindUI() {
    ui.btnMin.addEventListener('click', function () {
      var minimized = !ui.panel.classList.contains('collapsed');
      ui.panel.classList.toggle('collapsed', minimized);
      ui.btnMin.title = minimized ? '展开' : '最小化';
      if (state.panel) state.panel.minimized = minimized;
      savePanelState();
    });
    enableDrag(ui.header);

    ui.tabBar.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.tab') : null;
      if (!btn) return;
      switchTab(btn.getAttribute('data-tab'));
    });

    ui.statusText.addEventListener('click', function () {
      if (!state.settings.apiKey || !state.settings.baseUrl || !state.settings.model) switchTab('settings');
    });

    ui.btnAnswer.addEventListener('click', function () {
      if (state.busy) return;
      if (state.auto.running) stopAuto('已停止自动作答，转为手动');
      applyFormToSettings();
      var q = readQuestion();
      if (!q) { log('未检测到题目，请确认当前在考试作答页', 'err'); return; }
      state.auto.lastAttemptKey = q.key;
      state.auto.dwellKey = '';
      state.auto.dwellUntil = 0;
      saveRuntime();
      runAnswer(q, { auto: false });
    });

    ui.btnNext.addEventListener('click', function () { goNext(false); });
    ui.btnClearLog.addEventListener('click', function () { logs = []; renderLogs(); });
    ui.btnAuto.addEventListener('click', function () { toggleAuto(); });

    ui.provider.addEventListener('change', function () {
      var preset = PROVIDERS[ui.provider.value];
      if (preset) {
        ui.baseUrl.value = preset.baseUrl;
        renderModelSelect(preset.model);
      }
      applyFormToSettings();
    });

    ui.baseUrl.addEventListener('change', applyFormToSettings);
    ui.apiKey.addEventListener('change', applyFormToSettings);
    ui.reasoning.addEventListener('change', applyFormToSettings);
    ui.webSearch.addEventListener('change', function () {
      if (ui.webSearch.checked) state.searchUnsupportedKey = '';
      applyFormToSettings();
    });
    ui.dwell.addEventListener('change', function () {
      applyFormToSettings();
      updateAutoHint();
    });
    ui.randomDwell.addEventListener('change', function () {
      if (ui.randomDwell.checked) {
        if (!ui.dwellMin.value) ui.dwellMin.value = String(state.settings.dwellSeconds);
        if (!ui.dwellMax.value) ui.dwellMax.value = String(Math.min(120, state.settings.dwellSeconds + 3));
      }
      syncRandomDwellRow();
      applyFormToSettings();
      updateAutoHint();
    });
    ui.dwellMin.addEventListener('change', function () {
      applyFormToSettings();
      syncRandomDwellRow();
      updateAutoHint();
    });
    ui.dwellMax.addEventListener('change', function () {
      applyFormToSettings();
      syncRandomDwellRow();
      updateAutoHint();
    });
    ui.modelSelect.addEventListener('change', function () {
      var custom = ui.modelSelect.value === '__custom__';
      ui.modelCustom.hidden = !custom;
      if (custom) {
        if (!ui.modelCustom.value) ui.modelCustom.value = state.settings.model || '';
        ui.modelCustom.focus();
      } else {
        applyFormToSettings();
      }
    });
    ui.modelCustom.addEventListener('change', applyFormToSettings);

    ui.keyEye.addEventListener('change', function () {
      ui.apiKey.type = ui.keyEye.checked ? 'text' : 'password';
    });

    ui.btnSave.addEventListener('click', function () {
      applyFormToSettings();
      log('配置已保存', 'ok');
    });

    ui.btnTest.addEventListener('click', function () { checkModels(false); });
    ui.btnModels.addEventListener('click', function () { checkModels(true); });
  }

  function fillForm() {
    var s = state.settings;
    ui.provider.value = s.provider;
    ui.baseUrl.value = s.baseUrl;
    ui.apiKey.value = s.apiKey;
    renderModelSelect(s.model);
    ui.reasoning.value = s.reasoningEffort || 'default';
    ui.webSearch.checked = !!s.webSearch;
    ui.dwell.value = String(s.dwellSeconds);
    ui.randomDwell.checked = !!s.randomDwell;
    ui.dwellMin.value = String(s.dwellMinSeconds);
    ui.dwellMax.value = String(s.dwellMaxSeconds);
    syncRandomDwellRow();
  }

  function syncRandomDwellRow() {
    if (!ui.randomDwellRow) return;
    var on = !!(ui.randomDwell && ui.randomDwell.checked);
    ui.randomDwellRow.hidden = !on;
    if (ui.randomDwellHint) ui.randomDwellHint.hidden = !on;
  }

  function getSelectedModel() {
    var v = ui.modelSelect.value;
    if (v === '__custom__') return String(ui.modelCustom.value || '').trim();
    return String(v || '').trim();
  }

  function renderModelSelect(preferred) {
    if (!ui.modelSelect) return;
    var sel = ui.modelSelect;
    sel.textContent = '';
    var list = (state.models || []).slice();
    var cur = String(preferred != null ? preferred : (getSelectedModel() || state.settings.model || '')).trim();
    if (cur && list.indexOf(cur) < 0) list.unshift(cur);
    list.forEach(function (id) {
      var opt = document.createElement('option');
      opt.value = id;
      opt.textContent = id;
      sel.appendChild(opt);
    });
    var customOpt = document.createElement('option');
    customOpt.value = '__custom__';
    customOpt.textContent = '手动输入模型…';
    sel.appendChild(customOpt);
    if (cur && list.indexOf(cur) >= 0) {
      sel.value = cur;
      ui.modelCustom.value = cur;
      ui.modelCustom.hidden = true;
    } else if (list.length) {
      sel.value = list[0];
      ui.modelCustom.value = list[0];
      ui.modelCustom.hidden = true;
    } else {
      sel.value = '__custom__';
      ui.modelCustom.value = cur;
      ui.modelCustom.hidden = false;
    }
  }

  function readFormSettings() {
    return normalizeSettings({
      provider: ui.provider.value,
      baseUrl: ui.baseUrl.value,
      apiKey: ui.apiKey.value,
      model: getSelectedModel(),
      reasoningEffort: ui.reasoning.value,
      webSearch: ui.webSearch.checked,
      dwellSeconds: ui.dwell.value,
      randomDwell: ui.randomDwell.checked,
      dwellMinSeconds: ui.dwellMin.value,
      dwellMaxSeconds: ui.dwellMax.value
    });
  }

  function applyFormToSettings() {
    state.settings = readFormSettings();
    saveSettings(state.settings);
    updateHeaderStatus();
    renderSearchStatus();
  }

  function updateAutoHint() {
    if (!ui.autoHint) return;
    var running = !!(state.auto && state.auto.running);
    if (!running) {
      var c = getDwellConfig();
      if (c.random) {
        ui.autoHint.textContent = '开启后作答完成随机停留 ' + c.min + '~' + c.max + ' 秒再进入下一题；最后一题不自动交卷。';
      } else if (c.fixed > 0) {
        ui.autoHint.textContent = '开启后作答完成停留 ' + c.fixed + ' 秒再进入下一题；最后一题不自动交卷。';
      } else {
        ui.autoHint.textContent = '停留已关闭，开启后作答完成立即进入下一题；最后一题不自动交卷。';
      }
      return;
    }
    if (state.busy) { ui.autoHint.textContent = 'AI 思考中…'; return; }
    if (state.auto.dwellKey && state.auto.dwellKey === state.currentKey) {
      var remain = Math.ceil((state.auto.dwellUntil - Date.now()) / 1000);
      if (remain > 0) {
        var how = state.settings && state.settings.randomDwell ? '随机停留 ' : '停留 ';
        ui.autoHint.textContent = '已作答，' + how + state.auto.dwellSeconds + ' 秒（剩余 ' + remain + 's）…';
        return;
      }
      ui.autoHint.textContent = '准备进入下一题…';
      return;
    }
    ui.autoHint.textContent = '自动作答进行中';
  }

  function updateAutoButton() {
    if (!ui.btnAuto) return;
    var running = !!(state.auto && state.auto.running);
    ui.btnAuto.textContent = running ? '■ 停止自动作答' : '▶ 自动作答';
    ui.btnAuto.classList.toggle('running', running);
    updateAutoHint();
  }

  function stopAuto(reason) {
    state.auto.running = false;
    state.auto.dwellKey = '';
    state.auto.dwellUntil = 0;
    state.auto.dwellSeconds = 0;
    saveRuntime();
    updateAutoButton();
    if (reason) log(reason);
    updateHeaderStatus();
  }

  function startAuto() {
    if (state.busy) {
      log('AI 正在思考中，请稍候再开启自动作答');
      return;
    }
    var s = state.settings;
    if (!s.baseUrl || !s.apiKey || !s.model) {
      log('请先在“设置”中填写接口地址、API Key 并选择模型', 'err');
      return;
    }
    state.auto.running = true;
    state.auto.lastAttemptKey = '';
    state.auto.dwellKey = '';
    state.auto.dwellUntil = 0;
    state.auto.dwellSeconds = 0;
    saveRuntime();
    updateAutoButton();
    var c = getDwellConfig();
    log(c.random
      ? '已开启自动作答：作答完成后随机停留 ' + c.min + '~' + c.max + ' 秒再进入下一题'
      : (c.fixed > 0
        ? '已开启自动作答：作答完成后停留 ' + c.fixed + ' 秒再进入下一题'
        : '已开启自动作答：作答完成后立即进入下一题'));
    tick();
  }

  function toggleAuto() {
    if (state.auto.running) stopAuto('已停止自动作答');
    else startAuto();
  }

  function renderQuestion(q) {
    if (!ui.qType) return;
    if (!q) {
      ui.qType.textContent = state.examMode ? '未检测到题目' : '非考试页';
      ui.qNum.textContent = '';
      ui.qStem.textContent = state.examMode
        ? '当前页面未识别到题目。'
        : '当前不是考试页，请到「设置」配置 API；进入考试页后自动启用作答。';
      return;
    }
    ui.qType.textContent = q.type + (q.kind === 'multi' ? '（多选）' : '');
    ui.qNum.textContent = '第 ' + q.number + ' 题';
    var text = q.stem || '（题干为空）';
    if (q.options && q.options.length) {
      text += '\n' + q.options.map(function (o) { return o.letter + '.' + o.text; }).join('  ');
    }
    ui.qStem.textContent = text;
  }

  function renderAnswer() {
    if (!ui.ansMain) return;
    if (state.busy) {
      ui.ansMain.textContent = '思考中…';
      ui.ansExplain.textContent = '';
    } else if (!state.lastAnswer) {
      ui.ansMain.textContent = '—';
      ui.ansExplain.textContent = '';
    } else {
      ui.ansMain.textContent = state.lastAnswer.answer || '—';
      ui.ansExplain.textContent = state.lastAnswer.explain || '';
    }
    renderSearchStatus();
  }

  function renderSearchStatus() {
    if (!ui.searchStatus) return;
    var s = state.settings || {};
    var unsupported = !!(s.baseUrl && state.searchUnsupportedKey === webSupportKey(s));
    var view;
    if (state.busy && !unsupported) {
      view = s.webSearch
        ? { text: '联网搜索：请求中…', cls: 'none', title: '' }
        : { text: '联网搜索：未开启', cls: 'none', title: '' };
    } else {
      view = searchStatusView(state.lastSearch, !!s.webSearch, unsupported);
    }
    ui.searchStatus.textContent = view.text;
    ui.searchStatus.className = 'search-status ' + (view.cls || 'none');
    ui.searchStatus.title = view.title || '';
  }

  function renderLogs() {
    if (!ui.logBox) return;
    ui.logBox.textContent = '';
    logs.forEach(function (line) {
      var div = document.createElement('div');
      div.className = 'logline' + (line.cls ? ' ' + line.cls : '');
      div.textContent = '[' + line.t + '] ' + line.msg;
      ui.logBox.appendChild(div);
    });
    ui.logBox.scrollTop = ui.logBox.scrollHeight;
  }

  function updateShieldStatus() {
    if (!ui.shieldStatus) return;
    var limited = hasSwitchGuard();
    ui.shieldStatus.textContent = limited ? '已屏蔽切屏限制' : '无切屏限制';
    ui.shieldStatus.className = 'shield-status ' + (limited ? 'blocked' : 'none');
  }

  function updateHeaderStatus() {
    if (!ui.statusText) return;
    var text, cls, textCls = '';
    if (state.busy) { text = '思考中…'; cls = 'busy'; }
    else if (state.lastError) { text = '请求失败'; cls = 'error'; textCls = 'error'; }
    else if (!state.settings.apiKey || !state.settings.baseUrl || !state.settings.model) { text = '配置 API'; cls = ''; textCls = 'warn'; }
    else { text = '已就绪'; cls = 'ok'; }
    ui.statusText.textContent = text;
    ui.statusText.className = 'status-text' + (textCls ? ' ' + textCls : '');
    ui.statusDot.className = 'dot ' + cls;
    updateShieldStatus();
  }

  function setTestStatus(text, cls) {
    if (!ui.testStatus) return;
    ui.testStatus.textContent = text;
    ui.testStatus.className = 'test-status' + (cls ? ' ' + cls : '');
  }

  function setBusyUI(busy) {
    var exam = !!state.examMode;
    if (ui.btnAnswer) {
      ui.btnAnswer.disabled = busy || !exam;
      ui.btnAnswer.textContent = busy ? '作答中…' : '作答';
    }
    if (ui.btnNext) ui.btnNext.disabled = busy || !exam;
    if (ui.btnAuto) ui.btnAuto.disabled = !exam;
  }

  async function checkModels(fillList) {
    applyFormToSettings();
    var s = state.settings;
    if (!s.baseUrl) { setTestStatus('请先填写接口地址', 'err'); return; }
    if (!s.apiKey) { setTestStatus('请先填写 API Key', 'err'); return; }

    ui.btnTest.disabled = true;
    ui.btnModels.disabled = true;
    setTestStatus('检测中…', 'busy');
    try {
      var res = await gmRequest({
        method: 'GET',
        url: joinUrl(s.baseUrl, '/models'),
        headers: { 'Authorization': 'Bearer ' + s.apiKey },
        timeout: 20000
      });
      if (res.status < 200 || res.status >= 300) throw new Error(apiError(res));
      var data = null;
      try { data = JSON.parse(res.text); } catch (e) { data = null; }
      var list = (data && (data.data || data.models)) || [];
      state.models = list.map(function (m) { return (m && (m.id || m.name)) || ''; }).filter(Boolean);
      renderModelSelect(state.settings.model);
      setTestStatus('接口正常' + (state.models.length ? ' · ' + state.models.length + ' 个模型' : ''), 'ok');
      log('接口检测通过' + (fillList && state.models.length ? '，已拉取 ' + state.models.length + ' 个模型，可在“模型”下拉框选择' : ''), 'ok');
    } catch (err) {
      var msg = err && err.message ? err.message : String(err);
      setTestStatus('失败：' + msg, 'err');
      log('接口检测失败：' + msg, 'err');
    } finally {
      ui.btnTest.disabled = false;
      ui.btnModels.disabled = false;
    }
  }

  function stripThink(text) {
    return String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  }

  async function runAnswer(q, opts) {
    if (state.busy) return;
    state.busy = true;
    state.lastError = '';
    state.lastAnswer = null;
    state.lastSearch = null;
    setBusyUI(true);
    renderAnswer();
    updateAutoHint();
    updateHeaderStatus();
    log('开始作答：' + q.type + q.number + ' · ' + truncate(q.stem, 36));

    try {
      var s = state.settings;
      if (!s.baseUrl || !s.apiKey || !s.model) {
        throw new Error('请先在“设置”中填写接口地址、API Key 和模型名称');
      }
      var ai = await callChat(s, q);
      var rawAnswer = stripThink(ai.answer);
      if (opts && opts.auto && !state.auto.running) {
        log('自动作答已停止，放弃本次结果');
        return;
      }
      var now = readQuestion();
      if (!now || now.key !== q.key) {
        log('题目已切换，放弃应用本次答案', 'err');
        return;
      }
      var applied = applyAnswer(q, rawAnswer);
      state.lastAnswer = { answer: rawAnswer, explain: ai.explain || '' };
      state.lastSearch = ai.search || null;
      renderAnswer();
      if (!applied.ok) throw new Error(applied.message);
      log('已作答：' + applied.label, 'ok');
      if (ai.search && ai.search.used) {
        log('联网搜索：已使用' + (ai.search.sources && ai.search.sources.length ? '（' + ai.search.sources.length + ' 个来源）' : ''), 'ok');
      } else if (ai.search && ai.search.requested) {
        log('联网搜索：模型未发起搜索，本次未联网');
      }

      if (state.auto.running && opts && opts.auto) {
        var dwellSec = chooseDwellSeconds();
        var dwellMs = dwellSec * 1000;
        state.auto.dwellKey = q.key;
        state.auto.dwellUntil = Date.now() + dwellMs;
        state.auto.dwellSeconds = dwellSec;
        updateAutoHint();
        log('作答完成，' + (state.settings.randomDwell ? '随机停留 ' : '停留 ') + dwellSec + ' 秒后进入下一题');
        setTimeout(function () {
          if (!state.auto.running) return;
          if (state.auto.dwellKey !== q.key) return;
          state.auto.dwellKey = '';
          state.auto.dwellUntil = 0;
          state.auto.dwellSeconds = 0;
          updateAutoHint();
          var cur = null;
          try { cur = readQuestion(); } catch (e) { cur = null; }
          if (!cur || cur.key !== q.key) return;
          goNext(true);
        }, dwellMs > 0 ? dwellMs : 300);
      }
    } catch (err) {
      state.lastError = err && err.message ? err.message : String(err);
      updateHeaderStatus();
      log('错误：' + state.lastError, 'err');
      if (opts && opts.auto && state.auto.running) stopAuto('自动作答出错，已停止');
    } finally {
      state.busy = false;
      setBusyUI(false);
      renderAnswer();
      updateAutoHint();
      updateHeaderStatus();
    }
  }

  function goNext(fromAuto) {
    if (nextWaiting) return;
    var btn = findNextButton();
    if (!btn || isDisabled(btn)) {
      if (fromAuto && state.auto.running) stopAuto('已是最后一题，自动作答已停止');
      else log('未找到可点击的“下一题”（可能已是最后一题）');
      return;
    }

    var before = '';
    try { var cq = readQuestion(); before = cq ? cq.key : ''; } catch (e) { before = ''; }

    nextWaiting = true;
    try { btn.click(); } catch (e) {
      nextWaiting = false;
      log('点击“下一题”失败：' + e.message, 'err');
      if (fromAuto && state.auto.running) stopAuto('自动作答已停止');
      return;
    }
    log(fromAuto ? '自动作答：已点击“下一题”' : '已点击“下一题”');

    var started = Date.now();
    var timer = setInterval(function () {
      var nowKey = '';
      try { var nq = readQuestion(); nowKey = nq ? nq.key : ''; } catch (e2) { nowKey = ''; }
      if (nowKey && nowKey !== before) {
        clearInterval(timer);
        nextWaiting = false;
      } else if (Date.now() - started > 8000) {
        clearInterval(timer);
        nextWaiting = false;
        if (fromAuto && state.auto.running) stopAuto('下一题未生效（可能已是最后一题），自动作答已停止');
        else log('题目未变化，可能已是最后一题或“下一题”未生效');
      }
    }, 300);
  }

  function tick() {
    if (state.mounting) return;
    updateShieldStatus();
    var role = pageRole();
    var q = null;
    if (role !== 'portal') {
      try { q = readQuestion(); } catch (e) { q = null; }
    }
    state.examMode = role === 'exam' || (role !== 'portal' && !!q);

    if (q) {
      if (q.key !== state.currentKey) {
        state.currentKey = q.key;
        state.lastAnswer = null;
        state.lastSearch = null;
        renderAnswer();
      }
      renderQuestion(q);
      if (state.auto.running && !state.busy && q.key !== state.auto.lastAttemptKey) {
        state.auto.lastAttemptKey = q.key;
        saveRuntime();
        updateAutoHint();
        runAnswer(q, { auto: true });
      } else if (state.auto.running) {
        updateAutoHint();
      }
    } else {
      state.currentKey = '';
      renderQuestion(null);
      if (state.auto.running) updateAutoHint();
    }
  }

  function bootstrap() {
    if (window.top !== window.self) return;

    state.settings = loadSettings();
    state.auto = loadRuntime();
    state.panel = loadPanelState();

    function start() {
      if (state.mounting || document.getElementById('ameqp-ai-root')) return;
      state.mounting = true;
      try {
        var role = pageRole();
        if (role === 'portal') {
          state.examMode = false;
        } else if (role === 'exam') {
          state.examMode = true;
        } else {
          var initialQ = null;
          try { initialQ = readQuestion(); } catch (e0) { initialQ = null; }
          state.examMode = !!initialQ;
        }
        buildUI();
        if (!state.examMode) switchTab('settings');
        setInterval(tick, 500);
        state.mounting = false;
        tick();
        log('AMEQP 考试助手 v' + VERSION + ' 已启动（防切屏 + AI 作答）', 'ok');
        if (!state.examMode) log('当前不是考试页：可在“设置”中配置 API，进入考试页后自动启用作答', 'ok');
      } catch (err) {
        state.mounting = false;
        throw err;
      }
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  }

  // Node 单测入口：require 本文件时只导出纯函数，不执行 UI/网络初始化。
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      parseVisibleText: parseVisibleText,
      parseAiContent: parseAiContent,
      resolveChoiceIndices: resolveChoiceIndices,
      questionKind: questionKind,
      questionKey: questionKey,
      buildMessages: buildMessages,
      buildChatPayload: buildChatPayload,
      detectWebSearchInfo: detectWebSearchInfo,
      isWebSearchUnsupportedError: isWebSearchUnsupportedError,
      searchStatusView: searchStatusView,
      stripThink: stripThink,
      isSwitchReport: isSwitchReport,
      pageRole: pageRole
    };
    return;
  }

  installSwitchBlock();
  bootstrap();
})();
