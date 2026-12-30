import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn } from './netease-fixture.js';

const desktop = '/api/song/lyric/v1';
const web = '/api/song/lyric';
const lrc = '[00:01.000]甲乙\n[00:03.200]New (day)';
const translation = '[00:00.95]第一行\n[00:03.200]第二行';
const plain = { code: 200, lrc: { lyric: lrc }, tlyric: { lyric: translation } };
const yrc = '\uFEFF{"t":0,"c":[{"tx":"合成样例"}]}\r\n' +
  '[1000,1800](1000,107,0)甲(1285,1515,0)乙\r\n[3200,1100](3200,250,0)New (3500,800,0)(day)';
const timed = { ...plain, yrc: { lyric: yrc } };
const untimed = { lrc, translation, translationLanguage: 'zh', romaji: '', lines: [] };
const lines = [
  { start: 1000, end: 2800, text: '甲乙', translation: '第一行', romaji: '', words: [
    { start: 1000, end: 1107, text: '甲' }, { start: 1285, end: 2800, text: '乙' },
  ] },
  { start: 3200, end: 4300, text: 'New (day)', translation: '第二行', romaji: '', words: [
    { start: 3200, end: 3450, text: 'New ' }, { start: 3500, end: 4300, text: '(day)' },
  ] },
];

test('发布包在一趟歌词请求内交付原始非等长时码、间隙、空格和逐行翻译', async t => {
  const { requests } = await fixture(t, () => timed);
  const plugin = await import('../index.js?test-yrc');
  assert.deepEqual(await plugin.lyrics({ id: '41' }), { ...untimed, lines });
  assert.deepEqual(requests.map(r => r.path), [desktop]);
  assert.equal(requests[0].params.id, '41');
  assert.equal(requests[0].params.yv, 0);
});

test('没有普通原文时仍可用 YRC；逐字版翻译优先，识别一行多个时间戳且不误配远处翻译', async t => {
  const translated = '[00:01:00][00:03.2]重复\n[00:24.000]远处';
  const { base, requests } = await fixture(t, () => ({
    ...timed, lrc: null, ytlrc: { lyric: translated },
    yrc: { lyric: yrc + '\n[8000,300](8000,300,0)丙' },
  }));
  const result = await base.lyrics({ id: '41' });
  assert.equal(result.translation, translated);
  assert.deepEqual(result.lines.map(line => line.translation || ''), ['重复', '重复', '']);
  assert.equal(requests.length, 1);
});

test('YRC 逐行容错并修正偏移、重叠、空白、零时长和行尾误差', async t => {
  const lyric = [
    '[ti:歌]', '[ar:歌手]', '[al:专辑]', '[by:制作]', '# 注释', '{"t":0}', '[offset:+100]',
    '[50,400](50,150,0)一(200,0,0) (190,0,0)二(250,250,0)三',
    '[1000,250]缺少词时码', '[2000,200](2000,251,0)超出容差',
    '[3000,300](3000,300,0)四',
  ].join('\n');
  const { base } = await fixture(t, () => ({ ...plain, yrc: { lyric } }));
  const { lines } = await base.lyrics({ id: '41' });
  assert.deepEqual(lines.map(({ start, end, text }) => [start, end, text]), [[0, 350, '一 二三'], [2900, 3200, '四']]);
  assert.deepEqual(lines[0].words, [
    { start: 0, end: 100, text: '一 ' }, { start: 100, end: 101, text: '二' },
    { start: 150, end: 350, text: '三' },
  ]);
  assert.deepEqual(lines[1].words, [{ start: 2900, end: 3200, text: '四' }]);
});

