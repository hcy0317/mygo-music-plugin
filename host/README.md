# MyGo Music 宿主补丁

此目录提供网易云增强插件及音乐库管理/音质升级/高级音乐管理器（M1–M5）的完整 Go 宿主补丁。补丁固定在 MyGo Music `0.1.27` 上游 commit `e8b9ef8faf0a8e5deebc556013de92ddeb2b103b`，包含宿主源文件、测试与小型测试音频夹具、`go.mod`/`go.sum` 及构建配置；不包含插件 JavaScript 或用户配置。

[mygo-music.patch](./mygo-music.patch) 包含 471 个文件（其中 437 个 Go 文件、398 个新增文件），SHA-256 为 `bfe24ba85b876fbcbf44d6d5e5ba6a89816b95b7aaefe4b65d856280dc74a46d`。本次优化的原版对照、测试覆盖和已知限制见[性能与解耦报告](../docs/performance-20261228.md)。

## 应用与构建

在宿主仓库创建固定基线的独立工作树，再检查和应用 [mygo-music.patch](./mygo-music.patch)。下面的 PowerShell 命令是手动构建方法。本项目已通过 scripts/build-host.ps1 在隔离工作树构建 Windows 增强版，并通过 scripts/test-host.ps1 验证发行插件在真实 MyGo/moejs 中的加载与动作；当前已运行播放器未作强制替换。

```powershell
$hostRepo = ".\mygo-music"
$patchedHost = ".\mygo-music-ne163-host"
$hostPatch = ".\mygo-music-plugin\host\mygo-music.patch"
git -C $hostRepo worktree add --detach $patchedHost e8b9ef8faf0a8e5deebc556013de92ddeb2b103b
git -C $patchedHost apply --check $hostPatch
git -C $patchedHost apply $hostPatch
Push-Location $patchedHost
go test ./internal/...
go tool mygo build
Pop-Location
```

使用宿主要求的 Go 1.27.3 工具链。打包命令沿用宿主文档的 `go tool mygo build`，产物由 MyGo 写入 `build/`；构建后何时替换已安装版本由用户决定。若官方 Go 代理在当前网络报 EOF，可仅对当前命令进程设置 `$env:GOPROXY="https://goproxy.cn,direct"` 后重试，不需要 `go env -w`。本补丁是本地能力扩展，未更改上游版本号；插件应检测 `host.player?.version === 1`，不能单靠宿主版本字符串判断支持。

## 播放桥 v1

只有 manifest 显式声明 `permissions.playbackControl: true` 才暴露 `host.player`。安装确认界面会说明此权限可读取和控制该插件来源的播放、队列、暂停与进度。

```ts
type PlayerBridge = {
  version: 1
  snapshot(): Promise<State>
  snapshotSince?(revision: number): Promise<Omit<State, "queue"> & { queue: Track[] | null }>
  apply(command: Command): Promise<State>
}

type State = {
  source: string
  trackId: string
  queue: Track[]
  position: number
  duration: number
  playing: boolean
  capturedAt: number
  ready: boolean
  loading: boolean
  error: string
  revision: number
  commandId?: string
  origin?: string
}

type Command = {
  queue?: Track[]
  trackId?: string
  position?: number
  playing?: boolean
  expectedRevision?: number
  commandId?: string
  origin?: string
}
```

所有时间单位都是毫秒，`capturedAt` 为 Unix 时间。`snapshot()` 和 `apply()` 返回的 `queue` 是完整 `music.Track` 数组，包含曲名、艺人、专辑、时长等原有元数据。插件必须先取得歌曲详情，再调用 `apply`。宿主不会为命令中的 ID 同步反调插件获取元数据。

可选的 `snapshotSince(revision)` 接受上次已验证快照的正安全整数版本。宿主每次核对来源、播放顺序和元数据。只有版本匹配时才可返回 `queue: null`，进度、采样时间和加载状态仍取自本次读取。数组始终是完整队列，`[]` 表示队列已空。一起听只在同一轮房间同步中复用相同来源、曲目和版本的已验证队列。旧桥缺少这个方法时继续调用 `snapshot()`，仅支持完整快照的控制器也可直接返回数组。

