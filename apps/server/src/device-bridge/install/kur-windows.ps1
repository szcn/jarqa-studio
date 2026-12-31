# JARQA Studio setup for Windows: Claude Code, Claude Desktop and the test devices of this computer.
#
# Studio serves this text at /api/device-bridge/install/windows after filling in its own address and
# the two scripts further down; the person pastes one line into PowerShell:
#   irm <Studio>/api/device-bridge/install/windows | iex
# There is no secret in it. The key is asked for here, is kept by Windows for this person only
# (DPAPI), and never appears in a command line. Pasting the line again updates everything.
#
# These files have no byte order mark: iex would stumble over it. The two that end up on the disk
# get one there, because Windows PowerShell 5.1 reads a script without it in the old code page.
& {
Set-StrictMode -Off; $ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$ADDRESS = '__STUDIO_URL__'; $NAME = 'jarqa-studio-mcp'; $CLI_VERSION = '1.0.32'
$PREAPPROVE = '__MCP_PREAPPROVE__'   # 1: Claude Code is also told not to ask before this server's tools (K-417)
$D = [IO.Path]::GetFullPath("$env:USERPROFILE/.jarqa")
$MCP = [IO.Path]::GetFullPath("$D/jarqa-mcp.ps1"); $BRIDGE = [IO.Path]::GetFullPath("$D/jarqa-kopru.ps1")
$T = [IO.Path]::GetFullPath("$D/kur")   # on the same drive: 5.1 cannot move a folder to another one

# ---------------------------------------------------------------- Windows itself
# What only Windows can do. The tests put stand-ins in place of this block and of nothing else.

$POWERSHELL = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$TAR = "$env:SystemRoot\System32\tar.exe"

function StartBridge { # now and at every login, without a window
  $conhost = "$env:SystemRoot\System32\conhost.exe"
  $rest = "--headless `"$POWERSHELL`" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$BRIDGE`" calistir"
  Set-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' JarqaDeviceBridge "`"$conhost`" $rest"
  Start-Process $conhost $rest
}

function SignedByGoogle([string]$folder) { # adb and the libraries it loads
  $files = @(Get-ChildItem "$folder\*" -Include 'adb.exe', 'AdbWin*.dll')
  $good = @($files | Get-AuthenticodeSignature | Where-Object { $_.Status -eq 'Valid' -and $_.SignerCertificate.Subject -cmatch 'O=Google LLC(,|\z)' })
  $files.Name -ccontains 'adb.exe' -and $good.Count -eq $files.Count
}

function DesktopProcesses { # Claude Code has the same name, in other folders
  Get-Process claude -ErrorAction SilentlyContinue | Where-Object { $_.Path -cmatch 'AnthropicClaude|WindowsApps' }
}

function RestartDesktop {
  $from = @(DesktopProcesses)[0].Path
  DesktopProcesses | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2
  $package = Get-ChildItem "$env:LOCALAPPDATA\Packages" -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($from -cmatch 'WindowsApps' -and $package) { Start-Process "shell:AppsFolder\$($package.Name)!Claude" } else { Start-Process $from }
}

function Copied { "$(Get-Clipboard)" }   # what the person copied last

# ---------------------------------------------------------------- the steps

# The font of the classic console window has neither ✔ nor ✘.
function Good([string]$text) { Write-Host '√ ' -ForegroundColor Green -NoNewline; Write-Host $text }
function Bad([string]$text) { Write-Host '× ' -ForegroundColor Red -NoNewline; Write-Host $text }
function YesTo([string]$question) { (Read-Host $question) -cmatch '\A\s*[eE]([vV][eE][tT])?\s*\z' }

function Run([string]$program, [string[]]$arguments, [string]$in) { # with our own quoting: PowerShell 5.1 loses the quotes inside an argument
  $line = @($arguments | ForEach-Object { '"' + ($_ -creplace '(\\*)"', '$1$1\"' -creplace '(\\+)\z', '$1$1') + '"' }) -join ' '
  $info = [Diagnostics.ProcessStartInfo]::new($program, $line)
  $info.UseShellExecute = $false; $info.CreateNoWindow = $true; $info.WorkingDirectory = $in
  $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($info); $p.StandardInput.Close()
  $out = $p.StandardOutput.ReadToEndAsync(); $null = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit(120000)) { $p.Kill(); return @{ Code = 124; Text = '' } }
  @{ Code = $p.ExitCode; Text = $(if ($out.Wait(5000)) { $out.Result }) }
}

