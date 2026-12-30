param(
  [string]$HostWorktree = (Join-Path (Split-Path -Parent $PSScriptRoot) 'artifacts/mygo-host-source'),
  [switch]$Benchmark,
  [ValidateRange(1, 1000)][int]$Count = 1,
  [string]$BenchTime = '1s',
  [string]$BenchPattern = '.',
  [string]$BenchmarkSource,
  [string]$BundleDirectory = (Split-Path -Parent $PSScriptRoot)
)
$ErrorActionPreference = 'Stop'
$PluginRoot = Split-Path -Parent $PSScriptRoot
$HostRoot = (Resolve-Path -LiteralPath $HostWorktree).Path
$BundleRoot = (Resolve-Path -LiteralPath $BundleDirectory).Path
# An overlay keeps the host checkout untouched, including on a failed run.
$Files = @{
  (Join-Path $HostRoot 'internal/plugin/spectre_bundle_test.go') = (Join-Path $PluginRoot 'host/bundle_smoke_test.go')
}
$TestArgs = @('-mod=readonly', "-count=$Count")
if ($Benchmark) {
  $Files[(Join-Path $HostRoot 'internal/plugin/spectre_bundle_bench_test.go')] = Join-Path $PluginRoot 'host/bundle_bench_test.go'
  $Packages = @('./internal/local', './internal/app', './internal/lyrics', './internal/player', './internal/audiodsp', './internal/plugin')
  if ($BenchmarkSource) {
    # Run the same fixtures on the pre-optimization host. Conditional
    # snapshots have no equivalent API on that host.
    $SourceRoot = (Resolve-Path -LiteralPath $BenchmarkSource).Path
    foreach ($Package in $Packages) {
      $SourceDir = Join-Path $SourceRoot $Package
      $TargetDir = Join-Path $HostRoot $Package
      foreach ($File in Get-ChildItem -LiteralPath $SourceDir -File -Filter '*_bench_test.go') {
        $Target = [IO.Path]::GetFullPath((Join-Path $TargetDir $File.Name))
        if ($File.Name -ne 'snapshot_since_bench_test.go' -and $File.FullName -ne $Target) {
          $Files[$Target] = $File.FullName
        }
      }
    }
  }
  $TestArgs += @('-p', '1', '-run=^$', "-bench=$BenchPattern", '-benchmem', "-benchtime=$BenchTime") + $Packages
} else {
  $TestArgs += @('-run=^TestSpectreBundle$', './internal/plugin')
}
$Overlay = New-TemporaryFile
$OldCGO, $OldRoot = $env:CGO_ENABLED, $env:SPECTRE_PLUGIN_ROOT
try {
  @{ Replace = $Files } | ConvertTo-Json | Set-Content -LiteralPath $Overlay.FullName -Encoding utf8NoBOM
  $env:CGO_ENABLED = '0'
  $env:SPECTRE_PLUGIN_ROOT = $BundleRoot
  & go -C $HostRoot test "-overlay=$($Overlay.FullName)" @TestArgs
  if ($LASTEXITCODE -ne 0) { throw 'MyGo host verification failed.' }
} finally {
  $env:CGO_ENABLED, $env:SPECTRE_PLUGIN_ROOT = $OldCGO, $OldRoot
  Remove-Item -LiteralPath $Overlay.FullName
}
