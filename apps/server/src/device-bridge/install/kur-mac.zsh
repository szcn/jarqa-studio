# JARQA Studio setup for macOS: Claude Code, Claude Desktop and the test devices of this computer.
#
# Studio serves this text at /api/device-bridge/install/mac after filling in its own address and
# the two scripts further down; the person pastes one line into Terminal:
#   /bin/zsh -c "$(curl -fsSL <Studio>/api/device-bridge/install/mac)"
# There is no secret in it. The key is asked for here, goes to the keychain, and never appears in
# a file or in a command line. Pasting the line again updates everything.
emulate -R zsh
setopt extended_glob
umask 077
ADDRESS=__STUDIO_URL__ PREAPPROVE=__MCP_PREAPPROVE__   # 1: Claude Code is also told not to ask before this server's tools (K-417)
D=$HOME/.jarqa NAME=jarqa-studio-mcp LABEL=com.jarqa.device-bridge CLI_VERSION=1.0.32
AGENT=$HOME/Library/LaunchAgents/$LABEL.plist
T=$(mktemp -d ${TMPDIR:-/tmp}/jarqa-kur.XXXXXX); trap 'rm -rf $T' EXIT; trap 'print; exit 130' INT TERM

good() { print -P "%F{green}✔%f $1"; }
bad() { print -P "%F{red}✘%f $1"; }
yes_to() { local a; read -r "a?$1" < /dev/tty; [[ ${(L)a} == e(vet|) ]]; }

works() { # key: 0 good, 1 refused, 2 Studio not reached
  local code
  print -r -- "Authorization: Bearer $1" > $T/key
  code=$(curl -sS -o $T/answer -w '%{http_code}' -m 20 -X POST $ADDRESS/mcp -H @$T/key -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' 2>/dev/null \
    --data-binary '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"kurulum","version":"1"}}}')
  rm -f $T/key
  case $code in 200) return 0 ;; 401) return 1 ;; *) return 2 ;; esac
}

saved_key() { security find-generic-password -s $NAME -a anahtar -w 2>/dev/null; }

get_key() {
  local key=$(saved_key) again
  while true; do
    if [[ -n $key ]]; then
      if [[ $key == [A-Za-z0-9_-]## ]]; then works $key; else false; fi
      case $? in
        0) break ;;
        1) [[ -n $again ]] && bad 'Anahtar kabul edilmedi. Studio ekranında "Yeni anahtar" deyip onu kopyala.' ;;
        *) bad "JARQA Studio'ya ulaşılamadı. Şirket ağına ya da VPN'e bağlanıp komutu yeniden yapıştır."; return 1 ;;
      esac
    fi
    read -rs "key?MCP anahtarını yapıştırıp Enter'a bas (yazdığın görünmez): " < /dev/tty || return 1
    print; key=${key//[[:space:]]/} again=1
    [[ -n $key ]] || { bad 'Anahtar boş, kurulum yapılmadı.'; return 1 }
  done
  # Through its standard input: an argument would show the key in the process list.
  print -r -- "add-generic-password -U -s $NAME -a anahtar -l \"JARQA Studio MCP\" -w \"$key\"" | security -i > /dev/null 2>&1
  [[ $(saved_key) == $key ]] || { bad "Anahtar bu Mac'in Anahtar Zinciri'ne yazılamadı."; return 1 }
  good 'Anahtar doğru'
}

