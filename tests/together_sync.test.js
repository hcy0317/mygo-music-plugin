import test from 'node:test';
import assert from 'node:assert/strict';
import { createTogether } from '../src/together.js';

const song = id => ({ id: String(id), source: 'netease', name: 'Track ' + id, artists: [], album: {}, duration: 180000 });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function rig({ capturedAt = true } = {}) {
  let now = 1700000000000;
  let state = { source: 'netease', trackId: '11', queue: [song(11), song(22)], position: 12000, duration: 180000, playing: true, ready: true, loading: false, revision: 1 };
  let inRoom = false;
  let remote = { playCommand: { userId: '8', clientSeq: 1, serverSeq: now, targetSongId: '11', playStatus: 'PAUSE', progress: 5000 }, playlist: { displayList: { changed: false, result: ['11', '22'] }, version: [{ userId: '8', version: 1 }] } };
  const calls = [], applied = [], storage = new Map(), scheduled = new Map(), hooks = {};
  let timer = 0;
  const value = () => ({ ...structuredClone(state), ...(capturedAt ? { capturedAt: now } : {}) });
  const host = {
    storage: { get: key => storage.get(key), set: (key, item) => storage.set(key, item), remove: key => storage.delete(key) },
    player: {
      version: 1,
      snapshot: async () => { const snapshot = value(); if (hooks.snapshot) await hooks.snapshot(); return snapshot; },
      apply: async command => {
        applied.push(structuredClone(command));
        state = { ...state, ...structuredClone(command), revision: state.revision + 1 };
        const snapshot = value();
        if (hooks.apply) await hooks.apply(command);
        return snapshot;
      },
    },
  };
  const api = {
    generation: () => 0,
    assertGeneration: () => {},
    requireAccount: async () => ({ id: '7' }),
    fail: (code, message) => Object.assign(new Error(message), { code }),
    tracks: async ids => { if (hooks.tracks) await hooks.tracks(); return ids.map(song); },
    eapi: async (path, params) => {
      calls.push({ path, params: structuredClone(params) });
      if (hooks.reply) await hooks.reply(path, params);
      if (path.endsWith('/room/create')) { inRoom = true; return { code: 200, data: { roomInfo: { roomId: 'fixture-room' } } }; }
      if (path.endsWith('/room/check')) return { code: 200, data: { joinable: true } };
      if (path.endsWith('/invitation/accept')) { inRoom = true; return { code: 200, data: { success: true } }; }
      if (path.endsWith('/status/get')) return { code: 200, data: { inRoom, roomInfo: inRoom ? { roomId: 'fixture-room' } : null } };
      if (path.endsWith('/end/v2')) { inRoom = false; return { code: 200, data: { success: true } }; }
      if (path.endsWith('/sync/list/command/report')) {
        const next = JSON.parse(params.playlistParam);
        remote.playlist = { displayList: { changed: false, result: next.displayList }, version: next.version };
      }
      if (path.endsWith('/play/command/report')) remote.playCommand = { ...JSON.parse(params.commandInfo), userId: '7', serverSeq: now };
      if (path.endsWith('/sync/playlist/get')) return { code: 200, data: structuredClone(remote) };
      return { code: 200, data: { result: true, time: now, timeSpan: 30 } };
    },
  };
  const controller = createTogether({ api, host, clock: () => now, scheduler: { set: (fn, delay) => { const id = ++timer; scheduled.set(id, { fn, delay }); return id; }, clear: id => scheduled.delete(id) } });
  return {
    controller, host, api, calls, applied, storage, scheduled, hooks,
    advance(ms) { if (state.playing && state.ready && !state.loading) state.position += ms; now += ms; },
    local(patch) { state = { ...state, ...structuredClone(patch), revision: state.revision + 1 }; },
    remote(patch) { remote = { ...remote, ...structuredClone(patch) }; },
    state: () => value(),
    time: () => now,
    commands: () => calls.filter(call => call.path.endsWith('/play/command/report')).map(call => JSON.parse(call.params.commandInfo)),
  };
}

function holdReply(r, suffix) {
  const entered = deferred(), released = deferred();
  let held = false;
  r.hooks.reply = async path => { if (!held && path.endsWith(suffix)) { held = true; entered.resolve(); await released.promise; } };
  return { entered: entered.promise, release: () => released.resolve() };
}

