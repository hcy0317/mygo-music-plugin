import test from 'node:test';
import assert from 'node:assert/strict';
import { createTogether } from '../src/together.js';

const track = id => ({ id: String(id), source: 'netease', name: 'Track ' + id, artists: [], album: {}, duration: 180000 });
function rig({clock = () => 1000} = {}) {
  const calls = [];
  const storage = new Map();
  const scheduled = new Map();
  let timerSeq = 0;
  let state = { source: 'netease', trackId: '11', queue: [track(11), track(22)], position: 12000, duration: 180000, playing: true, ready: true, revision: 1, capturedAt: 1000 };
  const host = { storage: { get: k => storage.get(k), set: (k,v) => storage.set(k,v), remove: k => storage.delete(k) }, player: { version: 1, snapshot: async () => structuredClone(state), apply: async command => { state = { ...state, ...command }; return state; } } };
  const api = { generation: () => 0, assertGeneration: () => {}, requireAccount: async () => ({ id: '7' }), fail: (code,message) => Object.assign(new Error(message),{code}), tracks: async ids => ids.map(track), eapi: async (path, params) => { calls.push({path,params}); if (path.endsWith('/room/create')) return {code:200,data:{roomInfo:{roomId:'room-a'}}}; return {code:200,data:{success:true}}; } };
  const controller = createTogether({ api, host, clock, scheduler: { set: (fn,delay) => { const id=++timerSeq; scheduled.set(id,{fn,delay}); return id; }, clear: id => scheduled.delete(id) } });
  return { controller, calls, host, api, state, scheduled };
}

// A successful normal cycle needs no extra account polling. Status reads
// belong only to the failure recovery path, not every two-second update.
test('正常同步不额外轮询账号房间状态', async t => {
  const { controller, api, calls } = rig(); t.after(() => controller.dispose());
  await controller.join('valid-room|8');
  api.eapi = async (path, params) => {
    calls.push({ path, params });
    if (path.endsWith('/sync/playlist/get')) return { code: 200, data: { playCommand: { userId: '8', clientSeq: 1, serverSeq: 1000, targetSongId: '11', playStatus: 'PAUSE', progress: 500 }, playlist: { displayList: { result: ['11', '22'] } } } };
    return { code: 200, data: { success: true, result: true, timeSpan: 30 } };
  };
  await controller.tick(); await controller.tick();
  assert.equal(controller.status().state, 'following');
  assert.equal(calls.some(call => call.path.endsWith('/status/get')), false);
});

// Network failures, auth refusals and ambiguous status bodies cannot prove
// the guest left, and must not replace the error that caused the read.
for (const operation of ['tick', 'refresh']) {
  for (const answer of ['same-room', 'read-error', 'auth-error', 'ambiguous']) {
    test('生命周期反例保留原房间和错误 ' + operation + '/' + answer, async t => {
      const { controller, api, calls, host } = rig(); t.after(() => controller.dispose());
      await controller.join('valid-room|8');
      const failure = new Error('同步暂不可用，请稍后重试');
      const start = calls.length;
      api.eapi = async (path, params) => {
        calls.push({ path, params });
        if (!path.endsWith('/status/get')) throw failure;
        if (answer === 'read-error') throw new Error('状态查询断网');
        if (answer === 'auth-error') throw api.fail('signIn', '状态查询需要登录');
        return { code: 200, data: answer === 'same-room' ? { inRoom: true, roomInfo: { roomId: 'valid-room' } } : { inRoom: true } };
      };
      await assert.rejects(controller[operation](), error => error === failure);
      assert.equal(controller.status().roomId, 'valid-room');
      assert.equal(controller.status().lastError, failure.message);
      assert.equal(host.storage.get('together.room').roomId, 'valid-room');
      assert.equal(controller.page().panel.problem, true);
      assert.deepEqual(calls.slice(start).map(call => call.path), ['/api/listen/together/sync/playlist/get', '/api/listen/together/status/get']);
    });
  }
}

// A different authoritative room means the old local one was left, but it
// does not authorize joining or creating any replacement room.
test('确认账号已在其他房间时只清理本机旧会话', async t => {
  const { controller, api, calls, host, scheduled } = rig(); t.after(() => controller.dispose());
  await controller.join('old-room|8');
  const start = calls.length;
  api.eapi = async (path, params) => {
    calls.push({ path, params });
    return { code: 200, data: path.endsWith('/status/get') ? { inRoom: true, roomInfo: { roomId: 'server-other-room' } } : {} };
  };
  await controller.tick();
  assert.equal(controller.status().state, 'idle');
  assert.equal(host.storage.get('together.room'), undefined);
  assert.equal(scheduled.size, 0);
  assert.equal(controller.page().panel.problem, false);
  assert.match(controller.page().panel.notice, /已离开|已结束/);
  assert.deepEqual(calls.slice(start).map(call => call.path), ['/api/listen/together/sync/playlist/get', '/api/listen/together/status/get']);
});

