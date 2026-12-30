// SPDX-License-Identifier: AGPL-3.0-only
// NetEase room mutations happen only in explicit actions, never in browse().
export function createTogether({ api, host, clock = () => Date.now(), scheduler }) {
  const stateNames = { waiting: '等待首次同步', following: '已同步', buffering: '本机正在缓冲', leaving: '正在退出', paused: '同步已暂停', error: '同步需要处理' };
  let room = null;
  let friends = null;
  let friendsFlight = null;
  let inviteFlight = null;
  let inviteNotice = '';
  let invitations = null;
  let invitationsFlight = null;
  let invitationsError = null;
  let pendingCreate = null;
  let pendingLeave = null;
  let knownRoom = null;
  let clientSeq = 0;
  let serverSeq = -1;
  let localPlayThrough = -1;
  let lastError = '';
  let roomNotice = null;
  let timer = null;
  let uncertainCreate = false;
  let lastLocal = null;
  let lastTrack = null;
  let lastSentPlaySeq = 0;
  let tickFlight = null;
  let applySeq = 0;
  let connection = 'waiting';
  let clockOffset = 0;
  let heartbeatInterval = 30000;
  let nextHeartbeatAt = 0;
  let loopEnabled = false;
  let loopEpoch = {};
  let lastRemoteIDs = [];
  const queueVersions = new Map();
  const timers = scheduler || { set: (fn, delay) => setTimeout(fn, delay), clear: id => clearTimeout(id) };
  const fail = (code, text) => api.fail(code, text);
  async function call(path, params, options = {}) {
    const active = room, lease = loopEpoch;
    const command = path.endsWith('/command/report');
    try {
      const response = await api.eapi(path, params, { endpoint: 'interface3', desktop: true, keepSession: true, ...options });
      if (command && (response.data?.success === false || response.data?.result === false)) throw new Error('网易云未接受这次同步命令。');
      return response;
    } catch (error) {
      if (command && ownsLoop(active, lease)) {
        lastError = error.message;
        connection = 'error';
        // Revoke even a poll already waiting on the player. Only this failed
        // command's own tick may still check whether the server closed the room.
        dispose();
        lease.failedReport = { error, recovery: loopEpoch };
      }
      throw error;
    }
  }
  const hasBridge = () => host.player?.version >= 1 && typeof host.player.snapshot === 'function' && typeof host.player.apply === 'function';
  function bridge() {
    if (!hasBridge()) throw fail('setup', '一起听需要支持播放同步的 MyGo 增强版，请先安装随插件提供的播放器补丁。');
    return host.player;
  }
  function roomID(value) {
    const id = String(value ?? '');
    if (!id || id.length > 256 || /[\x00-\x20\x7f]/.test(id)) throw new Error('网易云未返回有效的房间号');
    return id;
  }
  const numericID = /^\d+$/;
  function trackID(value) {
    const id = String(value ?? '');
    if (!numericID.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw fail('unsupported', '一起听当前只支持网易云歌曲，不支持播客或其他来源。');
    return id;
  }
  // Keep each position paired with its capture time, before any further I/O.
  function sampled(snapshot) {
    return { ...snapshot, observedAt: Number.isFinite(snapshot.capturedAt) && snapshot.capturedAt >= 0 ? snapshot.capturedAt : clock() };
  }
  // Only an explicit unchanged response can borrow a previously validated
  // queue. Capture the reference before awaiting the bridge, never from disk.
  async function pollSnapshot(previous) {
    const player = bridge();
    const revision = previous?.revision;
    if (typeof player.snapshotSince !== 'function' || !Number.isSafeInteger(revision) || revision <= 0) {
      return { snapshot: sampled(await player.snapshot()) };
    }
    const snapshot = sampled(await player.snapshotSince(revision));
    if (snapshot.queue !== null) return { snapshot };
    if (snapshot.revision !== revision || snapshot.source !== previous.source || String(snapshot.trackId) !== previous.trackId) {
      throw fail('setup', '播放器返回了不一致的队列版本，请重新同步。');
    }
    snapshot.queue = previous.queue;
    return { snapshot, knownIDs: previous.ids };
  }
  function sameQueue(a, b) {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  function checkedSnapshot(snapshot, knownIDs) {
    if (snapshot?.source !== 'netease') throw fail('setup', '请先切换到网易云音乐并播放一首歌，再使用一起听。');
    const queue = knownIDs || (snapshot.queue || []).map(track => {
      if (track.source && track.source !== 'netease') throw fail('unsupported', '一起听队列中包含其他来源的歌曲。');
      return trackID(track.id);
    });
    const id = trackID(snapshot.trackId);
    if (!queue.includes(id)) throw new Error('当前歌曲不在可同步的队列中');
    return { ...snapshot, trackId: id, ids: queue, position: Math.max(0, Math.floor(Number(snapshot.position) || 0)), playing: !!snapshot.playing };
  }
  function checkSession() {
    if (!room) throw new Error('当前没有一起听房间');
    api.assertGeneration(room.generation);
  }
  function persist() {
    if (room) host.storage.set('together.room', { roomId: room.roomId, inviterId: room.inviterId, userId: room.userId, role: room.role, clientSeq, lastSentPlaySeq, remoteIDs: lastRemoteIDs, queueVersions: [...queueVersions] });
    else host.storage.remove('together.room');
  }
  function status() {
    return { supported: hasBridge(), roomId: room?.roomId || '', inviterId: room?.inviterId || '', role: room?.role || '', clientSeq, serverSeq, state: room ? room.generation !== api.generation() ? 'expired' : lastError ? 'error' : connection : 'idle', lastError, uncertainCreate };
  }
  function dispose() {
    loopEpoch = {};
    loopEnabled = false;
    if (timer !== null) timers.clear(timer);
    timer = null;
  }
  function planLoop() {
    const lease = loopEpoch;
    const active = room;
    const delay = nextHeartbeatAt > clock() ? Math.min(2000, Math.max(250, nextHeartbeatAt - clock())) : 2000;
    timer = timers.set(async () => {
      if (!loopEnabled || loopEpoch !== lease || room !== active) return;
      timer = null;
      try { await tick(); } catch { /* The operation stores a sanitized visible error. */ }
      finally { if (loopEnabled && loopEpoch === lease && room === active) planLoop(); }
    }, delay);
  }
  function startLoop() {
    dispose();
    loopEnabled = true;
    planLoop();
  }
  async function syncQueue(snapshot) {
    checkSession();
    const active = room, lease = loopEpoch;
    const version = ++clientSeq;
    await call('/api/listen/together/sync/list/command/report', {
      roomId: room.roomId,
      playlistParam: JSON.stringify({ commandType: 'REPLACE', version: [{ userId: room.userId, version }], anchorSongId: '', anchorPosition: -1, randomList: snapshot.ids, displayList: snapshot.ids }),
    }, { keepSession: true });
    assertRoom(active, lease);
    queueVersions.set(active.userId, version);
    lastRemoteIDs = [...snapshot.ids];
    persist();
  }
  async function report(commandType, snapshot, formerSongId = '-1') {
    checkSession();
    const active = room, lease = loopEpoch;
    const sequence = ++clientSeq;
    await call('/api/listen/together/play/command/report', {
      roomId: room.roomId,
      commandInfo: JSON.stringify({ commandType, progress: snapshot.position, playStatus: snapshot.playing ? 'PLAY' : 'PAUSE', formerSongId, targetSongId: snapshot.trackId, clientSeq: sequence }),
    }, { keepSession: true });
    assertRoom(active, lease);
    lastSentPlaySeq = sequence;
    localPlayThrough = Math.max(localPlayThrough, serverSeq);
    persist();
  }
  async function heartbeat(snapshot) {
    checkSession();
    const active = room, lease = loopEpoch;
    const sentAt = clock();
    const response = await call('/api/listen/together/heartbeat', { roomId: room.roomId, songId: snapshot.trackId, playStatus: snapshot.playing ? 'PLAY' : 'PAUSE', progress: snapshot.position }, { keepSession: true });
    assertRoom(active, lease);
    const receivedAt = clock();
    const serverTime = Number(response.data?.time);
    if (Number.isFinite(serverTime) && serverTime >= 100000000000) clockOffset = serverTime - (sentAt + receivedAt) / 2;
    const span = Number(response.data?.timeSpan);
    if (Number.isFinite(span) && span > 0) heartbeatInterval = Math.min(120000, Math.max(1000, span * 1000));
    nextHeartbeatAt = receivedAt + heartbeatInterval;
    return response;
  }
  function create() {
    if (pendingCreate) return pendingCreate;
    if (room || pendingJoin) return Promise.reject(new Error('已经在一起听房间或加入操作中，请先退出。'));
    if (uncertainCreate) return Promise.reject(new Error('上次创建结果尚未确认，请先刷新房间状态，勿重复创建。'));
    const operation = (async () => {
      const player = bridge();
      const generation = api.generation(), lease = loopEpoch;
      const user = await api.requireAccount();
      const snapshot = checkedSnapshot(sampled(await player.snapshot()));
      assertRoom(null, lease, generation);
      let active = null;
      try {
        const response = await call('/api/listen/together/room/create', { refer: 'songplay_more' }, { keepSession: true });
        assertRoom(null, lease, generation);
        const id = roomID(response.data?.roomInfo?.roomId);
        active = { roomId: id, inviterId: String(user.id), userId: String(user.id), role: 'host', generation };
        room = active;
        lastTrack = snapshot.queue.find(track => String(track.id) === snapshot.trackId) || null;
        persist();
        await syncQueue(snapshot);
        assertRoom(active, lease);
        await report('GOTO', snapshot);
        assertRoom(active, lease);
        await heartbeat(snapshot);
        assertRoom(active, lease);
        lastLocal = snapshot;
        lastError = '';
        startLoop();
        return status();
      } catch (error) {
        if (ownsLoop(active, lease) && generation === api.generation()) {
          if (!active) uncertainCreate = true;
          lastError = error.message;
        }
        throw error;
      }
    })();
    pendingCreate = operation;
    operation.finally(() => { if (pendingCreate === operation) pendingCreate = null; }).catch(() => {});
    return operation;
  }
  async function invitation(value) {
    const text = String(value || '').trim();
    const shared = text.match(/https?:\/\/[^\s<>"'（）()]+/i)?.[0]?.replace(/[，。、；！]+$/, '');
    let id, inviter;
    if (shared) {
      let url = new URL(shared);
      if (url.hostname.toLowerCase() === '163cn.tv') {
        if (typeof api.resolveInvitation !== 'function') throw new Error('当前播放器无法解析网易云短邀请链接，请更新增强版。');
        url = new URL(await api.resolveInvitation(url.href));
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !/(^|\.)music\.163\.com$/i.test(url.hostname)) throw new Error('请使用网易云官方的一起听邀请链接。');
      id = url.searchParams.get('roomId');
      inviter = url.searchParams.get('inviterId');
    } else {
      const parts = text.split('|');
      if (parts.length !== 2) throw new Error('请粘贴网易云一起听的邀请文案或链接。');
      [id, inviter] = parts.map(part => part.trim());
    }
    return { roomId: roomID(id), inviterId: trackID(inviter) };
  }
  function shareInvitation() {
    const url = new URL('https://st.music.163.com/listen-together/share/');
    url.searchParams.set('songId', lastLocal?.trackId || lastTrack?.id || '');
    url.searchParams.set('roomId', room.roomId);
    url.searchParams.set('inviterId', room.inviterId);
    return '我的耳机分你一半，和我一起听歌吧～快点开看看 ' + url.href + ' (@网易云音乐)';
  }
  function sameRoom(active) {
    if (room !== active) throw new Error('一起听房间已改变，请重新打开邀请。');
    checkSession();
  }
  function loadFriends() {
    checkSession();
    const active = room;
    if (friendsFlight?.room === active) return friendsFlight.promise;
    const operation = (async () => {
      const response = await call('/api/listen/together/mutual/follows/get/v2', {});
      sameRoom(active);
      const rows = response.data?.mutualFollowLists;
      if (!Array.isArray(rows)) throw new Error('网易云未返回可邀请的好友列表，请稍后重试。');
      const options = new Map();
      for (const row of rows) {
        const user = row?.userInfo;
        const id = String(user?.userId || '');
        const name = String(row?.customNickname || user?.nickname || '').trim().slice(0, 80);
        if (!/^\d+$/.test(id) || Number(id) <= 0 || id === active.userId || !name || options.has(id)) continue;
        options.set(id, { value: id, label: name + ' · ' + id });
      }
      friends = { room: active, options: [...options.values()] };
      inviteNotice = options.size ? '' : '当前没有可邀请的网易云好友，可以复制官方邀请链接分享。';
      lastError = '';
    })().catch(error => { if (room === active) lastError = error.message; throw error; });
    friendsFlight = { room: active, promise: operation };
    operation.finally(() => { if (friendsFlight?.promise === operation) friendsFlight = null; }).catch(() => {});
    return operation;
  }
  function invite(value) {
    checkSession();
    const active = room;
    const id = String(value || '');
    const choice = friends?.room === active && friends.options.find(option => option.value === id);
    if (!choice) return Promise.reject(new Error('请先选择列表中的网易云好友。'));
    if (inviteFlight) return inviteFlight.room === active && inviteFlight.id === id ? inviteFlight.promise : Promise.reject(new Error('正在发送邀请，请稍候。'));
    const operation = (async () => {
      const checked = await call('/api/listen/together/room/check', { roomId: active.roomId });
      sameRoom(active);
      if (checked.data?.joinable === false) throw fail('unavailable', typeof checked.data.copywriting === 'string' && checked.data.copywriting.trim() || '这个一起听房间暂时无法加入，请重新创建房间。');
      const response = await call('/api/listen/together/invite/message/send', { roomId: active.roomId, acceptorId: id });
      sameRoom(active);
      if (response.data === false || response.success === false || response.data?.success === false || response.data?.result === false) throw new Error('网易云未确认邀请发送，请检查客户端消息后再决定重试。');
      inviteNotice = '已向 ' + choice.label + ' 发送网易云一起听邀请。';
      lastError = '';
    })().catch(error => { if (room === active) lastError = error.message; throw error; });
    inviteFlight = { room: active, id, promise: operation };
    operation.finally(() => { if (inviteFlight?.promise === operation) inviteFlight = null; }).catch(() => {});
    return operation;
  }
  // Inbox access is deliberate; an older account or forgotten request never
  // publishes choices, nor clears a newer request's loading identity.
  function loadInvitations() {
    const generation = api.generation();
    if (invitationsFlight?.generation === generation) return invitationsFlight.promise;
    const operation = (async () => {
      const rows = await api.receivedInvitations();
      api.assertGeneration(generation);
      if (api.generation() !== generation || invitationsFlight?.promise !== operation) throw new Error('账号或邀请列表已改变，请重新查看收到的邀请。');
      if (!Array.isArray(rows)) throw new Error('暂时无法读取收到的邀请，请稍后重试，或粘贴好友的邀请链接。');
      invitations = { generation, rows: rows.map(row => ({ ...row, id: String(row.id) })) };
      invitationsError = null;
    })().catch(error => {
      if (api.generation() === generation && invitationsFlight?.promise === operation) invitationsError = { generation, message: error.message };
      throw error;
    });
    invitationsFlight = { generation, promise: operation };
    operation.finally(() => { if (invitationsFlight?.promise === operation) invitationsFlight = null; }).catch(() => {});
    return operation;
  }
  function joinReceived(value) {
    const generation = api.generation();
    const choice = invitations?.generation === generation && invitations.rows.find(row => row.id === String(value || ''));
    if (!choice) {
      const error = new Error('请先查看收到的邀请，并选择列表中的一项。');
      invitationsError = { generation, message: error.message };
      return Promise.reject(error);
    }
    return join(String(choice.roomId) + '|' + String(choice.inviterId));
  }
  let pendingJoin = null;
  function join(value) {
    if (pendingJoin) return pendingJoin;
    const generation = api.generation(), lease = loopEpoch;
    if (pendingCreate || room || uncertainCreate) {
      const error = new Error('请先完成或退出当前房间操作。');
      invitationsError = { generation, message: error.message };
      return Promise.reject(error);
    }
    const operation = (async () => {
      const player = bridge();
      const target = await invitation(value);
      assertRoom(null, lease, generation);
      const user = await api.requireAccount();
      const snapshot = await player.snapshot();
      if (snapshot.source !== 'netease') throw fail('setup', '请先切换到网易云音乐。');
      assertRoom(null, lease, generation);
      const checked = await call('/api/listen/together/room/check', { roomId: target.roomId }, { keepSession: true });
      assertRoom(null, lease, generation);
      if (checked.data?.joinable === false) throw fail('unavailable', typeof checked.data.copywriting === 'string' && checked.data.copywriting.trim() || '这个一起听房间暂时无法加入。');
      await call('/api/listen/together/play/invitation/accept', { refer: 'inbox_invite', ...target }, { keepSession: true });
      assertRoom(null, lease, generation);
      room = { ...target, userId: String(user.id), role: 'guest', generation };
      lastLocal = null;
      lastTrack = null;
      serverSeq = -1;
      localPlayThrough = -1;
      clientSeq = 0;
      lastError = '';
      persist();
      startLoop();
      invitationsError = null;
      return status();
    })().catch(error => {
      if (ownsLoop(null, lease) && api.generation() === generation) invitationsError = { generation, message: error.message };
      throw error;
    });
    pendingJoin = operation;
    operation.finally(() => { if (pendingJoin === operation) pendingJoin = null; }).catch(() => {});
    return operation;
  }
  function forget() {
    dispose();
    room = null;
    connection = 'waiting';
    clockOffset = 0;
    heartbeatInterval = 30000;
    nextHeartbeatAt = 0;
    friends = null;
    inviteNotice = '';
    invitations = null;
    invitationsFlight = null;
    invitationsError = null;
    knownRoom = null;
    lastLocal = null;
    lastTrack = null;
    lastRemoteIDs = [];
    clientSeq = 0;
    serverSeq = -1;
    localPlayThrough = -1;
    lastSentPlaySeq = 0;
    queueVersions.clear();
    uncertainCreate = false;
    lastError = '';
    roomNotice = null;
    tickFlight = null;
    persist();
  }
  function leave() {
    if (pendingLeave) return pendingLeave;
    const operation = (async () => {
      checkSession();
      dispose();
      connection = 'leaving';
      const active = room, lease = loopEpoch;
      try {
        const response = await call('/api/listen/together/end/v2', { roomId: active.roomId });
        assertRoom(active, lease);
        if (response.data?.success !== true) throw new Error('网易云尚未确认退出，请刷新状态后重试。');
        forget();
        return status();
      } catch (error) { if (ownsLoop(active, lease)) lastError = error.message; throw error; }
    })();
    pendingLeave = operation;
    operation.finally(() => { if (pendingLeave === operation) pendingLeave = null; }).catch(() => {});
    return operation;
  }
  // A new loop can replace an old request even if the room ID and account are unchanged.
  // Null means the operation started outside a room and must still be there.
  function ownsLoop(active, lease) {
    return room === active && lease === loopEpoch && (!active || active.generation === api.generation());
  }
  function assertRoom(active, lease, generation = active?.generation) {
    api.assertGeneration(generation);
    if (!ownsLoop(active, lease)) throw new Error('一起听房间已改变，忽略旧同步结果。');
  }
  function positionAt(frame, duration) {
    let position = Number(frame.progress);
    if (!Number.isFinite(position) || position < 0) throw new Error('远端播放进度无效。');
    if (frame.playStatus === 'PLAY') {
      const stamp = Number(frame.serverSeq);
      if (stamp < 100000000000) throw new Error('无法确认远端播放快照的毫秒时间基准。');
      const age = clock() + clockOffset - stamp;
      if (age < -10000 || age > 86400000) throw new Error('服务器播放时钟与本机不一致，请刷新状态或检查系统时间。');
      position += Math.max(0, age);
    }
    const length = Number(duration);
    return Math.floor(Number.isFinite(length) && length > 0 ? Math.min(position, length) : position);
  }
  async function receive({ allowEqual = true, force = false } = {}) {
    checkSession();
    const active = room;
    const lease = loopEpoch;
    const response = await call('/api/listen/together/sync/playlist/get', { roomId: active.roomId });
    assertRoom(active, lease);
    const frame = response.data?.playCommand;
    const sequence = Number(frame?.serverSeq);
    if (!frame || !Number.isSafeInteger(sequence) || sequence < 0) throw fail('unavailable', '网易云未返回可排序的播放快照，暂不能确认双向同步。');
    if (sequence < serverSeq) return status();
    // A confirmed local command supersedes play snapshots we had already observed.
    const ownEcho = !force && !active.recovering && (sequence <= localPlayThrough ||
      (String(frame.userId) === active.userId && Number(frame.clientSeq) <= lastSentPlaySeq));
    const { snapshot: before, knownIDs } = await pollSnapshot(lastLocal);
    assertRoom(active, lease);
    if (before.source !== 'netease') throw fail('setup', '一起听只控制网易云当前来源。');
    const existingIDs = knownIDs || (before.queue || []).map(item => String(item.id));
    const rawIDs = response.data?.playlist?.displayList?.result;
    const versions = (Array.isArray(response.data?.playlist?.version) ? response.data.playlist.version : []).filter(item => item && Number.isSafeInteger(Number(item.version)) && Number(item.version) >= 0).map(item => ({ userId: String(item.userId), version: Number(item.version) }));
    const newerQueue = versions.length ? versions.some(item => item.version > (queueVersions.get(item.userId) ?? -1)) : response.data?.playlist?.displayList?.changed !== false || serverSeq < 0;
    if (Array.isArray(rawIDs) && rawIDs.length === 0 && response.data?.playlist?.displayList?.changed === true && newerQueue) return pauseEmptyQueue(true);
    // After the first sync, older lists cannot supersede the active queue.
    const first = serverSeq < 0;
    const incomingIDs = (first || newerQueue) && Array.isArray(rawIDs) && rawIDs.length ? rawIDs.map(trackID) : null;
    const queueChanged = newerQueue && !!incomingIDs && !sameQueue(incomingIDs, existingIDs);
    if ((ownEcho || (sequence === serverSeq && !allowEqual)) && !queueChanged) {
      serverSeq = Math.max(serverSeq, sequence);
      lastError = '';
      return status();
    }
    const id = ownEcho ? trackID(before.trackId) : trackID(frame.targetSongId);
    const playing = ownEcho ? !!before.playing : frame.playStatus === 'PLAY';
    if (!ownEcho && !playing && frame.playStatus !== 'PAUSE') throw new Error('网易云返回了未知的播放状态。');
    const ids = queueChanged || first ? incomingIDs || (lastRemoteIDs.length ? lastRemoteIDs : [id]) : existingIDs.length ? existingIDs : lastRemoteIDs.length ? lastRemoteIDs : [id];
    if (!ids.includes(id)) throw new Error('播放快照与远端队列尚未一致，请刷新后重试。');
    if (sequence === serverSeq && connection === 'buffering' && before.error) {
      lastError = before.error;
      connection = 'error';
      return status();
    }
    if (sequence === serverSeq && connection === 'buffering' && (!before.ready || before.loading)) return status();
    const different = !sameQueue(ids, existingIDs);
    const tracks = different || !before.queue?.length ? await api.tracks(ids) : before.queue;
    assertRoom(active, lease);
    const target = tracks.find(item => String(item.id) === id);
    if (!target || target.unavailable) throw fail('unavailable', '当前账号无法播放远端选择的歌曲。');
    const desired = ownEcho ? Math.floor(Number(before.position) || 0) : positionAt(frame, target.duration || before.duration);
    if (!force && sequence === serverSeq && !queueChanged && String(before.trackId) === id && before.playing === playing && Math.abs(Number(before.position) - desired) <= 1500 && before.ready && !before.loading && !before.error) {
      connection = 'following';
      lastError = '';
      lastTrack = target;
      lastLocal = checkedSnapshot(before, knownIDs);
      return status();
    }
    const replaceQueue = different || (first && active.role === 'guest');
    const result = sampled(await bridge().apply({ ...(replaceQueue ? { queue: tracks } : {}), trackId: id, ...(!ownEcho ? { position: desired, playing } : {}), expectedRevision: before.revision, commandId: 'together:' + active.roomId + ':' + sequence + ':' + (++applySeq), origin: 'together:' + active.roomId }));
    assertRoom(active, lease);
    serverSeq = sequence;
    active.recovering = false;
    lastRemoteIDs = [...ids];
    for (const item of versions) queueVersions.set(item.userId, Math.max(queueVersions.get(item.userId) ?? -1, item.version));
    if (String(frame.userId) === active.userId && Number.isSafeInteger(Number(frame.clientSeq))) clientSeq = Math.max(clientSeq, Number(frame.clientSeq));
    lastTrack = target;
    lastLocal = checkedSnapshot(result);
    connection = result.ready && !result.loading && !result.error ? 'following' : 'buffering';
    lastError = result.error || '';
    return status();
  }
  function pauseEmptyQueue(remote = false) {
    dispose();
    connection = 'paused';
    lastError = '';
    lastLocal = null;
    lastTrack = null;
    inviteNotice = remote ? '房间清单已清空，本机同步已暂停。可添加歌曲后同步本机队列，或退出一起听。' : '本机待播清单已清空，同步已暂停。添加歌曲后可点“同步本机队列”恢复，或退出一起听。';
    return status();
  }
  async function cycle() {
    checkSession();
    if (connection === 'paused') return status();
    const active = room;
    const lease = loopEpoch;
    const { snapshot: raw, knownIDs } = await pollSnapshot(lastLocal);
    assertRoom(active, lease);
    if (raw.source !== 'netease') throw fail('setup', '一起听只控制网易云当前来源。');
    const current = raw.trackId ? checkedSnapshot(raw, knownIDs) : null;
    if (!current && lastLocal) return pauseEmptyQueue();
    let published = false;
    // A deliberate pause is meaningful while audio is still loading.
    const pausedWhileBuffering = connection === 'buffering' && lastLocal?.playing && current && !current.playing;
    if (lastLocal && current && !current.error && ((current.ready && !current.loading) || !current.playing) && (connection !== 'buffering' || pausedWhileBuffering)) {
      const queueChanged = !sameQueue(current.ids, lastLocal.ids);
      const trackChanged = current.trackId !== lastLocal.trackId;
      const playingChanged = current.playing !== lastLocal.playing;
      const elapsed = Math.max(0, current.observedAt - lastLocal.observedAt);
      const expected = lastLocal.position + (lastLocal.playing ? elapsed : 0);
      const seeked = !trackChanged && Math.abs(current.position - expected) > 1500;
      published = queueChanged || trackChanged || playingChanged || seeked;
      if (queueChanged) { await syncQueue(current); assertRoom(active, lease); }
      if (trackChanged) await report('GOTO', current, lastLocal.trackId);
      else if (playingChanged) await report(current.playing ? 'PLAY' : 'PAUSE', current);
      else if (seeked) await report('seek', current);
      assertRoom(active, lease);
      if (pausedWhileBuffering) connection = 'following';
      lastLocal = current;
    }
    if (lastLocal && current && clock() >= nextHeartbeatAt) await heartbeat({ ...current, playing: current.playing && current.ready && !current.loading && !current.error });
    assertRoom(active, lease);
    const result = await receive({ allowEqual: !published });
    if (ownsLoop(active, lease) && lastLocal && clock() >= nextHeartbeatAt) await heartbeat({ ...lastLocal, playing: lastLocal.playing && lastLocal.ready && !lastLocal.loading && !lastLocal.error });
    return result;
  }
  function tick() {
    if (tickFlight) return tickFlight;
    const active = room;
    const lease = loopEpoch;
    const operation = cycle().catch(async error => {
      const failed = lease.failedReport;
      if (await reconcileEndedRoom(active, failed && failed.error === error ? failed.recovery : lease)) return status();
      if (ownsLoop(active, lease)) lastError = error.message;
      throw error;
    });
    tickFlight = operation;
    operation.finally(() => { if (tickFlight === operation) tickFlight = null; }).catch(() => {});
    return operation;
  }
  async function accountRoom() {
    bridge();
    const generation = api.generation();
    const user = await api.requireAccount();
    const response = await call('/api/listen/together/status/get', {});
    api.assertGeneration(generation);
    if (typeof response.data?.inRoom !== 'boolean') throw new Error('网易云未确认当前账号的房间状态。');
    return { user, generation, data: response.data };
  }
  // Missing snapshots and refused syncs are not proof that a room ended.
  // Only an authoritative account status may retire this same local room.
  async function reconcileEndedRoom(active, lease = loopEpoch) {
    if (!active || !ownsLoop(active, lease)) return false;
    let current;
    try {
      current = await accountRoom();
      if (current.data.inRoom && roomID(current.data.roomInfo?.roomId) === active.roomId) return false;
    } catch {
      // A failed or ambiguous status read preserves the original sync error.
      return false;
    }
    if (!ownsLoop(active, lease) || current.generation !== active.generation || String(current.user.id) !== active.userId) return false;
    const message = current.data.inRoom ? '原一起听房间已结束或当前账号已离开，请查询当前房间或使用新的邀请。' : '一起听房间已结束，可以粘贴新的好友邀请或查看收到的邀请。';
    forget();
    roomNotice = { generation: current.generation, message };
    return true;
  }
  async function refresh() {
    if (pendingLeave) await pendingLeave;
    if (room) {
      checkSession();
      if (connection === 'paused') { await reconcileEndedRoom(room); return status(); }
      const active = room;
      dispose();
      const lease = loopEpoch;
      if (tickFlight) await tickFlight.catch(() => {});
      if (!room && roomNotice?.generation === api.generation()) return status();
      assertRoom(active, lease);
      try {
        const result = await receive({ force: true });
        if (ownsLoop(active, lease)) startLoop();
        return result;
      } catch (error) {
        if (await reconcileEndedRoom(active, lease)) return status();
        if (ownsLoop(active, lease)) lastError = error.message;
        throw error;
      }
    }
    const lease = loopEpoch;
    const current = await accountRoom();
    assertRoom(null, lease, current.generation);
    uncertainCreate = false;
    lastError = '';
    if (current.data.inRoom) {
      const saved = host.storage.get('together.room');
      knownRoom = { roomId: roomID(current.data.roomInfo?.roomId), userId: String(current.user.id), inviterId: saved?.userId === String(current.user.id) ? saved.inviterId || '' : '', role: saved?.role || 'member' };
      host.storage.set('together.room', knownRoom);
    } else { knownRoom = null; host.storage.remove('together.room'); }
    return status();
  }
  async function resume() {
    if (room) return refresh();
    if (pendingCreate || pendingJoin || pendingLeave) throw new Error('请先完成当前房间操作。');
    const saved = knownRoom || host.storage.get('together.room');
    if (!saved?.roomId) throw new Error('没有可恢复的房间，请查询当前账号的房间或使用邀请加入。');
    const lease = loopEpoch;
    const current = await accountRoom();
    assertRoom(null, lease, current.generation);
    if (String(saved.userId) !== String(current.user.id)) throw fail('setup', '记录中的房间属于另一个账号，请使用当前账号的邀请加入。');
    if (!current.data.inRoom || String(current.data.roomInfo?.roomId) !== String(saved.roomId)) {
      host.storage.remove('together.room');
      knownRoom = null;
      throw fail('unavailable', '上次房间已结束或当前账号已离开，请重新创建或加入。');
    }
    const active = { roomId: roomID(saved.roomId), inviterId: String(saved.inviterId || ''), userId: String(current.user.id), role: saved.role || 'member', generation: current.generation, recovering: true };
    room = active;
    clientSeq = Number.isSafeInteger(saved.clientSeq) ? saved.clientSeq : 0;
    lastSentPlaySeq = Number.isSafeInteger(saved.lastSentPlaySeq) ? saved.lastSentPlaySeq : 0;
    serverSeq = -1;
    localPlayThrough = -1;
    lastLocal = null;
    lastTrack = null;
    lastRemoteIDs = Array.isArray(saved.remoteIDs) ? saved.remoteIDs.map(trackID) : [];
    queueVersions.clear();
    for (const pair of saved.queueVersions || []) if (Array.isArray(pair) && pair.length === 2 && Number.isSafeInteger(pair[1])) queueVersions.set(String(pair[0]), pair[1]);
    lastError = '';
    uncertainCreate = false;
    await receive({ force: true });
    if (!ownsLoop(active, lease)) return status();
    persist();
    startLoop();
    return status();
  }
  async function syncCurrentQueue() {
    checkSession();
    if (pendingCreate || pendingJoin || pendingLeave) throw new Error('请先完成当前房间操作。');
    const active = room;
    const lease = loopEpoch;
    const snapshot = checkedSnapshot(sampled(await bridge().snapshot()));
    assertRoom(active, lease);
    lastTrack = (snapshot.queue || []).find(track => String(track.id) === snapshot.trackId) || null;
    await syncQueue(snapshot);
    assertRoom(active, lease);
    await report('GOTO', snapshot);
    assertRoom(active, lease);
    lastLocal = snapshot;
    lastError = '';
    inviteNotice = '';
    connection = snapshot.ready && !snapshot.loading && !snapshot.error ? 'following' : 'buffering';
    startLoop();
    return status();
  }
  function invitationPanel() {
    const generation = api.generation();
    const received = invitations?.generation === generation ? invitations.rows : null;
    const error = invitationsError?.generation === generation ? invitationsError.message : '';
    const actions = [
      { id: 'together.join', label: '粘贴邀请加入', style: 'secondary', busy: '正在加入…', fields: [{ key: 'invitation', label: '好友邀请链接或邀请文案', placeholder: 'https://st.music.163.com/listen-together/share/?roomId=...&inviterId=...' }] },
      { id: 'together.inbox', label: '查看收到的邀请', style: 'secondary', busy: '正在读取邀请…' },
    ];
    if (received?.length) {
      actions.push({ id: 'together.acceptInvitation', label: '加入选中的邀请', style: 'secondary', busy: '正在加入…', fields: [{ key: 'invitationId', label: '收到的邀请', placeholder: '请选择邀请', options: received.map(row => ({ value: row.id, label: String(row.senderName) + ' · 房间 ' + row.roomId })) }] });
    }
    return { actions, problem: !!error, notice: error || (received && !received.length ? '最近未发现收到的一起听邀请，仍可粘贴好友的邀请链接或文案加入。' : '') };
  }
  // The room's state, with only what the service told us: no made-up friends,
  // counts or songs. Join fields stay visible; inbox reads remain explicit.
  function page() {
    const state = status();
    if (state.state === 'expired') throw fail('signIn', '网易云账号已改变，请重新登录后恢复一起听。');
    if (!state.supported) {
      return {
        title: '一起听',
        panel: {
          title: '需要增强版播放器',
          text: '当前 MyGo 未开放本机播放同步。安装随插件提供的 MyGo 增强版后即可使用一起听。',
          icon: 'together',
        },
      };
    }
    const saved = knownRoom || host.storage.get('together.room');
    const incoming = invitationPanel();
    if (room) {
      const facts = [
        { label: '房间号', value: room.roomId },
        { label: '我的身份', value: room.role === 'host' ? '房主' : '成员' },
        { label: '同步状态', value: stateNames[state.state] || state.state },
      ];
      const song = currentSong();
      if (song) facts.push({ label: '当前歌曲', value: song });
      const actions = [];
      if (room.inviterId) {
        actions.push({ id: 'together.copy:' + room.roomId, label: '复制邀请', style: 'primary', copy: shareInvitation() });
      }
      actions.push({ id: 'together.friends', label: friends?.room === room ? '刷新网易云好友' : '邀请网易云好友', style: 'secondary', busy: '正在读取好友…' });
      if (friends?.room === room && friends.options.length) {
        actions.push({ id: 'together.invite', label: '发送邀请', prompt: '邀请网易云好友', style: 'secondary', busy: '正在发送邀请…', fields: [{ key: 'friendId', label: '选择网易云好友', placeholder: '请选择好友', options: friends.options }] });
      }
      actions.push(...incoming.actions);
      actions.push({ id: 'together.refresh:' + room.roomId, label: '重新同步', style: room.inviterId ? 'secondary' : 'primary', busy: '正在同步…' });
      actions.push({ id: 'together.syncQueue', label: '同步本机队列', style: 'quiet', busy: '正在同步…' });
      actions.push({ id: 'together.leave', label: '退出一起听', style: 'danger', busy: '正在退出…' });
      return {
        title: '一起听',
        panel: {
          title: '正在一起听',
          text: '复制邀请文案发给对方，可在官方网易云音乐客户端打开；也可选择网易云好友发送邀请。要加入好友的其他房间，请先退出当前房间，再粘贴邀请或选择收到的邀请。',
          icon: 'together',
          facts,
          notice: [lastError, inviteNotice, incoming.notice].filter(Boolean).join('\n'),
          problem: !!lastError || incoming.problem,
          actions,
        },
      };
    }
    const actions = [];
    if (uncertainCreate) {
      actions.push({ id: 'together.refresh', label: '查询房间状态', style: 'primary', busy: '正在查询…' });
    } else {
      actions.push({ id: 'together.create', label: '创建房间', style: 'primary', busy: '正在创建…' });
      actions.push({ id: 'together.refresh', label: '查询已有房间', style: 'quiet', busy: '正在查询…' });
    }
    actions.push(...incoming.actions);
    if (saved?.roomId) {
      actions.push({ id: 'together.resume', label: '恢复房间 ' + saved.roomId, style: 'quiet', busy: '正在恢复…' });
    }
    return {
      title: '一起听',
      panel: {
        title: uncertainCreate ? '上次创建结果还没确认' : '还没有在一起听',
        text: uncertainCreate ? '先查询房间状态，再决定创建或加入，避免重复开房。' : '在网易云播放一首歌，创建房间或粘贴邀请加入。',
        icon: 'together',
        notice: [lastError, incoming.notice, roomNotice?.generation === api.generation() ? roomNotice.message : ''].filter(Boolean).join('\n'),
        problem: !!lastError || incoming.problem,
        actions,
      },
    };
  }

  // currentSong answers the room's song, once a snapshot said which it is.
  function currentSong() {
    if (!lastTrack || !lastLocal || String(lastTrack.id) !== String(lastLocal.trackId)) return null;
    const name = String(lastTrack.name || '').trim();
    if (!name) return null;
    const artists = (lastTrack.artists || []).map(artist => String(artist?.name || '').trim()).filter(Boolean).join('、');
    return artists ? name + ' · ' + artists : name;
  }

  return { create, join, leave, refresh, resume, syncCurrentQueue, loadFriends, invite, loadInvitations, joinReceived, page, status, dispose, forget, tick };
}