播放器主线程读取和修改状态；原生 JS 回调只解析参数、创建 Promise 并从 goroutine 派发主线程任务，不在 moejs 锁内等待 UI。加载音频仍在后台进行。`apply` 回执代表命令已受理，可能仍为 `loading: true`；`playing` 是期望播放状态。一起听应继续查询，直到 `ready && !loading && !error` 后再认定音频已就绪。指定目标加载失败会停留在该目标并返回真实错误，不会静默跳到其他歌曲。

宿主将调用插件 ID 作为来源身份，拒绝读取或改变其他来源的当前曲目，也拒绝包含其他来源曲目的队列。传入完整曲目时可省略 `source`，宿主补为调用插件的 ID；显式不同来源会被拒绝。`trackId` 必须属于本次提供或现有队列，seek 必须为非负整数且不超过目标时长。验证在修改前完成。`queue: []` 清空该来源的播放；仅替换队列而保留当前曲目时保持其已加载音频和暂停状态。显式提供队列会建立所给顺序并退出随机/电台队列。

`playing` 通过幂等的 `SetPlaying` 设置，重复暂停不会切换成播放。`revision` 随状态变更和 seek 单调增加，不因正常播放时间流逝单独递增；提供 `expectedRevision` 可以拒绝基于旧快照的命令。宿主记住最近 128 个已受理的 `(source, origin, commandId)`，重复 ID 返回当前快照而不重放命令。`commandId`/`origin` 随远端命令回执返回，本地 seek、播放状态变更或换曲会清除它们。去重记录是进程内有界记录，跨重启或记录淘汰后的防旧命令应同时使用 revision。

## 音质缓存

可选 `music.CacheQualitySource` 接口为 `CacheQuality(nativeQuality string) (string, error)`；JS 插件可导出 `cacheQuality({quality})`，返回固定 source profile key。未导出的旧插件沿用原生音质。

当前播放、会话恢复、下一曲预取和“保存副本”都会在缓存查找前于后台解析 profile。`stream({id, quality})` 收到已解析 key，应按该 key 的固定 profile 请求服务，并以返回音频的实际 profile key 填写 `Stream.quality`。例如 `ne163-jymaster` 与 `ne163-sky-ste` 分开存取，旧 `lossless` 文件不能满足 master 请求，sky 也不能满足 master 请求。消费预取前会重新解析；选择变化时丢弃旧 profile 的预取。

key 限制为最多 64 个小写 ASCII 字母、数字及非连续的连字符，并以字母开头、字母或数字结尾。文件类型仍使用宿主原有白名单。自定义 key 仅精确匹配，且缓存元数据必须声明相同实际 key；降级得到的音频不会被写成请求的更高 profile。原生 `standard` / `high` / `lossless` 保持原来的质量层级查找和未知返回标签的缓存回退。

## 显式 Browse 动作

`Section.actions` 可包含 `{id, label, values?, fields?}`，其中 `fields` 为 `{key, label, placeholder?}[]`。可选 `music.Actioner.Action(id, values)` 对应插件导出 `action({id, values})`，返回更新后的 Browse 页面。

只有点击按钮或提交输入才异步执行动作；`home()` / `browse()` 保持只读，渲染、前后导航及刷新不会重放 mutation。表单传递 Values 副本，等待期间防重复提交，错误保留输入以便重试，迟到结果不会覆盖导航后的页面。一起听使用 `together.create` / `together.join` / `together.leave` / `together.refresh`；音质选择使用 `quality.select` 和 `values.level`。

## 播放失败与下载停滞

全屏歌词、舞台等播放视图会显示当前音频加载错误，并提供调用原有 `SetPlaying(true)` 的原位重试，保留当前曲目、队列和位置。错误只在实际失败时显示，开始重试后清除旧提示。

CDN 下载在等待响应头或正文连续 15 秒无进度时返回可恢复的超时；响应头和每批新数据都会续期，因此持续有数据的完整母带不受总下载时长限制。下载结束、用户取消与超时的终态保留先发生的原因，超时错误不携带签名音频地址，显式取消不会触发恢复重试。