// An old status confirmation cannot clear a room or account explicitly joined
// meanwhile; its unresolved tick must not block the newer room's polling.
for (const changeAccount of [false, true]) {
  test('旧结束核对不清除新房间账号且不阻塞新tick account=' + changeAccount, async t => {
    const { controller, api, calls, host, scheduled } = rig(); t.after(() => controller.dispose());
    let generation = 0;
    api.generation = () => generation;
    api.assertGeneration = value => { if (value !== generation) throw new Error('账号已改变'); };
    api.requireAccount = async () => ({ id: generation ? '9' : '7' });
    await controller.join('old-room|8');
    let release, started;
    const checking = new Promise(resolve => { started = resolve; });
    api.eapi = async (path, params) => {
      calls.push({ path, params });
      if (path.endsWith('/status/get')) { started(); return new Promise(resolve => { release = resolve; }); }
      if (path.endsWith('/sync/playlist/get')) {
        if (params.roomId === 'old-room') return { code: 200, data: {} };
        return { code: 200, data: { playCommand: { userId: '8', clientSeq: 1, serverSeq: 1000, targetSongId: '11', playStatus: 'PAUSE', progress: 500 }, playlist: { displayList: { result: ['11', '22'] } } } };
      }
      return { code: 200, data: { joinable: true, success: true, result: true, timeSpan: 30 } };
    };
    const old = controller.tick();
    const rejected = assert.rejects(old, /播放快照|账号|房间/);
    await checking;
    controller.forget();
    if (changeAccount) generation++;
    await controller.join('new-room|8');
    const fresh = controller.tick();
    assert.notEqual(fresh, old);
    await fresh;
    const before = await host.player.snapshot();
    release({ code: 200, data: { inRoom: false } });
    await rejected;
    assert.equal(controller.status().roomId, 'new-room');
    assert.equal(controller.status().state, 'following');
    assert.equal(host.storage.get('together.room').roomId, 'new-room');
    assert.equal(scheduled.size, 1);
    assert.deepEqual(await host.player.snapshot(), before);
  });
}

// Once a later explicit refresh confirms closure, an earlier delayed receive
// cannot apply its stale pause/queue or remove the normal ended notice.
test('结束已确认后迟到旧receive不再改变本机播放', async t => {
  const { controller, api, calls, host, scheduled } = rig(); t.after(() => controller.dispose());
  await controller.join('old-room|8');
  let release, started, reads = 0;
  const firstRead = new Promise(resolve => { started = resolve; });
  api.eapi = async (path, params) => {
    calls.push({ path, params });
    if (path.endsWith('/status/get')) return { code: 200, data: { inRoom: false } };
    if (++reads === 1) { started(); return new Promise(resolve => { release = resolve; }); }
    return { code: 200, data: {} };
  };
  const old = controller.refresh();
  const rejected = assert.rejects(old, /房间.*改变|账号/);
  await firstRead;
  await controller.refresh();
  const before = await host.player.snapshot();
  release({ code: 200, data: { playCommand: { userId: '8', clientSeq: 1, serverSeq: 1000, targetSongId: '11', playStatus: 'PAUSE', progress: 500 }, playlist: { displayList: { result: ['11', '22'] } } } });
  await rejected;
  assert.deepEqual(await host.player.snapshot(), before);
  assert.equal(controller.status().state, 'idle');
  assert.equal(host.storage.get('together.room'), undefined);
  assert.equal(scheduled.size, 0);
  assert.match(controller.page().panel.notice, /房间已结束/);
  assert.equal(controller.page().panel.problem, false);
});

// A guest whose host ended the room must confirm the account status, then
// leave only local state instead of staying stuck behind an error room.
for (const operation of ['tick', 'refresh']) {
  test('房主结束后' + operation + '确认状态并正常回到可加入页面', async t => {
    const { controller, api, calls, host, scheduled } = rig(); t.after(() => controller.dispose());
    await controller.join('ended-room|8');
    const before = await host.player.snapshot();
    const start = calls.length;
    api.eapi = async (path, params) => {
      calls.push({ path, params });
      if (path.endsWith('/status/get')) return { code: 200, data: { inRoom: false } };
      return { code: 200, data: {} };
    };
    const result = await controller[operation]();
    assert.equal(result.state, 'idle');
    assert.equal(controller.status().roomId, '');
    assert.equal(host.storage.get('together.room'), undefined);
    assert.equal(scheduled.size, 0);
    const page = controller.page();
    assert.equal(page.panel.problem, false);
    assert.match(page.panel.notice, /房间已结束/);
    const paste = page.panel.actions.find(action => action.id === 'together.join');
    assert.equal(paste.prompt || '', '');
    assert.equal(paste.fields[0].key, 'invitation');
    assert.ok(page.panel.actions.some(action => action.id === 'together.inbox'));
    assert.deepEqual(calls.slice(start).map(call => call.path), ['/api/listen/together/sync/playlist/get', '/api/listen/together/status/get']);
    const end = calls.length;
    controller.page(); controller.page();
    assert.equal(calls.length, end);
    assert.deepEqual(await host.player.snapshot(), before);
  });
}

// The native renderer shows fields directly only when prompt is empty;
// submitting the published text key must still reach the real join protocol.
test('空闲页直接显示粘贴字段，提交邀请文案进入原加入流程且不自动读收件', async t => {
  const { controller, api, calls } = rig(); t.after(() => controller.dispose());
  let reads = 0;
  api.receivedInvitations = async () => { reads++; return []; };
  const page = controller.page(); controller.page();
  const paste = page.panel.actions.find(action => action.id === 'together.join');
  assert.equal(paste.prompt || '', '');
  const field = paste.fields.find(field => field.key === 'invitation');
  assert.equal(new URL(field.placeholder).hostname, 'st.music.163.com');
  assert.ok(page.panel.actions.some(action => action.id === 'together.inbox'));
  assert.equal(reads, 0); assert.equal(calls.length, 0);
  const values = { [field.key]: '好友邀请 https://st.music.163.com/listen-together/share/?roomId=pasted-room&inviterId=8' };
  await controller.join(values[field.key]);
  assert.deepEqual(calls.find(call => call.path.endsWith('/play/invitation/accept')).params, { refer: 'inbox_invite', roomId: 'pasted-room', inviterId: '8' });
  assert.equal(reads, 0);
});