function incrementalBridge(r) {
  const revisions = [];
  const full = r.host.player.snapshot;
  r.host.player.snapshotSince = async revision => {
    const state = await full();
    revisions.push([revision, state.revision]);
    return revision === state.revision ? { ...state, queue: null } : state;
  };
  return revisions;
}

// Delay delivery after the simulated server has already processed the request.
function delayResponse(r, suffix) {
  const request = r.api.eapi, entered = deferred(), reply = Promise.withResolvers();
  let held = false;
  r.api.eapi = async (path, ...args) => {
    const response = await request(path, ...args);
    if (held || !path.endsWith(suffix)) return response;
    held = true;
    entered.resolve(response);
    return reply.promise;
  };
  return { entered: entered.promise, resolve: reply.resolve, reject: reply.reject };
}

// A delayed acknowledgement used to overwrite the next room's saved IDs or play sequence.
// A rejected command from the old room also stopped the replacement polling loop.
for (const kind of ['queue', 'play']) {
  for (const rejected of [false, true]) {
    test(`旧房间的${kind}上报不改写新会话或停止新轮询 rejected=${rejected}`, async t => {
      const r = rig(); t.after(() => r.controller.dispose());
      incrementalBridge(r);
      await r.controller.create();
      const gate = delayResponse(r, kind === 'queue' ? '/sync/list/command/report' : '/play/command/report');
      r.local(kind === 'queue' ? { queue: [song(11), song(44)] } : { playing: false });
      const stale = assert.rejects(r.controller.tick());
      const reply = await gate.entered;
      await r.controller.leave();
      r.local({ trackId: '33', queue: [song(33)], playing: true });
      const current = await r.controller.create(); // even when the room ID is reused
      const saved = structuredClone(r.storage.get('together.room'));
      const timers = [...r.scheduled.keys()];
      if (rejected) gate.reject(new Error('旧房间请求超时'));
      else gate.resolve(reply);
      await stale;
      assert.deepEqual(r.storage.get('together.room'), saved);
      assert.deepEqual(r.controller.status(), current);
      assert.deepEqual([...r.scheduled.keys()], timers);
      assert.equal(r.scheduled.size, 1);
    });
  }
}

// Starting a new loop in the same room revokes a previous tick's right to reconcile or persist.
test('显式重同步后旧轮询回包不覆盖已确认的新队列或核对房间', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.create();
  const gate = delayResponse(r, '/sync/list/command/report');
  r.local({ queue: [song(11), song(44)] });
  const stale = assert.rejects(r.controller.tick());
  const reply = await gate.entered;
  r.local({ queue: [song(11), song(33)] });
  const current = await r.controller.syncCurrentQueue();
  const saved = structuredClone(r.storage.get('together.room'));
  const count = r.calls.length;
  gate.resolve(reply);
  await stale;
  assert.deepEqual(r.storage.get('together.room'), saved);
  assert.deepEqual(r.controller.status(), current);
  assert.equal(r.calls.length, count);
});

// An old heartbeat cannot shorten the next room's interval or leave it in the leaving state.
test('迟到心跳不改变新房间的心跳时间，重新建房恢复等待状态', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.create();
  r.advance(30000);
  const gate = delayResponse(r, '/heartbeat');
  const stale = assert.rejects(r.controller.tick());
  const reply = await gate.entered;
  await r.controller.leave();
  const current = await r.controller.create();
  const count = r.calls.filter(c => c.path.endsWith('/heartbeat')).length;
  gate.resolve({ ...reply, data: { time: r.time() + 600000, timeSpan: 1 } });
  await stale;
  r.advance(1500);
  await r.controller.tick();
  assert.equal(r.calls.filter(c => c.path.endsWith('/heartbeat')).length, count);
  assert.equal(current.state, 'waiting');
});

// A refusal in the current room still stops polling and must not replay an uncertain write.
test('当前房间队列上报失败会停轮询，不自动重放该命令', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.create();
  r.local({ queue: [song(11), song(44)] });
  const gate = delayResponse(r, '/sync/list/command/report');
  const [id, timer] = [...r.scheduled][0];
  r.scheduled.delete(id);
  const polling = timer.fn();
  await gate.entered;
  gate.resolve({ data: { result: false } });
  await polling;
  assert.equal(r.controller.status().state, 'error');
  assert.equal(r.scheduled.size, 0);
  assert.equal(r.calls.filter(c => c.path.endsWith('/status/get')).length, 1);
  await timer.fn();
  assert.equal(r.calls.filter(c => c.path.endsWith('/sync/list/command/report')).length, 2);
});

