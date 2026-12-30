// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { createQuality } from "../src/quality.js";

function fixture(audio = {}, settings = {}) {
  const requests = [];
  const saved = new Map();
  let generation = 1;
  let response = { code: 200, data: [{
    id: 42, url: "https://m701.music.126.net/song.flac", code: 200,
    type: "flac", level: "exhigh", br: 925000, sr: 44100, size: 32000000,
    freeTrialInfo: null, gain: -4.2, peak: 0.93, ...audio,
  }] };
  let handler;
  const host = {
    setting(key) { return settings[key] ?? ""; },
    storage: {
      get(key) { return saved.get(key); },
      set(key, value) { saved.set(key, value); },
      remove(key) { saved.delete(key); },
    },
  };
  const api = {
    trackIdentity(id) { return { audio: String(id) }; },
    generation() { return generation; },
    assertGeneration(value) {
      if (value !== generation) throw Object.assign(new Error("账号状态已改变"), { code: "stale" });
    },
    fail(code, message) { return Object.assign(new Error(message), { code }); },
    async eapi(path, params, options) {
      requests.push({ path, params, options });
      return handler ? handler() : response;
    },
  };
  return {
    module: createQuality({ api, host }), api, host, saved, requests, settings,
    respond(value) { response = value; },
    handle(value) { handler = value; },
    changeAccount() { generation++; },
  };
}

test("creating the quality module is lazy while native quality resolves to a stable cache profile", () => {
  const inaccessible = new Proxy({}, { get() { throw new Error("constructor touched host or API"); } });
  assert.doesNotThrow(() => createQuality({ api: inaccessible, host: inaccessible }));

  const requests = [];
  const quality = createQuality({
    api: { eapi(...args) { requests.push(args); } },
    host: { setting() {}, storage: { get() {} } },
  });
  assert.equal(quality.cacheQuality({ quality: "standard" }), "ne163-standard");
  assert.equal(quality.cacheQuality({ quality: "high" }), "ne163-exhigh");
  assert.equal(quality.cacheQuality({ quality: "lossless" }), "ne163-lossless");
  assert.deepEqual(requests, []);
});

test("pinned downloads request their own quality without changing ordinary playback", async () => {
  const f = fixture({}, { qualityLevel: "standard" });
  for (const quality of ["hires", "lossless", "high", "ne163-sky-ste"]) {
    await f.module.stream({ id: "42", quality, pinQuality: true });
  }
  assert.deepEqual(f.requests.map(r => r.params.level), ["hires", "lossless", "exhigh", "sky"]);
  for (const quality of ["high", "lossless"]) {
    await f.module.stream({ id: "42", quality });
    assert.equal(f.requests.at(-1).params.level, "standard");
  }
  f.settings.qualityLevel = "hires";
  await f.module.stream({ id: "42", quality: "standard", pinQuality: true });
  assert.equal(f.requests.at(-1).params.level, "standard");
  await f.module.stream({ id: "42", quality: "standard", pinQuality: "true" });
  assert.equal(f.requests.at(-1).params.level, "hires");
});

test("bare NetEase levels are explicit requests even without pinQuality", async () => {
  const f = fixture({}, { qualityLevel: "standard" });
  for (const quality of ["higher", "exhigh", "hires", "jyeffect", "dolby", "vivid", "jymaster", "sky"]) {
    await f.module.stream({ id: "42", quality });
    assert.equal(f.requests.at(-1).params.level, quality);
  }
});

test("native requests follow playback settings and default to high on native playback", async () => {
  const f = fixture({}, { qualityLevel: "native" });
  await f.module.stream({ id: "42", quality: "native" });
  assert.equal(f.requests[0].params.level, "exhigh");
  f.settings.qualityLevel = "standard";
  await f.module.stream({ id: "42", quality: "native", pinQuality: true });
  assert.equal(f.requests[1].params.level, "standard");
});

