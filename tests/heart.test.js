import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn, song } from './netease-fixture.js';

// Heart mode must be visible and continue from the service cursor, with its original seed.
test('心动电台从喜欢歌单取种子，智能推荐续播保持种子并前进游标', async t => {
  let round = 0;
  const { base, requests } = await fixture(t, (path, params) => {
    if (path === '/api/personalized/playlist') return { code: 200, result: [] };
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    if (path === '/api/user/playlist') return { code: 200, playlist: [{ id: 90, specialType: 5, creator: { userId: 7 } }], more: false };
    if (path === '/api/v6/playlist/detail') return { code: 200, playlist: { id: 90, specialType: 5, creator: { userId: 7 }, trackIds: [{ id: 11 }] } };
    if (path === '/api/playmode/intelligence/list') { round++; return { code: 200, data: [null, { songInfo: song(round === 1 ? 22 : 33) }] }; }
    if (path === '/api/v3/song/detail') return { code: 200, songs: JSON.parse(params.c).map(item => song(item.id)), privileges: [] };
  }, signedIn);
  const choices = await base.stations();
  assert.ok(choices.some(item => item.id === 'HEART' && item.name === '心动模式'));
  assert.deepEqual((await base.stationNext({ id: 'HEART' })).map(item => item.id), ['22']);
  assert.deepEqual((await base.stationNext({ id: 'HEART' })).map(item => item.id), ['33']);
  const calls = requests.filter(item => item.path === '/api/playmode/intelligence/list');
  assert.deepEqual(calls.map(item => [item.params.songId, item.params.startMusicId, item.params.playlistId]), [['11', '11', '90'], ['22', '11', '90']]);
});

// Only the signed-in listener's own specialType=5 playlist offers Heart Mode.
// Another user's liked playlist, even with the same name, and normal lists do not.
test('只有当前账号自己的喜欢歌单带心动快捷入口', async t => {
  const lists = [
    { id: 90, name: '我喜欢的音乐', specialType: 5, creator: { userId: 7, nickname: 'Test Listener' }, trackCount: 1 },
    { id: 91, name: '通勤', specialType: 0, creator: { userId: 7, nickname: 'Test Listener' }, trackCount: 1 },
    { id: 92, name: '我喜欢的音乐', specialType: 5, creator: { userId: 8, nickname: 'Test Listener' }, trackCount: 1 },
    { id: 93, name: '别人的歌单', specialType: 0, creator: { userId: 8, nickname: 'Other' }, trackCount: 1 },
  ];
  const { base } = await fixture(t, (path, params) => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7, nickname: 'Test Listener' } };
    if (path === '/api/user/playlist') return { code: 200, playlist: lists, more: false };
    if (path === '/api/v6/playlist/detail') {
      const playlist = lists.find(item => String(item.id) === String(params.id));
      return playlist ? { code: 200, playlist: { ...playlist, trackIds: [{ id: 11 }] } } : { code: 200 };
    }
    if (path === '/api/v3/song/detail') return { code: 200, songs: [{ id: 11, name: 'Track 11', ar: [], al: {}, dt: 180000 }], privileges: [] };
  }, signedIn);
  const byID = new Map((await base.playlists()).map(item => [item.id, item]));
  assert.deepEqual(byID.get('90').stationShortcut, {
    station: { id: 'HEART', name: '心动模式', description: '以我喜欢的音乐为种子，持续接收网易云智能推荐' },
    label: '心动模式', icon: 'heart',
  });
  assert.equal(byID.get('90').mine, true);
  for (const id of ['91', '92', '93']) {
    assert.equal(byID.get(id).stationShortcut, undefined, id + ' must not offer Heart Mode');
  }
  assert.equal(byID.get('92').mine, false);
  for (const id of ['90', '91', '92']) {
    const detail = await base.playlist({ id });
    assert.equal(detail.stationShortcut?.station?.id, id === '90' ? 'HEART' : undefined, id + ' detail');
  }
});
