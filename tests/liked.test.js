import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn, song } from './netease-fixture.js';

async function likedFixture(t, state) {
  return fixture(t, (path, params) => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    if (path === '/api/user/playlist') return { code: 200, more: false, playlist: [
      { id: 90, specialType: 5, creator: { userId: 8 } },
      { id: 91, specialType: 0, creator: { userId: 7 } },
      { id: 92, specialType: 5, creator: { userId: 7 } },
    ] };
    if (path === '/api/v6/playlist/detail') {
      assert.equal(String(params.id), '92');
      return { code: 200, playlist: { id: 92, specialType: 5, creator: { userId: 7 }, trackCount: state.order.length, trackIds: state.order.map(id => ({ id })) } };
    }
    if (path === '/api/song/like/get') return state.readMembership ? state.readMembership() : { code: 200, ids: state.membership };
    if (path === '/api/v3/song/detail') return { code: 200, songs: JSON.parse(params.c).map(item => song(item.id)), privileges: [] };
  }, signedIn);
}

// The membership endpoint is a set, not the actual liked playlist's song order.
test('喜欢列表按本人喜欢歌单的顺序展示，不采用收藏状态ID的任意顺序', async t => {
  const state = { order: [33, 22, 11], membership: [11, 22, 33] };
  const { base } = await likedFixture(t, state);
  const page = await base.liked({});
  assert.deepEqual(page.tracks.map(t => t.id), ['33', '22', '11']);
  assert.equal(page.more, false);
});

// Refreshing the first page must see external additions while the heart-status cache is warm.
test('喜欢列表首屏重新打开立即看见新收藏，不受60秒心形状态缓存限制', async t => {
  const state = { order: [2, 1], membership: [2, 1] };
  const { base } = await likedFixture(t, state);
  assert.equal((await base.isLiked({ ids: ['2'] }))['2'], true);
  state.order = [3, 2, 1];
  state.membership = [3, 2, 1];
  assert.deepEqual((await base.liked({ offset: 0 })).tracks.map(t => t.id), ['3', '2', '1']);
  state.order = [4, 3, 2, 1];
  state.membership = [4, 3, 2, 1];
  assert.deepEqual((await base.liked({ offset: 0 })).tracks.map(t => t.id), ['4', '3', '2', '1']);
});

// Paging keeps the opened ordering until a new first-page load starts a fresh snapshot.
test('喜欢列表翻页保持同一顺序快照，首屏刷新重新取顺序且不截断1000首之后的收藏', async t => {
  const state = { order: Array.from({ length: 1005 }, (_, i) => i + 1), membership: Array.from({ length: 1005 }, (_, i) => i + 1) };
  const { base, requests } = await likedFixture(t, state);
  assert.deepEqual((await base.liked({})).tracks.map(t => t.id), state.order.slice(0, 30).map(String));
  state.order.unshift(1006);
  state.membership.unshift(1006);
  const second = await base.liked({ offset: 30 });
  assert.deepEqual(second.tracks.map(t => t.id), Array.from({ length: 30 }, (_, i) => String(i + 31)));
  const last = await base.liked({ offset: 990 });
  assert.deepEqual(last.tracks.map(t => t.id), Array.from({ length: 15 }, (_, i) => String(i + 991)));
  assert.equal(last.more, false);
  assert.equal(requests.filter(r => r.path === '/api/v6/playlist/detail').length, 1);
  assert.equal((await base.liked({})).tracks[0].id, '1006');
  assert.equal(requests.filter(r => r.path === '/api/v6/playlist/detail').length, 2);
});

// A delayed heart lookup must not replace the newer membership learned by a page refresh.
test('旧收藏状态请求回包不能覆盖刚刷新的喜欢列表状态', async t => {
  let release, started;
  const requested = new Promise(resolve => { started = resolve; });
  const state = { order: [1], membership: [1], readMembership: () => { started(); return new Promise(resolve => { release = resolve; }); } };
  const { base } = await likedFixture(t, state);
  const old = base.isLiked({ ids: ['2'] });
  await requested;
  state.order = [2, 1];
  assert.deepEqual((await base.liked({})).tracks.map(t => t.id), ['2', '1']);
  release({ code: 200, ids: [1] });
  assert.equal((await old)['2'], true);
  assert.equal((await base.isLiked({ ids: ['2'] }))['2'], true);
});