test("stream returns the service format and measured metadata separately from the requested profile", async () => {
  const { module, requests } = fixture();
  const result = await module.stream({ id: "42", quality: "high" });
  assert.equal(requests[0].path, "/api/song/enhance/player/url/v1");
  assert.deepEqual(requests[0].params, { ids: "[42]", level: "exhigh", encodeType: "flac" });
  assert.equal(result.url, "https://m701.music.126.net/song.flac");
  assert.equal(result.type, "flac");
  assert.equal(result.codec, "flac");
  assert.equal(result.channels, 0);
  assert.equal(result.downgraded, false);
  assert.equal(result.quality, "ne163-exhigh");
  assert.equal(result.requestedLevel, "exhigh");
  assert.equal(result.actualLevel, "exhigh");
  assert.equal(result.bitRate, 925000);
  assert.equal(result.samplingRate, 44100);
  assert.equal(result.size, 32000000);
  assert.equal(result.gain, -4.2);
  assert.equal(result.peak, 0.93);
  assert.equal(result.headers.Referer, "https://music.163.com/");
  assert.ok(result.headers["User-Agent"]);
  const last = module.status().last;
  assert.equal(last.requestedLevel, "exhigh");
  assert.deepEqual(last.audio, { level: "exhigh", br: 925000, type: "flac", sr: 44100, size: 32000000, freeTrialInfo: null });
  assert.equal(last.accepted, true);
});

// Find Me master audio on d1 returned 403 for a generic browser UA, but accepted the NetEase client UA.
test("master CDN streams carry the NetEase client identity without changing the audio rendition", async () => {
  const f = fixture({
    url: "http://d1.music.126.net/song.flac?token=example",
    level: "jymaster", sr: 192000, size: 98973505,
  });
  const stream = await f.module.stream({ id: "42", quality: "ne163-jymaster" });
  assert.match(stream.headers["User-Agent"], /^NeteaseMusic \d/);
  assert.equal(stream.headers.Referer, "https://music.163.com/");
  assert.equal(stream.url, "https://d1.music.126.net/song.flac?token=example");
  assert.equal(stream.quality, "ne163-jymaster");
  assert.equal(stream.type, "flac");
  assert.equal(stream.samplingRate, 192000);
  assert.equal(stream.size, 98973505);
});

test("every configured level has a distinct fixed cache profile that survives later setting changes", async () => {
  const levels = ["standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "dolby", "vivid", "jymaster", "sky"];
  const keys = [];
  for (const level of levels) {
    const f = fixture({ level }, { qualityLevel: level });
    const key = f.module.cacheQuality({ quality: "high" });
    assert.equal(key, level === "sky" ? "ne163-sky-ste" : "ne163-" + level);
    keys.push(key);
    f.settings.qualityLevel = "standard";
    assert.equal(f.module.cacheQuality({ quality: key }), key);
    const stream = await f.module.stream({ id: "42", quality: key });
    assert.equal(f.requests[0].params.level, level);
    assert.equal(stream.quality, key);
  }
  assert.equal(new Set(keys).size, 10);
});

test("vivid requests MP3 with the documented Android client profile through the provided transport", async () => {
  const f = fixture({ level: "vivid", type: "mp3" });
  const result = await f.module.stream({ id: "42", quality: "ne163-vivid" });
  assert.deepEqual(f.requests[0].params, { ids: "[42]", level: "vivid", encodeType: "mp3" });
  assert.deepEqual(f.requests[0].options.client, { os: "android", appver: "9.5.61" });
  assert.equal(result.type, "mp3");
});

test("sky explicitly requests the stereo surround rendition instead of the endpoint's 5.1 default", async () => {
  const f = fixture({ level: "sky" });
  const result = await f.module.stream({ id: "42", quality: "ne163-sky-ste" });
  assert.deepEqual(f.requests[0].params, { ids: "[42]", level: "sky", encodeType: "flac", immerseType: "ste" });
  assert.equal(result.quality, "ne163-sky-ste");
  assert.equal(f.module.status().last.requestedImmerseType, "ste");
});

test("reject refuses service downgrades and records the actual audio", async () => {
  const f = fixture({ level: "exhigh", type: "mp3", br: 320000, sr: 44100 }, { qualityFallback: "reject" });
  await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), error => {
    assert.equal(error.code, "unavailable");
    assert.match(error.message, /jymaster.*exhigh/);
    return true;
  });
  const last = f.module.status().last;
  assert.equal(last.requestedLevel, "jymaster");
  assert.equal(last.actualLevel, "exhigh");
  assert.equal(last.audio.type, "mp3");
  assert.equal(last.accepted, false);
  assert.equal(last.downgraded, true);
});

