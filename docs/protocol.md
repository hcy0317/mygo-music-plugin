# 协议依据与验证边界

固定源码版本：

- API Enhanced: https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/tree/4a7d557326d16d2f1e5172ee69c9471eb3a50173
- 参考插件: https://github.com/sogud/mygo-music-netease/tree/16e4f47b26f157eeb7c0796403a74c1c9f3b8ab9
- MyGo 宿主: https://github.com/egoist/mygo-music/tree/1af0d8efd77fdf630c27cfc635f12e9cb089ce10
- YTPlayer 双向实现（MIT）: https://github.com/ChenZ2000/YTPlayer/tree/245ac940ff32d2116a3006dfa50b4ab13c24f521/Core/ListenTogether
- HyPlayer 响应模型（MIT）: https://github.com/HyPlayer/HyPlayer.NeteaseProvider/blob/c11cd1278ed0b3a232242eded7e6d14d1c9f8683/HyPlayer.NeteaseApi/ApiContracts/ListenTogether/Dual/ListenTogetherSyncListGetApi.cs

## 心动模式

签名路径 /api/playmode/intelligence/list；参数 songId、playlistId、startMusicId、type=fromPlayOne、count。歌曲来自 data[].songInfo。从当前账号拥有的 specialType=5 喜欢歌单取种子，保持原始种子，以服务返回歌曲推进游标并跨批次去重。count=1 不代表服务端保证只返回一首。

## 歌单管理（0.5.4）

宿主通过三个原生 RPC 管理歌单。名称按 Unicode 码点计数，去除首尾空白后须有 1–40 个字；ID 必须是正的安全整数。

| RPC | EAPI 路径与参数 | 成功结果 |
| --- | --- | --- |
| `createPlaylist({ name })` | `/api/playlist/create`，`{ name, privacy: '0', type: 'NORMAL' }` | 将 `playlist` 转为宿主歌单，补齐 `mine: true`、`fixed: false`、`tracks: []` |
| `renamePlaylist({ id, name })` | `/api/playlist/update/name`，`{ id, name }` | 无返回值 |
| `deletePlaylist({ id })` | `/api/playlist/remove`，`ids` 为单个数字 ID 组成的数组字符串，如 `[91]` | 无返回值，清理喜欢状态与分页缓存 |

当前账号的 `specialType=5` 歌单同时返回 `fixed: true` 和心动模式 `stationShortcut`。改名和删除先拦截本会话已识别的喜欢歌单 ID，其他目标通过 `/api/v6/playlist/detail`（`n=1`）核对 ID、类型和归属。类型为 5、非本人创建或无法核实的歌单均不提交写请求，不按歌单名称判断。

所有操作均要求登录，并在异步请求间核对会话。接口业务码 `301`、`302`、`401` 映射为 `signIn`；`405`、`460`、`-460` 接受服务端更新的 `NMTID` 并提示稍后重试，不自动重放写请求。单元测试模拟宿主与 HTTP 响应，不对真实账号执行写操作。

## 歌词（0.5.3）

`lyrics({ id })` 优先请求 `/api/song/lyric/v1`，从同一响应提取原文、译文和罗马音。缺少可用的原文和逐字行时才回退一次 `/api/song/lyric`。返回 `{ lrc, translation, translationLanguage, romaji, lines }`；缺少文本用空串，缺少 YRC 时 `lines` 为空数组，不推算词时码。

每行 `{ start, end, text, translation, romaji, words }`，词为 `{ start, end, text }`，时间均为绝对毫秒。解析时跳过标签、注释、JSON 制作信息和损坏的单行，原文、译文和罗马音各自从时码减去本轨的 `[offset:±ms]`（正值提前，负值延后），再将负时间夹至零。空白并入前词，零时长词尽量保留至少 1 ms；小幅倒序和重叠不让词时码后退，超出行尾不超过 50 ms 的部分截至行尾。

有逐字行时优先 `ytlrc` / `ytlyric`、`yromalrc`，否则优先 `tlyric`、`romalrc`。顶层 `translation` 和 `romaji` 保留所选原始文本；逐行字段去除时码后按最近起点合并（差值小于 1500 ms）。顶层 `translationLanguage` 保留显式语种；未指定时，仅当正文含汉字且不含日文假名（包括半角片假名）、韩文字母或韩文音节时标 `zh`。

## 音质

签名路径 /api/song/enhance/player/url/v1；level 支持 standard/higher/exhigh/lossless/hires/jyeffect/dolby/vivid/jymaster/sky。sky 使用 immerseType=ste；vivid 使用 mp3 和 Android 9.5.61 客户端身份。

