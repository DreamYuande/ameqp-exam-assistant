// ==UserScript==
// @name         AMEQP AI 作答助手
// @namespace    local.ameqp.ai
// @version      1.0.0
// @description  读取当前题目并调用 DeepSeek / OpenAI 兼容接口作答，支持手动作答、下一题与自动作答
// @match        http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Info.aspx*
// @match        http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Enter.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Info.aspx*
// @match        http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Enter.aspx*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      *
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  var VERSION = '1.0.0';
  var STORE_KEY = 'ameqp_ai_settings_v1';
  var RUNTIME_KEY = 'ameqp_ai_runtime_v1';

  var DEFAULT_SETTINGS = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    maxTokens: 1024,
    temperature: 0.2
  };

  // 自定义接口默认值参考常见中转配置，可在设置里随意修改。
  var PROVIDERS = {
    deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    custom: { baseUrl: 'https://token.ydworks.cn/v1', model: 'deepseek-v4.1-flash' }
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
    var mt = parseInt(s.maxTokens, 10);
    s.maxTokens = isNaN(mt) ? 1024 : Math.max(1, Math.min(8192, mt));
    var t = Number(s.temperature);
    s.temperature = isNaN(t) ? 0.2 : Math.max(0, Math.min(2, t));
    return s;
  }

  function loadRuntime() {
    var def = { autoAnswer: false, autoNext: false, lastAttemptKey: '' };
    var raw = runtimeMem;
    try { if (raw == null && typeof sessionStorage !== 'undefined') raw = sessionStorage.getItem(RUNTIME_KEY); } catch (e) { /* ignore */ }
    if (!raw) return def;
    try {
      var o = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return {
        autoAnswer: !!o.autoAnswer,
        autoNext: !!o.autoNext,
        lastAttemptKey: String(o.lastAttemptKey || '')
      };
    } catch (e2) { return def; }
  }

  function saveRuntime() {
    var raw = JSON.stringify({
      autoAnswer: !!state.auto.autoAnswer,
      autoNext: !!state.auto.autoNext,
      lastAttemptKey: state.auto.lastAttemptKey || ''
    });
    runtimeMem = raw;
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(RUNTIME_KEY, raw); } catch (e) { /* ignore */ }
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

  function callChat(settings, q) {
    var url = joinUrl(settings.baseUrl, '/chat/completions');
    var payload = {
      model: settings.model,
      messages: buildMessages(q),
      temperature: settings.temperature,
      max_tokens: settings.maxTokens,
      stream: false
    };
    return gmRequest({
      method: 'POST',
      url: url,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + settings.apiKey
      },
      data: JSON.stringify(payload),
      timeout: 60000
    }).then(function (res) {
      if (res.status < 200 || res.status >= 300) throw new Error(apiError(res));
      var data = null;
      try { data = JSON.parse(res.text); } catch (e) { throw new Error('接口返回不是合法 JSON'); }
      var msg = data && data.choices && data.choices[0] && data.choices[0].message;
      var content = msg && msg.content;
      if (Array.isArray(content)) {
        content = content.map(function (p) { return p && p.text ? p.text : ''; }).join('');
      }
      if (!content) throw new Error('接口返回中没有 choices[0].message.content');
      return parseAiContent(content);
    });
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
  // UI 与业务状态
  // ---------------------------------------------------------------------------

  var state = {
    settings: null,
    busy: false,
    lastError: '',
    currentKey: '',
    lastAnswer: null,
    auto: null,
    models: [],
    mounting: false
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
:host { all: initial; }
* { box-sizing: border-box; }
.panel { width: 350px; max-width: calc(100vw - 24px); background: #fff; border-radius: 16px; box-shadow: 0 12px 40px rgba(15,23,42,.24), 0 0 0 1px rgba(15,23,42,.06); color: #1f2937; font: 13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; overflow: hidden; }
.panel.collapsed .tabs, .panel.collapsed .statusbar, .panel.collapsed .body { display: none; }
.hdr { display: flex; align-items: center; gap: 8px; padding: 12px 12px 6px; }
.logo { width: 26px; height: 26px; border-radius: 8px; background: #1f2937; color: #fff; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 14px; flex: none; }
.title { font-weight: 650; font-size: 14px; color: #111827; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ver { font-weight: 500; font-size: 11px; color: #6b7280; background: #f3f4f6; border-radius: 6px; padding: 1px 6px; margin-left: 4px; }
.icon-btn { border: 0; background: #f3f4f6; color: #374151; width: 26px; height: 26px; border-radius: 8px; cursor: pointer; font-size: 14px; line-height: 1; }
.icon-btn:hover { background: #e5e7eb; }
.statusbar { display: flex; align-items: center; gap: 6px; padding: 0 14px 8px; font-size: 12px; color: #6b7280; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: #f59e0b; flex: none; }
.dot.ok { background: #10b981; } .dot.busy { background: #3b82f6; } .dot.error { background: #ef4444; }
.tabs { display: flex; gap: 4px; margin: 0 10px 10px; padding: 4px; background: #f3f4f6; border-radius: 10px; }
.tab { flex: 1; border: 0; background: transparent; padding: 6px 0; border-radius: 8px; cursor: pointer; font: inherit; color: #6b7280; }
.tab.active { background: #fff; color: #111827; font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
.body { padding: 0 10px 10px; max-height: calc(100vh - 170px); overflow-y: auto; }
.pane[hidden] { display: none; }
.card { border: 1px solid #eef0f3; border-radius: 12px; padding: 10px 12px; margin-bottom: 8px; background: #fff; }
.cap { font-size: 11px; color: #9ca3af; font-weight: 500; margin-bottom: 4px; display: flex; justify-content: space-between; gap: 8px; }
#qStem { font-size: 13px; color: #1f2937; white-space: pre-wrap; word-break: break-word; max-height: 92px; overflow-y: auto; }
.answer-card { background: #f0f7ff; border-color: #dbeafe; }
#ansMain { font-size: 18px; font-weight: 700; color: #1d4ed8; white-space: pre-wrap; word-break: break-word; }
#ansExplain { font-size: 12px; color: #64748b; margin-top: 4px; white-space: pre-wrap; word-break: break-word; max-height: 72px; overflow-y: auto; }
.btn-row { display: flex; gap: 8px; margin: 10px 0 8px; }
.btn { flex: 1; border: 1px solid #e5e7eb; background: #fff; color: #374151; border-radius: 10px; padding: 9px 10px; font: inherit; font-weight: 600; cursor: pointer; }
.btn:hover { background: #f9fafb; }
.btn.primary { flex: 1.4; background: #2563eb; border-color: #2563eb; color: #fff; }
.btn.primary:hover { background: #1d4ed8; }
.btn:disabled { opacity: .55; cursor: not-allowed; }
.toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; border: 1px solid #eef0f3; border-radius: 12px; margin-bottom: 8px; }
.toggle-row .t { font-weight: 500; color: #1f2937; }
.toggle-row small { display: block; color: #9ca3af; font-size: 11px; font-weight: 400; margin-top: 1px; }
.switch { position: relative; display: inline-block; width: 36px; height: 20px; flex: none; }
.switch input { opacity: 0; width: 0; height: 0; position: absolute; }
.slider { position: absolute; inset: 0; background: #d1d5db; border-radius: 999px; transition: .18s; cursor: pointer; }
.slider:before { content: ''; position: absolute; width: 16px; height: 16px; left: 2px; top: 2px; background: #fff; border-radius: 50%; transition: .18s; box-shadow: 0 1px 2px rgba(0,0,0,.2); }
.switch input:checked + .slider { background: #22c55e; }
.switch input:checked + .slider:before { transform: translateX(16px); }
.field { margin-bottom: 10px; }
.field > label.cap { display: block; margin-bottom: 4px; }
.field input[type=text], .field input[type=password], .field input[type=number], .field select { width: 100%; border: 1px solid #e5e7eb; border-radius: 8px; padding: 7px 8px; font: inherit; color: #111827; background: #fff; outline: none; }
.field input:focus, .field select:focus { border-color: #93c5fd; box-shadow: 0 0 0 2px rgba(59,130,246,.12); }
.row2 { display: flex; gap: 8px; align-items: center; }
.row2 > * { flex: 1; min-width: 0; }
.row2 > .key-eye { flex: none; }
.key-eye { display: flex; align-items: center; gap: 4px; font-size: 12px; color: #2563eb; white-space: nowrap; cursor: pointer; }
.linkbtn { border: 1px solid #e5e7eb; background: #fff; color: #374151; border-radius: 8px; padding: 6px 10px; font: inherit; cursor: pointer; }
.linkbtn:hover { background: #f9fafb; }
.linkbtn:disabled { opacity: .55; cursor: not-allowed; }
.hint { font-size: 11px; color: #9ca3af; }
.test-status { font-size: 12px; color: #6b7280; margin-top: 6px; min-height: 18px; }
.test-status.ok { color: #059669; } .test-status.err { color: #dc2626; } .test-status.busy { color: #2563eb; }
.logbox { height: 190px; overflow-y: auto; background: #0f172a; color: #cbd5e1; border-radius: 10px; padding: 8px 10px; font: 11px/1.6 ui-monospace,Consolas,monospace; white-space: pre-wrap; word-break: break-all; }
.logline { margin-bottom: 2px; }
.logline.err { color: #fca5a5; } .logline.ok { color: #86efac; }
.muted { color: #9ca3af; font-size: 12px; }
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
    host.style.cssText = 'position:fixed;top:70px;right:14px;z-index:2147483646;';
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    ui.host = host;
    ui.root = root;
    ui.shadow = root;

    root.appendChild(el('style', { text: css() }));
    var panel = el('div', { class: 'panel' });

    // 头部
    var btnMin = el('button', { class: 'icon-btn', title: '收起/展开', text: '—' });
    var statusDot = el('span', { class: 'dot' });
    var statusText = el('span', { id: 'statusText', text: '未配置 API' });
    var header = el('div', { class: 'hdr' }, [
      el('div', { class: 'logo', text: 'A' }),
      el('div', { class: 'title' }, ['AMEQP AI 助手', el('span', { class: 'ver', text: 'v' + VERSION })]),
      btnMin
    ]);
    var statusbar = el('div', { class: 'statusbar' }, [statusDot, statusText]);

    // 标签页
    var tabDefs = [['answer', '作答'], ['logs', '日志'], ['settings', '设置']];
    var tabBar = el('div', { class: 'tabs' });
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
    var btnAnswer = el('button', { class: 'btn primary', id: 'btnAnswer', text: '作答' });
    var btnNext = el('button', { class: 'btn', id: 'btnNext', text: '下一题' });
    var tgAuto = el('input', { type: 'checkbox', id: 'tgAuto' });
    var tgAutoNext = el('input', { type: 'checkbox', id: 'tgAutoNext' });
    var hint = el('div', { class: 'hint', text: '提示：只作答当前页题目；“下一题”由本面板或页面按钮触发，交卷始终需要手动。' });

    var answerPane = el('section', { class: 'pane', 'data-pane': 'answer' }, [
      el('div', { class: 'card' }, [
        el('div', { class: 'cap' }, [qTypeText, qNumText]),
        qStem
      ]),
      el('div', { class: 'card answer-card' }, [
        el('div', { class: 'cap' }, ['AI 答案', el('span', { class: 'muted', text: '由当前题目生成' })]),
        ansMain,
        ansExplain
      ]),
      el('div', { class: 'btn-row' }, [btnAnswer, btnNext]),
      el('div', { class: 'toggle-row' }, [
        el('div', { class: 't' }, ['自动作答', el('small', { text: '题目切换后自动读题并作答' })]),
        el('label', { class: 'switch' }, [tgAuto, el('span', { class: 'slider' })])
      ]),
      el('div', { class: 'toggle-row' }, [
        el('div', { class: 't' }, ['答完自动下一题', el('small', { text: '最后一题不会自动交卷' })]),
        el('label', { class: 'switch' }, [tgAutoNext, el('span', { class: 'slider' })])
      ]),
      hint
    ]);

    // ---- 日志 pane ----
    var logBox = el('div', { class: 'logbox', id: 'logBox' });
    var btnClearLog = el('button', { class: 'linkbtn', text: '清空日志', style: 'margin-bottom:8px;' });
    var logsPane = el('section', { class: 'pane', 'data-pane': 'logs', hidden: true }, [btnClearLog, logBox]);

    // ---- 设置 pane ----
    var providerSel = el('select', { id: 'setProvider' }, [
      el('option', { value: 'deepseek', text: 'DeepSeek 官方' }),
      el('option', { value: 'custom', text: '自定义 OpenAI 兼容接口' })
    ]);
    var baseInput = el('input', { type: 'text', id: 'setBaseUrl', placeholder: 'https://api.deepseek.com/v1' });
    var keyInput = el('input', { type: 'password', id: 'setApiKey', placeholder: 'sk-...' });
    var keyEye = el('input', { type: 'checkbox', id: 'setKeyEye' });
    var modelInput = el('input', { type: 'text', id: 'setModel', placeholder: 'deepseek-chat' });
    var modelList = el('datalist', { id: 'ameqp-ai-models' });
    var btnTest = el('button', { class: 'linkbtn', id: 'btnTest', text: '测试接口' });
    var btnModels = el('button', { class: 'linkbtn', id: 'btnModels', text: '拉取模型' });
    var testStatus = el('div', { class: 'test-status', id: 'testStatus', text: '未检测' });
    var maxTokensInput = el('input', { type: 'number', id: 'setMaxTokens', min: '1', max: '8192', step: '1' });
    var temperatureInput = el('input', { type: 'number', id: 'setTemperature', min: '0', max: '2', step: '0.1' });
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
        el('label', { class: 'cap', text: '模型名称' }),
        modelInput,
        modelList
      ]),
      el('div', { class: 'field' }, [
        el('div', { class: 'row2' }, [btnTest, btnModels]),
        testStatus
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'cap', text: '更多模型参数' }),
        el('div', { class: 'row2' }, [
          el('div', {}, [el('label', { class: 'cap', text: 'max_tokens' }), maxTokensInput]),
          el('div', {}, [el('label', { class: 'cap', text: 'temperature' }), temperatureInput])
        ])
      ]),
      btnSave
    ]);

    var body = el('div', { class: 'body' }, [answerPane, logsPane, settingsPane]);
    panel.appendChild(header);
    panel.appendChild(statusbar);
    panel.appendChild(tabBar);
    panel.appendChild(body);
    root.appendChild(panel);
    document.body.appendChild(host);

    ui.panel = panel;
    ui.btnMin = btnMin;
    ui.statusDot = statusDot;
    ui.statusText = statusText;
    ui.tabBar = tabBar;
    ui.tabBtns = tabBtns;
    ui.panes = { answer: answerPane, logs: logsPane, settings: settingsPane };
    ui.qType = qTypeText;
    ui.qNum = qNumText;
    ui.qStem = qStem;
    ui.ansMain = ansMain;
    ui.ansExplain = ansExplain;
    ui.btnAnswer = btnAnswer;
    ui.btnNext = btnNext;
    ui.tgAuto = tgAuto;
    ui.tgAutoNext = tgAutoNext;
    ui.logBox = logBox;
    ui.provider = providerSel;
    ui.baseUrl = baseInput;
    ui.apiKey = keyInput;
    ui.keyEye = keyEye;
    ui.model = modelInput;
    ui.maxTokens = maxTokensInput;
    ui.temperature = temperatureInput;
    ui.testStatus = testStatus;
    ui.btnTest = btnTest;
    ui.btnModels = btnModels;
    ui.btnSave = btnSave;
    ui.btnClearLog = btnClearLog;
    ui.modelList = modelList;

    bindUI();
    fillForm();
    renderToggles();
    renderAnswer();
    renderLogs();
    updateHeaderStatus();
  }

  function bindUI() {
    ui.btnMin.addEventListener('click', function () {
      ui.panel.classList.toggle('collapsed');
    });

    ui.tabBar.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.tab') : null;
      if (!btn) return;
      var tab = btn.getAttribute('data-tab');
      Object.keys(ui.panes).forEach(function (k) { ui.panes[k].hidden = k !== tab; });
      Object.keys(ui.tabBtns).forEach(function (k) { ui.tabBtns[k].classList.toggle('active', k === tab); });
    });

    ui.btnAnswer.addEventListener('click', function () {
      if (state.busy) return;
      applyFormToSettings();
      var q = readQuestion();
      if (!q) { log('未检测到题目，请确认当前在考试作答页', 'err'); return; }
      state.auto.lastAttemptKey = q.key;
      saveRuntime();
      runAnswer(q);
    });

    ui.btnNext.addEventListener('click', function () { goNext(); });
    ui.btnClearLog.addEventListener('click', function () { logs = []; renderLogs(); });

    ui.tgAuto.addEventListener('change', function () {
      state.auto.autoAnswer = !!ui.tgAuto.checked;
      if (state.auto.autoAnswer) state.auto.lastAttemptKey = '';
      saveRuntime();
      log('自动作答：' + (state.auto.autoAnswer ? '已开启' : '已关闭'));
      if (state.auto.autoAnswer) tick();
    });
    ui.tgAutoNext.addEventListener('change', function () {
      state.auto.autoNext = !!ui.tgAutoNext.checked;
      saveRuntime();
      log('答完自动下一题：' + (state.auto.autoNext ? '已开启' : '已关闭'));
    });

    ui.provider.addEventListener('change', function () {
      var preset = PROVIDERS[ui.provider.value];
      if (preset) {
        ui.baseUrl.value = preset.baseUrl;
        ui.model.value = preset.model;
      }
      applyFormToSettings();
    });

    ui.baseUrl.addEventListener('change', applyFormToSettings);
    ui.apiKey.addEventListener('change', applyFormToSettings);
    ui.model.addEventListener('change', applyFormToSettings);
    ui.maxTokens.addEventListener('change', applyFormToSettings);
    ui.temperature.addEventListener('change', applyFormToSettings);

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
    ui.model.value = s.model;
    ui.maxTokens.value = String(s.maxTokens);
    ui.temperature.value = String(s.temperature);
    ui.tgAuto.checked = !!state.auto.autoAnswer;
    ui.tgAutoNext.checked = !!state.auto.autoNext;
  }

  function readFormSettings() {
    return normalizeSettings({
      provider: ui.provider.value,
      baseUrl: ui.baseUrl.value,
      apiKey: ui.apiKey.value,
      model: ui.model.value,
      maxTokens: ui.maxTokens.value,
      temperature: ui.temperature.value
    });
  }

  function applyFormToSettings() {
    state.settings = readFormSettings();
    saveSettings(state.settings);
    updateHeaderStatus();
  }

  function renderToggles() {
    if (!ui.tgAuto) return;
    ui.tgAuto.checked = !!state.auto.autoAnswer;
    ui.tgAutoNext.checked = !!state.auto.autoNext;
  }

  function renderQuestion(q) {
    if (!ui.qType) return;
    if (!q) {
      ui.qType.textContent = '未检测到题目';
      ui.qNum.textContent = '';
      ui.qStem.textContent = '当前页面未识别到题目。';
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
      return;
    }
    if (!state.lastAnswer) {
      ui.ansMain.textContent = '—';
      ui.ansExplain.textContent = '';
      return;
    }
    ui.ansMain.textContent = state.lastAnswer.answer || '—';
    ui.ansExplain.textContent = state.lastAnswer.explain || '';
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

  function updateHeaderStatus() {
    if (!ui.statusText) return;
    var text, cls;
    if (state.busy) { text = '思考中…'; cls = 'busy'; }
    else if (state.lastError) { text = '请求失败'; cls = 'error'; }
    else if (!state.settings.apiKey || !state.settings.baseUrl || !state.settings.model) { text = '未配置 API'; cls = ''; }
    else { text = '已就绪'; cls = 'ok'; }
    ui.statusText.textContent = text;
    ui.statusDot.className = 'dot ' + cls;
  }

  function setTestStatus(text, cls) {
    if (!ui.testStatus) return;
    ui.testStatus.textContent = text;
    ui.testStatus.className = 'test-status' + (cls ? ' ' + cls : '');
  }

  function setBusyUI(busy) {
    if (ui.btnAnswer) {
      ui.btnAnswer.disabled = busy;
      ui.btnAnswer.textContent = busy ? '作答中…' : '作答';
    }
    if (ui.btnNext) ui.btnNext.disabled = busy;
  }

  function renderModels() {
    if (!ui.modelList) return;
    ui.modelList.textContent = '';
    state.models.forEach(function (id) {
      var opt = document.createElement('option');
      opt.value = id;
      ui.modelList.appendChild(opt);
    });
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
      renderModels();
      setTestStatus('接口正常' + (state.models.length ? ' · ' + state.models.length + ' 个模型' : ''), 'ok');
      log('接口检测通过' + (fillList && state.models.length ? '，已拉取 ' + state.models.length + ' 个模型' : ''), 'ok');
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

  async function runAnswer(q) {
    if (state.busy) return;
    state.busy = true;
    state.lastError = '';
    state.lastAnswer = null;
    setBusyUI(true);
    renderAnswer();
    updateHeaderStatus();
    log('开始作答：' + q.type + q.number + ' · ' + truncate(q.stem, 36));

    try {
      var s = state.settings;
      if (!s.baseUrl || !s.apiKey || !s.model) {
        throw new Error('请先在“设置”中填写接口地址、API Key 和模型名称');
      }
      var ai = await callChat(s, q);
      var rawAnswer = stripThink(ai.answer);
      var now = readQuestion();
      if (!now || now.key !== q.key) {
        log('题目已切换，放弃应用本次答案', 'err');
        return;
      }
      var applied = applyAnswer(q, rawAnswer);
      state.lastAnswer = { answer: rawAnswer, explain: ai.explain || '' };
      renderAnswer();
      if (!applied.ok) throw new Error(applied.message);
      log('已作答：' + applied.label, 'ok');

      if (state.auto.autoNext) {
        setTimeout(function () { goNext(); }, 600);
      }
    } catch (err) {
      state.lastError = err && err.message ? err.message : String(err);
      updateHeaderStatus();
      log('错误：' + state.lastError, 'err');
    } finally {
      state.busy = false;
      setBusyUI(false);
      renderAnswer();
      updateHeaderStatus();
    }
  }

  function goNext() {
    if (nextWaiting) return;
    var btn = findNextButton();
    if (!btn) { log('未找到可点击的“下一题”（可能已是最后一题）'); return; }
    if (isDisabled(btn)) { log('“下一题”不可用，可能已是最后一题'); return; }

    var before = '';
    try { var cq = readQuestion(); before = cq ? cq.key : ''; } catch (e) { before = ''; }

    nextWaiting = true;
    try { btn.click(); } catch (e) { nextWaiting = false; log('点击“下一题”失败：' + e.message, 'err'); return; }
    log('已点击“下一题”');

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
        log('题目未变化，可能已是最后一题或“下一题”未生效');
      }
    }, 300);
  }

  function tick() {
    if (state.mounting) return;
    var q = null;
    try { q = readQuestion(); } catch (e) { q = null; }

    if (q) {
      if (q.key !== state.currentKey) {
        state.currentKey = q.key;
        state.lastAnswer = null;
        renderAnswer();
      }
      renderQuestion(q);
      if (!state.busy && state.auto.autoAnswer && q.key !== state.auto.lastAttemptKey) {
        state.auto.lastAttemptKey = q.key;
        saveRuntime();
        runAnswer(q);
      }
    } else {
      state.currentKey = '';
      renderQuestion(null);
    }
  }

  function bootstrap() {
    if (window.top !== window.self) return;

    state.settings = loadSettings();
    state.auto = loadRuntime();

    function start() {
      if (state.mounting || document.getElementById('ameqp-ai-root')) return;
      state.mounting = true;
      try {
        buildUI();
        setInterval(tick, 500);
        tick();
        log('AMEQP AI 助手 v' + VERSION + ' 已启动', 'ok');
      } catch (err) {
        state.mounting = false;
        throw err;
      }
      state.mounting = false;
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
      stripThink: stripThink
    };
    return;
  }

  bootstrap();
})();
