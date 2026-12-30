import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, signedIn } from './netease-fixture.js';

const normal = { id: 91, name: '我喜欢的音乐', specialType: 0, creator: { userId: 7 } };
const liked = { id: 92, name: '喜欢', specialType: '5', creator: { userId: 7 } };

function setup(t, respond, stored = structuredClone(signedIn)) {
  return fixture(t, (path, params) => {
    if (path === '/api/nuser/account/get') return { code: 200, profile: { userId: 7 } };
    return respond(path, params);
  }, stored);
}

test('列表与详情只固定当前账号的喜欢歌单，不按名称或收藏关系判断', async t => {
  const lists = [normal, liked, { ...liked, id: 93, creator: { userId: 8 } }];
  const { base } = await setup(t, path => {
    if (path === '/api/user/playlist') return { code: 200, playlist: lists };
    if (path === '/api/v6/playlist/detail') return { code: 200, playlist: liked };
  });
  const playlists = await base.playlists();
  assert.deepEqual(playlists.filter(p => p.fixed).map(p => p.id), ['92']);
  const detail = await base.playlist({ id: '92' });
  assert.equal(detail.fixed, true);
  assert.equal(detail.stationShortcut.station.id, 'HEART');
});

test('创建公开普通歌单，去除首尾空白并补齐本人的空歌单字段', async t => {
  const { base, requests } = await setup(t, (path, params) => {
    if (path === '/api/playlist/create') return { code: 200, playlist: { id: 94, name: params.name } };
  });
  const name = '🎵'.repeat(40);
  const created = await base.createPlaylist({ name: `  ${name}  ` });
  const { header, e_r, ...body } = requests.at(-1).params;
  assert.equal(header.MUSIC_U, signedIn.session.cookies.MUSIC_U);
  assert.deepEqual(body, { name, privacy: '0', type: 'NORMAL' });
  assert.equal(created.id, '94');
  assert.equal(created.name, name);
  assert.equal(created.mine, true);
  assert.equal(created.fixed, false);
  assert.deepEqual(created.tracks, []);
});

test('空白、缺失、非字符串或超过 40 字的歌单名在联网前被拒绝', async t => {
  const { base, requests } = await setup(t, () => ({ code: 200 }));
  for (const name of ['', '　 \n', undefined, 1, '歌'.repeat(41)]) {
    await assert.rejects(base.createPlaylist({ name }), /歌单名/);
    await assert.rejects(base.renamePlaylist({ id: '91', name }), /歌单名/);
  }
  for (const id of [0, -1, '1,2', undefined, '9007199254740992']) {
    await assert.rejects(base.renamePlaylist({ id, name: '新名字' }), /无效.*ID/);
    await assert.rejects(base.deletePlaylist({ id }), /无效.*ID/);
  }
  assert.equal(requests.length, 0);
});

test('普通歌单即使与喜欢歌单同名也可改名，删除仅提交一个数字 ID 并清理缓存', async t => {
  let membership = [11];
  const { base, requests } = await setup(t, path => {
    if (path === '/api/song/like/get') return { code: 200, ids: membership };
    if (path === '/api/v6/playlist/detail') return { code: 200, playlist: normal };
    if (path === '/api/playlist/update/name' || path === '/api/playlist/remove') return { code: 200 };
  });
  assert.equal(await base.renamePlaylist({ id: '091', name: ' 初夏 ' }), undefined);
  const rename = requests.at(-1);
  assert.equal(rename.path, '/api/playlist/update/name');
  assert.equal(rename.params.id, '91');
  assert.equal(rename.params.name, '初夏');
  assert.ok(rename.params.header);
  assert.equal((await base.isLiked({ ids: ['11'] }))['11'], true);
  membership = [];
  assert.equal(await base.deletePlaylist({ id: 91 }), undefined);
  const remove = requests.at(-1);
  assert.equal(remove.path, '/api/playlist/remove');
  assert.equal(remove.params.ids, '[91]');
  assert.ok(remove.params.header);
  assert.equal((await base.isLiked({ ids: ['11'] }))['11'], false);
});

