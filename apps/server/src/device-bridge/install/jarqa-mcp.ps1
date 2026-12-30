# JARQA Studio's MCP server for Claude Desktop, which starts local programs only: every message
# Claude writes to this program goes to Studio over HTTPS, and Studio's answer comes back.
# The key stays where Windows keeps it for this person (DPAPI); it is in no command line. No cmdlet
# is handed it either: many companies let PowerShell write down what cmdlets are given and print.
#
#   jarqa-mcp.ps1          the program Claude Desktop starts
#   jarqa-mcp.ps1 baslik   the header Claude Code asks for when it connects (headersHelper)
param([string]$Do)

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