// An automatic poll already waiting on the player must not retry an explicit write that just failed.
test('显式同步上报失败后不允许已在等快照的轮询再发送队列', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.create();
  r.local({ queue: [song(11), song(44)] });
  const gate = delayResponse(r, '/sync/list/command/report');
  const sync = assert.rejects(r.controller.syncCurrentQueue(), /未确认/);
  await gate.entered;
  const entered = deferred(), release = deferred();
  r.hooks.snapshot = async () => { entered.resolve(); await release.promise; };
  const [id, timer] = [...r.scheduled][0];
  r.scheduled.delete(id);
  const polling = timer.fn();
  await entered.promise;
  gate.reject(new Error('写入未确认'));
  await sync;
  release.resolve();
  await polling;
  assert.equal(r.calls.filter(c => c.path.endsWith('/sync/list/command/report')).length, 2);
  assert.equal(r.controller.status().state, 'error');
  assert.equal(r.scheduled.size, 0);
});

// A confirmed leave during the initial upload must not become an uncertain creation afterwards.
test('初始队列上报期间已确认退房，旧创建结果不阻止下次建房', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  const gate = delayResponse(r, '/sync/list/command/report');
  const creating = assert.rejects(r.controller.create());
  const reply = await gate.entered;
  const idle = await r.controller.leave();
  gate.resolve(reply);
  await creating;
  assert.deepEqual(r.controller.status(), idle);
  assert.equal(r.storage.has('together.room'), false);
  assert.equal((await r.controller.create()).state, 'waiting');
});

// An old status read or leave must not erase the room established while the response was pending.
for (const phase of ['refresh', 'leave']) {
  test(`迟到的${phase}结果不能清除新房间记录或留下旧错误`, async t => {
    const r = rig(); t.after(() => r.controller.dispose());
    if (phase === 'leave') await r.controller.create();
    const gate = delayResponse(r, phase === 'leave' ? '/end/v2' : '/status/get');
    const operation = assert.rejects(r.controller[phase](), /房间|账号/);
    const reply = await gate.entered;
    if (phase === 'leave') r.controller.forget();
    const current = await r.controller.create();
    const saved = structuredClone(r.storage.get('together.room'));
    gate.resolve(reply);
    await operation;
    assert.deepEqual(r.storage.get('together.room'), saved);
    assert.deepEqual(r.controller.status(), current);
    assert.equal(r.scheduled.size, 1);
  });
}

// Only the queue is reusable. Both capture times and the second sample after room I/O must stay fresh.
test('同版本只复用已校验的队列，服务端响应期间的本机修改使用新版本', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  const revisions = incrementalBridge(r);
  await r.controller.create();
  r.advance(2500);
  await r.controller.tick();
  assert.deepEqual(revisions, [[1, 1], [1, 1]]);
  const gate = holdReply(r, '/sync/playlist/get');
  r.remote({ playCommand: { userId: '8', serverSeq: r.time() + 1000, targetSongId: '22', playStatus: 'PAUSE', progress: 4200 } });
  const receiving = r.controller.tick();
  await gate.entered;
  r.local({ queue: [song(22), song(11)] });
  gate.release();
  await receiving;
  assert.equal(r.applied.at(-1).expectedRevision, 2);
  assert.equal(r.applied.at(-1).trackId, '22');
  assert.deepEqual(r.state().queue.map(s => s.id), ['22', '11']);
  assert.deepEqual(r.commands().map(c => c.commandType), ['GOTO']);
});

// A full empty queue and a missing queue have different meanings even after many cache hits.
test('增量轮询时换序与重复曲目仍会同步，真实清空立即暂停', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  const revisions = incrementalBridge(r);
  await r.controller.create();
  r.local({ queue: [song(22), song(11), song(11)] });
  await r.controller.tick();
  const reports = r.calls.filter(c => c.path.endsWith('/sync/list/command/report'));
  assert.deepEqual(JSON.parse(reports.at(-1).params.playlistParam).displayList, ['22', '11', '11']);
  assert.deepEqual(revisions, [[1, 2], [2, 2]]);
  r.local({ queue: [], trackId: '', playing: false });
  assert.equal((await r.controller.tick()).state, 'paused');
  assert.deepEqual(r.applied, []);
});