test("legacy allow accepts a downgrade and returns the actual cache key", async () => {
  const f = fixture({ level: "lossless" }, { qualityFallback: "allow" });
  const result = await f.module.stream({ id: "42", quality: "ne163-jymaster" });
  assert.equal(result.requestedLevel, "jymaster");
  assert.equal(result.actualLevel, "lossless");
  assert.equal(result.quality, "ne163-lossless");
  assert.equal(f.module.status().fallback, "allow");
  assert.equal(f.module.status().last.accepted, true);
  assert.equal(f.module.status().last.downgraded, true);
  for (const value of [true, "true", "ALLOW"]) {
    f.settings.qualityFallback = value;
    await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), { code: "unavailable" });
  }
});

test("default cascade accepts an available lower rendition immediately with complete measured metadata", async () => {
  const f = fixture({ level: "lossless", type: "FLAC", channelCount: 2 });
  const stream = await f.module.stream({ id: "42", quality: "ne163-jymaster" });
  assert.deepEqual(stream, {
    url: "https://m701.music.126.net/song.flac", type: "flac", codec: "flac",
    quality: "ne163-lossless", requestedLevel: "jymaster", actualLevel: "lossless",
    samplingRate: 44100, bitRate: 925000, channels: 2, downgraded: true,
    size: 32000000, gain: -4.2, peak: 0.93, headers: stream.headers,
  });
  assert.equal(f.requests.length, 1);
  assert.equal(f.module.status().fallback, "cascade");
});

test("confirm sends only JSON details for a playable downgrade and honors boolean permission once", async () => {
  const f = fixture({ level: "exhigh", type: "MP3", br: 320000 }, { qualityFallback: "confirm" });
  const request = { id: "42", quality: "ne163-jymaster" };
  await assert.rejects(f.module.stream(request), error => {
    assert.equal(error.code, "downgrade_confirm");
    const detail = JSON.parse(error.message);
    assert.match(detail.message, /jymaster.*exhigh/);
    assert.deepEqual(detail, {
      requestedLevel: "jymaster", actualLevel: "exhigh", actualProfile: "ne163-exhigh",
      codec: "mp3", bitRate: 320000, samplingRate: 44100, message: detail.message,
    });
    return true;
  });
  assert.equal(f.module.status().last.accepted, false);
  const stream = await f.module.stream({ ...request, allowDowngrade: true });
  assert.equal(stream.quality, "ne163-exhigh");
  assert.equal(stream.downgraded, true);
  assert.equal(f.settings.qualityFallback, "confirm");
  assert.equal(f.saved.size, 0);
  await assert.rejects(f.module.stream(request), { code: "downgrade_confirm" });
  await assert.rejects(f.module.stream({ ...request, allowDowngrade: "true" }), { code: "downgrade_confirm" });
  assert.equal(f.requests.length, 4);
});

test("cascade follows standard or effect-specific levels for at most two hops and keeps the original request", async () => {
  for (const [key, expected] of [
    ["jymaster", ["jymaster", "hires", "lossless"]],
    ["hires", ["hires", "lossless", "exhigh"]],
    ["lossless", ["lossless", "exhigh", "higher"]],
    ["exhigh", ["exhigh", "higher", "standard"]],
    ["higher", ["higher", "standard"]],
    ["standard", ["standard"]],
    ...["vivid", "dolby", "sky-ste", "jyeffect"].map(key => [key, [key.split("-")[0], "lossless", "exhigh"]]),
  ]) {
    const f = fixture({}, { qualityFallback: "cascade" });
    f.respond({ code: 200, data: [] });
    const request = { id: "42", quality: "ne163-" + key };
    await assert.rejects(f.module.stream(request), { code: "unavailable" });
    assert.deepEqual(f.requests.map(r => r.params.level), expected);
    if (expected.length < 3) continue;
    const success = fixture();
    success.handle(() => ({ code: 200, data: [{
      id: 42, code: 200, type: "flac", level: expected[2],
      url: success.requests.length === 3 ? "https://m701.music.126.net/a.flac" : null,
    }] }));
    const stream = await success.module.stream(request);
    assert.equal(stream.requestedLevel, expected[0]);
    assert.equal(stream.actualLevel, expected[2]);
    assert.equal(stream.quality, "ne163-" + expected[2]);
    assert.equal(stream.downgraded, true);
    assert.equal(stream.samplingRate, 0);
    assert.deepEqual(success.requests[1].params, { ids: "[42]", level: expected[1], encodeType: "flac" });
    assert.deepEqual(success.requests[1].options, {});
  }
});

