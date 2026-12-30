param([string]$InstallDirectory)
$ErrorActionPreference='Stop'
$PluginRoot=Split-Path -Parent $PSScriptRoot
$HostBundle=Join-Path $PluginRoot 'artifacts/host/windows-amd64'
if (Get-Process -Name 'MyGo Music' -ErrorAction SilentlyContinue) { throw '请先在托盘菜单中退出 MyGo Music，再运行此安装脚本。脚本不会强制结束播放器。' }
if (-not $InstallDirectory) { $InstallDirectory=(Get-ItemProperty -LiteralPath 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/dev.egoist.music' -ErrorAction SilentlyContinue).InstallLocation }
if (-not $InstallDirectory) { $InstallDirectory=Join-Path $env:LOCALAPPDATA 'Programs/MyGo Music' }
$InstallDirectory=[IO.Path]::GetFullPath($InstallDirectory)
$PluginDirectory=Join-Path $env:APPDATA 'MyGo Music/plugins/netease'
$BackupDirectory=Join-Path $PluginRoot ('artifacts/install-backup/'+[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff'))
$NewExe=Join-Path $HostBundle 'MyGo Music.exe'
if (-not (Test-Path -LiteralPath $NewExe)) { throw '请先运行 scripts/build-host.ps1，或将增强宿主包解压到 artifacts/host/windows-amd64。' }
$DecoderBundle=Join-Path $HostBundle 'codecs/av3a'
$DecoderManifest=Get-Content -LiteralPath (Join-Path $PluginRoot 'host/av3a-decoder.json') -Raw | ConvertFrom-Json
foreach ($File in $DecoderManifest.files) { $FilePath=Join-Path $DecoderBundle $File.name; if (-not (Test-Path -LiteralPath $FilePath) -or (Get-FileHash -LiteralPath $FilePath).Hash.ToLowerInvariant() -ne $File.sha256) { throw ('请先完整构建 AV3A 解码组件：'+$File.name) } }
New-Item -ItemType Directory -Path $BackupDirectory -Force | Out-Null
$OldExe=Join-Path $InstallDirectory 'MyGo Music.exe'
if (Test-Path -LiteralPath $OldExe) { Copy-Item -LiteralPath $OldExe -Destination (Join-Path $BackupDirectory 'MyGo Music.exe') }
$OldManagedFiles=Join-Path $InstallDirectory '.mygo-files'
if (Test-Path -LiteralPath $OldManagedFiles) { Copy-Item -LiteralPath $OldManagedFiles -Destination (Join-Path $BackupDirectory '.mygo-files') }
$OldDecoder=Join-Path $InstallDirectory 'codecs/av3a'
if (Test-Path -LiteralPath $OldDecoder) { $CodecBackup=Join-Path $BackupDirectory 'codecs'; New-Item -ItemType Directory -Path $CodecBackup -Force | Out-Null; Copy-Item -LiteralPath $OldDecoder -Destination $CodecBackup -Recurse }
$SourceNames=@('index.js','plugin.json','LICENSE','README.md','THIRD_PARTY_NOTICES.md')
$SourceBackup=Join-Path $BackupDirectory 'netease-source'
New-Item -ItemType Directory -Path $SourceBackup -Force | Out-Null
foreach ($Name in ($SourceNames+@('.origin.json'))) { $Old=Join-Path $PluginDirectory $Name; if (Test-Path -LiteralPath $Old) { Copy-Item -LiteralPath $Old -Destination (Join-Path $SourceBackup $Name) } }
New-Item -ItemType Directory -Path $InstallDirectory,$PluginDirectory -Force | Out-Null
Copy-Item -LiteralPath $NewExe -Destination $OldExe -Force
Copy-Item -LiteralPath (Join-Path $HostBundle 'icon.png') -Destination (Join-Path $InstallDirectory 'icon.png') -Force
Copy-Item -LiteralPath (Join-Path $HostBundle '.mygo-files') -Destination $OldManagedFiles -Force
$CodecDirectory=Join-Path $InstallDirectory 'codecs'
New-Item -ItemType Directory -Path $CodecDirectory -Force | Out-Null
Copy-Item -LiteralPath $DecoderBundle -Destination $CodecDirectory -Recurse -Force
foreach ($File in $DecoderManifest.files) { if ((Get-FileHash -LiteralPath (Join-Path $OldDecoder $File.name)).Hash.ToLowerInvariant() -ne $File.sha256) { throw ('Decoder copy verification failed: '+$File.name) } }
foreach ($Name in $SourceNames) { Copy-Item -LiteralPath (Join-Path $PluginRoot $Name) -Destination (Join-Path $PluginDirectory $Name) -Force }
$Origin=Join-Path $PluginDirectory '.origin.json'
if (Test-Path -LiteralPath $Origin) { $ResolvedOrigin=(Resolve-Path -LiteralPath $Origin).Path; if ($ResolvedOrigin -ne [IO.Path]::GetFullPath($Origin)) { throw 'Unexpected plugin origin target.' }; Remove-Item -LiteralPath $ResolvedOrigin }
if ((Get-FileHash -LiteralPath $OldExe).Hash -ne (Get-FileHash -LiteralPath $NewExe).Hash) { throw 'Enhanced player copy verification failed.' }
if ((Get-FileHash -LiteralPath (Join-Path $PluginDirectory 'index.js')).Hash -ne (Get-FileHash -LiteralPath (Join-Path $PluginRoot 'index.js')).Hash) { throw 'Plugin copy verification failed.' }
[pscustomobject]@{Version='0.5.4';Player=$OldExe;Plugin=$PluginDirectory;Backup=$BackupDirectory} | Format-List
