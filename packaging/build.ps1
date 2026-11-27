param(
  [string]$Iscc = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
if (-not $Iscc) {
  $Iscc = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 7\ISCC.exe'),
    (Join-Path $env:ProgramFiles 'Inno Setup 7\ISCC.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 7\ISCC.exe')
  ) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
}
$package = Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json
$version = $package.version
$stage = Join-Path $root "build\Baq-tester-$version-win-x64"
$dist = Join-Path $root 'dist'
if (-not (Test-Path $Iscc)) { throw 'Inno Setup compiler not found. Pass -Iscc <path-to-ISCC.exe>.' }
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw '.NET Framework C# compiler not found.' }
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force $stage,$dist,(Join-Path $stage 'runtime'),(Join-Path $stage 'node_modules'),(Join-Path $stage 'licenses') | Out-Null

# Explicit allowlist: never distribute user settings, tokens, reports or history.
foreach ($file in @('dashboard.mjs','engine-worker.mjs','browser-load.mjs','package.json','package-lock.json','README.md')) {
  Copy-Item (Join-Path $root $file) (Join-Path $stage $file)
}
Copy-Item (Join-Path $root 'public') (Join-Path $stage 'public') -Recurse
Copy-Item (Join-Path $root 'node_modules\playwright-core') (Join-Path $stage 'node_modules\playwright-core') -Recurse
Copy-Item (Join-Path $root 'node_modules\playwright-core\LICENSE') (Join-Path $stage 'licenses\playwright-LICENSE.txt')
if (Test-Path (Join-Path $root 'node_modules\playwright-core\NOTICE')) {
  Copy-Item (Join-Path $root 'node_modules\playwright-core\NOTICE') (Join-Path $stage 'licenses\playwright-NOTICE.txt')
}

$nodePath = (Get-Command node).Source
$nodeVersion = (& $nodePath -p 'process.version').Trim()
if ((& $nodePath -p 'process.arch').Trim() -ne 'x64') { throw 'Build requires Node.js x64.' }
$checksums = (Invoke-WebRequest "https://nodejs.org/dist/$nodeVersion/SHASUMS256.txt" -UseBasicParsing).Content
$expected = (($checksums -split "`n" | Where-Object { $_ -match '\swin-x64/node\.exe\s*$' }) -split '\s+')[0]
if (-not $expected) { throw 'Official Node checksum not found.' }
$actual = (Get-FileHash $nodePath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "Installed Node does not match official $nodeVersion win-x64/node.exe." }
Copy-Item $nodePath (Join-Path $stage 'runtime\node.exe')
Invoke-WebRequest "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE" -UseBasicParsing -OutFile (Join-Path $stage 'licenses\node-LICENSE.txt')

# 256x256 PNG-backed ICO supported by Windows 10/11, preserving the supplied brand artwork.
Add-Type -AssemblyName System.Drawing
$sourceIcon = [System.Drawing.Image]::FromFile((Join-Path $root 'public\avatar.png'))
$bitmap = New-Object System.Drawing.Bitmap 256, 256
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $graphics.DrawImage($sourceIcon, 0, 0, 256, 256)
  $pngStream = New-Object System.IO.MemoryStream
  try {
    $bitmap.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
    $png = $pngStream.ToArray()
  } finally { $pngStream.Dispose() }
} finally {
  $graphics.Dispose(); $bitmap.Dispose(); $sourceIcon.Dispose()
}
$iconPath = Join-Path $stage 'app.ico'
$stream = [System.IO.File]::Create($iconPath)
$writer = New-Object System.IO.BinaryWriter($stream)
try {
  $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]1)
  $writer.Write([byte]0); $writer.Write([byte]0); $writer.Write([byte]0); $writer.Write([byte]0)
  $writer.Write([uint16]1); $writer.Write([uint16]32); $writer.Write([uint32]$png.Length); $writer.Write([uint32]22)
  $writer.Write($png)
} finally { $writer.Dispose(); $stream.Dispose() }

& $csc /nologo /target:winexe /platform:x64 /optimize+ "/win32icon:$iconPath" "/out:$stage\Baq tester.exe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll (Join-Path $PSScriptRoot 'Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Launcher compilation failed.' }

@{
  app = 'Baq tester'; version = $version; architecture = 'x64'; node = $nodeVersion
  nodeSha256 = $actual; playwright = (Get-Content (Join-Path $root 'node_modules\playwright-core\package.json') -Raw | ConvertFrom-Json).version
  builtAtUtc = [DateTime]::UtcNow.ToString('o')
} | ConvertTo-Json | Set-Content (Join-Path $stage 'build-info.json') -Encoding UTF8

& $Iscc "/DAppVersion=$version" "/DStageDir=$stage" "/DOutputDirPath=$dist" (Join-Path $PSScriptRoot 'setup.iss')
if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed.' }
$zip = Join-Path $dist "Baq-tester-$version-win-x64.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal
$artifacts = @((Join-Path $dist "Baq-tester-Setup-$version-x64.exe"), $zip)
$lines = foreach ($artifact in $artifacts) {
  ((Get-FileHash $artifact -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + (Split-Path $artifact -Leaf))
}
[System.IO.File]::WriteAllLines((Join-Path $dist 'SHA256SUMS.txt'), $lines, (New-Object System.Text.UTF8Encoding($false)))
Get-Item $artifacts | Select-Object Name,Length,FullName