// Incoming choices remain discoverable in an active room, but submitting
// either form must not silently leave, switch rooms or accept anything.
test('房间内可查看和粘贴邀请，提交两个入口都明确要求先退出', async t => {
  const { controller, api, calls, scheduled } = rig(); t.after(() => controller.dispose());
  await controller.create();
  let reads = 0;
  api.receivedInvitations = async () => { reads++; return [{ id: 'received-1', roomId: 'other-room', inviterId: '8', senderName: '合成好友', sentAt: 1700000000000 }]; };
  const before = calls.length;
  const original = controller.status();
  const paste = controller.page().panel.actions.find(action => action.id === 'together.join');
  assert.equal(paste.prompt || '', '');
  const field = paste.fields.find(field => field.key === 'invitation');
  assert.match(controller.page().panel.text, /先退出当前房间/);
  await controller.loadInvitations();
  const accepted = controller.page().panel.actions.find(action => action.id === 'together.acceptInvitation');
  const option = accepted.fields.find(field => field.key === 'invitationId').options[0];
  assert.equal(reads, 1); assert.equal(calls.length, before);
  const values = { [field.key]: 'other-room|8' };
  await assert.rejects(controller.join(values[field.key]), /退出/);
  await assert.rejects(controller.joinReceived(option.value), /退出/);
  assert.equal(calls.length, before);
  assert.equal(controller.status().roomId, original.roomId);
  assert.equal(controller.status().state, original.state);
  assert.equal(scheduled.size, 1);
  assert.match(controller.page().panel.notice, /退出/);
  assert.equal(controller.page().panel.problem, true);
});

// Query errors and empty inboxes offer a deliberate paste path, and browsing
// the resulting panel never retries the network on its own.
test('空收件与读取失败就近提示，仍可直接粘贴且浏览不自动重试', async t => {
  const { controller, api, calls } = rig(); t.after(() => controller.dispose());
  let reads = 0;
  api.receivedInvitations = async () => { reads++; throw new Error('收件查询暂不可用'); };
  await assert.rejects(controller.loadInvitations(), /收件查询暂不可用/);
  assert.equal(controller.page().panel.problem, true);
  assert.match(controller.page().panel.notice, /收件查询暂不可用/);
  controller.page(); controller.page();
  assert.equal(reads, 1); assert.equal(calls.length, 0);
  api.receivedInvitations = async () => { reads++; return []; };
  await controller.loadInvitations();
  const page = controller.page();
  assert.equal(page.panel.problem, false);
  assert.match(page.panel.notice, /最近未发现.*粘贴/);
  assert.equal(page.panel.actions.some(action => action.id === 'together.acceptInvitation'), false);
  const paste = page.panel.actions.find(action => action.id === 'together.join');
  assert.equal(paste.prompt || '', '');
  await controller.join({ [paste.fields[0].key]: 'manual-room|8' }[paste.fields[0].key]);
  assert.equal(calls.find(call => call.path.endsWith('/play/invitation/accept')).params.roomId, 'manual-room');
  assert.equal(reads, 2);
});

// Only an option from this account's loaded inbox is accepted; stale rooms
// then use the existing room check and its real actionable refusal.
test('未载入和未知收件选项不能加入，过期选项保留服务原因且不自动重发', async t => {
  const { controller, api, calls } = rig(); t.after(() => controller.dispose());
  await assert.rejects(controller.joinReceived('received-1'), /查看收到的邀请/);
  assert.equal(calls.length, 0);
  api.receivedInvitations = async () => [{ id: 'received-1', roomId: 'expired-room', inviterId: '8', senderName: '合成好友', sentAt: 1700000000000 }];
  await controller.loadInvitations();
  await assert.rejects(controller.joinReceived('expired-room|8'), /选择列表/);
  assert.equal(calls.length, 0);
  api.eapi = async (path, params) => { calls.push({ path, params }); return { code: 200, data: { joinable: false, copywriting: '这个邀请已过期，请好友重新分享' } }; };
  const action = controller.page().panel.actions.find(action => action.id === 'together.acceptInvitation');
  await assert.rejects(controller.joinReceived(action.fields[0].options[0].value), /这个邀请已过期/);
  assert.match(controller.page().panel.notice, /这个邀请已过期/);
  assert.equal(controller.page().panel.problem, true);
  controller.page(); controller.page();
  assert.deepEqual(calls.map(call => call.path), ['/api/listen/together/room/check']);
  assert.equal(controller.status().state, 'idle');
});

// An old account's resolution cannot publish options or clear a newer
// account's pending promise, regardless of the order the answers arrive.
for (const oldFirst of [true, false]) {
  test('收件账号竞态不覆盖新选项或清新请求 oldFirst=' + oldFirst, async t => {
    const { controller, api, calls } = rig(); t.after(() => controller.dispose());
    let generation = 0;
    api.generation = () => generation;
    api.assertGeneration = value => { if (value !== generation) throw new Error('账号已改变'); };
    const replies = [];
    api.receivedInvitations = () => new Promise(resolve => replies.push(resolve));
    const old = controller.loadInvitations();
    const rejected = assert.rejects(old, /账号|列表/);
    generation++;
    const fresh = controller.loadInvitations();
    assert.equal(replies.length, 2);
    const oldRows = [{ id: 'old', roomId: 'old-room', inviterId: '8', senderName: '旧账号好友', sentAt: 1 }];
    const newRows = [{ id: 'new', roomId: 'new-room', inviterId: '9', senderName: '新账号好友', sentAt: 2 }];
    if (oldFirst) {
      replies[0](oldRows); await rejected;
      assert.equal(controller.loadInvitations(), fresh);
      replies[1](newRows); await fresh;
    } else {
      replies[1](newRows); await fresh;
      replies[0](oldRows); await rejected;
    }
    const choices = controller.page().panel.actions.find(action => action.id === 'together.acceptInvitation').fields[0].options;
    assert.deepEqual(choices.map(choice => choice.value), ['new']);
    assert.equal(controller.page().panel.problem, false);
    await assert.rejects(controller.joinReceived('old'), /选择列表/);
    assert.equal(calls.length, 0);
  });
}