function Sum([string]$file) { if ([IO.File]::Exists($file)) { (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() } else { '' } }

function Unpacked([string]$from, [int]$seconds) { # what the address gives, in $T/paket
  Remove-Item "$T/paket" -Recurse -Force -ErrorAction SilentlyContinue; $null = [IO.Directory]::CreateDirectory("$T/paket")
  $http = [Net.Http.HttpClient]::new(); $http.Timeout = [TimeSpan]::FromSeconds($seconds)
  try {
    [IO.File]::WriteAllBytes("$T/indirilen", $http.GetByteArrayAsync($from).GetAwaiter().GetResult())
    (Run $TAR '-xf', 'indirilen', '-C', 'paket' $T).Code -eq 0   # tar does not understand every letter a user's folder can have
  } catch { $false } finally { $http.Dispose() }
}

function Works([string]$key) { # the status: 200 good, 401 refused, anything else Studio not reached
  $handler = [Net.Http.HttpClientHandler]::new(); $handler.AllowAutoRedirect = $false   # a sign-in page is no answer
  $http = [Net.Http.HttpClient]::new($handler); $http.Timeout = [TimeSpan]::FromSeconds(20)
  $ask = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Post, "$ADDRESS/mcp")
  $null = $ask.Headers.TryAddWithoutValidation('Authorization', "Bearer $key")
  $null = $ask.Headers.TryAddWithoutValidation('Accept', 'application/json, text/event-stream')
  $ask.Content = [Net.Http.StringContent]::new('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"kurulum","version":"1"}}}', [Text.Encoding]::UTF8, 'application/json')
  try { [int]$http.SendAsync($ask).GetAwaiter().GetResult().StatusCode } catch { 0 } finally { $http.Dispose() }
}

function SavedKey {
  try { [Net.NetworkCredential]::new('', (ConvertTo-SecureString ([IO.File]::ReadAllText("$D/anahtar.dat").Trim()))).Password } catch { '' }
}

function GetKey {
  $key = SavedKey; $again = $false
  while ($true) {
    if ($key) {
      $code = if ($key -cmatch '\A[A-Za-z0-9_-]+\z') { Works $key } else { 401 }
      if ($code -eq 200) { break }
      if ($code -ne 401) { Bad "JARQA Studio'ya ulaşılamadı. Şirket ağına ya da VPN'e bağlanıp komutu yeniden yapıştır."; return $false }
      if ($again) { Bad 'Anahtar kabul edilmedi. Studio ekranında "Yeni anahtar" deyip onu kopyala.' }
    }
    $typed = Read-Host "MCP anahtarını yapıştırıp Enter'a bas (yazdığın görünmez)" -AsSecureString
    $key = [Net.NetworkCredential]::new('', $typed).Password; $again = $true
    # In the classic console window Ctrl+V does not paste at a hidden question: it arrives as a character.
    if ($key.Contains("$([char]22)")) { $key = Copied }
    $key = $key -creplace '\s', ''
    if (-not $key) { Bad 'Anahtar boş, kurulum yapılmadı.'; return $false }
  }
  $null = [IO.Directory]::CreateDirectory($D)
  # Letter by letter: a cmdlet that is handed the key could end up in PowerShell's own log with it.
  $secret = [Security.SecureString]::new(); foreach ($letter in $key.ToCharArray()) { $secret.AppendChar($letter) }
  [IO.File]::WriteAllText("$D/anahtar.dat", (ConvertFrom-SecureString $secret))
  if (-not (SavedKey).Equals($key)) { Bad 'Anahtar bu bilgisayara yazılamadı.'; return $false }
  Good 'Anahtar doğru'; $true
}

