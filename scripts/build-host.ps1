param(
  [string]$SourceRepo = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'mygo-music'),
  [string]$BuildDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'artifacts/mygo-host-source'),
  [string]$OutputDirectory = (Join-Path (Split-Path -Parent $PSScriptRoot) 'artifacts/host'),
  [switch]$WithInstaller
)
$ErrorActionPreference = 'Stop'
$PluginRoot = Split-Path -Parent $PSScriptRoot
$PinnedHost = 'e8b9ef8faf0a8e5deebc556013de92ddeb2b103b'
$PatchFile = Join-Path $PluginRoot 'host/mygo-music.patch'
if (Test-Path -LiteralPath $BuildDirectory) { throw 'BuildDirectory already exists; choose a fresh directory instead of overwriting it.' }
New-Item -ItemType Directory -Path (Split-Path -Parent $BuildDirectory) -Force | Out-Null
git -c core.autocrlf=false -C $SourceRepo worktree add --detach $BuildDirectory $PinnedHost
if ($LASTEXITCODE -ne 0) { throw 'Cannot create the pinned host worktree.' }
git -C $BuildDirectory apply --check $PatchFile
if ($LASTEXITCODE -ne 0) { throw 'The host patch does not apply to the pinned source.' }
git -C $BuildDirectory apply $PatchFile
if ($LASTEXITCODE -ne 0) { throw 'Applying the host patch failed.' }
# Stage the verified decoder as a platform resource so installers include it too.
& (Join-Path $PSScriptRoot 'install-av3a-decoder.ps1') -Destination (Join-Path $BuildDirectory 'resources/windows-amd64/codecs/av3a')
# Use an equivalent local JSON build configuration, so building needs Go alone.
$OriginalConfig = (Resolve-Path -LiteralPath (Join-Path $BuildDirectory 'mygo.config.ts')).Path
$ExpectedConfig = [IO.Path]::GetFullPath((Join-Path $BuildDirectory 'mygo.config.ts'))
if ($OriginalConfig -ne $ExpectedConfig) { throw 'Unexpected build configuration target.' }
$SavedConfig = Join-Path $BuildDirectory 'mygo.config.upstream.ts'
if (Test-Path -LiteralPath $SavedConfig) { throw 'The backup build configuration already exists.' }
Move-Item -LiteralPath $OriginalConfig -Destination $SavedConfig
$Config = @{ name='MyGo Music'; identifier='dev.egoist.music'; slug='mygo-music'; version='0.1.27'; urlSchemes=@('mygo-music') }
$Config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $BuildDirectory 'mygo.json') -Encoding utf8NoBOM
$env:CGO_ENABLED = '0'
$env:GOPROXY = 'https://goproxy.cn,direct'
Push-Location $BuildDirectory
try {
  $BuildArgs = @('tool','mygo','build','-o',$OutputDirectory,'-skip-build-command')
  if (-not $WithInstaller) { $BuildArgs += '-skip-installer' }
  & go @BuildArgs
  if ($LASTEXITCODE -ne 0) { throw 'The enhanced host build failed.' }
} finally { Pop-Location }
Get-ChildItem -LiteralPath (Join-Path $OutputDirectory 'windows-amd64') | Select-Object Name,Length,LastWriteTime