// Forget also invalidates a same-generation pending read, and a later load
// remains intact when the forgotten read eventually settles.
test('forget清除收件并阻止同代次旧回包复活选项', async t => {
  const { controller, api, calls } = rig(); t.after(() => controller.dispose());
  const replies = [];
  api.receivedInvitations = () => new Promise(resolve => replies.push(resolve));
  const old = controller.loadInvitations();
  const rejected = assert.rejects(old, /账号|列表/);
  controller.forget();
  const fresh = controller.loadInvitations();
  replies[0]([{ id: 'old', roomId: 'old-room', inviterId: '8', senderName: '旧邀请', sentAt: 1 }]);
  await rejected;
  assert.equal(controller.loadInvitations(), fresh);
  replies[1]([{ id: 'new', roomId: 'new-room', inviterId: '9', senderName: '新邀请', sentAt: 2 }]);
  await fresh;
  assert.deepEqual(controller.page().panel.actions.find(action => action.id === 'together.acceptInvitation').fields[0].options.map(option => option.value), ['new']);
  controller.forget();
  assert.equal(controller.page().panel.actions.some(action => action.id === 'together.acceptInvitation'), false);
  await assert.rejects(controller.joinReceived('new'), /查看收到的邀请/);
  assert.equal(calls.length, 0);
});

// Reading the inbox is explicit and shared; only submitting one of its
// published option values may enter the existing guest join protocol.
test('收到邀请显式读取只查一次，提交页面选项才接受并保持成员队列保护', async t => {
  const { controller, api, calls, host } = rig();
  t.after(() => controller.dispose());
  let reads = 0, finish;
  api.receivedInvitations = () => { reads++; return new Promise(resolve => { finish = resolve; }); };
  const before = await host.player.snapshot();
  controller.page(); controller.page();
  assert.equal(reads, 0);
  assert.equal(calls.length, 0);
  const first = controller.loadInvitations();
  const second = controller.loadInvitations();
  assert.equal(first, second);
  finish([{ id: 'received-1', roomId: 'friend-room', inviterId: '8', senderName: '合成好友', sentAt: 1700000000000 }]);
  await first;
  assert.equal(reads, 1);
  assert.equal(calls.length, 0);
  assert.equal(controller.status().state, 'idle');
  const action = controller.page().panel.actions.find(action => action.id === 'together.acceptInvitation');
  const choice = action.fields.find(field => field.key === 'invitationId');
  assert.equal(choice.value, undefined);
  assert.equal(choice.options[0].value, 'received-1');
  await controller.joinReceived(choice.options[0].value);
  assert.deepEqual(calls.find(call => call.path.endsWith('/play/invitation/accept')).params, { refer: 'inbox_invite', roomId: 'friend-room', inviterId: '8' });
  assert.equal(controller.status().role, 'guest');
  assert.equal(calls.some(call => ['/room/create', '/invite/message/send', '/sync/list/command/report', '/play/command/report', '/end/v2'].some(path => call.path.endsWith(path))), false);
  assert.deepEqual(await host.player.snapshot(), before);
});

// Creating a room twice concurrently must write once, share the real queue, and keep page reads harmless.
test('创建一起听只提交一次，序列化当前队列与毫秒进度，浏览页面不重复写操作', async t => {
  const {controller,calls} = rig();
  t.after(() => controller.dispose());
  await Promise.all([controller.create(),controller.create()]);
  assert.equal(calls.filter(c => c.path.endsWith('/room/create')).length,1);
  const queue = calls.find(c => c.path.endsWith('/sync/list/command/report'));
  assert.ok(queue);
  const payload = JSON.parse(queue.params.playlistParam);
  assert.deepEqual(payload.displayList,['11','22']);
  assert.deepEqual(payload.version,[{userId:'7',version:1}]);
  const command = calls.find(c => c.path.endsWith('/play/command/report'));
  assert.equal(JSON.parse(command.params.commandInfo).progress,12000);
  assert.equal(controller.status().roomId,'room-a');
  const count = calls.length;
  await controller.page();
  await controller.page();
  assert.equal(calls.length,count);
});

// Joining accepts only a deliberate invitation and must not replace the other listener's queue with ours.
test('加入邀请使用邀请者身份字段，不覆盖房主队列', async t => {
  const {controller,api,calls} = rig();
  t.after(() => controller.dispose());
  assert.equal(typeof controller.join,'function');
  api.eapi = async (path,params) => { calls.push({path,params}); return {code:200,data:{joinable:true}}; };
  await controller.join('https://st.music.163.com/listen-together/share/?roomId=room-b&inviterId=8');
  const accepted = calls.find(item => item.path.endsWith('/play/invitation/accept'));
  assert.deepEqual(accepted.params,{refer:'inbox_invite',roomId:'room-b',inviterId:'8'});
  assert.equal(controller.status().role,'guest');
  assert.equal(calls.some(item => item.path.endsWith('/sync/list/command/report')),false);
});

// A peer's ordered snapshot must pause/seek the real host bridge, not merely update room text.
test('接收对方暂停进度并应用本机，重复快照不会回传成新的播放命令', async t => {
  const {controller,api,host,calls} = rig({clock:() => 1700000010000});
  t.after(() => controller.dispose());
  assert.equal(typeof controller.tick,'function');
  api.eapi = async (path,params) => {
    calls.push({path,params});
    if (path.endsWith('/sync/playlist/get')) return {code:200,data:{playCommand:{userId:'8',clientSeq:3,serverSeq:1700000009000,targetSongId:'11',playStatus:'PAUSE',progress:2500},playlist:{displayList:{changed:true,result:['11','22']},version:[{userId:'8',version:1}]}}};
    return {code:200,data:{joinable:true,result:true,timeSpan:30}};
  };
  await controller.join('room-b|8');
  await controller.tick();
  const state = await host.player.snapshot();
  assert.equal(state.playing,false);
  assert.equal(state.position,2500);
  const reported = calls.filter(item => item.path.endsWith('/play/command/report')).length;
  await controller.tick();
  assert.equal(calls.filter(item => item.path.endsWith('/play/command/report')).length,reported);
  assert.equal(controller.status().serverSeq,1700000009000);
});

