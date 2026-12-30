import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn } from './netease-fixture.js';

// The distributed plugin must expose received native cards through a real user action and accept only the chosen invitation.
test('发行插件显式读取原生邀请，选中后才加入好友房间', async t => {
  let plugin;
  t.after(() => plugin?.signOut());
  const native = 'orpheus://open?url1=' + encodeURIComponent('orpheus://nm/play/listenTogether?roomId=received-room&inviterId=8&listenTogetherRefer=inbox_invite') + '&url2=' + encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html?type=android');
  const { requests } = await fixture(t, (path, params) => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    if (path === '/api/msg/private/users') return { code: 200, more: false, msgs: [{ fromUser: { userId: 8, nickname: '测试好友' }, toUser: { userId: 7 }, lastMsgUserId: 8, lastMsgId: 201, lastMsgTime: 1700000000123, lastMsg: JSON.stringify({ type: 23, generalMsg: { nativeUrl: native } }) }] };
    if (path === '/api/listen/together/room/check') return { code: 200, data: { joinable: true } };
    if (path === '/api/listen/together/play/invitation/accept') return { code: 200 };
    if (path === '/api/listen/together/end/v2') return { code: 200, data: { success: true } };
    assert.fail('Unexpected action ' + path);
  }, signedIn);
  globalThis.host.player = { version: 1, snapshot: async () => ({ source: 'netease', trackId: '11', queue: [{ id: '11', source: 'netease' }], position: 1000, playing: false }), apply: async () => assert.fail('loading an inbox cannot control playback') };
  plugin = await import('../index.js?inbox=' + Date.now() + Math.random());
  const idle = await plugin.browse({ page: 'together' });
  const paste = idle.panel.actions.find(a => a.id === 'together.join');
  assert.ok(paste.fields.some(f => f.key === 'invitation'));
  assert.ok(!paste.prompt, 'the invitation input must not wait behind a reveal button');
  assert.equal(requests.length, 0);
  const loaded = await plugin.action({ id: 'together.inbox' });
  assert.equal(requests.some(r => /invitation\/accept|room\/create|invite\/message\/send/.test(r.path)), false);
  const accept = loaded.panel.actions.find(a => a.id === 'together.acceptInvitation');
  const choice = accept.fields.find(f => f.key === 'invitationId').options[0];
  assert.equal(choice.value, '201');
  const joined = await plugin.action({ id: accept.id, values: { invitationId: choice.value } });
  const actual = requests.filter(r => r.path.endsWith('/play/invitation/accept'));
  assert.equal(actual.length, 1);
  assert.equal(actual[0].params.roomId, 'received-room');
  assert.equal(actual[0].params.inviterId, '8');
  assert.ok(joined.panel.actions.find(a => a.id === 'together.join').fields.some(f => f.key === 'invitation'));
  assert.equal(requests.some(r => r.path.endsWith('/sync/list/command/report')), false);
});