test("unsupported AV3A starts at lossless, including a one-shot retry on a host without the decoder", async () => {
  for (const [level, supportsAv3a] of [["vivid", false], ["jymaster", true]]) {
    const f = fixture({}, { qualityFallback: "confirm" });
    f.handle(() => ({ code: 200, data: [{
      id: 42, url: "https://m701.music.126.net/song",
      ...(f.requests.at(-1).params.level === level
        ? { level, type: "AV3A", channels: 12 }
        : { level: "lossless", type: "flac", channels: 2 }),
    }] }));
    const params = { id: "42", quality: "ne163-" + level, supportsAv3a };
    await assert.rejects(f.module.stream(params), { code: "unsupported" });
    const stream = await f.module.stream({ ...params, allowDowngrade: true });
    assert.deepEqual(f.requests.map(r => r.params.level), [level, level, "lossless"]);
    assert.equal(stream.requestedLevel, level);
    assert.equal(stream.codec, "flac");
    assert.equal(stream.downgraded, true);
    assert.equal(f.module.status().fallback, "confirm");
  }
});

test("trials and explicit rights denials stop cascade even after confirmation or on a later hop", async () => {
  for (const denied of [
    { freeTrialInfo: { start: 10, end: 20 } }, { freeTrialInfo: {}, url: null },
    { code: 401 }, { code: 403, url: null }, { noCopyrightRcmd: { type: 1 } }, { privilege: { st: -1 } },
  ]) {
    const f = fixture(denied, { qualityFallback: "confirm" });
    const request = { id: "42", quality: "ne163-jymaster" };
    await assert.rejects(f.module.stream(request), { code: "unavailable" });
    await assert.rejects(f.module.stream({ ...request, allowDowngrade: true }), { code: "unavailable" });
    assert.equal(f.requests.length, 2);
  }
  const f = fixture();
  f.handle(() => ({ code: 200, data: [{
    id: 42, level: "hires", type: "flac", url: null, freeTrialInfo: f.requests.length === 2 ? {} : null,
  }] }));
  await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), /试听/);
  assert.deepEqual(f.requests.map(r => r.params.level), ["jymaster", "hires"]);
});

test("only cascade probes an absent rendition; confirm never prompts for an invalid URL or an upgrade", async () => {
  for (const qualityFallback of ["confirm", "allow", "reject"]) {
    const f = fixture({ url: null }, { qualityFallback });
    await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), { code: "unavailable" });
    assert.equal(f.requests.length, 1);
  }
  const invalid = fixture({ url: "https://example.org/file" }, { qualityFallback: "confirm" });
  await assert.rejects(invalid.module.stream({ id: "42", quality: "ne163-jymaster" }), { code: "unavailable" });
  const upgrade = fixture({ level: "hires" }, { qualityFallback: "confirm" });
  assert.equal((await upgrade.module.stream({ id: "42", quality: "lossless" })).downgraded, false);
});

test("trial audio is refused even when fallback is allowed, with trial metadata retained", async () => {
  const trial = { start: 30000, end: 60000 };
  const f = fixture({ level: "jymaster", freeTrialInfo: trial }, { qualityFallback: "allow" });
  await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), { code: "unavailable" });
  assert.deepEqual(f.module.status().last.audio.freeTrialInfo, trial);
  assert.equal(f.module.status().last.accepted, false);
});

test("missing, unavailable or unrelated service records never become playable streams", async () => {
  for (const audio of [{ url: null }, { code: 404 }, { id: 43 }]) {
    const f = fixture(audio);
    await assert.rejects(f.module.stream({ id: "42", quality: "high" }), { code: "unavailable" });
  }
  for (const response of [null, {}, { code: 403, data: [{ id: 42, url: "https://m701.music.126.net/a.flac", level: "exhigh" }] }, { data: [] }, { data: [null] }]) {
    const f = fixture();
    f.respond(response);
    await assert.rejects(f.module.stream({ id: "42", quality: "high" }), { code: "unavailable" });
  }
});