// Local pause events must be reported once, while our own older server echo never resumes the host.
test('本机暂停只上报一次，自身旧回声不能恢复播放', async t => {
  const {controller,api,host,calls} = rig();
  t.after(() => controller.dispose());
  await controller.create();
  api.eapi = async (path,params) => {
    calls.push({path,params});
    if (path.endsWith('/sync/playlist/get')) return {code:200,data:{playCommand:{userId:'7',clientSeq:2,serverSeq:1000,targetSongId:'11',playStatus:'PLAY',progress:12000},playlist:{displayList:{result:['11','22']}}}};
    return {code:200,data:{result:true,timeSpan:30}};
  };
  await host.player.apply({playing:false});
  await controller.tick();
  await controller.tick();
  const commands = calls.filter(item => item.path.endsWith('/play/command/report')).map(item => JSON.parse(item.params.commandInfo));
  assert.deepEqual(commands.map(item => item.commandType),['GOTO','PAUSE']);
  assert.equal((await host.player.snapshot()).playing,false);
});

// A late join must advance a PLAY command by its server timestamp, not replay its old progress.
test('较晚加入按服务端毫秒时间推进PLAY进度', async t => {
  const {controller,api,host} = rig({clock:() => 1700000010000});
  t.after(() => controller.dispose());
  api.eapi = async path => path.endsWith('/sync/playlist/get') ? {code:200,data:{playCommand:{userId:'8',clientSeq:1,serverSeq:1700000002000,targetSongId:'11',playStatus:'PLAY',progress:5000},playlist:{displayList:{result:['11','22']}}}} : {code:200,data:{joinable:true}};
  await controller.join('room-b|8');
  await controller.tick();
  assert.equal((await host.player.snapshot()).position,13000);
});

// Room work starts only after a deliberate create, polls continuously, and is cancellable on dispose.
test('显式加入房间后持续轮询，销毁时停止后续定时任务', async t => {
  const {controller,api,calls,scheduled} = rig();
  t.after(() => controller.dispose());
  assert.equal(scheduled.size,0);
  await controller.create();
  assert.equal(scheduled.size,1);
  api.eapi = async (path,params) => { calls.push({path,params}); return path.endsWith('/sync/playlist/get') ? {code:200,data:{playCommand:{userId:'7',clientSeq:2,serverSeq:1000,targetSongId:'11',playStatus:'PLAY',progress:12000}}} : {code:200,data:{result:true,timeSpan:30}}; };
  const [id,pending] = [...scheduled][0];
  scheduled.delete(id);
  assert.ok(pending.delay <= 2000);
  await pending.fn();
  assert.equal(calls.filter(item => item.path.endsWith('/sync/playlist/get')).length,1);
  assert.equal(scheduled.size,1);
  controller.dispose();
  assert.equal(scheduled.size,0);
});

// A local pause during remote PLAY buffering was ignored, then overwritten when loading finished.
test('一起听缓冲时的本机暂停立即同步，缓冲完成后保持暂停', async t => {
  let now = 1700000010000;
  const {controller,api,host,calls} = rig({clock:() => now});
  t.after(() => controller.dispose());
  let loading = true;
  let frame = {userId:'8',clientSeq:1,serverSeq:1700000002000,targetSongId:'11',playStatus:'PLAY',progress:5000};
  const apply = host.player.apply;
  host.player.apply = command => apply({...command,ready:!loading,loading});
  api.eapi = async (path,params) => {
    calls.push({path,params});
    if (path.endsWith('/play/command/report')) {
      const command = JSON.parse(params.commandInfo);
      frame = {...command,userId:'7',serverSeq:now};
    }
    if (path.endsWith('/sync/playlist/get')) return {code:200,data:{playCommand:frame,playlist:{displayList:{changed:false,result:['11','22']}}}};
    return {code:200,data:{joinable:true,result:true,timeSpan:30}};
  };
  await controller.join('room-b|8');
  await controller.tick();
  assert.equal(controller.status().state,'buffering');
  await apply({playing:false,revision:2,commandId:undefined,origin:undefined});
  await controller.tick();
  const commands = calls.filter(item => item.path.endsWith('/play/command/report')).map(item => JSON.parse(item.params.commandInfo));
  assert.deepEqual(commands.map(command => command.commandType),['PAUSE']);
  assert.equal((await host.player.snapshot()).playing,false);
  assert.equal(controller.status().state,'following');
  now += 5000;
  loading = false;
  await apply({ready:true,loading:false});
  await controller.tick();
  assert.equal((await host.player.snapshot()).playing,false);
  assert.equal(calls.filter(item => item.path.endsWith('/play/command/report')).length,1);
});

// An accepted local pause must survive delayed server reads of a previously observed peer PLAY.
test('一起听暂停后忽略旧PLAY，仍接收对方后续的新播放命令', async t => {
  let now = 1700000010000;
  const {controller,api,host,calls} = rig({clock:() => now});
  t.after(() => controller.dispose());
  let frame = {userId:'8',clientSeq:1,serverSeq:1700000002000,targetSongId:'11',playStatus:'PLAY',progress:5000};
  api.eapi = async (path,params) => {
    calls.push({path,params});
    if (path.endsWith('/sync/playlist/get')) return {code:200,data:{playCommand:frame,playlist:{displayList:{changed:false,result:['11','22']}}}};
    return {code:200,data:{joinable:true,result:true,timeSpan:30}};
  };
  await controller.join('room-b|8');
  await controller.tick();
  await host.player.apply({playing:false,revision:2,commandId:undefined,origin:undefined});
  await controller.tick();
  for (let i = 0; i < 2; i++) {
    now += 2000;
    await controller.tick();
    assert.equal((await host.player.snapshot()).playing,false);
  }
  assert.equal(calls.filter(item => item.path.endsWith('/play/command/report')).length,1);
  frame = {...frame,clientSeq:2,serverSeq:now,progress:14000};
  await controller.tick();
  assert.equal((await host.player.snapshot()).playing,true);
});

