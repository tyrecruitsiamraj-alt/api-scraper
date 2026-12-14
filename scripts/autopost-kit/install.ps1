# ติดตั้ง Autopost บนเครื่องนี้ — ดับเบิลคลิก "ติดตั้ง-Autopost" ในโฟลเดอร์ชุดติดตั้ง (ทำจาก RM009)
# ลง Node / Git / Chrome ถ้ายังไม่มี → ดึงโปรแกรมไว้ที่ %USERPROFILE%\so-autopost → ตั้งชื่อเครื่องตามชื่อคอม
# → ให้ Autopost เปิดเองทุกครั้งที่เปิดคอม และอัปเดตโค้ดเอง · กดซ้ำได้ (ทับของเดิม ไม่ลบบัญชีที่ล็อกอินไว้)
$ErrorActionPreference = 'Stop'
$Repo = 'https://github.com/tyrecruitsiamraj-alt/api-scraper.git'
$Dir = Join-Path $env:USERPROFILE 'so-autopost'
$Utf8 = New-Object System.Text.UTF8Encoding $false

function Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Refresh-Path {
  $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $u = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = (@($m, $u, "$env:ProgramFiles\Git\cmd", "$env:ProgramFiles\nodejs") | Where-Object { $_ }) -join ';'
}
function Has([string]$Cmd) { return [bool](Get-Command $Cmd -ErrorAction SilentlyContinue) }
function Check-Exit([string]$What) { if ($LASTEXITCODE -ne 0) { throw "$What ไม่สำเร็จ (code=$LASTEXITCODE)" } }
function Install-WithWinget([string]$Id, [string]$Name) {
  if (-not (Has 'winget')) { throw "เครื่องนี้ยังไม่มี $Name และลงเองไม่ได้ (ไม่มี winget) ให้ IT ลง $Name ให้ก่อน แล้วดับเบิลคลิกตัวติดตั้งอีกครั้ง" }
  Write-Host "กำลังลง $Name ..."
  winget install -e --id $Id --silent --accept-package-agreements --accept-source-agreements | Out-Host
  Refresh-Path
}
function Ensure-Tool([string]$Cmd, [string]$Id, [string]$Name) {
  Refresh-Path
  if (Has $Cmd) { Write-Host "มี $Name แล้ว"; return }
  Install-WithWinget $Id $Name
  if (-not (Has $Cmd)) { throw "ลง $Name ไม่สำเร็จ (คอมบริษัทอาจกันการลงโปรแกรม) ให้ IT ลง $Name ให้ก่อน แล้วดับเบิลคลิกตัวติดตั้งอีกครั้ง" }
}
function Has-Chrome {
  $paths = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe")
  return [bool]($paths | Where-Object { $_ -and (Test-Path -LiteralPath $_) })
}

try {
  $envSrc = Join-Path $PSScriptRoot 'autopost.env'
  if (-not (Test-Path -LiteralPath $envSrc)) { throw 'ไม่เจอไฟล์ autopost.env ข้างตัวติดตั้ง ให้ทำชุดติดตั้งใหม่จาก RM009 (ดับเบิลคลิก "ทำชุดติดตั้ง-Autopost")' }

  Step '1/6 เช็กโปรแกรมที่ต้องใช้'
  Ensure-Tool 'git' 'Git.Git' 'Git'
  Ensure-Tool 'node' 'OpenJS.NodeJS.LTS' 'Node.js'
  if (-not (Has-Chrome)) {
    Install-WithWinget 'Google.Chrome' 'Google Chrome'
    if (-not (Has-Chrome)) { throw 'ลง Google Chrome ไม่สำเร็จ ให้ลง Chrome ก่อน แล้วดับเบิลคลิกตัวติดตั้งอีกครั้ง' }
  } else { Write-Host 'มี Google Chrome แล้ว' }

  Step '2/6 ดึงโปรแกรม Autopost'
  # ปิดตัวเดิมก่อน (กดติดตั้งซ้ำ) ไม่งั้นไฟล์ถูกใช้อยู่
  cmd /c 'taskkill /fi "WINDOWTITLE eq SO Autopost*" /t /f >nul 2>&1'
  if (Test-Path -LiteralPath (Join-Path $Dir '.git')) {
    git -C $Dir fetch origin main; Check-Exit 'ดึงโค้ด'
    git -C $Dir reset --hard origin/main; Check-Exit 'ดึงโค้ด'
  } else {
    git clone $Repo $Dir; Check-Exit 'ดาวน์โหลดโปรแกรม'
  }

  Step '3/6 ลงส่วนประกอบ (ครั้งแรกใช้เวลาหลายนาที)'
  Push-Location (Join-Path $Dir 'autopost')
  try { & npm.cmd install --no-audit --no-fund; Check-Exit 'npm install' } finally { Pop-Location }

  Step '4/6 ตั้งค่าเครื่อง'
  $name = $env:COMPUTERNAME
  $lines = @([System.IO.File]::ReadAllLines($envSrc, $Utf8) | ForEach-Object { $_.TrimStart([char]0xFEFF) } |
    Where-Object { $_ -notmatch '^\s*(WORKER_NAME|WORKER_AUTO_UPDATE)\s*=' })
  $lines += @('', '# ตั้งโดยตัวติดตั้ง', "WORKER_NAME=$name", 'WORKER_AUTO_UPDATE=1')
  [System.IO.File]::WriteAllText((Join-Path $Dir 'autopost\.env'), (($lines -join "`r`n") + "`r`n"), $Utf8)
  Write-Host "ชื่อเครื่องนี้: $name"

  Step '5/6 ไม่ให้เครื่องหลับ และเปิด Autopost เองตอนเปิดคอม'
  cmd /c 'powercfg /change standby-timeout-ac 0 >nul 2>&1'
  cmd /c 'powercfg /change hibernate-timeout-ac 0 >nul 2>&1'
  $starter = Join-Path $Dir 'scripts\autopost-kit\start-autopost.cmd'
  $startup = [Environment]::GetFolderPath('Startup')
  # ใช้ %USERPROFILE% ไม่ฝังเส้นทางเต็ม — ชื่อผู้ใช้ภาษาไทยเขียนเป็น ASCII ไม่ได้
  [System.IO.File]::WriteAllText((Join-Path $startup 'SO Autopost.cmd'), "@echo off`r`ncall `"%USERPROFILE%\so-autopost\scripts\autopost-kit\start-autopost.cmd`"`r`n", [System.Text.Encoding]::ASCII)

  Step '6/6 เปิด Autopost'
  cmd /c "`"$starter`""

  Write-Host ''
  Write-Host 'ติดตั้งเสร็จแล้ว' -ForegroundColor Green
  Write-Host "ชื่อเครื่องนี้: $name" -ForegroundColor Green
  Write-Host 'ขั้นสุดท้าย: เปิดเว็บ So Scraping > ตั้งค่า > บัญชีที่ใช้งาน'
  Write-Host "พิมพ์ $name ในช่อง ""ชื่อเครื่อง"" ของบัญชีที่จะใช้เครื่องนี้ แล้วกด ""บันทึกเครื่อง"""
  Write-Host 'Autopost เปิดอยู่เป็นหน้าต่างย่อ 2 อัน (SO Autopost) อย่าปิด · ปิดคอมแล้วเปิดใหม่ มันเปิดเอง'
} catch {
  Write-Host ''
  Write-Host "ติดตั้งไม่สำเร็จ: $($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