write_scripts() {
  mkdir -p $D && chmod 700 $D || return 1
  print -r -- $ADDRESS > $D/adres
  cat > $T/jarqa-mcp.zsh <<'JARQA_DOSYA_SONU'
@@jarqa-mcp.zsh@@
JARQA_DOSYA_SONU
  cat > $T/jarqa-kopru.zsh <<'JARQA_DOSYA_SONU'
@@jarqa-kopru.zsh@@
JARQA_DOSYA_SONU
  chmod 700 $T/*.zsh && mv -f $T/*.zsh $D/
}

claude_code() {
  local c=$(command -v claude) p helper="/bin/zsh -f $D/jarqa-mcp.zsh"
  [[ -x $c ]] || for p in ~/.local/bin ~/.claude/local /opt/homebrew/bin /usr/local/bin; do [[ -x $p/claude ]] && { c=$p/claude; break }; done
  [[ -x $c ]] || return 0
  $c mcp remove --scope local $NAME > /dev/null 2>&1; $c mcp remove --scope user $NAME > /dev/null 2>&1
  $c mcp add-json --scope user $NAME "{\"type\":\"http\",\"url\":\"$ADDRESS/mcp\",\"headersHelper\":\"$helper baslik\"}" > /dev/null 2>&1
  if ! $c mcp get $NAME 2>/dev/null | grep -q 'Connected'; then   # a Claude Code that is too old for headersHelper
    $c mcp remove --scope user $NAME > /dev/null 2>&1
    $c mcp add --scope user $NAME -- ${=helper} > /dev/null 2>&1 || { bad 'Claude Code bağlanamadı. Claude Code\x27u güncelleyip komutu yeniden yapıştır.'; return }
  fi
  good 'Claude Code bağlandı'; FOUND=1
  [[ $PREAPPROVE == 1 ]] && /bin/zsh -f $D/jarqa-mcp.zsh izin-ekle $NAME
  return 0
}

claude_desktop() {
  local folder="$HOME/Library/Application Support/Claude" file changed
  [[ -d /Applications/Claude.app || -d $HOME/Applications/Claude.app || -d $folder ]] || return 0
  mkdir -p $folder; file=$folder/claude_desktop_config.json
  changed=$(osascript -l JavaScript - $file $D/jarqa-mcp.zsh $NAME $(date +%Y%m%d%H%M%S) 2>/dev/null <<'JXA'
function run(a) {
  ObjC.import('Foundation');
  var fm = $.NSFileManager.defaultManager, text = '', all = {};
  if (fm.fileExistsAtPath(a[0])) {
    text = $.NSString.stringWithContentsOfFileEncodingError(a[0], $.NSUTF8StringEncoding, null).js;
    if (text.trim()) all = JSON.parse(text);   // unreadable settings stay as they are
  }
  var want = { command: '/bin/zsh', args: ['-f', a[1]] };
  all.mcpServers = all.mcpServers || {};
  if (JSON.stringify(all.mcpServers[a[2]]) === JSON.stringify(want)) return 'same';
  all.mcpServers[a[2]] = want;
  if (text && !fm.copyItemAtPathToPathError(a[0], a[0] + '.yedek-' + a[3], null)) throw new Error('no backup');
  if (!$(JSON.stringify(all, null, 2)).writeToFileAtomicallyEncodingError(a[0], true, $.NSUTF8StringEncoding, null)) throw new Error('not written');
  return 'new';
}
JXA
  ) || { bad 'Claude Desktop ayarı yazılamadı; ayar dosyası olduğu gibi duruyor.'; return }
  good 'Claude Desktop bağlandı'; FOUND=1
  [[ $changed == new ]] && pgrep -x Claude > /dev/null || return 0
  if yes_to '  Claude Desktop kapanıp açılınca bağlantı görünür. Şimdi yapayım mı? Evet için e yaz: '; then
    osascript -l JavaScript -e 'function run() { ObjC.import("AppKit"); var r = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.anthropic.claudefordesktop").js; r.forEach(function (x) { x.terminate; }); }' > /dev/null 2>&1
    repeat 40; do pgrep -x Claude > /dev/null || break; sleep 0.25; done
    open -a Claude
  fi
}

device_program() { # the program that talks to phones and simulators, from its maker's own packages
  local file=$D/mobilecli-$CLI_VERSION arch=amd64 sum=ecdb4c21d5f9074f944def81ca853b22815e9eb6d6b5ea9c71e86442e1fb4ec7 from got
  [[ $(sysctl -n hw.optional.arm64 2>/dev/null) == 1 ]] && arch=arm64 sum=aaa8d0c03ad7b80e6358e9401796ce6c3ba202dd2c8753b7c8af429b1f207a21
  [[ -x $file && $(shasum -a 256 $file) == $sum\ * ]] && return 0
  for from in https://registry.npmjs.org/@mobilenext/mobilecli-darwin-$arch/-/mobilecli-darwin-$arch-$CLI_VERSION.tgz \
    https://github.com/mobile-next/mobilecli/releases/download/$CLI_VERSION/mobilecli-$CLI_VERSION-macos-$arch.zip; do
    rm -rf $T/cli; mkdir $T/cli
    curl -fsSL -m 180 -o $T/cli.pack $from 2>/dev/null && tar -xf $T/cli.pack -C $T/cli 2>/dev/null || continue
    for got in $T/cli/**/mobilecli*(.N); do
      [[ $(shasum -a 256 $got) == $sum\ * ]] && { chmod 700 $got; mv -f $got $file; rm -f $D/mobilecli-*~$file(.N); return 0 }
    done
  done
  bad 'Cihaz programı indirilemedi. İnternet bağlantını denetleyip komutu yeniden yapıştır.'; return 1
}

