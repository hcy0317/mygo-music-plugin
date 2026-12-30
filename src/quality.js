// SPDX-License-Identifier: AGPL-3.0-only
// MyGo supplies the host and API; construction must never enter host storage.
const LEVELS = ["standard", "higher", "exhigh", "lossless", "hires", "jyeffect", "dolby", "vivid", "jymaster", "sky"];
const CASCADE_ORDER = ["jymaster", "hires", "lossless", "exhigh", "higher", "standard"];
const NATIVE_LEVELS = { standard: "standard", high: "exhigh", lossless: "lossless" };
const profileKey = level => level === "sky" ? "ne163-sky-ste" : "ne163-" + level;
// Effect profiles have no common rank: a different rendition loses that effect.
function isDowngrade(requested, actual) {
  const from = CASCADE_ORDER.indexOf(requested);
  const to = CASCADE_ORDER.indexOf(actual);
  return actual !== requested && (from < 0 || to < 0 || to > from);
}

export function createQuality({ api, host }) {
  // The settings page, host.setting and playback resolve one value: the
  // listener's choice, or the setting's declared default. An older storage
  // key is read by the host as a one-time migration, never here.
  function selectedLevel() {
    const value = host.setting("qualityLevel") || "native";
    return value === "native" || LEVELS.includes(value) ? value : "native";
  }

  function fallbackPolicy() {
    const value = host.setting("qualityFallback");
    if (value == null || value === "") return "cascade";
    return ["cascade", "confirm", "allow", "reject"].includes(value) ? value : "reject";
  }

  function requestedLevel(quality, pinQuality) {
    const fixed = LEVELS.find(level => profileKey(level) === quality);
    if (fixed) return fixed;
    if (String(quality).startsWith("ne163-")) throw api.fail("unsupported", "不支持的音质缓存标识");
    const hostLevel = NATIVE_LEVELS[quality];
    if (!hostLevel && LEVELS.includes(quality)) return quality;
    if (pinQuality === true && LEVELS.includes(hostLevel)) return hostLevel;
    const selected = selectedLevel();
    if (selected !== "native") return selected;
    const level = quality === "native" || quality === undefined ? NATIVE_LEVELS.high : hostLevel;
    if (!LEVELS.includes(level)) throw api.fail("unsupported", "不支持的网易云音质档位");
    return level;
  }

  function cacheQuality({ quality } = {}) {
    return profileKey(requestedLevel(quality));
  }

  let last = null;
  let lastGeneration = null;

  function requestLevel(id, level) {
    // Parameter evidence: api-enhanced song_url_v1.js at 4a7d557326d16d2f1e5172ee69c9471eb3a50173.
    // The caller supplies EAPI; this does not implement Enhanced's newer XEAPI encryption.
    const params = {
      ids: JSON.stringify([Number(id)]), level, encodeType: level === "vivid" ? "mp3" : "flac",
      ...(level === "sky" ? { immerseType: "ste" } : {}),
    };
    const options = level === "vivid" ? { client: { os: "android", appver: "9.5.61" } } : {};
    return api.eapi("/api/song/enhance/player/url/v1", params, options);
  }

  function readRendition(response, record, candidate) {
    const audio = Array.isArray(response?.data)
      ? response.data.find(item => item && String(item.id) === record.id) : null;
    record.actualLevel = audio?.level ?? null;
    record.actualProfile = null;
    record.audio = null;
    record.downgraded = false;
    if (audio) {
      const skyStereo = audio.level !== "sky" || audio.immerseType === "ste" ||
        (candidate === "sky" && audio.immerseType == null);
      record.actualProfile = LEVELS.includes(audio.level) && skyStereo ? profileKey(audio.level) : null;
      record.downgraded = isDowngrade(record.requestedLevel, audio.level);
      record.audio = {
        level: audio.level, br: audio.br, type: audio.type, sr: audio.sr, size: audio.size, freeTrialInfo: audio.freeTrialInfo,
        ...(audio.channels !== undefined ? { channels: audio.channels } : {}),
        ...(audio.channelCount !== undefined ? { channelCount: audio.channelCount } : {}),
        ...(audio.immerseType !== undefined ? { immerseType: audio.immerseType } : {}),
      };
    }
    // A permission failure or trial is terminal, even if the URL is missing.
    if ((response?.code !== undefined && Number(response.code) !== 200) ||
        (audio?.code !== undefined && Number(audio.code) !== 200) ||
        audio?.noCopyrightRcmd || audio?.privilege?.st < 0 || audio?.privilege?.pl === 0) {
      throw api.fail("unavailable", "当前账号无完整播放权限，或歌曲在当前地区不可用");
    }
    if (audio?.freeTrialInfo != null) {
      throw api.fail("unavailable", "网易云返回试听片段；音质降级许可不授予完整播放权限");
    }
    return audio;
  }

  function checkFormat(audio, record, supportsAv3a) {
    if (!audio?.url) return { error: api.fail("unavailable", "网易云未返回当前音质的可用音源") };
    if (!LEVELS.includes(audio.level)) {
      return { error: api.fail("unavailable", "网易云未返回可验证的实际音质档位") };
    }
    const type = typeof audio.type === "string" ? audio.type.toLowerCase() : "";
    const codec = String(audio.codec || type).toLowerCase();
    const channels = audio.channels ?? audio.channelCount;
    if (type === "av3a" || codec === "av3a") {
      if (supportsAv3a === false || audio.level !== "vivid") {
        return { error: api.fail("unsupported", "当前播放器或音质档位不支持 AV3A"), skipToLossless: true };
      }
      // The enhanced host routes this type to its dedicated stereo renderer.
      return { type: "av3a", codec: "av3a", channels };
    }
    if ((channels != null && Number(channels) !== 2) ||
        (audio.level === "sky" && record.actualProfile === null)) {
      return { error: api.fail("unsupported", "当前播放器仅支持双声道立体声；该音频声道或环绕版本不兼容") };
    }
    if (!["mp3", "flac", "ogg", "wav", "m4a", "aac"].includes(type)) {
      return { error: api.fail("unsupported", "网易云返回的音频格式不受当前播放器支持：" + (audio.type || "未知")) };
    }
    return { type, codec, channels };
  }

  function playableStream(audio, record, policy, { type, codec, channels }) {
    const level = record.requestedLevel;
    let url;
    try { url = new URL(String(audio.url).replace(/^http:/i, "https:")); }
    catch { throw api.fail("unavailable", "网易云返回了无效的音频地址"); }
    if (url.protocol !== "https:" || !/^(?:[a-z0-9-]+\.)*music\.126\.net$/i.test(url.hostname) ||
        url.username || url.password || (url.port && url.port !== "443")) {
      throw api.fail("unavailable", "网易云返回了不支持的音频地址");
    }
    // Never ask to accept a trial, an invalid CDN URL or an unplayable format.
    if (record.downgraded) {
      const message = `请求音质 ${level}，服务实际返回 ${audio.level}`;
      if (policy === "reject") throw api.fail("unavailable", message + "；设置不允许降级");
      if (policy === "confirm") {
        throw api.fail("downgrade_confirm", JSON.stringify({
          requestedLevel: level, actualLevel: audio.level, actualProfile: record.actualProfile,
          codec, bitRate: audio.br ?? 0, samplingRate: audio.sr ?? 0, message: message + "，是否仅本次降级播放？",
        }));
      }
    }
    record.accepted = true;
    return {
      url: url.toString(), type, codec, size: audio.size ?? 0, bitRate: audio.br ?? 0,
      quality: record.actualProfile, requestedLevel: level, actualLevel: audio.level,
      samplingRate: audio.sr ?? 0, channels: channels ?? 0, downgraded: record.downgraded,
      gain: audio.gain ?? 0, peak: audio.peak ?? 0,
      // Master CDN hosts such as d1 reject a generic browser User-Agent.
      headers: { "User-Agent": "NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)", Referer: "https://music.163.com/" },
    };
  }

  async function stream({ id, quality, pinQuality, allowDowngrade, supportsAv3a }) {
    const generation = api.generation();
    api.assertGeneration(generation);
    id = String(api.trackIdentity(id).audio ?? "");
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) {
      throw api.fail("unavailable", "该歌曲或播客节目没有可播放的有效音频 ID");
    }
    const level = requestedLevel(quality, pinQuality);
    const policy = allowDowngrade === true ? "cascade" : fallbackPolicy();
    const record = {
      id: String(id), requestedLevel: level, requestedProfile: profileKey(level),
      requestedImmerseType: level === "sky" ? "ste" : null,
      actualLevel: null, actualProfile: null, audio: null,
      accepted: false, downgraded: false, error: null,
    };
    last = record;
    lastGeneration = generation;
    const retryDelays = [2000, 4000, 6000];
    let retries = 0, hops = 0, candidate = level;
    try {
      // Keep the existing four-read transport budget (65 s host deadline) across levels.
      for (let read = 1; ; read++) {
        api.assertGeneration(generation);
        let response;
        try {
          response = await requestLevel(id, candidate);
        } catch (error) {
          if (![460, -460].includes(error.neteaseCode)) throw error;
          api.assertGeneration(generation);
          if (read >= 4) throw error;
          await new Promise(resolve => setTimeout(resolve, retryDelays[retries++]));
          continue;
        }
        api.assertGeneration(generation);
        const audio = readRendition(response, record, candidate);
        const format = checkFormat(audio, record, supportsAv3a);
        if (!format.error) return playableStream(audio, record, policy, format);
        if (policy !== "cascade" || hops >= 2 || read >= 4) throw format.error;
        const rank = CASCADE_ORDER.indexOf(candidate);
        const next = rank < 0 || (format.skipToLossless && rank === 0) ? "lossless" : CASCADE_ORDER[rank + 1];
        if (!next) throw format.error;
        hops++;
        candidate = next;
      }
    } catch (error) {
      record.error = { code: error?.code || "unavailable", message: error?.message || String(error) };
      throw error;
    }
  }

  function status() {
    if (lastGeneration !== api.generation()) last = null;
    return {
      selectedLevel: selectedLevel(),
      fallback: fallbackPolicy(), last,
    };
  }

  // The host wrote the choice to settings.json before calling this; the old
  // storage key must not decide again if it is ever read.
  function applySetting({ key, value } = {}) {
    if (key !== "qualityLevel") return;
    if (value !== "native" && !LEVELS.includes(value)) throw api.fail("unsupported", "不支持的网易云音质档位");
    host.storage.remove("quality.level");
  }

  return { cacheQuality, stream, status, applySetting };
}
