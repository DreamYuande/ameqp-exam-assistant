'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ai = require('../ameqp-ai-assistant.user.js');

const PAGE_TEXT = `2026-2027学年第一学期军事理论期末考试模拟 【陈科颖(26131102)】
【4433:49】
1
2
3
单选题1、    （ ）就是运用军事力量,因势施谋,借势成事,最终达到高效益地取胜目的。
A.奇正
B.致人
C.虚实
D.任势
A  B  C  D
上一题 交卷 下一题`;

test('parseVisibleText：解析当前考试页的单选题', () => {
  const q = ai.parseVisibleText(PAGE_TEXT);
  assert.ok(q);
  assert.equal(q.type, '单选题');
  assert.equal(q.number, 1);
  assert.equal(q.stem, '（ ）就是运用军事力量,因势施谋,借势成事,最终达到高效益地取胜目的。');
  assert.deepEqual(q.options, [
    { letter: 'A', text: '奇正' },
    { letter: 'B', text: '致人' },
    { letter: 'C', text: '虚实' },
    { letter: 'D', text: '任势' }
  ]);
  assert.equal(q.kind, 'single');
});

test('parseVisibleText：多选题与多行题干', () => {
  const text = `多选题2、 关于以下说法，
正确的是（  ）
A.甲
B.乙
C.丙
D.丁
下一题`;
  const q = ai.parseVisibleText(text);
  assert.ok(q);
  assert.equal(q.type, '多选题');
  assert.equal(q.number, 2);
  assert.equal(q.kind, 'multi');
  assert.match(q.stem, /关于以下说法/);
  assert.match(q.stem, /正确的是/);
  assert.equal(q.options.length, 4);
});

test('parseVisibleText：题干与选项同一行时也能拆出选项', () => {
  const q = ai.parseVisibleText('单选题3、 题干？ A.选项甲 B.选项乙 C.选项丙 D.选项丁\n下一题');
  assert.ok(q);
  assert.equal(q.number, 3);
  assert.equal(q.stem, '题干？');
  assert.deepEqual(q.options.map((o) => o.text), ['选项甲', '选项乙', '选项丙', '选项丁']);
});

test('parseVisibleText：没有题目标记时返回 null', () => {
  assert.equal(ai.parseVisibleText('上一题\n交卷\n下一题'), null);
});

test('questionKind：按题型和选项数量判断', () => {
  assert.equal(ai.questionKind({ type: '单选题', options: [] }), 'single');
  assert.equal(ai.questionKind({ type: '多选题', options: [] }), 'multi');
  assert.equal(ai.questionKind({ type: '不定项选择题', options: [] }), 'multi');
  assert.equal(ai.questionKind({ type: '判断题', options: [] }), 'single');
  assert.equal(ai.questionKind({ type: '填空题', options: [] }), 'fill');
  assert.equal(ai.questionKind({ type: '未知', options: [1, 2] }), 'single');
});

test('questionKey：题干或选项变化时 key 变化', () => {
  const a = ai.parseVisibleText(PAGE_TEXT);
  const b = ai.parseVisibleText(PAGE_TEXT.replace('D.任势', 'D.任势。'));
  assert.ok(a && b);
  assert.notEqual(a.key, b.key);
  assert.equal(ai.questionKey(a), a.key);
});

test('parseAiContent：标准 JSON / 代码块 / 数组 / 文本兜底', () => {
  assert.deepEqual(ai.parseAiContent('{"answer":"D","explain":"任势"}'), { answer: 'D', explain: '任势' });
  assert.deepEqual(
    ai.parseAiContent('```json\n{"answer":["A","C"],"explain":"多选"}\n```'),
    { answer: 'AC', explain: '多选' }
  );
  assert.equal(ai.parseAiContent('答案：B').answer, 'B');
  assert.throws(() => ai.parseAiContent(''));
});

test('resolveChoiceIndices：字母、带文本字母、多选、按选项文本匹配', () => {
  const q = ai.parseVisibleText(PAGE_TEXT);
  assert.deepEqual(ai.resolveChoiceIndices(q, 'D'), [3]);
  assert.deepEqual(ai.resolveChoiceIndices(q, 'D.任势'), [3]);
  assert.deepEqual(ai.resolveChoiceIndices(q, 'AC'), [0, 2]);
  assert.deepEqual(ai.resolveChoiceIndices(q, '任势'), [3]);
  assert.deepEqual(ai.resolveChoiceIndices(q, ''), []);
});

test('resolveChoiceIndices：判断题对/错文本映射到选项', () => {
  const q = {
    type: '判断题',
    options: [{ letter: 'A', text: '正确' }, { letter: 'B', text: '错误' }]
  };
  assert.deepEqual(ai.resolveChoiceIndices(q, '对'), [0]);
  assert.deepEqual(ai.resolveChoiceIndices(q, '正确'), [0]);
  assert.deepEqual(ai.resolveChoiceIndices(q, '错'), [1]);
  assert.deepEqual(ai.resolveChoiceIndices(q, 'B'), [1]);
});

