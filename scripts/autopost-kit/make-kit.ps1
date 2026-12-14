# ทำชุดติดตั้ง Autopost สำหรับเครื่องคนอื่น — รันบน RM009 (เครื่องที่ Autopost ใช้งานอยู่แล้ว)
# ได้โฟลเดอร์ "ชุดติดตั้ง-Autopost" บน Desktop: ก๊อบทั้งโฟลเดอร์ใส่แฟลชไดรฟ์ไปเครื่องใหม่
# ไฟล์ค่าเชื่อมต่อในชุดมีรหัสเข้าฐานข้อมูล — ลงเสร็จแล้วลบโฟลเดอร์ออกจากแฟลชไดรฟ์
$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Read-EnvLines([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return @() }
  return [System.IO.File]::ReadAllLines($Path, $Utf8) | ForEach-Object { $_.TrimStart([char]0xFEFF) }
}
function Get-EnvKey([string]$Line) {
  if ($Line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=') { return $Matches[1] }
  return $null
}

try {
  $autopostEnv = Join-Path $Root 'autopost\.env'
  if (-not (Test-Path -LiteralPath $autopostEnv)) { throw "ไม่เจอ autopost\.env ในเครื่องนี้ ต้องรันบนเครื่องที่ Autopost ใช้งานอยู่ (RM009)" }

  # ค่าที่เป็นของเครื่องนี้ (ชื่อเครื่อง / ตัวตั้งรอบประจำวัน) ไม่เอาไปเครื่องใหม่ — ตัวติดตั้งใส่ให้เอง
  $machineOnly = @('WORKER_NAME', 'WORKER_AUTO_UPDATE', 'AUTO_POST_DAILY_ENABLED', 'AUTO_WARMUP_ENABLED', 'AUTO_GROUPCHECK_ENABLED', 'AUTO_COLLECT_ENABLED')
  $lines = New-Object System.Collections.Generic.List[string]
  $keys = @{}
  foreach ($line in (Read-EnvLines $autopostEnv)) {
    $k = Get-EnvKey $line
    if ($k -and $machineOnly -contains $k) { continue }
    if ($k) { $keys[$k] = $true }
    $lines.Add($line)
  }

  # กุญแจถอดรหัสผ่าน Facebook ปกติอยู่ใน .env ที่ราก — เครื่องใหม่มีแค่ autopost\.env จึงยกมาด้วย
  foreach ($line in (Read-EnvLines (Join-Path $Root '.env'))) {
    $k = Get-EnvKey $line
    if ($k -in @('AUTOPOST_CREDENTIAL_KEY', 'APP_ENCRYPTION_KEY') -and -not $keys.ContainsKey($k)) {
      $lines.Add($line); $keys[$k] = $true
    }
  }

  # เครื่องคนอื่นรับงานของบัญชีที่ผูกไว้อย่างเดียว · รอบประจำวัน (โพสต์ 8 โมง / เลี้ยงบัญชี / เข้ากลุ่ม / เก็บคอมเมนต์) RM009 เป็นคนตั้ง
  $lines.Add('')
  $lines.Add('# ชุดติดตั้ง Autopost: รอบประจำวันตั้งจาก RM009 ที่เดียว')
  $lines.Add('AUTO_POST_DAILY_ENABLED=0')
  $lines.Add('AUTO_WARMUP_ENABLED=0')
  $lines.Add('AUTO_GROUPCHECK_ENABLED=0')
  $lines.Add('AUTO_COLLECT_ENABLED=0')

  $desktop = [Environment]::GetFolderPath('Desktop')
  $kit = Join-Path $desktop 'ชุดติดตั้ง-Autopost'
  New-Item -ItemType Directory -Force -Path $kit | Out-Null
  [System.IO.File]::WriteAllText((Join-Path $kit 'autopost.env'), (($lines -join "`r`n") + "`r`n"), $Utf8)
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'install.ps1') -Destination $kit -Force
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'ติดตั้ง-Autopost.bat') -Destination $kit -Force

  Write-Host ''
  Write-Host "ทำชุดติดตั้งเสร็จแล้ว: $kit" -ForegroundColor Green
  Write-Host 'ก๊อบทั้งโฟลเดอร์นี้ใส่แฟลชไดรฟ์ แล้วไปดับเบิลคลิก "ติดตั้ง-Autopost" ที่เครื่องใหม่'
  Write-Host 'ในโฟลเดอร์มีรหัสเข้าฐานข้อมูล ลงเสร็จแล้วลบออกจากแฟลชไดรฟ์' -ForegroundColor Yellow
  Start-Process explorer.exe $kit
} catch {
  Write-Host ''
  Write-Host "ทำชุดติดตั้งไม่สำเร็จ: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