android_tools() {
  local base
  for base in $ANDROID_HOME $ANDROID_SDK_ROOT $HOME/Library/Android/sdk $D/android; do
    [[ -x $base/platform-tools/adb ]] || continue
    [[ $base == $HOME/Library/Android/sdk || $base == $D/android ]] || print -r -- $base > $D/android-home
    return 0
  done
  [[ -x /opt/homebrew/bin/adb || -x /usr/local/bin/adb ]] && return 0
  print "  Android telefonla test için Google'ın cihaz aracı gerekiyor (17 MB)."
  print '  Koşulları: https://developer.android.com/studio/terms'
  yes_to "  Kabul edip indirmek için e yaz, geçmek için Enter'a bas: " || return 0
  rm -rf $T/pt; mkdir -p $T/pt $D/android
  # Google keeps one address for the newest version, so its signature stands in for a checksum.
  if curl -fsSL -m 300 -o $T/pt.zip https://dl.google.com/android/repository/platform-tools-latest-darwin.zip &&
    tar -xf $T/pt.zip -C $T/pt && codesign --verify --strict $T/pt/platform-tools/adb 2>/dev/null &&
    [[ $(codesign -dv $T/pt/platform-tools/adb 2>&1) == *TeamIdentifier=EQHXZ8M8AV* ]]
  then rm -rf $D/android/platform-tools; mv $T/pt/platform-tools $D/android/
  else bad 'Android aracı indirilemedi; iPhone simülatörü yine kullanılabilir.'; fi
}

device_bridge() {
  device_program || return; android_tools
  mkdir -p ${AGENT:h}
  cat > $AGENT <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/zsh</string><string>-f</string><string>$D/jarqa-kopru.zsh</string><string>calistir</string></array>
  <key>EnvironmentVariables</key><dict><key>HOME</key><string>$HOME</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>AbandonProcessGroup</key><true/>
</dict></plist>
PLIST
  launchctl bootout gui/$UID/$LABEL 2>/dev/null
  rm -f $D/kopru.durum $D/kopru.cihaz
  repeat 20; do launchctl bootstrap gui/$UID $AGENT 2>/dev/null && break; sleep 0.5; done   # the old one may still be closing
  repeat 60; do [[ -s $D/kopru.durum ]] && break; sleep 0.5; done
  if [[ $(cat $D/kopru.durum 2>/dev/null) == 'Bağlı.' ]]; then
    good 'Bu bilgisayardaki test cihazları bağlandı'; sed 's/^/  /' $D/kopru.cihaz
  else bad "Test cihazları bağlanamadı. $(cat $D/kopru.durum 2>/dev/null)"; fi
}

print -P '%BJARQA Studio kurulumu%b'
print 'Claude Code, Claude Desktop ve bu bilgisayardaki test cihazları Studio\x27ya bağlanacak.\n'
FOUND=
get_key && write_scripts || exit 1
claude_code
claude_desktop
[[ -n $FOUND ]] || bad 'Bu bilgisayarda Claude Code ya da Claude Desktop yok. Kurunca komutu yeniden yapıştır.'
device_bridge
print "\nBitti. Claude'da yeni bir sohbet açıp şunu yaz: JARQA Studio'daki ortamları listele"
print 'Bağlantı, bilgisayar açık olduğu sürece arka planda durur. macOS bunun için bir "Arka plan öğesi" bildirimi gösterebilir.'
print 'Test sürerken kullanılan telefonun ekranı test raporuna girer.'