test('resolveChoiceIndices：没有选项文本时按字母对应下标', () => {
  assert.deepEqual(ai.resolveChoiceIndices({ options: [] }, 'B'), [1]);
});

test('buildMessages：包含题型、题目、选项与 JSON 约束', () => {
  const q = ai.parseVisibleText(PAGE_TEXT);
  const messages = ai.buildMessages(q);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /JSON/);
  assert.match(messages[1].content, /题型：单选题/);
  assert.match(messages[1].content, /A\. 奇正/);
  assert.match(messages[1].content, /D\. 任势/);
});

test('stripThink：去掉模型推理段落', () => {
  assert.equal(ai.stripThink('<think>abc</think>D'), 'D');
  assert.equal(ai.stripThink('D'), 'D');
});

test('T11 多选题：题干和 A/B/C/D 选项挤在同一行时能拆开', () => {
  const text = `多选题1、
智能化战争的演变动因包括（ ）。A.新一轮科技革命是推动智能化战争演变的物质基础B.大国战略竞争是推动智能化战争演变的关键因素C.军事理论创新是推动智能化战争演变的思想先导D.近几场局部战争是智能化战争演变的检验平台
A B C D
上一题 交卷 下一题`;
  const q = ai.parseVisibleText(text);
  assert.ok(q);
  assert.equal(q.type, '多选题');
  assert.equal(q.number, 1);
  assert.equal(q.kind, 'multi');
  assert.equal(q.stem, '智能化战争的演变动因包括（ ）。');
  assert.deepEqual(q.options, [
    { letter: 'A', text: '新一轮科技革命是推动智能化战争演变的物质基础' },
    { letter: 'B', text: '大国战略竞争是推动智能化战争演变的关键因素' },
    { letter: 'C', text: '军事理论创新是推动智能化战争演变的思想先导' },
    { letter: 'D', text: '近几场局部战争是智能化战争演变的检验平台' }
  ]);
  assert.deepEqual(ai.resolveChoiceIndices(q, 'ABCD'), [0, 1, 2, 3]);
});

test('T21 判断题：正确/错误作为选项，不混入题干', () => {
  const text = `判断题35、
后勤建设是军民融合发展的重点，也是衡量军民融合发展水平的重要标志。
正确
错误
上一题 交卷 下一题`;
  const q = ai.parseVisibleText(text);
  assert.ok(q);
  assert.equal(q.type, '判断题');
  assert.equal(q.number, 35);
  assert.equal(q.kind, 'single');
  assert.equal(q.stem, '后勤建设是军民融合发展的重点，也是衡量军民融合发展水平的重要标志。');
  assert.deepEqual(q.options, [
    { letter: 'A', text: '正确' },
    { letter: 'B', text: '错误' }
  ]);
  assert.deepEqual(ai.resolveChoiceIndices(q, '对'), [0]);
  assert.deepEqual(ai.resolveChoiceIndices(q, '错'), [1]);
  assert.deepEqual(ai.resolveChoiceIndices(q, '错误'), [1]);
  assert.deepEqual(ai.resolveChoiceIndices(q, 'B'), [1]);
});

test('T22 解答题：识别题型并去掉“我的答案：”', () => {
  const text = `解答题36、
信息化战争的主要特征是什么？
我的答案：
。
上一题 交卷 下一题`;
  const q = ai.parseVisibleText(text);
  assert.ok(q);
  assert.equal(q.type, '解答题');
  assert.equal(q.number, 36);
  assert.equal(q.kind, 'fill');
  assert.equal(q.stem, '信息化战争的主要特征是什么？');
  assert.deepEqual(q.options, []);
});

test('isSwitchReport：只匹配 AiMarkHandler 的 switchEvent，不误伤 keepalive', () => {
  global.location = { href: 'http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Info.aspx' };
  try {
    assert.equal(ai.isSwitchReport('../lib_ashx/AiMarkHandler.ashx?type=switchEvent&traSN=1'), true);
    assert.equal(ai.isSwitchReport('../lib_ashx/AiMarkHandler.ashx?traSN=1&type=SWITCHEVENT'), true);
    assert.equal(ai.isSwitchReport('http://192.168.180.153/AMEQP/Webroot/lib_ashx/AiMarkHandler.ashx?type=switchEvent'), true);
    assert.equal(ai.isSwitchReport('../lib_ashx/AiMarkHandler.ashx?type=keepalive'), false);
    assert.equal(ai.isSwitchReport('../lib_ashx/ExamTaskHandler.ashx?type=switchEvent'), false);
    assert.equal(ai.isSwitchReport('../lib_ashx/AiMarkHandler.ashx?type=switchEventX'), false);
  } finally {
    delete global.location;
  }
});