// Hearts on adjacent frames used to fetch the whole account and membership list for every batch.
test('并发首批心形查询共享账号及收藏请求，分批返回并保留播客隔离', async t => {
  const { base, requests } = await likedFixture(t, { membership: [2, 4] });
  const results = await Promise.all([
    base.isLiked({ ids: ['1', '2'] }),
    base.isLiked({ ids: ['2', 'program:7:2', '4'] }),
    base.isLiked({ ids: ['3', '4'] }),
  ]);
  assert.deepEqual(results, [{ 1: false, 2: true }, { 2: true, 'program:7:2': false, 4: true }, { 3: false, 4: true }]);
  assert.deepEqual(requests.map(r => r.path), ['/api/nuser/account/get', '/api/song/like/get']);
});

// A rejected read must leave no cached error, and concurrent callers must see the same failure.
test('共享的收藏读取失败后可以重试，超时后按新数据重建索引', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1700000000000 });
  let attempts = 0;
  const state = { readMembership: () => ++attempts === 1 ? { code: 500 } : { code: 200, ids: [attempts] } };
  const { base } = await likedFixture(t, state);
  const read = () => base.isLiked({ ids: ['2', '3'] });
  const outcomes = await Promise.allSettled([read(), read()]);
  assert.deepEqual(outcomes.map(o => o.status), ['rejected', 'rejected']);
  assert.equal(attempts, 1);
  assert.deepEqual(await read(), { 2: true, 3: false });
  t.mock.timers.tick(59999);
  assert.deepEqual(await read(), { 2: true, 3: false });
  t.mock.timers.tick(1);
  assert.deepEqual(await read(), { 2: false, 3: true });
  assert.equal(attempts, 3);
});

// Never join a pending read from before a successful like or let its late reply overwrite the new index.
test('收藏写入后新一批不等待旧请求，迟到的旧响应沿用新结果', async t => {
  let release, started, count = 0;
  const requested = new Promise(resolve => { started = resolve; });
  const { base } = await fixture(t, path => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test' } };
    if (path === '/api/radio/like') return { code: 200 };
    if (path === '/api/song/like/get' && ++count === 1) {
      started();
      return new Promise(resolve => { release = resolve; });
    }
    if (path === '/api/song/like/get') return { code: 200, ids: [2] };
  }, structuredClone(signedIn));
  const old = base.isLiked({ ids: ['2'] });
  await requested;
  await base.like({ id: '2', on: true });
  assert.deepEqual(await base.isLiked({ ids: ['2'] }), { 2: true });
  release({ code: 200, ids: [] });
  assert.deepEqual(await old, { 2: true });
  assert.deepEqual(await base.isLiked({ ids: ['2'] }), { 2: true });
  assert.equal(count, 2);
});

// When no other frame has reloaded yet, a late response used to light a heart the listener turned off.
test('取消收藏后没有其他读取时，旧请求会重新核对当前状态', async t => {
  let release, started, reads = 0;
  const requested = new Promise(resolve => { started = resolve; });
  const { base } = await fixture(t, path => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test' } };
    if (path === '/api/radio/like') return { code: 200 };
    if (path === '/api/song/like/get' && ++reads === 1) {
      started();
      return new Promise(resolve => { release = resolve; });
    }
    if (path === '/api/song/like/get') return { code: 200, ids: [] };
  }, structuredClone(signedIn));
  const pending = Promise.all([base.isLiked({ ids: ['1'] }), base.isLiked({ ids: ['1', '2'] })]);
  await requested;
  await base.like({ id: '1', on: false });
  release({ code: 200, ids: [1] });
  assert.deepEqual(await pending, [{ 1: false }, { 1: false, 2: false }]);
  assert.equal(reads, 2);
});

