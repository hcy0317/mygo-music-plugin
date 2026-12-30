import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn } from './netease-fixture.js';
import { receivedInvitations } from '../src/invitations.js';

// An incoming official share invitation reaches the user's choices without accepting or sending a room message.
test('读取最近收到的邀请文案，只返回邀请且不会自动加入或发消息', async t => {
  const { base, requests } = await fixture(t, path => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    assert.equal(path, '/api/msg/private/users');
    return { code: 200, more: false, msgs: [{
      fromUser: { userId: 8, nickname: '测试好友' }, toUser: { userId: 7 },
      lastMsgUserId: 8, lastMsgId: 101, lastMsgTime: 1700000000123,
      lastMsg: JSON.stringify({ msg: '来一起听 https://st.music.163.com/listen-together/share/?roomId=room-a&inviterId=8' }),
    }] };
  }, signedIn);
  assert.deepEqual(await receivedInvitations(base.integration), [{
    id: '101', roomId: 'room-a', inviterId: '8', senderName: '测试好友', sentAt: 1700000000123,
  }]);
  const inbox = requests.filter(r => r.path === '/api/msg/private/users');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].params.offset, 0);
  assert.equal(inbox[0].params.total, 'true');
});

// Real Together cards put the room in nativeUrl.url1 while their web URL is only an app-upgrade fallback.
test('原生一起听卡片解析内嵌房间链接，而不把升级页当作邀请', async t => {
  const native = 'orpheus://open?url1=' + encodeURIComponent('orpheus://nm/play/listenTogether?roomId=native-room&inviterId=8&listenTogetherRefer=inbox_invite') + '&url2=' + encodeURIComponent('https://st.music.163.com/app-upgrade/index/index.html?type=android');
  const { base } = await fixture(t, path => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    assert.equal(path, '/api/msg/private/users');
    return { code: 200, more: false, msgs: [{ fromUser: { userId: 8, nickname: '测试好友' }, toUser: { userId: 7 }, lastMsgUserId: 8, lastMsgId: 102, lastMsgTime: 1700000000124, lastMsg: JSON.stringify({ type: 23, generalMsg: { webUrl: 'https://st.music.163.com/app-upgrade/index/index.html?type=android', nativeUrl: native } }) }] };
  }, signedIn);
  assert.deepEqual(await receivedInvitations(base.integration), [{ id: '102', roomId: 'native-room', inviterId: '8', senderName: '测试好友', sentAt: 1700000000124 }]);
});

// A later chat line must not hide an invitation that is still in the recent conversation history.
test('会话最后一条不是邀请时仍能读取近期收到的邀请', async t => {
  const { base, requests } = await fixture(t, (path, params) => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    if (path === '/api/msg/private/users') return { code: 200, more: false, msgs: [{ fromUser: { userId: 8, nickname: '测试好友' }, toUser: { userId: 7 }, lastMsgUserId: 8, lastMsgId: 202, lastMsgTime: 1700000000999, lastMsg: JSON.stringify({ msg: '稍后见' }) }] };
    assert.equal(path, '/api/msg/private/history');
    assert.equal(params.userId, '8');
    assert.equal(params.time, 0);
    return { code: 200, more: false, msgs: [{ fromUser: { userId: 8, nickname: '测试好友' }, toUser: { userId: 7 }, id: 201, time: 1700000000123, msg: JSON.stringify({ msg: 'https://st.music.163.com/listen-together/share/?roomId=history-room&inviterId=8' }) }] };
  }, signedIn);
  assert.deepEqual(await receivedInvitations(base.integration), [{ id: '201', roomId: 'history-room', inviterId: '8', senderName: '测试好友', sentAt: 1700000000123 }]);
  assert.equal(requests.filter(r => r.path === '/api/msg/private/history').length, 1);
});

// Only invitations addressed to this account on the verified official routes become choices; generic upgrade cards are not invitations.
test('排除发出的卡片和伪链接，并合并同房间重复收到的邀请', async t => {
  const valid = 'https://st.music.163.com/listen-together/share/?roomId=room-a&inviterId=8';
  const row = (id, from, to, message, time = id) => ({ fromUser: { userId: from, nickname: '测试好友' }, toUser: { userId: to }, lastMsgUserId: from, lastMsgId: id, lastMsgTime: time, lastMsg: JSON.stringify(message) });
  const { base } = await fixture(t, path => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    if (path === '/api/msg/private/history') return { code: 200, more: false, msgs: [] };
    assert.equal(path, '/api/msg/private/users');
    return { code: 200, more: false, msgs: [
      row(1, 7, 8, { msg: valid }), row(2, 8, 9, { msg: valid }),
      row(3, 8, 7, { msg: valid.replace('st.music.163.com', 'st.music.163.com.evil.example') }),
      row(4, 8, 7, { msg: valid + '&roomId=other' }),
      row(5, 8, 7, { type: 23, msg: '邀请你一起听', generalMsg: { webUrl: 'https://st.music.163.com/app-upgrade/index/index.html?type=android' } }),
      row(6, 8, 7, { msg: valid }, 100), row(7, 8, 7, { msg: valid }, 200),
    ] };
  }, signedIn);
  assert.deepEqual(await receivedInvitations(base.integration), [{ id: '7', roomId: 'room-a', inviterId: '8', senderName: '测试好友', sentAt: 200 }]);
});