test("audio URLs are upgraded to HTTPS and must stay on an unauthenticated NetEase CDN origin", async () => {
  const good = fixture({ url: "http://m701.music.126.net/song.flac?token=example" });
  assert.equal((await good.module.stream({ id: "42", quality: "high" })).url, "https://m701.music.126.net/song.flac?token=example");
  for (const url of ["file:///song.flac", "https://music.126.net.evil.example/song.flac", "https://evil.example/song.flac", "https://user:pass@m701.music.126.net/song.flac", "https://m701.music.126.net:8080/song.flac", "invalid"]) {
    const f = fixture({ url });
    await assert.rejects(f.module.stream({ id: "42", quality: "high" }), { code: "unavailable" });
  }
});

test("only explicitly supported actual audio formats reach the player, without guessing from the URL", async () => {
  for (const type of ["mp3", "flac", "ogg", "wav", "m4a", "aac", "FLAC"]) {
    const f = fixture({ type });
    assert.equal((await f.module.stream({ id: "42", quality: "high" })).type, type.toLowerCase());
  }
  for (const type of [undefined, "", "ec3", "eac3", "mp4"]) {
    const f = fixture({ type, level: "dolby" }, { qualityFallback: "allow" });
    await assert.rejects(f.module.stream({ id: "42", quality: "ne163-dolby" }), { code: "unsupported" });
    assert.equal(f.module.status().last.accepted, false);
  }
});

// Audio Vivid can return a real 12-channel AV3A track in MP4; the host decoder renders it to stereo.
test("AV3A Audio Vivid reaches the dedicated decoder with its original rendition and channels", async () => {
  for (const channels of [2, 12]) {
    const f = fixture({
      url: "https://m8.music.126.net/song.av3a", type: "av3a", level: "vivid",
      channels, sr: 44100, br: 832042, size: 25585329,
    });
    const stream = await f.module.stream({ id: "42", quality: "ne163-vivid" });
    assert.equal(stream.type, "av3a");
    assert.equal(stream.quality, "ne163-vivid");
    assert.equal(stream.actualLevel, "vivid");
    assert.equal(stream.size, 25585329);
    assert.equal(stream.samplingRate, 44100);
    assert.equal(f.module.status().last.audio.channels, channels);
    assert.equal(f.module.status().last.accepted, true);
  }
});

test("known non-stereo renditions cannot masquerade as playable Dolby, vivid or sky stereo", async () => {
  for (const audio of [{ level: "dolby", channels: 6 }, { level: "vivid", channelCount: 6 }, { level: "sky", immerseType: "c51" }, { level: "sky", channels: 1 }]) {
    const f = fixture(audio, { qualityFallback: "allow" });
    const key = audio.level === "sky" ? "ne163-sky-ste" : "ne163-" + audio.level;
    await assert.rejects(f.module.stream({ id: "42", quality: key }), error => {
      assert.equal(error.code, "unsupported");
      assert.match(error.message, /立体声|声道/);
      return true;
    });
    assert.equal(f.module.status().last.accepted, false);
  }
  const stereo = fixture({ level: "sky", channels: 2, immerseType: "ste" });
  assert.equal((await stereo.module.stream({ id: "42", quality: "ne163-sky-ste" })).quality, "ne163-sky-ste");
  assert.equal(stereo.module.status().last.audio.channels, 2);
  assert.equal(stereo.module.status().last.audio.immerseType, "ste");
});

test("missing or unknown actual levels cannot be guessed from a high bitrate or cached as a requested master", async () => {
  for (const level of [undefined, null, "", "master", "future-level"]) {
    const f = fixture({ level, br: 9900000, sr: 192000 }, { qualityFallback: "allow" });
    await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), { code: "unavailable" });
    assert.equal(f.module.status().last.audio.level, level);
    assert.equal(f.module.status().last.accepted, false);
  }
});