test('无本地列表时先核实目标，specialType=5 的歌单一律不可改名或删除', async t => {
  const { base, requests } = await setup(t, path => {
    if (path === '/api/v6/playlist/detail') return { code: 200, playlist: { ...liked, creator: { userId: 8 } } };
    return { code: 200 };
  });
  await assert.rejects(base.renamePlaylist({ id: 92, name: '新名字' }), /喜欢/);
  await assert.rejects(base.deletePlaylist({ id: '92' }), /喜欢/);
  assert.ok(!requests.some(r => r.path.startsWith('/api/playlist/')));
});

test('已识别的本人喜欢歌单即使详情误报为普通歌单也不能改名或删除', async t => {
  const { base, requests } = await setup(t, path => {
    if (path === '/api/user/playlist') return { code: 200, playlist: [liked] };
    if (path === '/api/v6/playlist/detail') return { code: 200, playlist: { ...liked, specialType: 0 } };
    return { code: 200 };
  });
  await base.playlists();
  await assert.rejects(base.renamePlaylist({ id: '092', name: '通勤' }), /喜欢/);
  await assert.rejects(base.deletePlaylist({ id: 92 }), /喜欢/);
  assert.ok(!requests.some(r => r.path.startsWith('/api/playlist/')));
});

for (const [method, expired, refused] of [
  ['createPlaylist', 301, 405],
  ['renamePlaylist', 302, 460],
  ['deletePlaylist', 401, -460],
]) {
  const params = { id: '91', name: '初夏' };
  test(`${method} 收到 ${expired} 清理会话并提示重新登录`, async t => {
    const { base, storage } = await setup(t, path => {
      if (path === '/api/v6/playlist/detail') return { code: 200, playlist: normal };
      return { code: expired };
    });
    await assert.rejects(base[method](params), { code: 'signIn' });
    assert.equal(storage.has('session'), false);
  });

  test(`${method} 收到 ${refused} 保留会话和新 NMTID，不自动重放写请求`, async t => {
    const { base, requests, storage } = await setup(t, path => {
      if (path === '/api/v6/playlist/detail') return { code: 200, playlist: normal };
      return Response.json({ code: refused }, { headers: { 'Set-Cookie': 'NMTID=renewed; Path=/' } });
    });
    await assert.rejects(base[method](params), /重试|再试/);
    assert.equal(storage.get('session').cookies.NMTID, 'renewed');
    assert.equal(storage.get('session').cookies.MUSIC_U, signedIn.session.cookies.MUSIC_U);
    assert.equal(requests.filter(r => r.path.startsWith('/api/playlist/')).length, 1);
  });
}

test('未登录时三种管理操作均要求登录，不触发网络请求', async t => {
  const { base, requests } = await setup(t, () => null, {});
  for (const method of ['createPlaylist', 'renamePlaylist', 'deletePlaylist']) {
    await assert.rejects(base[method]({ id: 91, name: '夏夜' }), { code: 'signIn' });
  }
  assert.equal(requests.length, 0);
});

test('核对歌单期间退出登录，不向旧账号或新账号提交删除', async t => {
  const { base, requests } = await setup(t, path => {
    if (path === '/api/v6/playlist/detail') base.signOut();
    return { code: 200, playlist: normal };
  });
  await assert.rejects(base.deletePlaylist({ id: 91 }), /账号状态已改变/);
  assert.ok(!requests.some(r => r.path === '/api/playlist/remove'));
});

test('详情 ID 不符、类型不明或歌单属于别人时均不允许删除', async t => {
  let playlist;
  const { base, requests } = await setup(t, () => ({ code: 200, playlist }));
  for (playlist of [
    { ...normal, id: 90 }, { ...normal, specialType: null },
    { ...normal, specialType: 'unknown' }, { ...normal, creator: { userId: 8 } },
  ]) {
    await assert.rejects(base.deletePlaylist({ id: 91 }), /歌单/);
  }
  assert.ok(!requests.some(r => r.path === '/api/playlist/remove'));
});