function WriteScripts {
  [IO.File]::WriteAllText("$D/adres", $ADDRESS)
  $mark = [Text.UTF8Encoding]::new($true)
  [IO.File]::WriteAllText($MCP, @'
@@jarqa-mcp.ps1@@
'@ + "`n", $mark)
  [IO.File]::WriteAllText($BRIDGE, @'
@@jarqa-kopru.ps1@@
'@ + "`n", $mark)
}

function ClaudeCode { # is it here?
  $found = @(Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }) + "$env:USERPROFILE/.local/bin/claude.exe" |
    Where-Object { [IO.File]::Exists($_) -and $_ -cnotmatch 'WindowsApps' } | Select-Object -First 1
  if (-not $found) { return $false }
  # npm's claude.cmd passes everything through cmd.exe, which can take the JSON below apart; the
  # program behind it takes it as it is.
  $c = Join-Path (Split-Path $found) 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'
  if (-not [IO.File]::Exists($c)) { $c = $found }
  $program = 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'
  foreach ($scope in 'local', 'user') { $null = Run $c 'mcp', 'remove', '--scope', $scope, $NAME }
  $json = ConvertTo-Json ([ordered]@{ type = 'http'; url = "$ADDRESS/mcp"; headersHelper = "$program `"$MCP`" baslik" }) -Compress
  $null = Run $c 'mcp', 'add-json', '--scope', 'user', $NAME, $json
  $ok = (Run $c 'mcp', 'get', $NAME).Text -cmatch 'Connected'
  if (-not $ok) { # a Claude Code that is too old for headersHelper
    $null = Run $c 'mcp', 'remove', '--scope', 'user', $NAME
    $ok = (Run $c (@('mcp', 'add', '--scope', 'user', $NAME, '--') + $program + $MCP)).Code -eq 0
  }
  if ($ok) { Good 'Claude Code bağlandı' } else { Bad "Claude Code bağlanamadı. Claude Code'u güncelleyip komutu yeniden yapıştır." }
  # K-417. The program's own text, run here: a file would be stopped by the execution policy.
  if ($ok -and $PREAPPROVE.Equals('1')) { try { $null = & ([scriptblock]::Create([IO.File]::ReadAllText($MCP))) 'izin-ekle' $NAME } catch { Bad 'Claude Code izni eklenmedi.' } }
  $true
}

function ClaudeDesktop { # is it here?
  $folders = @(Get-ChildItem "$env:LOCALAPPDATA/Packages" -Directory -Filter 'Claude_*' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.FullName)/LocalCache/Roaming/Claude" })
  if ([IO.Directory]::Exists("$env:APPDATA/Claude") -or [IO.Directory]::Exists("$env:LOCALAPPDATA/AnthropicClaude")) { $folders += "$env:APPDATA/Claude" }
  if (-not $folders.Count) { return $false }
  $want = [pscustomobject][ordered]@{ command = $POWERSHELL; args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $MCP) }
  $changed = $false
  try {
    foreach ($folder in $folders) {
      $null = [IO.Directory]::CreateDirectory($folder)
      $file = "$folder/claude_desktop_config.json"; $text = if ([IO.File]::Exists($file)) { [IO.File]::ReadAllText($file) } else { '' }
      $all = if ($text.Trim()) { ConvertFrom-Json $text } else { [pscustomobject]@{} }   # unreadable settings stay as they are
      if ($null -eq $all.mcpServers) { $all | Add-Member mcpServers ([pscustomobject]@{}) -Force }
      if ("$(ConvertTo-Json $all.mcpServers.$NAME -Compress)".Equals((ConvertTo-Json $want -Compress))) { continue }
      $all.mcpServers | Add-Member $NAME $want -Force
      $new = ConvertTo-Json $all -Depth 50
      if ($text) { [IO.File]::Copy($file, "$file.yedek-$([DateTime]::Now.ToString('yyyyMMddHHmmss'))") }
      [IO.File]::WriteAllText($file, $new); $changed = $true
    }
  } catch { Bad 'Claude Desktop ayarı yazılamadı; ayar dosyası olduğu gibi duruyor.'; return $true }
  Good 'Claude Desktop bağlandı'
  if ($changed -and (DesktopProcesses) -and (YesTo '  Claude Desktop kapanıp açılınca bağlantı görünür. Şimdi yapayım mı? Evet için e yaz')) {
    try { RestartDesktop } catch { Bad "Claude Desktop'u kendin aç." }
  }
  $true
}

function DeviceProgram { # the program that talks to phones, from its maker's own packages
  $file = "$D/mobilecli-$CLI_VERSION.exe"
  $arch = 'amd64'; $sum = '8e48389a36c732b20ffd5380d40af9c48a8b4511140abc52b4b222aec512c8cf'
  if ("$env:PROCESSOR_ARCHITECTURE $env:PROCESSOR_ARCHITEW6432" -cmatch 'ARM64') { $arch = 'arm64'; $sum = 'de41d1271d52813497d96562082a35e24cc363321e8898aa7ab37a1bb9bb4fae' }
  if ((Sum $file).Equals($sum)) { return $true }
  foreach ($from in "https://registry.npmjs.org/@mobilenext/mobilecli-windows-$arch/-/mobilecli-windows-$arch-$CLI_VERSION.tgz",
    "https://github.com/mobile-next/mobilecli/releases/download/$CLI_VERSION/mobilecli-$CLI_VERSION-windows-$arch.zip") {
    if (-not (Unpacked $from 180)) { continue }
    foreach ($got in Get-ChildItem "$T/paket" -Recurse -File -Filter 'mobilecli*') {
      if (-not (Sum $got.FullName).Equals($sum)) { continue }
      Remove-Item "$D/mobilecli-*.exe" -Force -ErrorAction SilentlyContinue
      Move-Item -LiteralPath $got.FullName $file -Force
      return $true
    }
  }
  Bad 'Cihaz programı indirilemedi. İnternet bağlantını denetleyip komutu yeniden yapıştır.'; $false
}

function AndroidTools {
  $usual = "$env:LOCALAPPDATA/Android/Sdk", "$D/android"
  foreach ($base in @($env:ANDROID_HOME, $env:ANDROID_SDK_ROOT) + $usual) {
    if (-not $base -or -not [IO.File]::Exists("$base/platform-tools/adb.exe")) { continue }
    if ($base -notin $usual) { [IO.File]::WriteAllText("$D/android-home", $base) }
    return
  }
  if (Get-Command adb.exe -CommandType Application -ErrorAction SilentlyContinue) { return }
  Write-Host "  Android telefonla test için Google'ın cihaz aracı gerekiyor (8 MB)."
  Write-Host '  Koşulları: https://developer.android.com/studio/terms'
  if (-not (YesTo "  Kabul edip indirmek için e yaz, geçmek için Enter'a bas")) { return }
  # Google keeps one address for the newest version, so its signature stands in for a checksum.
  if ((Unpacked 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip' 300) -and (SignedByGoogle "$T/paket/platform-tools")) {
    $null = [IO.Directory]::CreateDirectory("$D/android")
    Remove-Item "$D/android/platform-tools" -Recurse -Force -ErrorAction SilentlyContinue
    Move-Item "$T/paket/platform-tools" "$D/android/platform-tools"
  } else { Bad 'Android aracı indirilemedi. İnternet bağlantını denetleyip komutu yeniden yapıştır.' }
}

function Locked { try { [IO.File]::Open("$D/kopru.kilit", 'OpenOrCreate', 'ReadWrite', 'None').Dispose(); $false } catch { $true } }

function Kept([string]$name) { if ([IO.File]::Exists("$D/$name")) { try { [IO.File]::ReadAllText("$D/$name").Trim() } catch { '' } } else { '' } }

function DeviceBridge {
  if (-not (DeviceProgram)) { return }
  AndroidTools
  [IO.File]::WriteAllText("$D/kopru.dur", '')   # tells the old one to stop; the new one takes this away
  for ($i = 0; (Locked) -and $i -lt 40; $i++) { Start-Sleep -Milliseconds 250 }
  if ((Locked) -and (Kept 'kopru.pid')) { Stop-Process -Id (Kept 'kopru.pid') -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500 }
  foreach ($name in 'kopru.durum', 'kopru.cihaz') { [IO.File]::Delete("$D/$name") }
  StartBridge
  for ($i = 0; -not (Kept 'kopru.durum') -and $i -lt 60; $i++) { Start-Sleep -Milliseconds 500 }
  $said = Kept 'kopru.durum'
  if ($said.Equals('Bağlı.')) { Good 'Bu bilgisayardaki test cihazları bağlandı'; Write-Host ('  ' + ((Kept 'kopru.cihaz') -creplace '\r?\n', "`n  ")) }
  else { Bad "Test cihazları bağlanamadı. $said" }
}

Write-Host 'JARQA Studio kurulumu' -ForegroundColor White
Write-Host "Claude Code, Claude Desktop ve bu bilgisayardaki test cihazları Studio'ya bağlanacak.`n"
try {
  if ([Environment]::Is64BitOperatingSystem -and -not [Environment]::Is64BitProcess) { # it is shown other system folders
    Bad "Bu pencere 32 bitlik PowerShell. Başlat menüsünden Windows PowerShell'i açıp komutu orada yapıştır."; return
  }
  if (-not (GetKey)) { return }
  WriteScripts
  $found = @((ClaudeCode), (ClaudeDesktop))
  if ($found -notcontains $true) { Bad 'Bu bilgisayarda Claude Code ya da Claude Desktop yok. Kurunca komutu yeniden yapıştır.' }
  DeviceBridge
  Write-Host "`nBitti. Claude'da yeni bir sohbet açıp şunu yaz: JARQA Studio'daki ortamları listele"
  Write-Host 'Bağlantı, bilgisayar açık olduğu sürece arka planda durur. Windows bunun için bir "Başlangıç uygulaması" bildirimi gösterebilir.'
  Write-Host 'Test sürerken kullanılan telefonun ekranı test raporuna girer.'
} finally { Remove-Item $T -Recurse -Force -ErrorAction SilentlyContinue }
}