test("the quality setting is the only source of the requested level, across a restart", () => {
  const f = fixture({}, { qualityLevel: "lossless" });
  f.saved.set("quality.level", "jymaster"); // a choice from before it was a setting
  assert.equal(f.module.status().selectedLevel, "lossless");
  assert.equal(f.module.cacheQuality({ quality: "high" }), "ne163-lossless");
  f.settings.qualityLevel = "jymaster";
  const recreated = createQuality({ api: f.api, host: f.host });
  assert.equal(recreated.status().selectedLevel, "jymaster");
  assert.equal(recreated.cacheQuality({ quality: "high" }), "ne163-jymaster");
  recreated.applySetting({ key: "qualityLevel", value: "jymaster" });
  assert.equal(f.saved.has("quality.level"), false);
  const afterSwitch = createQuality({ api: f.api, host: f.host });
  assert.equal(afterSwitch.cacheQuality({ quality: "high" }), "ne163-jymaster");
  assert.throws(() => recreated.applySetting({ key: "qualityLevel", value: "invented" }), { code: "unsupported" });
  assert.deepEqual(f.requests, []);
});

test("an account change while a stream is pending rejects the response and hides previous account diagnostics", async () => {
  const f = fixture();
  await f.module.stream({ id: "42", quality: "high" });
  assert.equal(f.module.status().last.accepted, true);
  let finish;
  f.handle(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.module.stream({ id: "42", quality: "high" });
  f.changeAccount();
  finish({ code: 200, data: [{ id: 42, url: "https://m701.music.126.net/song.flac", type: "flac", level: "exhigh", code: 200 }] });
  await assert.rejects(pending, { code: "stale" });
  assert.equal(f.module.status().last, null);
});

test("a failed new request replaces previous success diagnostics and preserves the transport error", async () => {
  const f = fixture();
  await f.module.stream({ id: "42", quality: "high" });
  const error = f.api.fail("signIn", "登录已失效，请重新登录");
  f.handle(() => { throw error; });
  await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), value => value === error);
  const last = f.module.status().last;
  assert.equal(last.requestedLevel, "jymaster");
  assert.equal(last.actualLevel, null);
  assert.equal(last.audio, null);
  assert.equal(last.accepted, false);
  assert.equal(last.error.code, "signIn");
  assert.match(JSON.stringify(f.module.status()), /登录已失效/);
});

test("the transport uses the resolved audio ID and never sends unavailable or unsafe identities", async () => {
  const mapped = fixture();
  mapped.api.trackIdentity = () => ({ audio: "42" });
  await mapped.module.stream({ id: "dj:123", quality: "high" });
  assert.equal(mapped.requests[0].params.ids, "[42]");
  for (const audio of [null, undefined, "", "0", "-1", "not-a-number", "9007199254740992"]) {
    const f = fixture();
    f.api.trackIdentity = () => ({ audio });
    await assert.rejects(f.module.stream({ id: "dj:123", quality: "high" }), { code: "unavailable" });
    assert.deepEqual(f.requests, []);
  }
});

test("fallback cannot invent a sky stereo cache identity without requesting or observing the ste rendition", async () => {
  for (const immerseType of [undefined, "c51", "ste2"]) {
    const f = fixture({ level: "sky", immerseType }, { qualityFallback: "allow" });
    await assert.rejects(f.module.stream({ id: "42", quality: "ne163-jymaster" }), { code: "unsupported" });
    assert.equal(f.module.status().last.actualProfile, null);
  }
  const confirmed = fixture({ level: "sky", immerseType: "ste", channels: 2 }, { qualityFallback: "allow" });
  assert.equal((await confirmed.module.stream({ id: "42", quality: "ne163-jymaster" })).quality, "ne163-sky-ste");
});

test("an unconfigured host setting returned as an empty string follows native quality on first install", async () => {
  const f = fixture({}, { qualityLevel: "", qualityFallback: "" });
  assert.equal(f.saved.has("quality.level"), false);
  assert.equal(f.module.status().selectedLevel, "native");
  assert.equal(f.module.cacheQuality({ quality: "high" }), "ne163-exhigh");
  assert.equal((await f.module.stream({ id: "42", quality: "high" })).quality, "ne163-exhigh");
  assert.equal(f.module.status().fallback, "cascade");
  f.settings.qualityLevel = "jymaster";
  assert.equal(f.module.cacheQuality({ quality: "high" }), "ne163-jymaster");
});

