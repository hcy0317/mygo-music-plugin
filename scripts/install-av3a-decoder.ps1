param(
  [string]$Destination,
  [string]$Archive
)
$ErrorActionPreference = 'Stop'
$PluginRoot = Split-Path -Parent $PSScriptRoot
$ManifestPath = Join-Path $PluginRoot 'host/av3a-decoder.json'
$Manifest = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
if (-not $Destination) { $Destination = Join-Path $PluginRoot 'artifacts/host/windows-amd64/codecs/av3a' }
$Destination = [IO.Path]::GetFullPath($Destination)
if (-not $Archive) {
  $Cache = Join-Path $PluginRoot 'artifacts/decoder-cache'
  New-Item -ItemType Directory -Path $Cache -Force | Out-Null
  $Archive = Join-Path $Cache $Manifest.archive
  if (-not (Test-Path -LiteralPath $Archive)) {
    $Partial = $Archive + '.partial'
    & curl.exe --fail --location --silent --show-error --connect-timeout 15 --max-time 180 --retry 2 --retry-all-errors --continue-at - --output $Partial $Manifest.url
    if ($LASTEXITCODE -ne 0) { throw 'AV3A 解码器下载未完成，保留断点以便下次续传。' }
    if ((Get-FileHash -LiteralPath $Partial -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Manifest.archiveSha256) { throw 'AV3A 解码器下载校验失败。' }
    $ResolvedPartial = (Resolve-Path -LiteralPath $Partial).Path
    if ($ResolvedPartial -ne [IO.Path]::GetFullPath($Partial)) { throw 'Unexpected decoder download target.' }
    Move-Item -LiteralPath $ResolvedPartial -Destination $Archive
  }
}
$Archive = (Resolve-Path -LiteralPath $Archive).Path
if ((Get-Item -LiteralPath $Archive).Length -ne $Manifest.archiveBytes -or
    (Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Manifest.archiveSha256) {
  throw 'AV3A 解码器包不匹配固定版本和校验值。'
}
New-Item -ItemType Directory -Path $Destination -Force | Out-Null
$Zip = [IO.Compression.ZipFile]::OpenRead($Archive)
try {
  foreach ($File in $Manifest.files) {
    if ([IO.Path]::GetFileName($File.name) -ne $File.name) { throw 'Invalid decoder filename.' }
    $Target = Join-Path $Destination $File.name
    $FileMatches = (Test-Path -LiteralPath $Target) -and
      (Get-Item -LiteralPath $Target).Length -eq $File.bytes -and
      (Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash.ToLowerInvariant() -eq $File.sha256
    if (-not $FileMatches) {
      $Entry = $Zip.GetEntry('bin/' + $File.name)
      if ($null -eq $Entry -or $Entry.Length -ne $File.bytes) { throw ('Missing decoder file: ' + $File.name) }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($Entry, $Target, $true)
    }
    if ((Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash.ToLowerInvariant() -ne $File.sha256) { throw ('Decoder file verification failed: ' + $File.name) }
  }
} finally { $Zip.Dispose() }
Copy-Item -LiteralPath $ManifestPath -Destination (Join-Path $Destination 'source.json') -Force
Copy-Item -LiteralPath (Join-Path $PluginRoot 'host/av3a-FFmpeg-COPYING.GPLv2') -Destination (Join-Path $Destination 'COPYING.FFmpeg.GPLv2') -Force
Push-Location $Destination
try {
  $DecoderList = & (Join-Path $Destination 'ffmpeg.exe') -hide_banner -decoders 2>&1
  if ($LASTEXITCODE -ne 0 -or ($DecoderList -join [Environment]::NewLine) -notmatch '(?m)^[ ]*A[^ ]*[ ]+libarcdav3a[ ]') { throw '安装包没有提供已验证的 AV3A 音频解码器。' }
} finally { Pop-Location }
[pscustomobject]@{ Decoder=$Manifest.decoder; Version=$Manifest.version; Directory=$Destination; Files=$Manifest.files.Count }
