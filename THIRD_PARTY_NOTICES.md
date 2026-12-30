# Third-party notices

This plugin is licensed under AGPL-3.0-only. The complete license is in `LICENSE`.

The NetEase API protocol and data mappings are adapted from:

- Repository: https://github.com/sogud/mygo-cloudmusic
- Original project: https://github.com/egoist/mygo-cloudmusic
- Upstream author: egoist and contributors; preserved fork: sogud.
- Reference commit: `b13f52a2a2ff0746502b85b9c4c7fa1e86a1c385`.
- Files consulted: `internal/netease/eapi.go`, `auth.go`, `netease.go`, `catalog.go`, `podcast.go`, `subscriptions.go`.
- Upstream license: GNU Affero General Public License version 3.

Modifications made on 2026-11-06: ported Go requests to MyGo Music's JavaScript
plugin API; replaced the HTTP cookie jar and keychain integration with explicit
cookie handling and the host's private storage; added host data conversion,
quality mapping, bounded playlist loading, session invalidation, domain
validation, and tests. No Go code or upstream binaries are included in the plugin.

Host API reference: https://github.com/egoist/mygo-music at
`9c7f629ef202d66ee064ee9128c34b169b5e7215` (MyGo Music 0.1.6), especially its
README, `examples/demo-plugin`, `internal/music/music.go`, and `internal/plugin`.
The host itself is licensed under AGPL-3.0 and is distributed separately.

NetEase Cloud Music names and content belong to their respective owners. This
project is not an official NetEase or MyGo Music release. The license covers
this plugin's source, not music content or service access rights.

Recommendation endpoint shapes and FM modes were also checked against
AkinoKaede/mygo-music-netease-cloud-music, commit
`c988df7f4d787c1a133ba66e1f4f9dd71a2650cf` (`index.js`, AGPL-3.0),
and the public playlist metadata returned by NetEase for private radar.

Modifications made on 2026-11-07: added read-only comment pages, subscribed
podcasts and episode browsing, and kept program identity separate from its
audio ID for playback and comments; retained server cookie updates on
transient playback refusals for the existing bounded retry.

Playlist track editing is adapted from jieye666's contribution in
https://github.com/sogud/mygo-music-netease/pull/6, commit
`29c6cffd6990d527a3d9e46757824dc0f6903881` (AGPL-3.0-only), with
current-session checks, podcast ID rejection, and conservative duplicate retry.

The unexposed heart-mode candidate is adapted from `HeartMode` in
`internal/netease/radio.go` at the same preserved upstream commit. Its request
uses NetEase's intelligence endpoint; live continuation and account validation
remain pending, so the candidate is not listed in the plugin's navigation.

## Spectre 网易云增强插件 0.2.0

本项目以 sogud/mygo-music-netease commit 16e4f47b26f157eeb7c0796403a74c1c9f3b8ab9 的 0.1.6 安装包源码为基础，保留其署名与 AGPL-3.0-only。新增心动电台入口、精确音质档位、实际音质诊断、一起听快照同步、构建脚本与行为测试。

一起听的请求契约参考 NeteaseCloudMusicApiEnhanced/api-enhanced commit 4a7d557326d16d2f1e5172ee69c9471eb3a50173；双向快照字段、时间戳和回声处理经 MIT 项目 ChenZ2000/YTPlayer commit 245ac940ff32d2116a3006dfa50b4ab13c24f521 及 HyPlayer/HyPlayer.NeteaseProvider commit c11cd1278ed0b3a232242eded7e6d14d1c9f8683 交叉核验。本项目自行实现 JavaScript 状态机，没有分发这些项目的 C# 源文件或未授权 NIM SDK。

宿主补丁基于 egoist/mygo-music commit 1af0d8efd77fdf630c27cfc635f12e9cb089ce10，沿用该项目 AGPL-3.0。完整补丁和可重现构建脚本随仓库提供，参见 host/README.md 与 docs/protocol.md。

## Optional native AV3A decoder

The enhanced Windows host installs the unmodified AV3A-enabled FFmpeg 6.1 build published at https://github.com/raddyfiy/av3a_ffmpeg_decoder/releases/tag/v1.0. The archive is pinned by SHA-256 `55b77de82ed8220945a331d325ab8394048c37a23189bd440bf5ca0af2833a0c`; individual installed binaries and their source are recorded in `host/av3a-decoder.json`. Decoder binaries are downloaded separately rather than embedded in the JavaScript plugin or its AGPL source.

This FFmpeg executable reports GPL version 2 or later via `ffmpeg -L`. Its GPL text is preserved in `host/av3a-FFmpeg-COPYING.GPLv2` and copied beside the native component. FFmpeg and the ArcVideo AV3A/audio-rendering components retain their respective upstream copyrights and licensing terms; this repository does not relicense those components. FFmpeg project and licensing reference: https://ffmpeg.org/legal.html. The package is used as a separate local decoder process; the player retains the original AV3A stream and renders stereo PCM for its existing output engine.