test("a media 460 or -460 first retries after two seconds with the identical ID and vivid client profile", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const neteaseCode of [460, -460]) {
    const f = fixture({}, { qualityLevel: "vivid" });
    f.handle(() => {
      if (f.requests.length === 1) throw Object.assign(new Error("请稍后重试"), { neteaseCode });
      return { code: 200, data: [{ id: 42, code: 200, url: "https://m701.music.126.net/a.mp3", type: "mp3", level: "vivid" }] };
    });
    const pending = f.module.stream({ id: "42", quality: "high" });
    await Promise.resolve();
    f.settings.qualityLevel = "jymaster";
    assert.equal(f.requests.length, 1);
    t.mock.timers.tick(1999);
    await Promise.resolve();
    assert.equal(f.requests.length, 1);
    t.mock.timers.tick(1);
    const result = await pending;
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[1], f.requests[0]);
    assert.deepEqual(f.requests[1].options.client, { os: "android", appver: "9.5.61" });
    assert.equal(result.quality, "ne163-vivid");
  }
});

test("a 460 received after account invalidation fails immediately without scheduling a retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.handle(() => {
    f.changeAccount();
    throw Object.assign(new Error("设备验证待重试"), { neteaseCode: 460 });
  });
  let error;
  const pending = f.module.stream({ id: "42", quality: "high" }).catch(value => { error = value; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(error?.code, "stale");
  await pending;
  t.mock.timers.tick(1000);
  assert.equal(f.requests.length, 1);
});

test("media refusals get three retries at two, four and six seconds before retaining the final error", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const neteaseCode of [460, -460]) {
    const f = fixture();
    const error = Object.assign(new Error("仍拒绝媒体请求"), { neteaseCode });
    f.handle(() => { throw error; });
    const pending = assert.rejects(f.module.stream({ id: "42", quality: "high" }), value => value === error);
    for (const [index, delay] of [2000, 4000, 6000].entries()) {
      for (let turn = 0; turn < 4; turn++) await Promise.resolve();
      assert.equal(f.requests.length, index + 1);
      t.mock.timers.tick(delay - 1);
      await Promise.resolve();
      assert.equal(f.requests.length, index + 1, "wait before the next retry");
      t.mock.timers.tick(1);
      for (let turn = 0; turn < 4; turn++) await Promise.resolve();
      assert.equal(f.requests.length, index + 2);
    }
    await pending;
    t.mock.timers.tick(30000);
    assert.equal(f.requests.length, 4);
    for (const request of f.requests) assert.deepEqual(request, f.requests[0]);
    assert.equal(f.module.status().last.accepted, false);
  }
});

test("the third media retry can recover while preserving the original profile", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture({}, { qualityLevel: "jymaster" });
  f.handle(() => {
    if (f.requests.length < 4) throw Object.assign(new Error("暂时拒绝"), { neteaseCode: -460 });
    return { code: 200, data: [{ id: 42, code: 200, url: "https://m701.music.126.net/a.flac", type: "flac", level: "jymaster" }] };
  });
  const pending = f.module.stream({ id: "42", quality: "high" });
  for (const delay of [2000, 4000, 6000]) {
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    t.mock.timers.tick(delay);
  }
  assert.equal((await pending).quality, "ne163-jymaster");
  assert.equal(f.requests.length, 4);
  assert.equal(f.module.status().last.accepted, true);
});

test("authentication failures and trial responses are not retried", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const neteaseCode of [401, 301, 403]) {
    const f = fixture();
    const error = Object.assign(f.api.fail("signIn", "需要登录"), { neteaseCode });
    f.handle(() => { throw error; });
    await assert.rejects(f.module.stream({ id: "42", quality: "high" }), value => value === error);
    t.mock.timers.tick(10000);
    assert.equal(f.requests.length, 1);
  }
  const trial = fixture({ freeTrialInfo: { start: 30000, end: 60000 } });
  await assert.rejects(trial.module.stream({ id: "42", quality: "high" }), { code: "unavailable" });
  t.mock.timers.tick(10000);
  assert.equal(trial.requests.length, 1);
});

test("an account change during the retry delay prevents the second request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture();
  f.handle(() => { throw Object.assign(new Error("等待重试"), { neteaseCode: 460 }); });
  const pending = assert.rejects(f.module.stream({ id: "42", quality: "high" }), { code: "stale" });
  await Promise.resolve();
  f.changeAccount();
  t.mock.timers.tick(2000);
  await pending;
  assert.equal(f.requests.length, 1);
  assert.equal(f.module.status().last, null);
});