仅插件 `Stream` 调用使用 65 秒预算，覆盖网易云当前最多 4 次 12 秒请求及 2/4/6 秒退避；普通插件调用仍为 30 秒，登录仍为 5 分钟。该预算覆盖音源解析，CDN 下载使用独立的空闲超时。

2026-11-09 本次修复已在固定基线的新工作树应用补丁并构建，最终 `go test ./internal/... -count=1` 的 8 个包、真实发行插件加载检查和 `go tool mygo vet .` 全部通过；插件 Node 行为回归为 61 项。超时测试使用可控时钟覆盖 15 秒无进度、持续 70 秒有数据、显式取消、32/60 秒媒体成功及 65/30/300 秒调用边界。安装后已在真实窗口验证 AV3A 失败原因与重试，并恢复原超清母带设置，Bumpy 连续播放、185738208 字节母带完整缓存。一起听暂停及旧回声边界通过合成双端回归，未向真实好友发送测试命令。

## 音量持久化与 AV3A

音量的所有交互入口立即写回设置，包括静音与 0 值，不再依赖正常退出才能保存；滚轮每格调整 5%。真实窗口已验证改为 45% 后立即落盘，退出并重新启动仍显示 45%，验收结束恢复原 50% 和超清母带。

Windows 构建使用固定版本的 `libarcdav3a` 原生组件，见 `av3a-decoder.json` 的发布来源和逐项 SHA-256。`scripts/build-host.ps1` 先校验并安装到隔离宿主的 `resources/windows-amd64/codecs/av3a`，使普通构建及安装器同时包含组件；本机安装脚本复制并再次校验文件。可通过 `scripts/install-av3a-decoder.ps1` 单独安装，系统 FFmpeg 保持不变。

AV3A 在音源元数据层先于普通 MP4 路由到专用解码分支，原编码缓存、实际音质 profile 和原采样率保留。解码器通过本机浮点 WAV 通道提供双声道 PCM，stdout 日志不进入音频。定位重开同一原编码输入；切歌与关闭会取消输入、唤醒读取者并回收子进程。

## 待播清单与下一首播放

待播清单支持显示行拖排、上移/下移、移除和 Alt+↑/↓、Delete，成功后即时保存；空队列清除旧会话避免恢复，右滚动条保留独立区域。核心编辑以具体 occurrence 处理遗留重复项，保留当前音频、位置与随机播放顺序。

“下一首播放”按 Source + ID 复用已有项，同批重复只取首次，被请求身份的多份旧项收敛为一份；当前项不复制或重开，未被请求的旧重复、不同来源/不同 ID 保持独立。原生菜单成功后复用同一显式保存入口。播放器完整回归和真实菜单重复点击、实际加载音频/位置、Session 序列化恢复验证通过。

2026-11-10：基本调序/移除已由使用者真机确认正常；追加的去重版本已安装并校验文件匹配，原 40 首顺序、当前歌曲与保存位置保留。整个最终补丁在隔离源码中通过全部 8 个宿主包与静态检查，菜单回归重复 5 次。一起听 Android 对端暂时无人协助，兼容结果保留为待联测，未将请求构造修复当作已证明解决服务端版本门槛。

## 歌单与收藏刷新

重新选择当前 Liked 或 Playlist 路由是一次显式刷新，不增加导航历史，不重置筛选、滚动或播放状态。Like/Unlike 成功后使同源歌单缓存过期，只重拉当前相关页面；请求身份标记防止旧初始加载、分页或后台刷新覆盖新内容、清除新请求状态。刷新失败保留原内容，失败的收藏操作仍回滚心形。

插件喜欢列表使用当前账号真实 specialType=5 歌单的顺序，首屏刷新绕过收藏状态的 60 秒缓存，后续页保持同一次顺序快照且不截断完整收藏列表。收藏状态读取和心动模式仍复用账号与本人歌单校验。