// Decode/loading delay must not strand the listener at a stale seek target or echo the peer's PLAY back.
test('缓冲完成后按同一权威快照重新校正进度，不回传远端PLAY', async t => {
  let now = 1700000010000;
  const {controller,api,host,calls} = rig({clock:() => now});
  t.after(() => controller.dispose());
  let loading = true;
  const apply = host.player.apply;
  host.player.apply = command => apply({...command,ready:!loading,loading});
  api.eapi = async (path,params) => { calls.push({path,params}); return path.endsWith('/sync/playlist/get') ? {code:200,data:{playCommand:{userId:'8',clientSeq:1,serverSeq:1700000002000,targetSongId:'11',playStatus:'PLAY',progress:5000},playlist:{displayList:{result:['11','22']}}}} : {code:200,data:{joinable:true,timeSpan:30,result:true}}; };
  await controller.join('room-b|8');
  await controller.tick();
  assert.equal(controller.status().state,'buffering');
  now += 5000;
  loading = false;
  await apply({position:0,ready:true,loading:false});
  await controller.tick();
  assert.equal((await host.player.snapshot()).position,18000);
  assert.equal(controller.status().state,'following');
  assert.equal(calls.filter(item => item.path.endsWith('/play/command/report')).length,0);
});

// Queue updates are independent of the last play command; our own play echo must not hide a peer's new queue.
test('自身播放回声中仍接收好友的新队列，且不把该队列回传', async t => {
  const {controller,api,host,calls} = rig();
  t.after(() => controller.dispose());
  await controller.create();
  api.eapi = async (path,params) => { calls.push({path,params}); return path.endsWith('/sync/playlist/get') ? {code:200,data:{playCommand:{userId:'7',clientSeq:2,serverSeq:1000,targetSongId:'11',playStatus:'PLAY',progress:12000},playlist:{displayList:{changed:true,result:['11','33']},version:[{userId:'8',version:2}]}}} : {code:200,data:{result:true,timeSpan:30}}; };
  await controller.tick();
  assert.deepEqual((await host.player.snapshot()).queue.map(item => item.id),['11','33']);
  await controller.tick();
  assert.equal(calls.filter(item => item.path.endsWith('/sync/list/command/report')).length,1);
  assert.equal((await host.player.snapshot()).position,12000);
});

// Leaving immediately revokes old receive work, even while the server has not acknowledged end yet.
test('退出请求等待期间旧快照不能再改变本机播放', async t => {
  const {controller,api,host} = rig();
  t.after(() => controller.dispose());
  await controller.create();
  const snapshot = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const ended = Promise.withResolvers();
  api.eapi = async path => {
    if (path.endsWith('/sync/playlist/get')) { entered.resolve(); return snapshot.promise; }
    if (path.endsWith('/end/v2')) return ended.promise;
    return {code:200,data:{result:true,timeSpan:30}};
  };
  const pending = controller.tick();
  await entered.promise;
  const leaving = controller.leave();
  snapshot.resolve({code:200,data:{playCommand:{userId:'8',clientSeq:1,serverSeq:1700000000000,targetSongId:'11',playStatus:'PAUSE',progress:500},playlist:{displayList:{result:['11','22']}}}});
  try {
    await assert.rejects(pending,/已改变|当前没有/);
    assert.equal((await host.player.snapshot()).playing,true);
  } finally {
    ended.resolve({code:200,data:{success:true}});
    await leaving;
  }
});

// Explicit resume must confirm account membership and reuse the existing room without accepting/creating again.
test('重启后的显式恢复复用已有房间，不重复创建或加入', async t => {
  const {controller,api,host,calls} = rig({clock:()=>1700000010000});
  await controller.create();
  controller.dispose();
  const restored = createTogether({api,host,clock:()=>1700000010000,scheduler:{set:()=>1,clear:()=>{}}});
  t.after(()=>restored.dispose());
  assert.equal(typeof restored.resume,'function');
  api.eapi = async (path,params) => { calls.push({path,params}); if(path.endsWith('/status/get'))return {code:200,data:{inRoom:true,roomInfo:{roomId:'room-a'}}}; if(path.endsWith('/sync/playlist/get'))return {code:200,data:{playCommand:{userId:'8',clientSeq:3,serverSeq:1700000009000,targetSongId:'11',playStatus:'PAUSE',progress:4500},playlist:{displayList:{result:['11','22']}}}}; return {code:200,data:{result:true,timeSpan:30}}; };
  await restored.resume();
  assert.equal(restored.status().roomId,'room-a');
  assert.equal((await host.player.snapshot()).position,4500);
  assert.equal(calls.filter(item=>item.path.endsWith('/room/create')).length,1);
  assert.equal(calls.filter(item=>item.path.endsWith('/play/invitation/accept')).length,0);
});

// A timed-out write is not automatically replayed by the next polling callback.
test('播放命令结果未知时停止自动写入，保留错误供显式重新同步', async t => {
  const {controller,api,host,calls,scheduled} = rig();
  t.after(()=>controller.dispose());
  await controller.create();
  await host.player.apply({playing:false});
  api.eapi = async (path,params) => { calls.push({path,params}); if(path.endsWith('/play/command/report'))throw new Error('请求结果未确认'); return {code:200,data:{result:true}}; };
  const [id,pending] = [...scheduled][0];
  scheduled.delete(id);
  await pending.fn();
  assert.equal(scheduled.size,0);
  assert.match(controller.status().lastError,/未确认/);
});

