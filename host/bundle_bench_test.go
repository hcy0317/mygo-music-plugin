package plugin

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"

	"mygo-music/internal/music"
	"mygo-music/internal/player"
)

// Run the actual bundled module in moejs with synthetic account and room
// replies. The player, bridge, storage and public plugin calls are real.
func benchmarkBundle(b *testing.B, size int) *Plugin {
	b.Helper()
	root := os.Getenv("SPECTRE_PLUGIN_ROOT")
	if root == "" {
		b.Skip("set SPECTRE_PLUGIN_ROOT to the built plugin")
	}
	dir := b.TempDir()
	for _, name := range []string{"plugin.json", "index.js"} {
		data, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			b.Fatal(err)
		}
		if name == "index.js" {
			data = append(data, []byte(fmt.Sprintf(benchmarkFixture, size))...)
		}
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			b.Fatal(err)
		}
	}
	p, err := Load(dir, b.TempDir())
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(p.Close)
	return p
}

const benchmarkFixture = `
const fixtureIDs = Array.from({length: %d}, (_, i) => String(i + 1));
const fetch = async url => {
  let body;
  if (url.includes('/nuser/account/get')) body = { profile: { userId: 7, nickname: 'Fixture' } };
  else if (url.includes('/song/like/get')) body = { ids: fixtureIDs };
  else if (url.includes('/personalized/playlist')) body = { result: [] };
  else throw new Error('unexpected fixture request');
  return { ok: true, headers: { getSetCookie: () => [] }, json: async () => ({code: 200, ...body}) };
};
const fixtureRoom = togetherModule.createTogether({
  host, clock: () => 1700000000000, scheduler: { set: () => 1, clear() {} },
  api: {
    generation: () => 1, assertGeneration() {}, requireAccount: async () => ({id:'7'}),
    fail: (_, text) => new Error(text),
    eapi: async path => {
      if (path.endsWith('/room/create')) return {data:{roomInfo:{roomId:'bench'}}};
      if (path.endsWith('/sync/playlist/get')) return {data:{
        playCommand: {userId:'7', clientSeq:2, serverSeq:1, targetSongId:'1', playStatus:'PAUSE', progress:0},
        playlist: {displayList:{changed:false, result:fixtureIDs}, version:[{userId:'7', version:1}]}
      }};
      if (path.endsWith('/heartbeat') || path.endsWith('/command/report')) return {data:{result:true}};
      throw new Error('unexpected fixture command');
    }
  }
});
export async function suggest({query}) {
  if (query === 'account') host.storage.set('session', {cookies:{MUSIC_U:'fixture'}});
  else if (query === 'start') await fixtureRoom.create();
  else if (query === 'tick') return [(await fixtureRoom.tick()).roomId];
  return [];
}
`

// Small visible batches should cost about the same regardless of library size.
func BenchmarkSpectreLiked(b *testing.B) {
	for _, n := range []int{100, 10000} {
		b.Run(strconv.Itoa(n), func(b *testing.B) {
			p := benchmarkBundle(b, n)
			if _, err := p.Suggest("account"); err != nil {
				b.Fatal(err)
			}
			ids := make([]string, 30)
			for i := range ids {
				ids[i] = strconv.Itoa(n - 14 + i)
			}
			check := func() {
				liked, err := p.IsLiked(ids)
				if err != nil || len(liked) != len(ids) || !liked[ids[14]] || liked[ids[15]] {
					b.Fatalf("membership: %v, %v", liked, err)
				}
			}
			check()
			for b.Loop() {
				check()
			}
		})
	}
}

// A read with unchanged cookies should not rewrite the session on disk.
func BenchmarkSpectreDiscovery(b *testing.B) {
	p := benchmarkBundle(b, 0)
	if _, err := p.Suggest("account"); err != nil {
		b.Fatal(err)
	}
	if a, err := p.Account(); err != nil || a == nil {
		b.Fatalf("account: %v, %v", a, err)
	}
	for b.Loop() {
		if page, err := p.Browse("discovery"); err != nil || len(page.Sections) != 1 {
			b.Fatalf("discovery: %v, %v", page, err)
		}
	}
}

// A stable room still samples the player before and after the server reply.
func BenchmarkSpectreRoomTick(b *testing.B) {
	for _, n := range []int{30, 1000} {
		b.Run(strconv.Itoa(n), func(b *testing.B) {
			pl := player.New(func(func()) {})
			queue := make([]music.Track, n)
			for i := range queue {
				artists := []music.Artist{{ID: "1", Name: "Fixture artist"}}
				queue[i] = music.Track{ID: strconv.Itoa(i + 1), Source: "netease", Name: "Fixture track",
					Artists: artists, Album: music.Album{ID: "2", Name: "Album", Artists: artists}, Duration: 180000}
			}
			pl.Cue(queue)
			var samples atomic.Int64
			SetPlayer(func(f func()) { samples.Add(1); f() }, pl)
			b.Cleanup(func() { SetPlayer(nil, nil) })
			p := benchmarkBundle(b, n)
			if _, err := p.Suggest("start"); err != nil {
				b.Fatal(err)
			}
			check := func() {
				before := samples.Load()
				out, err := p.Suggest("tick")
				if n := samples.Load() - before; err != nil || len(out) != 1 || out[0] != "bench" || n != 2 {
					b.Fatalf("tick: %v, %v, %d player calls", out, err, n)
				}
			}
			check()
			for b.Loop() {
				check()
			}
		})
	}
}