test('buildChatPayload：默认不声明联网工具，开启后声明 deepseek_web_search', () => {
  const q = ai.parseVisibleText(PAGE_TEXT);
  const base = { model: 'deepseek-flash', reasoningEffort: 'high' };
  const plain = ai.buildChatPayload(base, q, false);
  assert.equal(plain.tools, undefined);
  assert.equal(plain.reasoning_effort, 'high');
  assert.equal(plain.max_tokens, 8192);
  const web = ai.buildChatPayload(base, q, true);
  assert.deepEqual(web.tools, [{ type: 'deepseek_web_search', name: 'deepseek_web_search' }]);
  assert.equal(web.model, 'deepseek-flash');
  assert.equal(web.messages.length, 2);
});

test('detectWebSearchInfo：识别 server_tool_calls / annotations 中的联网结果', () => {
  const data = {
    choices: [{
      message: {
        content: '{"answer":"D","explain":"ok"}',
        server_tool_calls: [{
          index: 0,
          calls: [{
            index: 0,
            type: 'deepseek_web_search',
            kind: 'search',
            action: { type: 'search', queries: ['军事理论 任势'] },
            sources: [{ type: 'url', url: 'https://example.com/a', title: 'A' }]
          }]
        }],
        annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/a', title: 'A' } }]
      }
    }]
  };
  const info = ai.detectWebSearchInfo(data);
  assert.equal(info.used, true);
  assert.deepEqual(info.queries, ['军事理论 任势']);
  assert.equal(info.sources.length, 1);
  assert.equal(info.sources[0].url, 'https://example.com/a');
  assert.equal(info.citations, 1);
  assert.equal(ai.detectWebSearchInfo({ choices: [{ message: { content: 'x' } }] }).used, false);
  const annotationsOnly = ai.detectWebSearchInfo({
    choices: [{ message: { annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/b' } }] } }]
  });
  assert.equal(annotationsOnly.used, true);
  assert.equal(annotationsOnly.sources[0].url, 'https://example.com/b');
});

test('isWebSearchUnsupportedError：仅把工具相关报错判为不支持', () => {
  assert.equal(ai.isWebSearchUnsupportedError(400, JSON.stringify({
    error: { message: 'tools: `deepseek_web_search` is not supported with model deepseek-chat' }
  })), true);
  assert.equal(ai.isWebSearchUnsupportedError(400, JSON.stringify({
    error: { message: "Unrecognized request argument supplied: tools" }
  })), true);
  assert.equal(ai.isWebSearchUnsupportedError(400, JSON.stringify({
    error: { message: 'Content Exists Risk' }
  })), false);
  assert.equal(ai.isWebSearchUnsupportedError(401, JSON.stringify({
    error: { message: 'deepseek_web_search' }
  })), false);
  assert.equal(ai.isWebSearchUnsupportedError(200, '{}'), false);
});

test('searchStatusView：首页联网状态文案', () => {
  assert.equal(
    ai.searchStatusView({ requested: true, used: true, sources: [{ url: 'a' }, { url: 'b' }], queries: ['x'] }, true, false).text,
    '本次已联网搜索（2 个来源）'
  );
  assert.equal(
    ai.searchStatusView({ requested: true, used: false, sources: [] }, true, false).text,
    '本次未联网：模型未发起搜索'
  );
  assert.equal(
    ai.searchStatusView({ requested: false, used: false, fallback: true, error: 'bad' }, false, true).text,
    '本次未联网：接口不支持，已回退为不联网'
  );
  assert.equal(ai.searchStatusView(null, false, false).text, '联网搜索：未开启');
  assert.equal(ai.searchStatusView(null, true, false).text, '联网搜索：已开启，等待作答');
});

test('pageRole：区分考试页、门户主页与其他页面', () => {
  const cases = [
    ['http://192.168.180.153/ameqp/Webroot/Default.aspx', 'portal'],
    ['http://192.168.180.153/AMEQP/Webroot/Default.aspx?ReturnUrl=%2fameqp%2fWebroot%2fDefault.aspx', 'portal'],
    ['http://192.168.180.153/ameqp/Webroot/lib/Lib_Online_Test_Info.aspx?t=1', 'exam'],
    ['http://192.168.180.153/AMEQP/Webroot/lib/Lib_Online_Test_Enter.aspx', 'exam'],
    ['https://example.com/', 'other']
  ];
  for (const [href, expected] of cases) {
    global.location = { href, pathname: new URL(href).pathname };
    try {
      assert.equal(ai.pageRole(), expected, href);
    } finally {
      delete global.location;
    }
  }
});