// An incomplete response is never evidence that a different version or source has the previous queue.
test('缺少队列的跨版本或跨来源响应不会重用旧曲目', async t => {
  for (const patch of [{ revision: 9 }, { source: 'other' }, { trackId: '22' }]) {
    const r = rig(); t.after(() => r.controller.dispose());
    await r.controller.create();
    r.host.player.snapshotSince = async () => ({ ...r.state(), ...patch, queue: null });
    await assert.rejects(r.controller.tick());
    assert.deepEqual(r.applied, []);
    assert.equal(r.commands().length, 1);
  }
});

// Both timestamped and older bridges retain the capture baseline through queue and transport replies.
for (const capturedAt of [true, false]) {
  for (const phase of ['explicit queue', 'local queue', 'resume']) {
    test('慢同步回复不伪造seek ' + phase + ' capturedAt=' + capturedAt, async t => {
      const r = rig({ capturedAt }); t.after(() => r.controller.dispose());
      await r.controller.create();
      if (phase === 'resume') { r.local({ playing: false }); await r.controller.tick(); r.local({ playing: true }); }
      if (phase === 'local queue') r.local({ queue: [song(11), song(22), song(33)] });
      const gate = holdReply(r, phase === 'resume' ? '/play/command/report' : '/sync/list/command/report');
      const syncing = phase === 'explicit queue' ? r.controller.syncCurrentQueue() : r.controller.tick();
      await gate.entered; r.advance(2500); gate.release(); await syncing;
      await r.controller.tick();
      const want = phase === 'resume' ? ['GOTO', 'PAUSE', 'PLAY'] : phase === 'explicit queue' ? ['GOTO', 'GOTO'] : ['GOTO'];
      assert.deepEqual(r.commands().map(command => command.commandType), want);
      assert.equal(r.state().position, 14500);
    });
  }
}

// Missing capturedAt uses the snapshot-return time, before room I/O starts.
test('旧bridge缺少capturedAt时在snapshot返回后记录fallback', async t => {
  const r = rig({ capturedAt: false }); t.after(() => r.controller.dispose());
  const gate = holdReply(r, '/sync/list/command/report');
  const creating = r.controller.create();
  await gate.entered; r.advance(2500); gate.release(); await creating;
  await r.controller.tick();
  assert.deepEqual(r.commands().map(command => command.commandType), ['GOTO']);
});

// A delayed snapshot response still carries its earlier capture instant when the bridge supplied one.
test('bridge给出capturedAt时优先于snapshot回复到达时间', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  const entered = deferred(), released = deferred();
  let first = true;
  r.hooks.snapshot = async () => { if (first) { first = false; entered.resolve(); await released.promise; } };
  const creating = r.controller.create();
  await entered.promise; r.advance(2500); released.resolve(); await creating;
  await r.controller.tick();
  assert.deepEqual(r.commands().map(command => command.commandType), ['GOTO']);
});

// A PLAY apply result captured before a delayed return must not make the next natural progress look like a seek.
test('应用远端PLAY后的采样时间在慢bridge回复后仍一致', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  r.remote({ playCommand: { userId: '8', clientSeq: 1, serverSeq: r.time(), targetSongId: '11', playStatus: 'PLAY', progress: 12000 } });
  const entered = deferred(), released = deferred();
  let first = true;
  r.hooks.apply = async () => { if (first) { first = false; entered.resolve(); await released.promise; } };
  await r.controller.join('fixture-room|8');
  const receiving = r.controller.tick();
  await entered.promise; r.advance(2500); released.resolve(); await receiving;
  await r.controller.tick();
  assert.deepEqual(r.commands(), []);
  assert.equal(r.state().position, 14500);
});

// User seeks and transport changes remain real commands after natural progress is filtered correctly.
test('统一采样后真实seek暂停恢复仍各上报一次', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.create();
  r.local({ position: 27000 }); await r.controller.tick();
  r.local({ playing: false }); await r.controller.tick();
  r.advance(5000); await r.controller.tick();
  r.local({ playing: true }); await r.controller.tick();
  r.advance(2500); await r.controller.tick();
  assert.deepEqual(r.commands().map(command => command.commandType), ['GOTO', 'seek', 'PAUSE', 'PLAY']);
});

// An own-play echo with a peer queue change must not seek back to a position captured before metadata loading.
test('自身回声等待队列metadata时不把旧position重放到本机', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.create();
  r.remote({ playlist: { displayList: { changed: true, result: ['11', '33'] }, version: [{ userId: '8', version: 2 }] } });
  const entered = deferred(), released = deferred();
  r.hooks.tracks = async () => { entered.resolve(); await released.promise; };
  const receiving = r.controller.tick();
  await entered.promise; r.advance(2500); released.resolve(); await receiving;
  assert.deepEqual(r.state().queue.map(track => track.id), ['11', '33']);
  assert.equal(r.state().position, 14500);
  assert.equal(r.state().playing, true);
  assert.deepEqual(r.commands().map(command => command.commandType), ['GOTO']);
});

