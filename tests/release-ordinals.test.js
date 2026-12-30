import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './netease-fixture.js';

// Only the public song-detail fields needed for this contract are kept here.
// Anonymous /api/v3/song/detail and /api/album confirmed these release IDs.
const lemon = { id: 536622304, name: "Lemon", al: { id: 37575103, name: "Lemon" }, dt: 256000, no: 1, cd: "1" };
const sunny = { id: 186016, name: "晴天", al: { id: 18905, name: "叶惠美" }, dt: 269000, no: 3, cd: "1" };

async function mix(t, tracks, ids = tracks.map(track => track.id)) {
  const { requests } = await fixture(t, (path, params) => {
    if (path === "/api/v6/playlist/detail") {
      return { code: 200, playlist: { id: 80, name: "Synthetic mix", trackCount: ids.length, trackIds: ids.map(id => ({ id })) } };
    }
    if (path === "/api/v3/song/detail") {
      assert.deepEqual(JSON.parse(params.c).map(item => item.id), ids);
      return { code: 200, songs: tracks, privileges: tracks.map(track => ({ id: track.id, st: 0, pl: 320000 })) };
    }
    // This fixture has no credentials, never opens the network, and does
    // not see a request to sign in or change the account.
    throw new Error(path);
  });
  const plugin = await import('../index.js?release-ordinals=' + Math.random());
  return { list: await plugin.playlist({ id: "80" }), requests };
}

// The track's release number survives mixed-playlist order and the built bundle's public Track DTO.
test('插件返回的轨号与碟号来自歌曲所属发行版，而不是歌单顺序', async t => {
  const { list, requests } = await mix(t, [lemon, sunny], [sunny.id, lemon.id]);
  assert.equal(list.id, "80");
  assert.deepEqual(list.tracks.map(({ id, album, duration, unavailable, trackNumber, discNumber }) =>
    [id, album.id, duration, unavailable, trackNumber, discNumber]),
    [["186016", "18905", 269000, false, 3, 1], ["536622304", "37575103", 256000, false, 1, 1]]);
  assert.deepEqual(requests.map(request => request.path), ["/api/v6/playlist/detail", "/api/v3/song/detail"]);
});

// An absent, malformed, or unbound ordinal is omitted rather than guessed or
// defaulted from other fields, while a real second disc is still allowed.
test('缺失或不明轨号不回填，明确的正数碟号可保留', async t => {
  const tracks = [
    { id: 1, name: "Older detail", al: sunny.al, no: 4, position: 11 },
    { id: 2, name: "Position only", al: sunny.al, position: 5, trackNumber: 55, discNumber: 2 },
    { id: 3, name: "Malformed", al: sunny.al, no: "4/10", cd: "Disc 2" },
    { id: 4, name: "Unbound ordinals", no: 1, cd: "1" },
    { id: 5, name: "Zero and invalid", al: sunny.al, no: 0, cd: -1 },
    { id: 6, name: "Second disc", al: sunny.al, no: 2, cd: "02" },
  ];
  const { list } = await mix(t, tracks);
  const opts = list.tracks.map(track => Object.fromEntries(Object.entries(track).filter(([key]) => key === "trackNumber" || key === "discNumber")));
  assert.deepEqual(opts, [{ trackNumber: 4 }, {}, {}, {}, {}, { trackNumber: 2, discNumber: 2 }]);
});

// The real two-disc release returns track 1 twice; the disc is not a playlist index.
test('同一双碟专辑中的两首第 1 轨可区分碟号', async t => {
  const al = { id: 428476, name: "The Wall" };
  const songs = [
    { id: 4237787, name: "In the Flesh?", al, no: 1, cd: "1" },
    { id: 4237830, name: "Hey You", al, no: 1, cd: "2" },
  ];
  const { list } = await mix(t, songs);
  assert.deepEqual(list.tracks.map(({ album, trackNumber, discNumber }) => [album.id, trackNumber, discNumber]),
    [["428476", 1, 1], ["428476", 1, 2]]);
});
