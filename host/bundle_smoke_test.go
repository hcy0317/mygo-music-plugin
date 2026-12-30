package plugin

import (
	"os"
	"path/filepath"
	"testing"
)

// TestSpectreBundle runs the shipped module in MyGo, including its settings persistence.
func TestSpectreBundle(t *testing.T) {
	root := os.Getenv("SPECTRE_PLUGIN_ROOT")
	if root == "" {
		t.Skip("SPECTRE_PLUGIN_ROOT selects the local bundle")
	}
	manifest, err := os.ReadFile(filepath.Join(root, "plugin.json"))
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.ReadFile(filepath.Join(root, "index.js"))
	if err != nil {
		t.Fatal(err)
	}
	t.Run("native YRC timing through JavaScript and Go", func(t *testing.T) {
		// Supply only the HTTP response. Run the bundled request, parser and Go
		// bridge unmodified, without reading a listener's session or using the network.
		const fixture = `const fetch = async () => ({
  ok: true, headers: { getSetCookie() { return []; } },
  json: async () => ({
    code: 200,
    yrc: { lyric: "[1000,1800](1000,107,0)甲(1285,1515,0)乙" },
    lrc: { lyric: "[00:01.00]甲乙" },
    tlyric: { lyric: "[00:01.03]翻译" }
  })
});
`
		timed := load(t, string(manifest), fixture+string(source))
		lyrics, err := timed.Lyrics("41")
		if err != nil {
			t.Fatal(err)
		}
		if lyrics == nil || len(lyrics.Lines) != 1 || len(lyrics.Lines[0].Words) != 2 {
			t.Fatalf("source-timed words missing: %+v", lyrics)
		}
		line := lyrics.Lines[0]
		if line.Text != "甲乙" || line.Translation != "翻译" || line.Start != 1000 || line.End != 2800 ||
			line.Words[0].End != 1107 || line.Words[1].Start != 1285 || line.Words[1].End != 2800 {
			t.Fatalf("translation, timing or pause lost: %+v", line)
		}
	})
	p := load(t, string(manifest), string(source))
	for _, capability := range []string{"account", "search", "show", "stream", "stationNext", "action", "cacheQuality", "setSetting"} {
		if !p.Can(capability) {
			t.Fatalf("missing capability %s", capability)
		}
	}
	quality, err := p.CacheQuality("high")
	if err != nil || quality != "ne163-exhigh" {
		t.Fatalf("initial profile %q: %v", quality, err)
	}
	var found bool
	for _, setting := range p.Info().Settings {
		if setting.Key != "qualityLevel" {
			continue
		}
		for _, option := range setting.Options {
			if option.Value == "jymaster" && option.Label == "超清母带" {
				found = true
			}
		}
	}
	if !found {
		t.Fatal("native quality setting lacks the master option")
	}
	foundPlayerTogether := false
	for _, item := range p.Info().Navigation {
		if item.Page == "quality" || item.Page == "heart" {
			t.Fatal("relocated action still appears as a separate sidebar page")
		}
		if item.Page == "together" {
			if item.Place != "player" {
				t.Fatal("together is not in the player toolbar")
			}
			foundPlayerTogether = true
		}
	}
	if !foundPlayerTogether {
		t.Fatal("player toolbar action missing")
	}
	if err := p.SetSetting("qualityLevel", "jymaster"); err != nil {
		t.Fatal(err)
	}
	quality, err = p.CacheQuality("high")
	if err != nil || quality != "ne163-jymaster" || p.Setting("qualityLevel") != "jymaster" {
		t.Fatalf("setting/profile disagree: %q %v", quality, err)
	}
	room, err := p.Browse("together")
	if err != nil {
		t.Fatal(err)
	}
	if room.Title != "一起听" || room.Panel == nil || room.Panel.Title == "" {
		t.Fatalf("room panel missing: %+v", room)
	}
	hasJoin := false
	for _, action := range room.Panel.Actions {
		if action.ID == "together.join" && action.Prompt == "" && len(action.Fields) == 1 && action.Fields[0].Key == "invitation" {
			hasJoin = true
		}
	}
	if !hasJoin {
		t.Fatal("join invitation input is not directly available")
	}
	quality, err = p.CacheQuality("high")
	if err != nil || quality != "ne163-jymaster" {
		t.Fatalf("a page read changed the profile %q: %v", quality, err)
	}
	dir, data := p.dir, filepath.Dir(p.data)
	p.Close()
	restored, err := Load(dir, data)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restored.Close)
	quality, err = restored.CacheQuality("high")
	if err != nil || quality != "ne163-jymaster" || restored.Setting("qualityLevel") != "jymaster" {
		t.Fatalf("restart lost the setting: %q %v", quality, err)
	}
}