// Natural playback during a slow creation reply must not be mistaken for a user seek on the next public tick.
test('创建同步回复较慢时自然播放不误发seek', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  const gate = holdReply(r, '/sync/list/command/report');
  const creating = r.controller.create();
  await gate.entered;
  r.advance(2500); gate.release();
  await creating;
  await r.controller.tick();
  assert.deepEqual(r.commands().map(command => command.commandType), ['GOTO']);
  assert.equal(r.state().position, 14500);
});

// Clearing a synchronized local queue must suspend reception instead of resurrecting the previous room playlist.
test('清空本机待播后暂停同步，不回装旧队列且不发未知空命令', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.join('fixture-room|8');
  await r.controller.tick();
  r.local({ queue: [], trackId: '', playing: false, ready: false, loading: false, position: 0 });
  const before = r.calls.length;
  const applied = r.applied.length;
  const state = await r.controller.tick();
  assert.deepEqual(r.state().queue, []);
  assert.equal(r.applied.length, applied);
  assert.equal(state.state, 'paused');
  assert.equal(r.scheduled.size, 0);
  assert.ok(r.storage.get('together.room'));
  assert.equal(r.calls.length, before);
  assert.match(r.controller.page().panel.notice, /清空|暂停/);
  await r.controller.tick();
  assert.equal(r.calls.length, before);
});

// Only an explicit nonempty queue sync resumes automatic following after the local queue was cleared.
test('清空后添加歌曲并显式同步可恢复正常轮询', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.join('fixture-room|8'); await r.controller.tick();
  r.local({ queue: [], trackId: '', playing: false, ready: false, loading: false, position: 0 });
  await r.controller.tick();
  r.local({ queue: [song(11), song(33)], trackId: '11', playing: false, ready: true, position: 1000 });
  const state = await r.controller.syncCurrentQueue();
  assert.equal(state.state, 'following');
  assert.equal(r.scheduled.size, 1);
  assert.doesNotMatch(r.controller.page().panel.notice, /已清空|同步已暂停/);
  await r.controller.tick();
  assert.deepEqual(r.state().queue.map(track => track.id), ['11', '33']);
});

// An explicit new empty room playlist is a pause boundary, not a missing list to replace with the old IDs.
test('收到明确新版本空清单时暂停而不回退旧歌单', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.join('fixture-room|8'); await r.controller.tick();
  const count = r.applied.length;
  r.remote({ playlist: { displayList: { changed: true, result: [] }, version: [{ userId: '8', version: 2 }] } });
  const state = await r.controller.tick();
  assert.equal(state.state, 'paused');
  assert.equal(r.applied.length, count);
  assert.equal(r.scheduled.size, 0);
  assert.deepEqual(r.commands(), []);
});

// A no-change empty envelope does not clear or suspend a valid playlist.
test('无变更的空容器不误判清空房间歌单', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.join('fixture-room|8'); await r.controller.tick();
  r.remote({ playlist: { displayList: { changed: false, result: [] }, version: [{ userId: '8', version: 1 }] } });
  assert.equal((await r.controller.tick()).state, 'following');
  assert.deepEqual(r.state().queue.map(t => t.id), ['11', '22']);
});

// A guest with no local song still needs the first authoritative room queue.
test('初次加入时本机为空仍可接收房主队列', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  r.local({ queue: [], trackId: '', playing: false, ready: false, loading: false });
  await r.controller.join('fixture-room|8');
  assert.notEqual((await r.controller.tick()).state, 'paused');
  assert.deepEqual(r.state().queue.map(t => t.id), ['11', '22']);
});

// Refresh may confirm room termination while paused, but must not restore a playlist the user deliberately cleared.
test('暂停后的刷新只核对房间，不回装用户清空的清单', async t => {
  const r = rig(); t.after(() => r.controller.dispose());
  await r.controller.join('fixture-room|8'); await r.controller.tick();
  r.local({ queue: [], trackId: '', playing: false, ready: false, loading: false });
  await r.controller.tick();
  assert.equal((await r.controller.refresh()).state, 'paused');
  assert.deepEqual(r.state().queue, []);
});