`stream({ id, quality?, pinQuality?, allowDowngrade?, supportsAv3a? })` 返回 `{ url, type, codec, quality, requestedLevel, actualLevel, samplingRate, bitRate, channels, downgraded, size, gain, peak, headers }`。`requestedLevel` 保留初始请求，`quality` 是实际缓存标识（例如 `ne163-lossless` 或 `ne163-sky-ste`）。未知的数值字段以 0 表示，不从码率推断采样率或声道。

独立下载时，宿主传布尔值 `pinQuality: true` 固定本次初始请求，不修改播放设置，也不改变下方的降级策略。档位按以下规则解析：

- 通用档 `standard`、`high`、`lossless` 固定时分别请求 `standard`、`exhigh`、`lossless`。普通播放未固定时优先用插件的 `qualityLevel`，仅当设置为 `native` 时按上述映射请求。
- 网易云专属裸键 `higher`、`exhigh`、`hires`、`jyeffect`、`dolby`、`vivid`、`jymaster`、`sky` 及有效的 `ne163-*` 缓存标识始终固定对应档位，无需传 `pinQuality`。
- `quality: "native"` 或省略 `quality` 时始终跟随播放设置；若设置也为 `native`，则按默认 `high` 请求 `exhigh`。

`qualityFallback` 有四种选择：

| 值 | 行为 |
| --- | --- |
| `cascade`（默认） | 直接接受服务返回的可用低档流；当前档没有可用流时最多继续请求两档。 |
| `confirm` | 只在返回已校验的可播放降级流时请求宿主确认，不主动换档。 |
| `allow` | 兼容旧设置，允许实际降级，不主动换档。 |
| `reject` | 拒绝降级，不主动换档。 |

标准阶梯为 `jymaster → hires → lossless → exhigh → higher → standard`。`jyeffect`、`dolby`、`vivid`、`sky` 缺流时从 `lossless` 开始，特效档不互相排序。仅 `vivid` 且 `supportsAv3a !== false` 时使用专用 AV3A 解码链；不支持的 AV3A 在允许顺延时从无损或更低的下一档继续。`460` / `-460` 仍在同一档退避重试，换档和重试共享最多四次读取。遇到 `freeTrialInfo`、明确版权或账号权限拒绝立即停止；确认不能授予播放权。

确认错误是 `api.fail("downgrade_confirm", JSON.stringify({ requestedLevel, actualLevel, actualProfile, codec, bitRate, samplingRate, message }))`。宿主按错误码解析外层错误的 `message`，展示 JSON 内的可读 `message`；其中不含播放 URL 或鉴权信息。用户同意后原请求附布尔 `allowDowngrade: true` 可仅本次使用 `cascade`，不写回设置。

本插件沿用已有 EAPI 传输。API Enhanced 当前 song_url_v1 的默认传输已改为 XEAPI，不能把两者称为同一实现。未使用 unblock 替换音源。

## 一起听

| 功能 | 网易云签名路径 | 关键参数 |
| --- | --- | --- |
| 创建 | /api/listen/together/room/create | refer=songplay_more |
| 加入 | /api/listen/together/play/invitation/accept | refer=inbox_invite,roomId,inviterId |
| 检查 | /api/listen/together/room/check | roomId |
| 状态 | /api/listen/together/status/get | 空对象 |
| 结束 | /api/listen/together/end/v2 | roomId |
| 心跳 | /api/listen/together/heartbeat | roomId,songId,playStatus,progress |
| 播放命令 | /api/listen/together/play/command/report | roomId,JSON字符串commandInfo |
| 队列命令 | /api/listen/together/sync/list/command/report | roomId,JSON字符串playlistParam |
| 接收快照 | /api/listen/together/sync/playlist/get | roomId |
| 收件会话 | /api/msg/private/users | offset=0,limit=30,total=true |
| 近期收件历史 | /api/msg/private/history | userId,limit=20,time=0,total=true |

播放命令带 commandType、毫秒 progress、PLAY/PAUSE playStatus、formerSongId、targetSongId、clientSeq。定位命令沿用已核对客户端的小写 seek。队列命令带 REPLACE、version=[{userId,version}]、anchorSongId、anchorPosition 和字符串数组 displayList/randomList。inviterId 只是邀请者，实际执行者由当前登录会话确定。