2026-11-10 已安装最终版本并在真实账号窗口验收：Liked 首屏显示嘆きの音、预言 Prophecy、氷鎖、大地之盐等，与云端实际歌单顺序一致；Liked 和实际 Playlist 两入口重选均保持数据并触发重新读取。安装文件与通过 66 项 Node 测试、8 个宿主包及静态检查的构建一致，15 个 UI 场景各重复 5 次通过；账号收藏内容、音量设置和超清母带偏好保留。

## 验证记录

验证环境：Windows amd64，Go 1.27.3，`CGO_ENABLED=0`。真实执行记录：

| 命令 | 结果 |
| --- | --- |
| `go test ./internal/... -count=1` | 最终全部 8 个包通过；app 73.513s、player 3.837s、plugin 5.717s，其余 i18n / local / lyrics / music / speech 均通过 |
| `CGO_ENABLED=0 go test ./internal/app -run '^TestBrowseAction' -count=5` | 最终 12 组 Browse 动作测试连续 5 次通过，4.053s，包含邀请字段选中复制与刷新输入隔离 |
| `CGO_ENABLED=0 go tool mygo vet .` | exit 0 |
| `git diff --check` | 通过 |
| `git apply --check --reverse <patch>` | 在当前宿主变更树反向检查通过，覆盖新增文件 |

TDD 的真实 red 包括：master 误复用旧 lossless、保存副本导出旧 lossless、stock 来源未知 quality 标签破坏原有缓存回退、缺失 Action / CacheQuality / host.player 接口、跨来源与非法 seek 未被拒绝、未实现队列替换、旧 commandId 重放。各项均在相应 red 后补最小实现并取得 green。

完整回归中发现宿主旧测试夹具手拼 `file://C:/...` 在 Windows 下丢失盘符；补丁只将该测试夹具改为已有 `music.FileURL(path)`，不更改正式文件 URL 解析。未执行安装、播放器启动/关闭、全局配置、Git 提交或上游推送，也未执行整机打包。

## 0.3 原生界面与设置

Setting 新增可选 options（value/label）、default 与 legacyStorage。Setting(key) 统一解析宿主设置、旧插件存储与默认值；options 使用原生 Select，仍按 value 保存。setSetting 钩子清理旧存储后，设置显示、host.setting 与 cacheQuality 一致。无 options 的原有文本设置不变。

Browse 新增可选 Panel（title/text/icon/facts/notice/problem/actions），用于同主题的紧凑卡片。BrowseAction 的 style、prompt、busy、copy 分别决定操作层级、按需输入、忙态和本地复制；复制不调用插件业务 action。已有 Section.Actions 防重、迟到结果隔离与只读页面契约保留。

新 UI 已由 DeepSeek-V4.1-Flash 实现，经过43项插件测试、宿主8包测试、原生UI重复5次与vet验证。空态、加入、房间内、窄窗、浅色和设置截图使用合成数据；实际双账号仍未联测。

## 0.3.1 播放页徽标

qualityBadge 按当前 Player.Stream 的实际 Quality 选择对应 label 与SVG glyph，覆盖10个网易云profile；已知档位优先于容器。无profile的FLAC/WAV保留无损兼容，未知网易云profile不猜测。徽标不读取用户设置，因此音质切换在下一次音源加载前不会误标旧音源。代码未改播放器、缓存或音源协议。

Go internal 8包、音质徽标与布局测试连续5次、vet及i18n规则通过；全部实际尺寸徽标与母带/Hi-Res/沉浸播放页由合成数据渲染供视觉核验。

## 0.4.0 原生入口与播放恢复

Playlist 可选 stationShortcut 提供已有Stationer电台快捷，头部和侧栏均复用playStation；插件只为当前账号自身specialType5喜欢歌单赋HEART。Navigation.place=player将一起听显示为歌词与待播清单旁图标，仅导航，不发送房间写操作。

