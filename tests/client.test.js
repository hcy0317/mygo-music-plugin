import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn } from './netease-fixture.js';

// Client-specific audio profiles must reach the encrypted HTTP identity without replacing the account.
test('高级音质可选择客户端身份，同时保留当前登录会话', async t => {
  const { base, requests } = await fixture(t, () => ({ code: 200, data: [] }), signedIn);
  assert.equal(typeof base.integration?.eapi, 'function');
  await base.integration.eapi('/api/song/enhance/player/url/v1', { ids: '[11]', level: 'vivid' }, { client: { os: 'android', appver: '9.5.61' } });
  const header = requests.at(-1).params.header;
  assert.equal(header.os, 'android');
  assert.equal(header.appver, '9.5.61');
  assert.equal(header.MUSIC_U, 'synthetic-test-session');
  assert.ok(requests.at(-1).headers['User-Agent'].startsWith('NeteaseMusic/' + header.appver));
  assert.equal(header.osver, '12');
});

// Bumpy master requests returned -460 when a PC header was sent with an iPhone User-Agent.
test('音源接口使用与加密参数一致的PC客户端标识', async t => {
  const { base, requests } = await fixture(t, () => ({ code: 200, data: [] }), signedIn);
  await base.integration.eapi('/api/song/enhance/player/url/v1', { ids: '[11]', level: 'jymaster', encodeType: 'flac' });
  const { params, headers } = requests[0];
  assert.equal(params.header.os, 'pc');
  assert.ok(headers['User-Agent'].includes('NeteaseMusicDesktop/' + params.header.appver));
  assert.equal(params.header.MUSIC_U, 'synthetic-test-session');
});

// The snapshot receiver uses the independently documented interface3 desktop endpoint.
test('一起听快照可使用interface3桌面传输，签名仍保留api路径', async t => {
  const {base,requests} = await fixture(t, () => ({code:200,data:{}}), signedIn);
  await base.integration.eapi('/api/listen/together/sync/playlist/get',{roomId:'room-a'},{endpoint:'interface3',desktop:true});
  assert.equal(requests[0].hostname,'interface3.music.163.com');
  assert.equal(requests[0].path,'/api/listen/together/sync/playlist/get');
  assert.equal(requests[0].headers.Origin,'https://music.163.com');
});

// The desktop Together backend receives the same client/device identity in HTTP Cookie and the EAPI body.
test('一起听所有桌面请求在Cookie与加密正文携带相同客户端版本设备和会话', async t => {
  const { base, requests } = await fixture(t, () => ({ code: 200, data: {} }), signedIn);
  for (const suffix of ['room/create', 'play/invitation/accept', 'invite/message/send', 'sync/playlist/get']) {
    await base.integration.eapi('/api/listen/together/' + suffix, { roomId: 'synthetic-room' }, { endpoint: 'interface3', desktop: true });
    const { headers, params, hostname } = requests.at(-1);
    const cookie = new URLSearchParams(headers.Cookie.replace(/;\s*/g, '&'));
    assert.equal(hostname, 'interface3.music.163.com');
    assert.equal(cookie.get('os'), 'pc');
    assert.equal(cookie.get('appver'), '3.1.17.204416');
    assert.equal(cookie.get('versioncode'), '140');
    assert.equal(cookie.get('MUSIC_U'), 'synthetic-test-session');
    for (const key of ['os', 'appver', 'osver', 'versioncode', 'deviceId', 'buildver', 'channel', 'requestId']) {
      assert.equal(cookie.get(key), String(params.header[key]), key + ' must agree across both identity layers');
    }
  }
});

// Inbox actions share a 30-second host budget, so one stalled read must obey its own shorter deadline.
test('收件查询可使用独立超时并取消停滞请求', async t => {
  const { base } = await fixture(t, () => assert.fail('stalled request must not reach a response'), signedIn);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  globalThis.fetch = async (url, init) => {
    signal = init.signal;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  };
  const pending = base.integration.eapi('/api/msg/private/users', {}, { endpoint: 'interface3', desktop: true, timeoutMs: 5000 });
  const rejected = assert.rejects(pending, /请求超时/);
  t.mock.timers.tick(5000);
  assert.equal(signal.aborted, true);
  await rejected;
});

// Each storage.set synchronously replaces the host's whole storage file, including any saved room.
test('只读请求不重复写会话，Cookie 更新和失效仍立即落盘', async t => {
  let cookie;
  const { base } = await fixture(t, () => new Response('{"code":200}', {
    headers: cookie ? { 'Set-Cookie': cookie } : {},
  }), structuredClone(signedIn));
  const writes = [];
  host.storage.set = (key, value) => { if (key === 'session') writes.push(structuredClone(value.cookies)); };
  host.storage.remove = key => writes.push('remove ' + key);
  const read = () => base.browse({ page: 'discovery' });
  await read();
  cookie = 'ignored=value';
  await read();
  cookie = 'NMTID=renewed; Path=/';
  await read();
  await read();
  cookie = 'NMTID=; Max-Age=0';
  await read();
  cookie = 'MUSIC_U=; Max-Age=0';
  await assert.rejects(read, { code: 'signIn' });
  cookie = '';
  await read();
  assert.deepEqual(writes, [
    { MUSIC_U: 'synthetic-test-session', NMTID: 'renewed' },
    { MUSIC_U: 'synthetic-test-session' },
    'remove session',
  ]);
});

// Skipping unchanged cookies must not suppress the retry of a failed durable write.
test('会话落盘失败时下次普通请求重试写入', async t => {
  const { base } = await fixture(t, () => new Response('{"code":200}', {
    headers: { 'Set-Cookie': 'NMTID=renewed' },
  }), structuredClone(signedIn));
  let attempts = 0;
  host.storage.set = (key, value) => {
    if (key !== 'session') return;
    assert.equal(value.cookies.NMTID, 'renewed');
    if (++attempts === 1) throw new Error('storage failed');
  };
  const read = () => base.browse({ page: 'discovery' });
  await assert.rejects(read, /storage failed/);
  await read();
  await read();
  assert.equal(attempts, 2);
});