test('YRC 正偏移提前并夹紧首行，译文和逐字罗马音分别按自己的正负偏移对齐', async t => {
  const { base } = await fixture(t, () => ({
    ...timed,
    yrc: { lyric: '[offset:+1000]\n[100,100](100,100,0)已结束\n[800,800](800,100,0)甲(1100,500,0)乙\n[3000,500](3000,500,0)丙' },
    ytlrc: { lyric: '[offset:+2000]\n[00:00.50]首行\n[00:04.00]次行' },
    yromalrc: { lyric: '[offset:-2000]\n[0,500](0,500,0)bing' },
  }));
  const { lines } = await base.lyrics({ id: '41' });
  assert.deepEqual(lines.map(line => [line.start, line.end, line.translation, line.romaji]), [
    [0, 600, '首行', ''], [2000, 2500, '次行', 'bing'],
  ]);
  assert.deepEqual(lines[0].words, [
    { start: 0, end: 1, text: '甲' }, { start: 100, end: 600, text: '乙' },
  ]);
});

test('同一份响应中优先逐字罗马音、就近合并行文本并识别中文翻译', async t => {
  const romaji = '[offset:-100]\n[910,300](910,200,0)jia (1110,100,0)yi\n[3100,800](3100,800,0)new day';
  const { base, requests } = await fixture(t, () => ({
    ...timed, yromalrc: { lyric: romaji }, romalrc: { lyric: '[00:01.00]旧版本' },
  }));
  const result = await base.lyrics({ id: '41' });
  assert.equal(result.romaji, romaji);
  assert.equal(result.translationLanguage, 'zh');
  assert.deepEqual(result.lines.map(line => line.romaji), ['jia yi', 'new day']);
  assert.deepEqual(requests.map(r => r.path), [desktop]);
});

test('YRC 负偏移延后行和词，罗马音按最近时间戳匹配，不抓取远处歌词或覆盖已有语种', async t => {
  const romaji = '[00:00.50]old\n[00:01.25]jia yi\n[00:04.95]far';
  const { base } = await fixture(t, () => ({
    ...timed, translationLanguage: 'ja', romalrc: { lyric: romaji },
    yrc: { lyric: '[offset:-250]\n' + yrc },
  }));
  const result = await base.lyrics({ id: '41' });
  assert.equal(result.translationLanguage, 'ja');
  assert.equal(result.romaji, romaji);
  assert.deepEqual(result.lines.map(line => [line.start, line.words[0].start, line.romaji]), [[1250, 1250, 'jia yi'], [3450, 3450, '']]);
});

test('普通歌词保留罗马音，非中文译文不因元数据被标为中文', async t => {
  for (const text of ['かな', '今日は', '안녕하세요', 'Hello']) {
    const roman = '[00:01.00]romaji';
    const { base } = await fixture(t, () => ({
      ...plain, tlyric: { lyric: '[ti:歌曲]\n[00:01.00]' + text }, romalrc: { lyric: roman },
    }));
    const result = await base.lyrics({ id: '41' });
    assert.equal(result.translationLanguage, '');
    assert.equal(result.romaji, roman);
    assert.deepEqual(result.lines, []);
  }
});

for (const [text, language] of [['漢字ｶﾅ', ''], ['漢字한', ''], ['漢字ㄱ', ''], ['𠀀', 'zh']]) {
  test('逐字译文按 Unicode 脚本判断语种：' + text, async t => {
    const { base } = await fixture(t, () => ({ ...timed, ytlrc: { lyric: '[00:01.00]' + text } }));
    const result = await base.lyrics({ id: '41' });
    assert.equal(result.translationLanguage, language);
    assert.equal(result.lines[0].translation, text);
  });
}

test('正偏移覆盖多个词和轻微倒序时仍保留整行', async t => {
  const lyric = '[offset:+300]\n[100,500](100,40,0)甲(140,60,0)乙(135,180,0)丙(380,220,0)丁';
  const { base } = await fixture(t, () => ({ ...plain, yrc: { lyric } }));
  const { lines } = await base.lyrics({ id: '41' });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, '甲乙丙丁');
  assert.deepEqual(lines[0].words.map(w => [w.start, w.end]), [[0, 1], [1, 2], [2, 15], [80, 300]]);
});