播放器不再因普通加载错误递归跳歌；watched保留真实transport/decoder错误，OnEnd仅把真实EOF作为结束。typed可恢复错误共享3次额外预算，2/4/6秒退避，耗尽保留曲目与位置，manual Play可重开；暂停/切曲/换源/同步取消旧结果。来源Size/Duration不用于猜测截断。插件显式460只读重试同样3次，而宿主不重试不透明JS错误，避免预算叠加。

整合Go internal8包与vet通过；UI与player分别连续5次通过；插件明确tests/*.test.js为46项通过。真实HTTP截断、损坏WAV、503、预算耗尽、自然EOF和取消竞态都有行为覆盖。

## 0.4.1 一起听弹窗

Navigation.place=player使用独立的右下非模态浮层，普通底栏与NowPlaying现有控制组共用。浮层复用Panel的按钮/字段/忙态/错误；打开只读Browse，操作需明确点击Action。浮层不改route、active library或NowPlaying pane；关闭/Esc/外点不leave，异步响应按token、source与account隔离，账号变化收起并清除旧房间状态。

原生app全量、15项Together行为、music与vet通过，6张合成图包含空/房间/错误/loading/窄窗/全屏；播放器3次重试源码保持不变。

最终0.4.1补全：全屏弹窗跟随实际按钮下方展开；Panel复制使用当前窗口WriteClipboardThen与完成回调；QueueNext按真实order插入，Snapshot也按order输出而Session保留canonical Queue+Order；菜单提供下一首播放，待播行复用账号喜欢缓存，纯音乐单行提示双向居中。最终Go internal8包与vet通过；player count5通过；UI scoped和剪贴板成功/失败回读测试通过。当前列表尚无多选选择UI，单曲右键与更多菜单可直接使用下一首播放。

## 0.4.2 Windows邀请复制

真实0.4.1系统调用失败为OleSetClipboard HRESULT 0x80070008（短文本原生SDK探针可复现），headless Clipboard服务不能代表Windows OLE。邀请纯文本改用有效window.NativeHandle、GlobalAlloc/GlobalLock、CF_UNICODETEXT的SetClipboardData；成功后转移内存所有权给系统，失败释放内存，非法输入在清剪贴板前拒绝，OpenClipboard竞争有200ms有界等待。FFI数据拷贝使用同步RtlMoveMemory和KeepAlive，避免uintptr转Go指针。非Windows和headless走原窗口服务。

原生回归命令：MYGO_NATIVE_CLIPBOARD_TEST=1 go test ./internal/app -run ^TestNativeUnicodeClipboardRoundTrip$ -count=1 -v。测试通过既有onMainThread在真实App.Run上创建不可见owner，覆盖Unicode、邀请串、空串、多行和失败保留；退出后外部Get-Clipboard再读回成功。普通suite不写系统剪贴板。

0.5.0增加BrowseField.options=[{value,label}]，原生Select初始为空，显示placeholder，不默认选第一项；未选或pending时提交不可用。选中只更新稳定UID，只有显式发送按钮才Source.Action。无options时保留TextInput。一起听popup继续复用Panel，不改page/library/pane，复制保留0.4.2的Windows Unicode路径。

整合验证：Node57项通过（含官方分享文案、长/短链接、好友只读、单次明确邀请、错误/未知结果、账号和旧房间隔离）；真实用户提供的163cn.tv示例已用生产resolver解析到官方st.music.163.com/listen-together/share/并包含三个必要query。Go app/music/i18n全量与vet通过，UI合成图核验空选/展开/已选状态，未向真实好友发送测试邀请。

0.5.1补上无输入操作的错误反馈：恢复、查询、读取好友等按钮失败后，在原Panel显示原因，避免操作结束却没有可见变化。新增无字段Action失败可见回归（红→绿），Panel/Popup回归与vet通过。

真机验收：最终宿主已安装并重启，旧房间服务器确认结束后创建当前队列的新房间；实际“复制邀请”写出完整文案、官方H5链接及当前歌曲，系统剪贴板回读和官方landing/info/get验证均通过，roomStatus=AVAILABLE。真实好友读取成功，下拉展开显示12个实际可选项且仍为未选中，未向好友发送测试消息。安装目录宿主、插件和manifest与最终构建逐字节一致。