// Background room errors must use a field the native Browse renderer actually displays.
test('房间操作失败时在页面正文显示错误原因', async t => {
  const {controller,api} = rig();
  t.after(()=>controller.dispose());
  api.eapi=async()=>{throw new Error('服务暂不可用，请重新同步');};
  await assert.rejects(controller.create(),/服务暂不可用/);
  const page=await controller.page();
  assert.match(page.panel.notice,/服务暂不可用/);
  assert.equal(page.panel.problem,true);
  assert.equal(page.sections,undefined);
});

// The page shows only the room's real state, and offers its invitation to copy.
test('房间页只呈现真实状态，复制邀请不调用业务接口', async t => {
  const {controller,calls} = rig();
  t.after(()=>controller.dispose());
  const empty = controller.page();
  assert.equal(empty.panel.title,'还没有在一起听');
  assert.equal(empty.panel.facts,undefined);
  const paste = empty.panel.actions.find(action => action.id === 'together.join');
  assert.equal(paste.prompt || '', '');
  assert.equal(paste.fields[0].key, 'invitation');
  assert.ok(empty.panel.actions.some(action => action.id === 'together.inbox'));
  assert.equal(calls.length, 0);
  assert.equal(empty.panel.actions.some(a=>a.copy),false);
  await controller.create();
  const page=controller.page();
  assert.equal(page.panel.title,'正在一起听');
  const facts=Object.fromEntries(page.panel.facts.map(f=>[f.label,f.value]));
  assert.equal(facts['房间号'],'room-a');
  assert.equal(facts['我的身份'],'房主');
  assert.equal(facts['当前歌曲'],'Track 11');
  const copy=page.panel.actions.find(a=>a.copy);
  assert.match(copy.copy,/我的耳机分你一半/);
  const url = new URL(copy.copy.match(/https:\/\/[^\s]+/)[0]);
  assert.equal(url.origin + url.pathname,'https://st.music.163.com/listen-together/share/');
  assert.equal(url.searchParams.get('roomId'),'room-a');
  assert.equal(url.searchParams.get('inviterId'),'7');
  assert.equal(url.searchParams.get('songId'),'11');
  assert.equal(copy.label,'复制邀请');
  const leave=page.panel.actions.at(-1);
  assert.equal(leave.id,'together.leave');
  assert.equal(leave.style,'danger');
  assert.equal(calls.some(c=>String(c.path).includes('copy')),false);
});

// A saved room is a quiet recovery, after the ways to create or join one.
test('恢复房间是低优先操作', async t => {
  const {controller,host}=rig();
  t.after(()=>controller.dispose());
  host.storage.set('together.room',{roomId:'room-old',inviterId:'8',userId:'7',role:'host'});
  const page=controller.page();
  const resume=page.panel.actions.find(a=>a.id==='together.resume');
  assert.ok(resume);
  assert.equal(resume.style,'quiet');
  assert.equal(page.panel.actions.at(-1),resume);
  assert.equal(page.panel.actions[0].id,'together.create');
});

test('官方邀请文案可直接粘贴加入，短链先解析再校验', async t => {
  const {controller,api,calls} = rig(); t.after(()=>controller.dispose());
  const target='https://st.music.163.com/listen-together/share/?songId=11&roomId=room-b&inviterId=8';
  const resolved=[];
  api.resolveInvitation = async url => { resolved.push(url); return target; };
  await controller.join('我的耳机分你一半，和我一起听歌吧～快点开看看 https://163cn.tv/testShare (@网易云音乐)');
  assert.deepEqual(resolved,['https://163cn.tv/testShare']);
  assert.deepEqual(calls.find(c=>c.path.endsWith('/play/invitation/accept')).params,{refer:'inbox_invite',roomId:'room-b',inviterId:'8'});
});

test('官方长链分享文案加入不做短链请求', async t => {
  const {controller,api,calls} = rig(); t.after(()=>controller.dispose());
  api.resolveInvitation = async()=>assert.fail('long invite needs no resolution');
  await controller.join('我的耳机分你一半 https://st.music.163.com/listen-together/share/?songId=11&roomId=room-b&inviterId=8 (@网易云音乐)');
  assert.equal(calls.find(c=>c.path.endsWith('/play/invitation/accept')).params.roomId,'room-b');
});

async function friendsRig(t, rows) {
  const r=rig(); t.after(()=>r.controller.dispose()); await r.controller.create();
  r.api.eapi=async(path,params)=>{r.calls.push({path,params}); return path.endsWith('/mutual/follows/get/v2') ? {code:200,data:{mutualFollowLists:rows}} : {code:200,data:{success:true}};};
  return r;
}

test('显式加载好友只读，显示真实联系人且浏览和选择不发送邀请', async t => {
  const {controller,calls}=await friendsRig(t,[
    {userInfo:{userId:8,nickname:'同名好友',mutual:true}},
    {userInfo:{userId:9,nickname:'同名好友',mutual:true},customNickname:'备注好友'},
    {userInfo:{userId:7,nickname:'自己',mutual:true}},
    {userInfo:{userId:8,nickname:'重复',mutual:true}},
  ]);
  assert.equal(controller.page().panel.actions.some(a=>a.id==='together.invite'),false);
  const before=calls.length;
  await Promise.all([controller.loadFriends(),controller.loadFriends()]);
  assert.equal(calls.length,before+1);
  const page=controller.page(); controller.page();
  const send=page.panel.actions.find(a=>a.id==='together.invite');
  assert.ok(send); assert.equal(send.fields[0].key,'friendId');
  assert.deepEqual(send.fields[0].options.map(o=>o.value),['8','9']);
  assert.match(send.fields[0].options[1].label,/备注好友/);
  assert.equal(send.fields[0].value,undefined);
  assert.equal(calls.some(c=>c.path.endsWith('/invite/message/send')),false);
  assert.equal(calls.length,before+1);
});