for (const [name, lyric] of [
  ['缺失', undefined], ['空白', ' \n'], ['元数据', '{"t":0}'], ['类型错误', {}],
  ['缺时码', '[1000,1800]甲乙'], ['负时长', '[1000,1800](1000,-50,0)甲'],
  ['时码倒退', '[1000,1800](1900,10,0)甲(1100,500,0)乙'],
  ['溢出', '[1000,999999999999999999](1000,999999999999999999,0)甲'],
]) {
  test('YRC ' + name + '时不将普通 LRC 和翻译替换成假逐字或残行', async t => {
    const { base, requests } = await fixture(t, () => ({ ...plain, yrc: { lyric } }));
    assert.deepEqual(await base.lyrics({ id: '41' }), untimed);
    assert.deepEqual(requests.map(r => r.path), [desktop]);
  });
}

for (const code of [502, 101, 200]) {
  test('逐字接口仅返回 ' + code + ' 时走一次原网页回退，保留普通行与译文', async t => {
    const { base, requests } = await fixture(t, path => path === desktop ? { code } : plain);
    assert.deepEqual(await base.lyrics({ id: '41' }), untimed);
    assert.deepEqual(requests.map(r => r.path), [desktop, web]);
  });
}

test('回退按需补全，网页无翻译时保留原翻译', async t => {
  const { base, requests } = await fixture(t, path => path === desktop
    ? { code: 200, tlyric: { lyric: translation } }
    : { code: 200, lrc: { lyric: lrc } });
  assert.deepEqual(await base.lyrics({ id: '41' }), untimed);
  assert.deepEqual(requests.map(r => r.path), [desktop, web]);
});

test('HTTP 502 仍能退回网页，下次显式重试可恢复逐字', async t => {
  const { base, requests } = await fixture(t, path => path === desktop ? timed : plain);
  const fetch = globalThis.fetch;
  let first = true;
  globalThis.fetch = (url, opts) => {
    if (first && url.includes('/eapi/')) { first = false; return Promise.resolve(new Response('', { status: 502 })); }
    return fetch(url, opts);
  };
  assert.deepEqual(await base.lyrics({ id: '41' }), untimed);
  assert.deepEqual((await base.lyrics({ id: '41' })).lines, lines);
  assert.deepEqual(requests.map(r => r.path), [web, desktop]);
});

test('同曲查询合并，短时复用成功结果，不串歌也不跨账号缓存', async t => {
  const { base, requests } = await fixture(t, () => timed, signedIn);
  const results = await Promise.all([base.lyrics({ id: '41' }), base.lyrics({ id: '41' })]);
  assert.deepEqual(results[1].lines, lines);
  assert.deepEqual((await base.lyrics({ id: '41' })).lines, lines);
  await base.lyrics({ id: '42' });
  base.signOut();
  await base.lyrics({ id: '42' });
  assert.deepEqual(requests.map(r => r.params.id), ['41', '42', '42']);
});

test('退出登录后的在途响应不得跨账号请求网页或污染缓存', async t => {
  let release;
  const { base, requests } = await fixture(t, () => new Promise(resolve => { release = resolve; }), signedIn);
  const inFlight = base.lyrics({ id: '41' });
  base.signOut();
  release({ code: 200 });
  await assert.rejects(inFlight, /账号状态已改变/);
  assert.equal(requests.length, 1);
});

test('登录失效或无权访问不能触发二次请求', async t => {
  for (const code of [301, 401]) {
    const { base, requests } = await fixture(t, () => ({ code }), signedIn);
    await assert.rejects(base.lyrics({ id: '41' }), { code: code === 301 ? 'signIn' : 'unavailable' });
    assert.equal(requests.length, 1);
  }
});

test('播客仍无歌词；无效歌曲 ID 不发请求', async t => {
  const { base, requests } = await fixture(t, () => timed);
  assert.deepEqual(await base.lyrics({ id: 'program:7:41' }), { lrc: '', translation: '', translationLanguage: '', romaji: '', lines: [] });
  await assert.rejects(base.lyrics({ id: 'invalid' }), /无效/);
  assert.equal(requests.length, 0);
});
