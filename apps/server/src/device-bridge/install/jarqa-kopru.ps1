# JARQA Studio device bridge for Windows.
#
# Runs the device commands of the person's own mobile tests on this computer: on a phone at the
# end of a cable or on an Android emulator. It dials out to Studio (a long poll), opens no port,
# and runs nothing but the device commands in FLAGS below and the install of the test app that
# Studio keeps. It never updates itself: a new version arrives when the person pastes the install
# command again.
#
#   jarqa-kopru.ps1 calistir   the loop Windows starts at every login
#   jarqa-kopru.ps1 durum      what is connected and which device a test would use
#   jarqa-kopru.ps1 kapat      stop it and take it out of login
#
# For the tests: JARQA_DIR, JARQA_MOBILECLI, JARQA_HEADLESS, and JARQA_DEVICES (the only device
# ids the bridge may see; comma separated).
#
# Written for Windows PowerShell 5.1, which every Windows has; 7 runs it too. Texts are compared
# with .Equals and -cmatch: -match folds case by the language of the computer (with Turkish
# settings FILE is not file), and -eq and -ceq look past invisible characters. Objects are made with
# ::new(), and no cmdlet is handed the key, the session or a text to type: many companies let
# PowerShell write down what cmdlets are given.
param([string]$Do = 'durum')

$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
# Started from PowerShell 7, 5.1 inherits its module folders and cannot load what is in them.
if ($PSVersionTable.PSVersion.Major -lt 6) { $env:PSModulePath = "$PSHOME\Modules" }
[Threading.Thread]::CurrentThread.CurrentCulture = [Globalization.CultureInfo]::InvariantCulture
Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
# Left alone, .NET allows two connections, asks before it sends a body and waits to fill a packet.
[Net.ServicePointManager]::DefaultConnectionLimit = 8
[Net.ServicePointManager]::Expect100Continue = $false
[Net.ServicePointManager]::UseNagleAlgorithm = $false

$VERSION = 'windows/3'; $CLI_VERSION = '1.0.32'; $SELF = $PSCommandPath
$DIR = [IO.Path]::GetFullPath($(if ($env:JARQA_DIR) { $env:JARQA_DIR } else { "$env:USERPROFILE/.jarqa" }))
$CLI = if ($env:JARQA_MOBILECLI) { $env:JARQA_MOBILECLI } else { "$DIR/mobilecli-$CLI_VERSION.exe" }
$env:DO_NOT_TRACK = '1'; $env:MOBILEMCP_DISABLE_TELEMETRY = '1'
# The device program keeps a helper process with a private socket here. A folder of its own, so
# that it never meets the helper of another copy that this person may have installed.
$env:MOBILECLI_HOME = "$DIR/mobilecli"

$SHARED = [hashtable]::Synchronized(@{ Base = ''; Token = ''; Selected = '' })   # what both lanes know
$OVER = { [IO.File]::Exists("$DIR/kopru.dur") }                                   # has this lane been told to stop?
$HTTP = $PICTURE = $null; $AWAKE = $false; $COMPUTER = $SENT = $STATUS = $CLOSE = $GLANCE = ''
$ADB = $EMULATOR = ''; $ANDROID = 'no_tools'; $DEVICES = @(); $AVDS = @()
$SCANNED = $LAST_JOB = [DateTime]::MinValue

# ---------------------------------------------------------------- Windows itself
# What only Windows can do. The tests put stand-ins in place of this block and of nothing else.

function HardwareId { # both: computers set up from one image share the second
  $uuid = try { (Get-CimInstance Win32_ComputerSystemProduct -OperationTimeoutSec 10).UUID } catch { '' }
  "$uuid $((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Cryptography').MachineGuid)"
}

function Processes { # everything that runs: its number, its parent's number and when it started
  Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate -OperationTimeoutSec 10 |
    ForEach-Object { [pscustomobject]@{ Id = [int]$_.ProcessId; Parent = [int]$_.ParentProcessId; Born = $_.CreationDate } }
}

function KeepAwake([bool]$on) { # holds until it is taken back or the bridge ends; the screen may go dark
  if (-not ('Jarqa.Power' -as [type])) {
    Add-Type -Namespace Jarqa -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
  }
  $null = [Jarqa.Power]::SetThreadExecutionState([uint32]$(if ($on) { 2147483649 } else { 2147483648 }))
}