test('只向已选好友显式发送原生邀请卡，不自动重发或广播', async t => {
  const {controller,api,calls}=await friendsRig(t,[{userInfo:{userId:8,nickname:'好友',mutual:true}}]);
  await controller.loadFriends();
  await assert.rejects(controller.invite(''),/选择/);
  await assert.rejects(controller.invite('7'),/选择|自己/);
  await assert.rejects(controller.invite('99'),/选择|好友/);
  let finish;
  api.eapi=async(path,params)=>{calls.push({path,params}); if(path.endsWith('/room/check'))return {code:200,data:{joinable:true}}; return new Promise(resolve=>{finish=resolve;});};
  const sent=controller.invite('8'); const duplicate=controller.invite('8');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.path.endsWith('/invite/message/send')).length,1);
  finish({code:200,data:{success:true}}); await Promise.all([sent,duplicate]);
  assert.deepEqual(calls.at(-1),{path:'/api/listen/together/invite/message/send',params:{roomId:'room-a',acceptorId:'8'}});
  assert.match(controller.page().panel.notice,/已.*好友.*邀请/);
});

test('未确认发送结果可见，浏览不会重新发送，退出会清空好友选择', async t => {
  const {controller,api,calls}=await friendsRig(t,[{userInfo:{userId:8,nickname:'好友',mutual:true}}]);
  await controller.loadFriends();
  api.eapi=async(path,params)=>{calls.push({path,params}); if(path.endsWith('/invite/message/send'))throw new Error('请求结果未确认'); return {code:200,data:{success:true}};};
  await assert.rejects(controller.invite('8'),/未确认/);
  const n=calls.length; controller.page(); controller.page(); assert.equal(calls.length,n);
  assert.match(controller.page().panel.notice,/未确认/);
  await controller.leave();
  assert.equal(controller.page().panel.actions.some(a=>a.id==='together.invite'),false);
});

test('旧房间好友响应不能写回新会话', async t => {
  const {controller,api}=await friendsRig(t,[]); let finish;
  api.eapi=async()=>new Promise(resolve=>{finish=resolve;});
  const pending=controller.loadFriends(); await new Promise(resolve=>setImmediate(resolve));
  controller.forget(); finish({code:200,data:{mutualFollowLists:[{userInfo:{userId:8,nickname:'旧好友'}}]}});
  await assert.rejects(pending,/房间|账号/);
  assert.equal(controller.page().panel.actions.some(a=>a.id==='together.invite'),false);
});


test('解析邀请期间账号改变不会给新账号加入房间', async t => {
 const {controller,api,calls}=rig(); t.after(()=>controller.dispose()); let finish, changed=false;
 api.resolveInvitation=async()=>new Promise(resolve=>{finish=resolve;});
 api.assertGeneration=()=>{if(changed)throw new Error('账号状态已改变');};
 const joining=controller.join('https://163cn.tv/test'); await new Promise(resolve=>setImmediate(resolve));
 changed=true; finish('https://st.music.163.com/listen-together/share/?roomId=room-b&inviterId=8');
 await assert.rejects(joining,/账号/); assert.equal(calls.length,0);
});

test('服务拒绝邀请不显示发送成功，下一次浏览不自动发送', async t => {
 const {controller,api,calls}=await friendsRig(t,[{userInfo:{userId:8,nickname:'好友'}}]); await controller.loadFriends();
 api.eapi=async(path,params)=>{calls.push({path,params});return {code:200,data:{success:false}};};
 await assert.rejects(controller.invite('8'),/未确认/); const n=calls.length;
 assert.equal(controller.page().panel.problem,true); assert.doesNotMatch(controller.page().panel.notice,/已向/); assert.equal(calls.length,n);
});

// An expired room must be reported before the explicit send action can deliver an unusable native card.
test('过期一起听房间不能发送原生邀请且不会自动创建新房间', async t => {
  const { controller, api, calls } = await friendsRig(t, [{ userInfo: { userId: 8, nickname: '好友' } }]);
  await controller.loadFriends();
  const before = calls.length;
  api.eapi = async (path, params) => {
    calls.push({ path, params });
    if (path.endsWith('/room/check')) return { code: 200, data: { joinable: false, status: 'EXPIRED', copywriting: '一起听已失效，可邀请好友进入新的一起听' } };
    return { code: 200, data: { success: true } };
  };
  await assert.rejects(controller.invite('8'), /一起听已失效/);
  assert.equal(calls.slice(before).some(c => c.path.endsWith('/invite/message/send') || c.path.endsWith('/room/create') || c.path.endsWith('/play/invitation/accept')), false);
  assert.match(controller.page().panel.notice, /一起听已失效/);
});

// The service can explain expired or incompatible rooms; the join UI must preserve that actionable reason.
test('加入失败保留服务端的版本或过期原因', async t => {
  const { controller, api, calls } = rig(); t.after(() => controller.dispose());
  api.eapi = async (path, params) => { calls.push({ path, params }); return { code: 200, data: { joinable: false, copywriting: '对方当前版本较低，需升级至最新版本才可以一起听歌' } }; };
  await assert.rejects(controller.join('synthetic-room|8'), /对方当前版本较低/);
  assert.equal(calls.some(c => c.path.endsWith('/play/invitation/accept')), false);
});

// Closing or changing rooms during the read-only invitation check must prevent the later message write.
test('检查邀请有效性期间房间改变不会发送旧房间邀请', async t => {
  const { controller, api, calls } = await friendsRig(t, [{ userInfo: { userId: 8, nickname: '好友' } }]);
  await controller.loadFriends();
  let release, started;
  const checking = new Promise(resolve => { started = resolve; });
  api.eapi = async (path, params) => {
    calls.push({ path, params });
    if (path.endsWith('/room/check')) { started(); return new Promise(resolve => { release = resolve; }); }
    return { code: 200, data: { success: true } };
  };
  const pending = controller.invite('8');
  await checking;
  controller.forget();
  release({ code: 200, data: { joinable: true } });
  await assert.rejects(pending, /房间|账号/);
  assert.equal(calls.some(c => c.path.endsWith('/invite/message/send')), false);
});