Together 传输采用同一份客户端 header 生成 HTTP Cookie 与 EAPI 签名正文，保留已有 PC appver=3.1.17.204416、versioncode=140，不用猜测更高版本。依据：[Enhanced 同 header 写 Cookie](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/blob/4a7d557326d16d2f1e5172ee69c9471eb3a50173/util/request.js#L413) 与 [签名正文](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/blob/4a7d557326d16d2f1e5172ee69c9471eb3a50173/util/request.js#L422)、[YTPlayer Together 完整 Cookie 的专用传输](https://github.com/ChenZ2000/YTPlayer/blob/245ac940ff32d2116a3006dfa50b4ab13c24f521/Core/NeteaseApiClient/NeteaseApiClient.ListenTogether.cs#L19)。这些实现证明本地原先缺少 HTTP 客户端身份字段，不是网易云 Android 对端最低版本的规范；新邀请能否消除对端版本提示仍需真实双方验收。

原生邀请发送前检查房间是否可加入；已失效房间不发送旧卡，也不自动创建或重发。加入失败保留 room/check 的 copywriting。2026-11-10 对已保存旧房间的只读检查明确返回 EXPIRED；身份补齐前后对该过期房间均不可加入，不能将其作为版本修复成功的证据。

接收采用 interface3.music.163.com 的 EAPI 路径。快照播放状态来自 data.playCommand；字段包括 userId/clientSeq/serverSeq/targetSongId/playStatus/progress。队列来自 data.playlist.displayList.result，并独立比较其 version。serverSeq 按已核对客户端的 epoch 毫秒时间处理，不要求连续加一；自身回声用用户ID和成功发送的clientSeq过滤。

本机进度基准使用播放快照自己的 capturedAt；旧桥缺少该字段时，立即在 snapshot 返回时记录本机采样时刻。后续网络往返完成时间不替换旧 position 的采样时刻，避免慢 I/O 被误判成 seek。收到自身播放回声及新的好友队列时，只更新队列和当前曲目，不把等候歌曲元数据前的旧 position/playing 重放到本机。

空队列协议尚未核实，因此不构造空 targetSongId 的 GOTO 或未证实的空 REPLACE。本机清空，或远端明确 changed=true 且新版本列表为空时，本机暂停自动同步并保留房间，供用户显式退出或添加歌曲后同步本机队列。changed=false 的空容器仍视为无变更，初次加入时本地为空仍可初始化接收。

客户端约每两秒轮询；心跳 timeSpan 优先，合理范围钳制是客户端策略，不是官方固定频率。heartbeat.data.time 若存在则按往返中点估计时钟差。PLAY进度按命令年龄推进；音频缓冲完成后再次校正。原始心跳和 status/get 的公开捕获不含对方播放指令，不能把心跳成功当作下行同步完成。

参考：API Enhanced module/listentogether_*.js、public/listen_together_host.html；YTPlayer ListenTogetherApi/ListenTogetherSession/ListenTogetherPlaybackApplier 与 DualAccountProbe；API文档明确链接的 https://github.com/Binaryify/NeteaseCloudMusicApi/issues/1676 。

收到邀请适配依据固定 [Enhanced 会话模块](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/blob/4a7d557326d16d2f1e5172ee69c9471eb3a50173/module/msg_private.js#L5) 与 [历史模块](https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced/blob/4a7d557326d16d2f1e5172ee69c9471eb3a50173/module/msg_private_history.js#L5)。它们默认 WEAPI；本机只读探针已验证同逻辑路径的 interface3 EAPI 可返回列表与历史。2026-11-10 实际私信卡中观察到 generalMsg.nativeUrl 为 orpheus://open 的 url1，内部路由为 orpheus://nm/play/listenTogether，携带 roomId/inviterId；webUrl 与 url2 是 app-upgrade 回退页。适配器仅解析该已观察的精确原生路由或官方分享路由，不因 type=23 就认定邀请。实际探针共找到 6 条邀请候选；抽查前两条房间均 EXPIRED，未执行加入或发送。历史查询是否触发服务端已读标记没有独立规范证明，因此只在用户显式查收时读取，不在页面浏览时自动读取。

双人/多人边界：固定 [HyPlayer Dual 创建模型](https://github.com/HyPlayer/HyPlayer.NeteaseProvider/blob/c11cd1278ed0b3a232242eded7e6d14d1c9f8683/HyPlayer.NeteaseApi/ApiContracts/ListenTogether/Dual/ListenTogetherRoomCreate.cs#L43) 将 data.type 和 roomInfo.roomType 分开，尚无 roomType/ltType/roomRTCType 的确切枚举与多人映射；已读目录仅有 Dual 实现。不能由 data.type、房间人数或原生路由本身推定多人协议。

公开生产实现和响应模型为接收链提供源码依据；作者双账号测试声明不等于本项目本次实测。当前自动化测试使用合成契约数据，实际双账号、所有会员音质与硬件输出仍需使用者联测。未重写未核实的裸 WebSocket 协议，也未分发 NIM SDK。
