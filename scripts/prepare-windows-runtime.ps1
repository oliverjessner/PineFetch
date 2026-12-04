$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$nodeCommand = (Get-Command node.exe, node -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $nodeCommand) { throw "Node.js is required for runtime preparation." }
if (-not $env:PINEFETCH_MUTATION_LOCK) {
    $shellCommand = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
    & $nodeCommand (Join-Path $PSScriptRoot "mutation-lock.mjs") run $RootDir -- $shellCommand -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath
    exit $LASTEXITCODE
}
& $nodeCommand (Join-Path $PSScriptRoot "mutation-lock.mjs") verify $RootDir
if ($LASTEXITCODE -ne 0) { throw "Runtime mutation lock verification failed." }
$ResourcesDir = Join-Path $RootDir "src-tauri\resources"
$FfmpegRuntimeDir = Join-Path $ResourcesDir "ffmpeg-runtime"
$DenoRuntimeDir = Join-Path $ResourcesDir "deno-runtime"
$WhisperRuntimeDir = Join-Path $ResourcesDir "whisper-runtime"
$StageScript = Join-Path $PSScriptRoot "tool-runtime-stage.mjs"
function Resolve-ToolPath {
    param(
        [string]$EnvValue,
        [string[]]$Candidates,
        [string]$Label
    )

    if ($EnvValue -and $EnvValue.Trim()) {
        $resolved = Resolve-Path $EnvValue.Trim()
        return $resolved.Path
    }

    foreach ($candidate in $Candidates) {
        $command = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($command) {
            return $command.Source
        }
    }

    throw "$Label not found. Install it or set the matching PINEFETCH_* environment variable."
}

function Invoke-Checked {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$Label
    )

    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Label failed with exit code $LASTEXITCODE."
    }
}

function Remove-StaleResourceCopies {
    $candidates = @(
        "src-tauri\target\debug\resources",
        "src-tauri\target\release\resources",
        "src-tauri\target\x86_64-pc-windows-msvc\debug\resources",
        "src-tauri\target\x86_64-pc-windows-msvc\release\resources"
    )

    foreach ($candidate in $candidates) {
        $path = Join-Path $RootDir $candidate
        if (Test-Path $path) {
            Remove-Item -Recurse -Force $path
        }
    }
}

Invoke-Checked -FilePath $nodeCommand -Arguments @($StageScript, "begin", $RootDir, "ffmpeg") -Label "FFmpeg runtime staging"
try {
    $ffmpegBin = Resolve-ToolPath `
        -EnvValue $env:PINEFETCH_FFMPEG_BIN `
        -Candidates @("ffmpeg.exe", "ffmpeg") `
        -Label "ffmpeg"
    $ffprobeBin = Resolve-ToolPath `
        -EnvValue $env:PINEFETCH_FFPROBE_BIN `
        -Candidates @("ffprobe.exe", "ffprobe") `
        -Label "ffprobe"

    $stageBin = Join-Path "$FfmpegRuntimeDir.staging" "bin"
    Copy-Item $ffmpegBin (Join-Path $stageBin "ffmpeg.exe") -Force
    Copy-Item $ffprobeBin (Join-Path $stageBin "ffprobe.exe") -Force
    Invoke-Checked -FilePath $nodeCommand -Arguments @($StageScript, "publish", $RootDir, "ffmpeg", $ffmpegBin, $ffprobeBin) -Label "FFmpeg runtime publication"
} finally {
    Invoke-Checked -FilePath $nodeCommand -Arguments @($StageScript, "abort", $RootDir, "ffmpeg") -Label "FFmpeg staging cleanup"
}

Invoke-Checked -FilePath $nodeCommand -Arguments @($StageScript, "begin", $RootDir, "deno") -Label "Deno runtime staging"
try {
    $denoBin = Resolve-ToolPath `
        -EnvValue $env:PINEFETCH_DENO_BIN `
        -Candidates @("deno.exe", "deno") `
        -Label "deno"

    $stageBin = Join-Path "$DenoRuntimeDir.staging" "bin"
    Copy-Item $denoBin (Join-Path $stageBin "deno.exe") -Force
    Invoke-Checked -FilePath $nodeCommand -Arguments @($StageScript, "publish", $RootDir, "deno", $denoBin) -Label "Deno runtime publication"
} finally {
    Invoke-Checked -FilePath $nodeCommand -Arguments @($StageScript, "abort", $RootDir, "deno") -Label "Deno staging cleanup"
}

$nodeBin = Resolve-ToolPath -Candidates @("node.exe", "node") -Label "Node.js"
Invoke-Checked `
    -FilePath $nodeBin `
    -Arguments @((Join-Path $PSScriptRoot "prepare-whisper-runtime.mjs")) `
    -Label "Standalone Whisper runtime preparation"

Remove-StaleResourceCopies
Write-Host "Windows ffmpeg runtime ready at: $FfmpegRuntimeDir"
Write-Host "Windows deno runtime ready at: $DenoRuntimeDir"
Write-Host "Windows whisper runtime ready at: $WhisperRuntimeDir"