function OutOfLogin { Remove-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' JarqaDeviceBridge -ErrorAction SilentlyContinue }

# ---------------------------------------------------------------- small helpers

function Keep([string]$name, [string]$text) { # a small file; somebody may be reading it just now
  foreach ($try in 1..5) { try { [IO.File]::WriteAllText("$DIR/$name", $text); return } catch { Start-Sleep -Milliseconds 100 } }
}

function Kept([string]$name) { if ([IO.File]::Exists("$DIR/$name")) { [IO.File]::ReadAllText("$DIR/$name").Trim() } else { '' } }

function Log([string]$text) {
  try { [IO.File]::AppendAllText("$DIR/kopru.log", [DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss') + " $text`r`n") } catch { }
}

function LogError($what) { # where, never what: a message can carry an argument, and that can be a password
  Log "hata: $($what.Exception.GetBaseException().GetType().Name), satır $($what.InvocationInfo.ScriptLineNumber)"
}

function TrimLog {
  $log = [IO.FileInfo]::new("$DIR/kopru.log")
  if ($log.Exists -and $log.Length -gt 500000) { Move-Item -LiteralPath $log.FullName "$DIR/kopru.log.eski" -Force }
}

function Since([DateTime]$when) { ([DateTime]::UtcNow - $when).TotalSeconds }

function Json([string]$text, [int]$most = 120) { # a JSON string, at most 120 characters or as many as asked
  if ($text.Length -gt $most) { $text = $text.Substring(0, $most) }
  '"' + ($text.Replace('\', '\\').Replace('"', '\"') -creplace '[\x00-\x1f\x7f]', ' ') + '"'
}

function Wait($what, [double]$seconds) { # for a task or a program; false when time ran out
  # In short steps, so that a bridge that was told to stop does so at once, wherever it is.
  $until = [DateTime]::UtcNow.AddSeconds($seconds)
  while ($true) {
    $step = [int][Math]::Max(0, [Math]::Min(250, ($until - [DateTime]::UtcNow).TotalMilliseconds))
    if ($what -is [Diagnostics.Process]) { if ($what.WaitForExit($step)) { return $true } }
    elseif ([Threading.Tasks.Task]::WaitAny(@($what), $step) -eq 0) { return $true }
    if (& $OVER) { throw [OperationCanceledException]::new() }
    if (-not $step) { return $false }
  }
}

function Rest([double]$seconds) { $null = Wait ([Threading.Tasks.Task]::Delay([int]($seconds * 1000))) ($seconds + 1) }

function Answer([int]$code, [string]$err, [string]$out) { # what a job leaves behind; also what Run returns
  @{ Code = $code; Out = [Text.Encoding]::UTF8.GetBytes($out); Err = [Text.Encoding]::UTF8.GetBytes($err) }
}

function Quoted([string[]]$values) { # by the rules every program reads its command line with; 5.1 itself loses quotes
  $(foreach ($v in $values) {
      if ($v -cmatch '\A[^\s"]+\z') { $v } else { '"' + ($v -creplace '(\\*)"', '$1$1\"' -creplace '(\\+)\z', '$1$1') + '"' }
    }) -join ' '
}

function Launch([string]$program, [string[]]$arguments, [bool]$listen) { # without a window, in a console of its own
  $info = [Diagnostics.ProcessStartInfo]::new($program, (Quoted $arguments))
  $info.UseShellExecute = $false; $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $listen
  [Diagnostics.Process]::Start($info)
}

function StopTree([int]$id) { # a program and everything it has started
  $all = @(try { Processes } catch { })
  $tree = @($all | Where-Object { $_.Id -eq $id })
  for ($i = 0; $i -lt $tree.Count; $i++) {
    # Windows gives numbers out again; a real child is never older than its parent.
    $tree += @($all | Where-Object { $_.Parent -eq $tree[$i].Id -and $_.Born -ge $tree[$i].Born -and $_.Id -ne $_.Parent })
  }
  foreach ($one in @($id) + @($tree | ForEach-Object { $_.Id })) { Stop-Process -Id $one -Force -ErrorAction SilentlyContinue }
}

function Run([double]$seconds, [string]$program, [string[]]$arguments) { # 124 when time ran out
  try { $p = Launch $program $arguments $true }
  catch { Log "$([IO.Path]::GetFileName($program)) başlatılamadı"; return Answer 125 'Program başlatılamadı.' }
  $code = 124; $out = [IO.MemoryStream]::new(); $err = [IO.MemoryStream]::new()
  $copies = $p.StandardOutput.BaseStream.CopyToAsync($out), $p.StandardError.BaseStream.CopyToAsync($err)
  try {
    try { $p.StandardInput.Close() } catch { }
    if (Wait $p $seconds) { $code = $p.ExitCode }
  } finally { if (-not $p.HasExited) { StopTree $p.Id } }
  foreach ($copy in $copies) { $null = [Threading.Tasks.Task]::WaitAny(@($copy), 2000) }   # a helper it left behind may hold the pipe
  $p.Dispose()
  if ($code -lt 0 -or $code -gt 255) { $code = 1 }   # a crash: Windows gives it a number of its own
  @{ Code = $code; Out = $out.ToArray(); Err = $err.ToArray() }
}

function Output([double]$seconds, [string]$program, [string[]]$arguments) { [Text.Encoding]::UTF8.GetString((Run $seconds $program $arguments).Out) }

# ---------------------------------------------------------------- what may run here

# The commands @mobilenext/mobile-mcp 1.0.23 sends that may run on this computer, with the flags
# each may carry besides --device. Studio checks the same list, more strictly, before it sends.
# Not here, so refused: files, servers, accounts, web views, clipboard, install, screen video.
$FLAGS = @(
  'device info', 'device orientation', 'device fold', 'device location', 'device crashes', 'device logs --limit --filter',
  'apps list', 'apps foreground', 'apps launch', 'apps terminate',
  'io tap', 'io doubletap', 'io longpress --duration', 'io swipe', 'io drag --hold', 'io button', 'io text', 'io fill',
  'dump ui --format --full', 'screenshot --format --output --quality --clip --max-size --scale',
  'url', 'agent status', 'agent install'
)

function Allowed([string[]]$a) {
  $whole = $a -join "`0"
  # Windows ends a command line at a NUL: what comes after one, --device too, would be lost.
  if ($whole.Split([char]0).Count -ne @($a).Count) { return $false }
  if ($whole -cmatch '\A(--version|devices(\0--include-offline|\0--platform\0(ios|android)|\0--type\0(real|emulator|simulator))*)\z') { return $true }
  $key = ''; $may = @(); $first = 0
  foreach ($row in $FLAGS) {
    $words = $row -csplit ' (?=--)'
    if ("$whole`0".StartsWith($words[0].Replace(' ', "`0") + "`0", [StringComparison]::Ordinal)) {
      $key = $words[0]; $may = $words; $first = $key.Split(' ').Count; break
    }
  }
  if (-not $key) { return $false }
  $device = 0; $piped = $early = $false; $values = @()
  for ($i = $first; $i -lt $a.Count; $i++) {
    $x = $a[$i]; $next = "$($a[$i + 1])"
    if ($x.Equals('--')) { for ($i++; $i -lt $a.Count; $i++) { $values += $a[$i] } }
    elseif ($x.Equals('--device')) { if (-not $SHARED.Selected -or -not $next.Equals($SHARED.Selected)) { return $false }; $device++; $i++ }
    elseif ($x.Equals('--output')) { if (-not $key.Equals('screenshot') -or -not $next.Equals('-')) { return $false }; $piped = $true; $i++ }
    elseif ($x -cmatch '\A--') { if ([Array]::IndexOf($may, $x) -lt 1) { return $false }; if (-not $x.Equals('--full')) { $i++ } }
    elseif ($x -cmatch '\A-') { if (-not $key.Equals('device location') -or $x -cnotmatch '\A-[0-9.]+,-?[0-9.]+\z') { return $false }; $values += $x }
    else { $values += $x; $early = $true }
  }
  if ($device -ne 1) { return $false }
  switch -CaseSensitive -Regex ($key) {
    '^screenshot$' { return $piped }
    '^io (text|fill)$' { return -not $early -and $values.Count -eq 1 }   # text that looks like a flag stays text
    '^apps (launch|terminate)$' { return $values.Count -eq 1 -and $values[0] -cmatch '\A[A-Za-z0-9_][A-Za-z0-9._-]*\z' }
    '^url$' {
      if ($values.Count -ne 1) { return $false }
      $address = $values[0].ToLowerInvariant()
      if ($address -cnotmatch '\A[a-z][a-z0-9+.-]*:' -or $address -cmatch '\A(file|content|intent|javascript|data|about|view-source):') { return $false }
      # Seen from an emulator these are this computer's own services.
      return $address -cnotmatch '(?s)\Ahttps?:/*(.*@)?(10\.0\.[23]\.2|localhost|127\..*|0\.0\.0\.0|\[.*)([:/?#].*)?\z'
    }
  }
  $true
}

function Label([string[]]$a) { # what the log says about a command; never its arguments, they can carry a password
  switch -CaseSensitive -Regex ("$($a[0]) $($a[1])") {
    '^io (tap|doubletap|longpress)$' { return 'dokunma' }
    '^io (text|fill)$' { return 'yazma' }
    '^io (swipe|drag)$' { return 'kaydırma' }
    '^io button$' { return 'tuş' }
    '^dump ui$' { return 'ekran okuma' }
    '^screenshot ' { return 'ekran görüntüsü' }
    '^apps ' { return 'uygulama' }
    '^url ' { return 'adres açma' }
    '^agent ' { return 'yardımcı uygulama' }
  }
  'cihaz'
}

function RunCli([string[]]$a) {
  if (-not (Allowed $a)) { return Answer 126 'Bu işlem köprüde izinli değil.' }
  $name = "$($a[0]) $($a[1])"
  $logs = $name.Equals('device logs')
  $seconds = if ($logs) { 8 } elseif ($a[0].Equals('screenshot')) { 24 } elseif ($name.Equals('agent install')) { 170 } else { 60 }
  $done = Run $seconds $CLI $a
  if ($logs -and $done.Code -eq 124) { $done.Code = 0 }   # the log never ends by itself
  $done
}

# ---------------------------------------------------------------- devices of this computer

function FindTools {
  $script:ADB = $script:EMULATOR = ''
  $chosen = Kept 'android-home'; if ($chosen) { $env:ANDROID_HOME = $chosen }
  foreach ($base in $env:ANDROID_HOME, "$env:LOCALAPPDATA/Android/Sdk", "$DIR/android") {
    if (-not $base -or -not [IO.File]::Exists("$base/platform-tools/adb.exe")) { continue }
    # The device program looks here first, so both use the same adb; two versions would keep
    # restarting each other's server.
    $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT = [IO.Path]::GetFullPath($base)
    $script:ADB = [IO.Path]::GetFullPath("$base/platform-tools/adb.exe")
    if ([IO.File]::Exists("$base/emulator/emulator.exe")) { $script:EMULATOR = [IO.Path]::GetFullPath("$base/emulator/emulator.exe") }
    return
  }
  $script:ADB = "$((Get-Command adb.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path)"
}

function Usable([string]$id) { -not $env:JARQA_DEVICES -or ",$env:JARQA_DEVICES,".Contains(",$id,") }

function Running { # every phone and emulator that is on; an iPhone needs a Mac
  $text = Output 20 $CLI 'devices'
  $list = try { (ConvertFrom-Json $text).data.devices } catch { }
  foreach ($d in $list) {
    if (-not 'online'.Equals($d.state) -or -not 'android'.Equals($d.platform) -or -not (Usable $d.id)) { continue }
    [pscustomobject]@{ Id = "$($d.id)"; Kind = $(if ('real'.Equals($d.type)) { 'phone' } else { 'emulator' }); Name = "$($d.name)"; Version = "$($d.version)" }
  }
}

function Avds { # phones only: a watch, a television or a car cannot run the app
  $folder = if ($env:ANDROID_AVD_HOME) { $env:ANDROID_AVD_HOME } else { "$env:USERPROFILE/.android/avd" }
  foreach ($name in (Output 20 $EMULATOR '-list-avds') -csplit '\r?\n') {
    if ($name -cnotmatch '\A[A-Za-z0-9._-]+\z' -or -not [IO.File]::Exists("$folder/$name.ini") -or -not (Usable $name)) { continue }
    $path = [regex]::Match([IO.File]::ReadAllText("$folder/$name.ini"), '(?m)^path=([^\r\n]*)').Groups[1].Value
    $config = try { [IO.File]::ReadAllText("$path/config.ini") } catch { '' }
    if ($config -cnotmatch '(?m)^tag\.ids?=.*(wear|tv|automotive|desktop|xr|glasses)') { $name }
  }
}

function Glance { if ($ADB) { Output 20 $ADB 'devices' } else { '' } }   # cheap enough for every poll: has a device come or gone?

function Scan {
  $script:SCANNED = [DateTime]::UtcNow
  $script:DEVICES = @(Running)
  $script:AVDS = @(if ($EMULATOR) { Avds })
  $script:GLANCE = Glance
  $script:ANDROID = if ($DEVICES.Count) { 'ready' } elseif ($AVDS.Count) { 'startable' } elseif (-not $ADB) { 'no_tools' }
  elseif ($GLANCE -cmatch '\tunauthorized') { 'unauthorized' } else { 'no_device' }
}

function DeviceJson($d, [string]$more) {
  '{"id":' + (Json $d.Id) + ',"platform":"android","kind":"' + $d.Kind + '","name":' + (Json $d.Name) + ',"osVersion":' + (Json $d.Version 40) + $more + '}'
}

function Publish([string]$starting) { # tells Studio and the person when something changed; the name of a starting device
  $list = @($DEVICES | Select-Object -First 20 | ForEach-Object { DeviceJson $_ ',"online":true' }) -join ','
  $body = '{"android":"' + $ANDROID + '","ios":"needs_mac","starting":' + $(if ($starting) { Json $starting } else { 'null' }) +
    ',"iphonePlugged":false,"devices":[' + $list + ']}'
  if ($body.Equals($SENT)) { return }
  Keep 'kopru.cihaz' ((Describe) + "`r`niPhone testi Mac ister.`r`n")
  if ((Ask 'PUT' '/state' 15 ([Text.Encoding]::UTF8.GetBytes($body))).Status) { $script:SENT = $body }
}

function Describe { # one line for the person; Studio has its own, longer sentences
  $choice = Choose 'android'
  switch ($ANDROID) {
    'ready' { "Android: $($choice.Device.Name) hazır." }
    'startable' { "Android: $($choice.Avd.Replace('_', ' ')), test başlayınca kendiliğinden açılır." }
    'unauthorized' { 'Android: telefon takılı ama izin vermemiş. Telefon ekranındaki soruyu onayla.' }
    default { "Android: telefon ya da emülatör yok. Telefonunu kabloyla takıp USB hata ayıklamasını aç ya da Android Studio'dan bir sanal cihaz oluştur." }
  }
}

function Choose([string]$want, [string]$kind, [string]$only) { # android | ios | any; real | virtual | any; one device's id → a running device or an emulator to start
  $last = Kept 'son-android'
  $device = $null; $avd = ''
  if ($only) {
    $device = $DEVICES | Where-Object { $_.Id.Equals($only) } | Select-Object -First 1
    if (-not $device -and [Array]::IndexOf($AVDS, $only) -ge 0) { $avd = $only }
  } elseif (-not $want.Equals('ios')) {
    # A phone may be somebody's own: a test that was asked for on an emulator never goes there.
    if (-not $kind.Equals('virtual')) { $device = $DEVICES | Where-Object { $_.Kind.Equals('phone') } | Select-Object -First 1 }
    if (-not $device -and -not $kind.Equals('real')) {
      $open = @($DEVICES | Where-Object { $_.Kind.Equals('emulator') })
      $device = @($open | Where-Object { $_.Id.Equals($last) }) + $open | Select-Object -First 1
      if (-not $device -and $AVDS.Count) { $avd = if ([Array]::IndexOf($AVDS, $last) -ge 0) { $last } else { $AVDS[0] } }
    }
  }
  @{ Device = $device; Avd = $avd }
}

function SerialOf([string]$id) { # a device's id → what adb calls it; an emulator's id is its name, read as the device program does
  foreach ($line in (Output 20 $ADB 'devices') -csplit '\r?\n') {
    if ($line -cnotmatch '\A(\S+)\s+device\s*\z') { continue }
    $serial = $Matches[1]
    if ($serial.Equals($id)) { return $serial }
    if ($serial -cmatch '\Aemulator-' -and (Output 20 $ADB '-s', $serial, 'shell', 'getprop', 'ro.boot.qemu.avd_name').Trim().Equals($id)) { return $serial }
  }
}

function StartAndroid([string]$avd, [double]$seconds) {
  $until = [DateTime]::UtcNow.AddSeconds($seconds)
  # With a console of its own and nothing of ours in its hands, so that it outlives the bridge.
  $how = '-avd', $avd; if ($env:JARQA_HEADLESS) { $how += '-no-window', '-no-audio' }
  $null = Launch $EMULATOR $how $false
  while ([DateTime]::UtcNow -lt $until) {
    Rest 2
    $serial = SerialOf $avd
    if ($serial -and (Output 20 $ADB '-s', $serial, 'shell', 'getprop', 'sys.boot_completed').Trim().Equals('1')) { return $true }
  }
  $false
}

function Prepare([string]$want, [string]$kind, [string]$only) { # Studio waits 240 seconds
  Release; FindTools; Scan
  $choice = Choose $want $kind $only; $device = $choice.Device; $result = ''; $failed = 'null'
  if ($choice.Avd) {
    $name = $choice.Avd.Replace('_', ' ')
    Publish $name; Log "$name açılıyor"
    try { if (StartAndroid $choice.Avd 170) { Scan } } catch [ComponentModel.Win32Exception] { LogError $_ }
    $device = $DEVICES | Where-Object { $_.Id.Equals($choice.Avd) } | Select-Object -First 1
    if (-not $device) { $result = 'start_failed'; $failed = Json $name; Log "$name açılamadı" }
  }
  if ($device) {
    $result = 'ready'; $SHARED.Selected = $device.Id
    Keep 'son-android' $device.Id
    try { KeepAwake $true; $script:AWAKE = $true } catch { LogError $_ }   # the test runs without it too
    Frames
    Log "test başladı: $($device.Name)"
  } elseif (-not $result) {
    $result = if ($want.Equals('ios')) { 'needs_mac' } else { $ANDROID }
    if ($kind.Equals('virtual') -and $result -cmatch '\A(ready|unauthorized)\z') { $result = 'no_emulator' }
    if ($kind.Equals('real') -and $result -cnotmatch '\A(needs_mac|unauthorized)\z') { $result = 'no_phone' }
    if ($only) { $result = 'device_gone' }
  }
  Publish
  Answer 0 '' ('{"status":"' + $result + '","device":' + $(if ($device) { DeviceJson $device } else { 'null' }) + ',"failed":' + $failed +
    ',"android":"' + $ANDROID + '","ios":"needs_mac","iphonePlugged":false}')
}

function Release { # the test ended: the device stays as it is, the computer may sleep again
  if ($PICTURE) {
    $PICTURE.State.On = $false
    if ($PICTURE.Run.AsyncWaitHandle.WaitOne(3000)) { $PICTURE.Shell.Dispose() } else { $null = $PICTURE.Shell.BeginStop($null, $null) }
    $script:PICTURE = $null
  }
  if ($AWAKE) { KeepAwake $false; $script:AWAKE = $false }
  if ($SHARED.Selected) { Log 'test bitti'; TrimLog }
  $SHARED.Selected = ''
}

# ---------------------------------------------------------------- the test app

function App([string]$id, [string]$sum, [string]$platform, [string]$package) { # that file on the chosen device; Studio waits 900 seconds
  $until = [DateTime]::UtcNow.AddSeconds(850)
  if (-not $SHARED.Selected -or $id -cnotmatch '\A[A-Za-z0-9_-]{1,64}\z' -or $sum -cnotmatch '\A[a-f0-9]{64}\z' -or
    -not $platform.Equals('android') -or $package -cnotmatch '\A[A-Za-z0-9_][A-Za-z0-9._-]{0,199}\z') {
    return Answer 126 'Bu işlem köprüde izinli değil.'
  }
  $file = [IO.Path]::GetFullPath("$DIR/uygulama/$sum.apk")
  $mark = 'kurulu/' + ($SHARED.Selected -creplace '[^A-Za-z0-9._-]', '_') + ".$package"
  foreach ($folder in 'uygulama', 'kurulu') { $null = [IO.Directory]::CreateDirectory("$DIR/$folder") }
  $result = 'installed'; $why = $null; $had = ''   # why not: a reason and its detail; had the device the app before?
  $serial = SerialOf $SHARED.Selected
  $at = if ($serial) { Place $serial $package }
  if (-not $serial) { $why = 'other', 'Cihaz bağlı değil.' }
  elseif ($at -and (Kept $mark).Equals("$sum $at")) { $result = 'present' }
  else {
    $why = Fetch $id $sum $file $until.AddSeconds(-180)
    if (-not $why) { $why = PutOn $serial $file $until }
    if (-not $why) { Keep $mark "$sum $(Place $serial $package)"; $had = if ($at) { 'kept' } else { 'new' } }
  }
  $reason = 'null'; $detail = Json $had
  if ($why) { $result = 'failed'; $reason = Json $why[0]; $detail = Json $why[1] 200 }
  Log "test uygulaması $($package): $result$(if ($why) { ", $($why[0]) $detail" })"
  Answer 0 '' ('{"status":"' + $result + '","reason":' + $reason + ',"detail":' + $detail + '}')
}

function Place([string]$serial, [string]$package) { # where the device keeps the app and since when: every install, by anybody, changes it
  $text = Output 20 $ADB '-s', $serial, 'shell', 'dumpsys', 'package', $package
  (@([regex]::Matches($text, '(?m)^ *((?:codePath|lastUpdateTime)=[^\r\n]*)') | Select-Object -First 2 | ForEach-Object { $_.Groups[1].Value }) -join ' ').Trim()
}

function Intact([string]$file, [string]$sum) { [IO.File]::Exists($file) -and (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant().Equals($sum) }

function Fetch([string]$id, [string]$sum, [string]$file, [DateTime]$until) { # the file, whole, from Studio or from an earlier test; or why not
  $began = [DateTime]::UtcNow; $folder = "$DIR/uygulama"
  if (Intact $file $sum) { [IO.File]::SetLastWriteTimeUtc($file, $began); return }
  Remove-Item "$folder/$sum.apk", "$folder/*.part" -ErrorAction SilentlyContinue
  foreach ($try in 1..3) {
    if ($try -gt 1) { Rest 2 }
    $why = Download $id "$file.part" $until
    if (-not $why -or 'other'.Equals($why[0])) { break }
  }
  if (-not $why -and -not (Intact "$file.part" $sum)) { $why = 'checksum', '' }
  if ($why) { Remove-Item "$folder/*.part" -ErrorAction SilentlyContinue; return $why }
  Move-Item -LiteralPath "$file.part" $file -Force
  Get-ChildItem $folder -File | Sort-Object LastWriteTimeUtc -Descending | Select-Object -Skip 3 | Remove-Item -Force -ErrorAction SilentlyContinue
  Log "test uygulaması indirildi: $([Math]::Floor([IO.FileInfo]::new($file).Length / 1e6)) MB, $([int](Since $began)) sn"
}

function Download([string]$id, [string]$to, [DateTime]$until) { # nothing when it worked, or why not
  $cancel = [Threading.CancellationTokenSource]::new(); $response = $out = $null
  try {
    $ask = $HTTP.SendAsync((Request 'GET' "/apps/$id"), [Net.Http.HttpCompletionOption]::ResponseHeadersRead, $cancel.Token)
    if (-not (Wait $ask 30) -or $ask.Status -ne 'RanToCompletion') { return 'download', 'Studio yanıt vermedi.' }
    $response = $ask.Result
    if ([int]$response.StatusCode -ne 200) { return 'download', "Studio $([int]$response.StatusCode) döndü." }
    $out = [IO.File]::Create($to); $had = 0; $moved = [DateTime]::UtcNow
    $copy = $response.Content.ReadAsStreamAsync().Result.CopyToAsync($out, 262144)
    while (-not (Wait $copy 1)) {
      if ($out.Position -ne $had) { $had = $out.Position; $moved = [DateTime]::UtcNow }
      elseif ((Since $moved) -gt 30) { return 'download', 'Bağlantı dondu.' }
      if ([DateTime]::UtcNow -gt $until) { return 'download', 'İndirme zamanında bitmedi.' }
    }
    if ($copy.Status -ne 'RanToCompletion') {
      if (($copy.Exception.GetBaseException().HResult -band 65535) -in 39, 112) { return 'other', 'Bilgisayarda yer kalmamış.' }
      return 'download', 'Bağlantı yarıda kesildi.'
    }
    $size = $response.Content.Headers.ContentLength
    if ($null -ne $size -and $size -ne $out.Position) { return 'download', 'Bağlantı yarıda kesildi.' }
  } finally {
    $cancel.Cancel(); if ($response) { $response.Dispose() }
    if ($out) { try { $out.Dispose() } catch { } }
  }
}

function PutOn([string]$serial, [string]$file, [DateTime]$until) { # adb itself: it names the cause of a failure, the device program loses it
  $done = Run ($until - [DateTime]::UtcNow).TotalSeconds $ADB '-s', $serial, 'install', '-r', '-t', '-d', $file
  $text = ([Text.Encoding]::UTF8.GetString($done.Out + $done.Err) -csplit '[\r\n]+' | Where-Object { $_ }) -join ' '
  if ($done.Code -eq 0 -and -not $text.Contains('Failure [')) { return }
  $detail = $text -creplace '.*Failure \[', '' -creplace '\].*', ''
  $detail = $detail -creplace ('.*failed to install ' + [regex]::Escape($file) + ': *'), '' -creplace '\s+at com\.android.*', ''
  $detail = $detail.Replace($file, 'uygulama').Replace("$env:USERPROFILE", '~')
  switch -CaseSensitive -Regex ($text) {
    'INSTALL_FAILED_(UPDATE|SHARED_USER)_INCOMPATIBLE' { return 'signature', $detail }
    'VERSION_DOWNGRADE' { return 'older', $detail }
    'INSTALL_FAILED_(USER_RESTRICTED|ABORTED|VERIFICATION_)|User restriction' { return 'user_restricted', $detail }
    'INSUFFICIENT_STORAGE|not enough space|No space left' { return 'space', $detail }
    'INSTALL_FAILED_(OLDER_SDK|DEPRECATED_SDK|MISSING_)' {
      if ($text -cmatch '#([0-9]+)[^#]*#([0-9]+)') { $detail = "en az Android API $($Matches[1]) istiyor, cihazda API $($Matches[2]) var" }
      return 'system', $detail
    }
    'NO_MATCHING_ABIS|CPU_ABI_INCOMPATIBLE' { return 'abi', 'işlemci türü uymuyor' }
  }
  if ($done.Code -eq 124) { return 'timeout', '' }
  'other', $detail
}

# ---------------------------------------------------------------- talking to Studio

function Client { # no redirects: a sign-in page on the way must not pass for Studio's answer
  $handler = [Net.Http.HttpClientHandler]::new(); $handler.AllowAutoRedirect = $false; $handler.UseCookies = $false
  $client = [Net.Http.HttpClient]::new($handler); $client.Timeout = [Threading.Timeout]::InfiniteTimeSpan
  $client
}

function Request([string]$method, [string]$path, [string]$bearer = $SHARED.Token) {
  $request = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::new($method), $SHARED.Base + $path)
  $null = $request.Headers.TryAddWithoutValidation('Authorization', "Bearer $bearer")
  $request
}

function Ask([string]$method, [string]$path, [double]$seconds, [byte[]]$body, [string]$type = 'application/json', [hashtable]$headers, [string]$bearer = $SHARED.Token) {
  # The status, 0 when there was no answer, and the text. One after the other these share a
  # connection: a new one would cost every device command two more round trips. Studio closes it
  # when a command takes long, and .NET Framework notices only by failing: hence the second try.
  foreach ($try in 1, 2) {
    $request = Request $method $path $bearer; $cancel = [Threading.CancellationTokenSource]::new()
    if ($headers) { foreach ($name in $headers.Keys) { $null = $request.Headers.TryAddWithoutValidation($name, $headers[$name]) } }
    if ($null -ne $body) {
      $request.Content = [Net.Http.ByteArrayContent]::new($body)
      $request.Content.Headers.ContentType = [Net.Http.Headers.MediaTypeHeaderValue]::new($type)
    }
    try {
      $task = $HTTP.SendAsync($request, $cancel.Token)
      if (-not (Wait $task $seconds)) { break }
      if ($task.Status -ne 'RanToCompletion') { continue }
      $text = [Text.Encoding]::UTF8.GetString($task.Result.Content.ReadAsByteArrayAsync().Result); $task.Result.Dispose()
      return @{ Status = [int]$task.Result.StatusCode; Text = $text }
    } finally { $cancel.Cancel(); $request.Dispose() }
  }
  @{ Status = 0; Text = '' }
}

function ReadKey { # what the setup kept with DPAPI: only this person can open it, only on this computer
  $kept = Kept 'anahtar.dat'
  if ($kept) { try { [Net.NetworkCredential]::new('', (ConvertTo-SecureString $kept)).Password } catch { } }
}

function ComputerId { # the same every time, different on a computer cloned from this one
  $sum = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes("$(HardwareId) $env:USERNAME"))
  [BitConverter]::ToString($sum, 0, 16).Replace('-', '').ToLowerInvariant()
}

function OpenSession { # open, silent, or why Studio refuses: 401 the key, 426 this bridge is too old, 409 too many computers
  $key = ReadKey
  if (-not $key) { return '401' }
  if (-not $COMPUTER) { $script:COMPUTER = ComputerId }
  $body = '{"protocol":1,"bridge":"' + $VERSION + '","computerId":"' + $COMPUTER + '","computer":' + (Json ([Environment]::MachineName)) +
    ',"os":"windows","osVersion":"' + [Environment]::OSVersion.Version + '","mobilecli":"' + $CLI_VERSION + '"}'
  $r = Ask 'POST' '/sessions' 20 ([Text.Encoding]::UTF8.GetBytes($body)) -bearer $key
  # A gateway in front of Studio can answer 401 or 403 too, for example with the VPN off. Only
  # Studio's own answer, with its error code, means that the key is no longer good.
  if ($r.Status -in 401, 409, 426 -and $r.Text -cmatch '\A\s*\{\s*"error"\s*:\s*\{[^{}]*"code"\s*:\s*"') { return "$($r.Status)" }
  if ($r.Status -notin 200, 201 -or $r.Text -cnotmatch '\A\s*\{[^{}]*"session"\s*:\s*"([A-Za-z0-9_-]+)"') { return 'silent' }
  $SHARED.Token = $Matches[1]; $script:SENT = ''
  'open'
}

function Serve([string]$lane) { # one lane until its session ends: closed by Studio, connection lost, session over
  $id = ''; $failures = 0; $action = $lane.Equals('action')
  while ($true) {
    if ($id) {
      $end = @{ 'x-exit' = "$($done.Code)" }
      if ($done.Err.Length) { $end['x-stderr'] = [Convert]::ToBase64String($done.Err, 0, [Math]::Min(600, $done.Err.Length)) }
      $r = Ask 'POST' "/results/$id" 60 $done.Out 'application/octet-stream' $end
      if ("$($r.Status)" -cmatch '\A[24]') { $id = '' }   # 404: Studio stopped waiting for this one
    }
    $r = Ask 'GET' "/next?lane=$lane" 35
    if ($r.Status -eq 401) { return 'over' }
    if ($r.Status -eq 204) { $failures = 0; if ($action) { Idle }; continue }
    if ($r.Status -ne 200 -or $r.Text -cnotmatch '\A([A-Za-z0-9_-]{1,64}) ([a-z]+)((?: b[A-Za-z0-9+/=]*)*)\s*\z') {
      if (++$failures -gt 5) { return 'lost' }
      Rest ($failures * 2); continue
    }
    $failures = 0; $id = $Matches[1]; $kind = $Matches[2]; $words = $Matches[3]; $began = [DateTime]::UtcNow
    try {
      $values = @(foreach ($word in $words -csplit ' ') { if ($word) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($word.Substring(1))) } })
      if ($kind.Equals('cli')) {
        $done = RunCli $values
        if ($action) { Log "$(Label $values) $((Since $began).ToString('0.00')) sn$(if ($done.Code) { ", çıkış $($done.Code)" })" }
      }
      elseif (-not $action) { $done = Answer 125 'Köprü bu işi tanımıyor.' }
      elseif ($kind.Equals('prepare')) { $done = Prepare "$($values[0])" "$($values[1])" "$($values[2])" }
      elseif ($kind.Equals('app')) { $done = App "$($values[0])" "$($values[1])" "$($values[2])" "$($values[3])" }
      elseif ($kind.Equals('release')) { Release; $done = Answer 0 }
      elseif ($kind.Equals('close')) { $script:CLOSE = "$($values[0])"; return 'closed' }
      else { $done = Answer 125 'Köprü bu işi tanımıyor.' }
    } catch [OperationCanceledException] { throw } catch { LogError $_; $done = Answer 125 'Köprü bu işi yapamadı.' }
    $script:LAST_JOB = [DateTime]::UtcNow
  }
}

function Frames { # the live picture has its own lane, so a touch never waits for it
  $state = [hashtable]::Synchronized(@{ On = $true })
  $shell = [powershell]::Create().AddScript({
      param($file, $known, $state)
      . $file yalniz-tanimlar
      $SHARED = $known; $OVER = { -not $state.On }; $HTTP = Client
      try { while ($true) { try { $null = Serve 'frame' } catch [OperationCanceledException] { throw } catch { LogError $_ }; Rest 3 } }
      catch { } finally { $HTTP.Dispose() }
    }).AddArgument($SELF).AddArgument($SHARED).AddArgument($state)
  $script:PICTURE = @{ State = $state; Shell = $shell; Run = $shell.BeginInvoke() }
}

function Idle { # after every poll that brought nothing
  if ($SHARED.Selected) { if ((Since $LAST_JOB) -gt 900) { Release }; return }   # Studio went away mid-test
  if ((Since $SCANNED) -lt 600 -and (Glance).Equals($GLANCE)) { return }
  FindTools; Scan; Publish
}

# ---------------------------------------------------------------- the loop and its commands

function Retire { OutOfLogin; Remove-Item "$DIR/uygulama/*" -Force -ErrorAction SilentlyContinue }   # not started again; the kept app files go too

function Tell([string]$text) { if (-not $text.Equals($STATUS)) { Log $text }; $script:STATUS = $text; Keep 'kopru.durum' "$text`r`n" }

function Leave {
  $script:OVER = { $false }
  Release
  if ($SHARED.Token) { $null = Ask 'DELETE' '/sessions/current' 3 }
  try { $null = Launch $CLI ('daemon', 'stop') $false } catch { }   # not waited for
}

function Locked { try { [IO.File]::Open("$DIR/kopru.kilit", 'OpenOrCreate', 'ReadWrite', 'None').Dispose(); $false } catch { $true } }

function Halt { # tells a running bridge to stop and waits until it has
  Keep 'kopru.dur' ''
  foreach ($i in 1..40) { if (-not (Locked)) { return }; Start-Sleep -Milliseconds 250 }
  if (Kept 'kopru.pid') { Stop-Process -Id (Kept 'kopru.pid') -Force -ErrorAction SilentlyContinue }   # the lock is held: the number is still its own
}

function Loop {
  $null = [IO.Directory]::CreateDirectory($DIR)
  # Windows lets go of the lock when the bridge ends, however it ends. Tried for two seconds: the
  # old one may still be closing, or a "durum" may be looking.
  $lock = $null
  for ($i = 0; -not $lock; $i++) {
    try { $lock = [IO.File]::Open("$DIR/kopru.kilit", 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { if ($i -eq 8) { 'Köprü zaten çalışıyor.'; return }; Start-Sleep -Milliseconds 250 }
  }
  if (-not (Kept 'adres') -or -not [IO.File]::Exists($CLI)) { 'Kurulum eksik. Studio ekranındaki komutu yeniden yapıştır.'; return }
  Keep 'kopru.pid' "$PID"; [IO.File]::Delete("$DIR/kopru.dur")
  $SHARED.Base = (Kept 'adres') + '/api/device-bridge'; $script:HTTP = Client
  TrimLog
  $wait = 2; $lost = [DateTime]::MinValue
  try {
    while ($true) {
      try {
        $answer = OpenSession
        if ($answer.Equals('silent')) {
          Tell 'Studio yanıt vermiyor. VPN açık mı? Yeniden deniyorum.'
          # Studio keeps a running test for 90 seconds: the tries stay close until then, after that
          # the test is over here too, or this computer would never sleep again.
          if ($SHARED.Selected) { if ((Since $lost) -gt 60) { Release } else { $wait = 4 } }
        }
        elseif ($answer.Equals('401')) { Tell 'Anahtar kabul edilmedi. Studio ekranındaki komutu yeniden yapıştırıp yeni anahtarını gir.'; return }
        elseif ($answer.Equals('426')) { Tell 'Köprünün yeni sürümü var. Studio ekranındaki komutu yeniden yapıştır.'; return }
        elseif ($answer.Equals('409')) {
          Tell 'Bu anahtarla en çok 5 bilgisayar bağlanabilir. Studio ekranından birinin bağlantısını kes.'
          Rest 60; continue
        }
        else {
          $opened = $script:LAST_JOB = [DateTime]::UtcNow; $script:CLOSE = ''
          FindTools; Scan; Publish
          Tell 'Bağlı.'
          $null = Serve 'action'
          if ($CLOSE.Equals('key_revoked')) { Retire; Tell 'Anahtar Studio ekranından kaldırıldı, köprü kapandı.'; return }
          if ($CLOSE.Equals('stopped')) { Retire; Tell 'Bağlantı Studio ekranından kesildi, köprü kapandı.'; return }
          if ($CLOSE.Equals('shutdown')) { Release; Tell 'Studio yeniden başlıyor.' }
          $lost = [DateTime]::UtcNow   # some 30 seconds after the last answer: Serve has tried again by itself
          # A session that ends at once must not turn into a storm of new ones.
          if (($lost - $opened).TotalSeconds -gt 60) { $wait = 2 }
        }
        Rest $wait; $wait = [Math]::Min(60, $wait * 2)
      } catch [OperationCanceledException] { throw } catch { LogError $_; Release; Rest 10 }   # nobody would start it again
    }
  } catch [OperationCanceledException] { } finally { Leave; $lock.Dispose() }
}

switch -CaseSensitive ($Do) {
  'calistir' { Loop }
  'durum' {
    $said = Kept 'kopru.durum'
    if (-not $said) { 'Köprü henüz çalışmadı.' }
    elseif ($said.Equals('Bağlı.') -and -not (Locked)) { 'Köprü çalışmıyor. Studio ekranındaki komutu yeniden yapıştır.' }
    else { $said; Kept 'kopru.cihaz' }
  }
  'kapat' {
    Halt; Retire; [IO.File]::Delete("$DIR/kopru.cihaz")
    Keep 'kopru.durum' "Köprü kapatıldı. Yeniden açmak için Studio ekranındaki komutu yapıştır.`r`n"; Kept 'kopru.durum'
  }
  'yalniz-tanimlar' { }   # the live picture's lane and the tests load the functions without running anything
  default { "Kullanım: jarqa-kopru.ps1 calistir | durum | kapat"; exit 2 }
}
