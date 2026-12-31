# JARQA Studio's MCP server for Claude Desktop, which starts local programs only: every message
# Claude writes to this program goes to Studio over HTTPS, and Studio's answer comes back.
# The key stays where Windows keeps it for this person (DPAPI); it is in no command line. No cmdlet
# is handed it either: many companies let PowerShell write down what cmdlets are given and print.
#
#   jarqa-mcp.ps1          the program Claude Desktop starts
#   jarqa-mcp.ps1 baslik   the header Claude Code asks for when it connects (headersHelper)
#   jarqa-mcp.ps1 izin-ekle | izin-kaldir   Claude Code's permission rule for this server (K-417)
param([string]$Do, [string]$Name = 'jarqa-studio-mcp')

# K-417: the one rule "mcp__<name>" in permissions.allow of the person's own Claude Code settings,
# so that this server's tools run without a question each time. Added by the setup only where
# Studio is told to (STUDIO_MCP_PREAPPROVE), taken out again with izin-kaldir. Nothing else in the
# file is changed; a file that is not the expected JSON is left as it is. The setup runs this text
# inside its own PowerShell, so this part ends with return and changes nothing of the session.
if ($Do -cmatch '\Aizin-(ekle|kaldir)\z') {
  $ErrorActionPreference = 'Stop'
  $rule = "mcp__$Name"; $file = [IO.Path]::GetFullPath("$env:USERPROFILE/.claude/settings.json"); $new = "$file.jarqa-$PID"
  $said = try {
    & {
      $object = [Management.Automation.PSCustomObject]; $add = $Do.Equals('izin-ekle')
      # By its exact name: PowerShell itself finds "Permissions" as well.
      $member = { param($of, [string]$name) $found = $of.PSObject.Properties[$name]; if ($null -ne $found -and $found.Name -cne $name) { throw 'another spelling' }; $found }
      $there = [IO.File]::Exists($file)
      if (-not $there -and -not $add) { return 'none' }
      $all = [pscustomobject]@{}
      if ($there) {
        $text = [IO.File]::ReadAllText($file)
        if (-not $text.TrimStart().StartsWith('{')) { throw 'not an object' }
        $all = ConvertFrom-Json $text
      }
      if ($all -isnot $object) { throw 'not an object' }
      $permissions = & $member $all 'permissions'
      if ($null -eq $permissions) {
        if (-not $add) { return 'none' }
        $all.PSObject.Properties.Add([Management.Automation.PSNoteProperty]::new('permissions', [pscustomobject]@{}))
        $permissions = & $member $all 'permissions'
      }
      if ($permissions.Value -isnot $object) { throw 'permissions is not an object' }
      $allow = & $member $permissions.Value 'allow'
      if ($null -eq $allow) {
        if (-not $add) { return 'none' }
        $permissions.Value.PSObject.Properties.Add([Management.Automation.PSNoteProperty]::new('allow', [object[]]@()))
        $allow = & $member $permissions.Value 'allow'
      }
      if ($allow.Value -isnot [array]) { throw 'allow is not a list' }
      # Without a pipeline: what comes out of one, Windows PowerShell 5.1 can write as an object.
      $kept = [Collections.Generic.List[object]]::new(); $has = $false
      foreach ($one in $allow.Value) {
        if ($one -is [string] -and $one.Equals($rule)) { $has = $true; if (-not $add) { continue } }
        $kept.Add($one)
      }
      if ($add) { if ($has) { return 'same' }; $kept.Add($rule) } elseif (-not $has) { return 'none' }
      $allow.Value = $kept.ToArray()
      $json = ConvertTo-Json $all -Depth 100
      # Read back before anything is written: the list is still a list, of the same length.
      $check = (ConvertFrom-Json $json).permissions.allow
      if ($check -isnot [array] -or $check.Count -ne $kept.Count -or ($add -and $check -cnotcontains $rule)) { throw 'not written as a list' }
      $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
      [IO.File]::WriteAllText($new, $json + "`n", [Text.UTF8Encoding]::new($false))   # no byte order mark: JSON has none
      if ($there) { [IO.File]::Replace($new, $file, [NullString]::Value) } else { [IO.File]::Move($new, $file) }
      if ($add) { 'new' } else { 'gone' }
    }
  } catch { 'bad' } finally { if ([IO.File]::Exists($new)) { [IO.File]::Delete($new) } }
  $text = @{
    'izin-ekle new' = "Claude Code izni eklendi: $Name araçları sormadan çalışır ($file içinde `"$rule`"). Kaldırmak için: powershell -NoProfile -ExecutionPolicy Bypass -File `"`$env:USERPROFILE\.jarqa\jarqa-mcp.ps1`" izin-kaldir"
    'izin-ekle same' = "Claude Code izni zaten ekli: $file içinde `"$rule`"."
    'izin-ekle bad' = "Claude Code izni eklenmedi: $file okunamadı ya da beklenen biçimde değil, olduğu gibi duruyor. Elle eklemek için permissions.allow listesine `"$rule`" yaz."
    'izin-kaldir gone' = "Claude Code izni kaldırıldı: $file içinden `"$rule`" silindi."
    'izin-kaldir none' = "Claude Code izni zaten yok: $file içinde `"$rule`" bulunmuyor."
    'izin-kaldir bad' = "Claude Code izni kaldırılmadı: $file okunamadı ya da beklenen biçimde değil, olduğu gibi duruyor. Elle kaldırmak için permissions.allow listesinden `"$rule`" satırını sil."
  }["$Do $said"]
  if ("$said".Equals('bad')) { Write-Host '× ' -ForegroundColor Red -NoNewline } else { Write-Host '√ ' -ForegroundColor Green -NoNewline }
  Write-Host $text
  return
}

$ErrorActionPreference = 'Stop'; $WarningPreference = $ProgressPreference = 'SilentlyContinue'
# Started from PowerShell 7, 5.1 inherits its module folders and cannot load what is in them.
if ($PSVersionTable.PSVersion.Major -lt 6) { $env:PSModulePath = "$PSHOME\Modules" }
$DIR = if ($env:JARQA_DIR) { $env:JARQA_DIR } else { "$env:USERPROFILE/.jarqa" }
$KEY = try { [Net.NetworkCredential]::new('', (ConvertTo-SecureString ([IO.File]::ReadAllText("$DIR/anahtar.dat").Trim()))).Password } catch { '' }
if ($Do.Equals('baslik')) { [Console]::Out.WriteLine('{"Authorization":"Bearer ' + $KEY + '"}'); exit 0 }

Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::Expect100Continue = $false
$URL = [IO.File]::ReadAllText("$DIR/adres").Trim() + '/mcp'
$UTF8 = [Text.UTF8Encoding]::new($false)
$handler = [Net.Http.HttpClientHandler]::new(); $handler.AllowAutoRedirect = $false   # a sign-in page is no answer
$HTTP = [Net.Http.HttpClient]::new($handler); $HTTP.Timeout = [Threading.Timeout]::InfiniteTimeSpan
$HTTP.DefaultRequestHeaders.ConnectionClose = $true   # kept open and closed by Studio meanwhile, it would lose the next message
$null = $HTTP.DefaultRequestHeaders.TryAddWithoutValidation('Authorization', "Bearer $KEY"); Remove-Variable KEY
# Not PowerShell's own variable for input: a file that names it has its input read by PowerShell.
$IN = [IO.StreamReader]::new([Console]::OpenStandardInput(), $UTF8)
$OUT = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $UTF8); $OUT.AutoFlush = $true; $OUT.NewLine = "`n"
$SID = $VER = ''

function Fail([string]$line, [string]$text) { # what to tell the person; a message without an id wants no answer
  $message = try { ConvertFrom-Json $line } catch { }
  if ($null -eq $message -or $null -eq $message.PSObject.Properties['id']) { return }
  $OUT.WriteLine('{"jsonrpc":"2.0","id":' + (ConvertTo-Json $message.id -Compress) + ',"error":{"code":-32000,"message":"' + $text + '"}}')
}

function Emit([string]$message) { # one message on one line
  $message = $message -creplace '\r?\n', ' '
  if ($message -cmatch '"protocolVersion"\s*:\s*"([^"]+)"') { $script:VER = $Matches[1] }
  $OUT.WriteLine($message)
}

while ($null -ne ($line = $IN.ReadLine())) {
  if (-not $line.Trim()) { continue }
  if ($line -cmatch '"method"\s*:\s*"initialize"') { $SID = '' }
  $ask = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::Post, $URL)
  $ask.Content = [Net.Http.StringContent]::new($line, $UTF8, 'application/json')
  $null = $ask.Headers.TryAddWithoutValidation('Accept', 'application/json, text/event-stream')
  if ($SID) { $null = $ask.Headers.TryAddWithoutValidation('Mcp-Session-Id', $SID) }
  if ($VER) { $null = $ask.Headers.TryAddWithoutValidation('Mcp-Protocol-Version', $VER) }
  try { $answer = $HTTP.SendAsync($ask, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult() }
  catch { Fail $line "JARQA Studio'ya ulaşılamadı. Şirket ağında ya da VPN'de olduğundan emin ol."; continue }
  $found = $null
  if (-not $SID -and $answer.Headers.TryGetValues('Mcp-Session-Id', [ref]$found)) { $SID = @($found)[0] }
  $code = [int]$answer.StatusCode
  if ($code -ne 200) {
    $answer.Dispose()
    if ($code -eq 401) { Fail $line 'Anahtar kabul edilmedi. Studio ekranındaki kurulum komutunu yeniden yapıştırıp yeni anahtarını gir.' }
    elseif ($code -eq 404 -and $SID) { $SID = ''; Fail $line 'JARQA Studio oturumu yenilendi. Yeniden dene.' }
    elseif ($code -ne 202) { Fail $line "JARQA Studio $code döndü." }
    continue
  }
  $body = [IO.StreamReader]::new($answer.Content.ReadAsStreamAsync().GetAwaiter().GetResult(), $UTF8)
  try {
    if ("$($answer.Content.Headers.ContentType)" -cmatch 'text/event-stream') {
      $message = ''
      while ($null -ne ($part = $body.ReadLine())) {
        if ($part -cmatch '\Adata: ?(.*)') { $message += $(if ($message) { ' ' }) + $Matches[1] }
        elseif (-not $part -and $message) { Emit $message; $message = '' }
      }
      if ($message) { Emit $message }
    } else { $text = $body.ReadToEnd(); if ($text.Trim()) { Emit $text } }
  } catch { Fail $line 'JARQA Studio bağlantısı yarıda kesildi. Yeniden dene.' }
  finally { $body.Dispose(); $answer.Dispose() }
}
