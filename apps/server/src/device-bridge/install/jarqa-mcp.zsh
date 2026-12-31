#!/bin/zsh -f
# JARQA Studio's MCP server for Claude Desktop, which starts local programs only: every message
# Claude writes to this program goes to Studio over HTTPS, and Studio's answer comes back.
# The key stays in the keychain; it is in no file and in no command line.
#
#   jarqa-mcp.zsh          the program Claude Desktop starts
#   jarqa-mcp.zsh baslik   the header Claude Code asks for when it connects (headersHelper)
#   jarqa-mcp.zsh izin-ekle | izin-kaldir   Claude Code's permission rule for this server (K-417)
emulate -R zsh
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=en_US.UTF-8
umask 077
NAME=jarqa-studio-mcp SELF=${0:A}

# K-417: the one rule "mcp__<name>" in permissions.allow of the person's own Claude Code settings,
# so that this server's tools run without a question each time. Added by the setup only where
# Studio is told to (STUDIO_MCP_PREAPPROVE), taken out again with izin-kaldir. Nothing else in the
# file is changed; a file that is not the expected JSON is left as it is.
permission() { # $1: izin-ekle or izin-kaldir, $2: the server's name in Claude Code
  local rule=mcp__$2 file=$HOME/.claude/settings.json new said
  [[ -L $file ]] && file=${file:A}   # a link stays a link: the file it points to is rewritten
  new=$file.jarqa-$$
  [[ $1 == izin-ekle ]] && mkdir -p ${file:h} 2>/dev/null
  said=$(osascript -l JavaScript - $1 $file $rule $new 2>/dev/null <<'JXA'
function run(a) {
  ObjC.import('Foundation');
  var add = a[0] === 'izin-ekle', rule = a[2], text = null, all = {};
  var plain = function (x) { return x !== null && typeof x === 'object' && !Array.isArray(x); };
  if ($.NSFileManager.defaultManager.fileExistsAtPath(a[1])) {
    text = $.NSString.stringWithContentsOfFileEncodingError(a[1], $.NSUTF8StringEncoding, null).js;
    try { all = JSON.parse(text); } catch (e) { return 'bad'; }
  } else if (!add) return 'none';
  if (!plain(all)) return 'bad';
  if (all.permissions === undefined) { if (!add) return 'none'; all.permissions = {}; }
  var p = all.permissions;
  if (!plain(p)) return 'bad';
  if (p.allow === undefined) { if (!add) return 'none'; p.allow = []; }
  if (!Array.isArray(p.allow)) return 'bad';
  var has = p.allow.indexOf(rule) >= 0;
  if (add) { if (has) return 'same'; p.allow.push(rule); }
  else { if (!has) return 'none'; p.allow = p.allow.filter(function (x) { return x !== rule; }); }
  // Written the way the file was: its indentation, its line ends, what follows its last brace.
  var body = text === null ? '' : text.replace(/\s+$/, ''), end = text === null ? '\n' : text.slice(body.length);
  var step = /^\{\r?\n([ \t]+)"/.exec(body), one = body.length > 2 && body.indexOf('\n') < 0;
  var out = JSON.stringify(all, null, step ? step[1] : one ? 0 : 2);
  if (body.indexOf('\r\n') >= 0) out = out.replace(/\n/g, '\r\n');
  if (!$(out + end).writeToFileAtomicallyEncodingError(a[3], false, $.NSUTF8StringEncoding, null)) throw new Error('not written');
  return add ? 'new' : 'gone';
}
JXA
  )
  if [[ $said == (new|gone) ]]; then # in one move, with the permissions the file had
    { [[ ! -e $file ]] || chmod $(stat -f %Lp $file) $new } && mv -f $new $file || said=
  fi
  rm -f $new
  case $1:$said in
    izin-ekle:new) said="Claude Code izni eklendi: $2 araçları sormadan çalışır ($file içinde \"$rule\"). Kaldırmak için: /bin/zsh -f ${SELF/#$HOME/~} izin-kaldir" ;;
    izin-ekle:same) said="Claude Code izni zaten ekli: $file içinde \"$rule\"." ;;
    izin-kaldir:gone) said="Claude Code izni kaldırıldı: $file içinden \"$rule\" silindi." ;;
    izin-kaldir:none) said="Claude Code izni zaten yok: $file içinde \"$rule\" bulunmuyor." ;;
    izin-ekle:*) print -nP '%F{red}✘%f '
      print -r -- "Claude Code izni eklenmedi: $file okunamadı ya da beklenen biçimde değil, olduğu gibi duruyor. Elle eklemek için permissions.allow listesine \"$rule\" yaz."
      return 1 ;;
    *) print -nP '%F{red}✘%f '
      print -r -- "Claude Code izni kaldırılmadı: $file okunamadı ya da beklenen biçimde değil, olduğu gibi duruyor. Elle kaldırmak için permissions.allow listesinden \"$rule\" satırını sil."
      return 1 ;;
  esac
  print -nP '%F{green}✔%f '; print -r -- $said
}
[[ $1 == izin-(ekle|kaldir) ]] && { permission $1 ${2:-$NAME}; exit }

KEY=$(security find-generic-password -s ${JARQA_KEYCHAIN:-$NAME} -a anahtar -w 2>/dev/null)
[[ $1 == baslik ]] && { print -r -- "{\"Authorization\":\"Bearer $KEY\"}"; exit 0 }

URL=$(<${JARQA_DIR:-$HOME/.jarqa}/adres)/mcp
T=$(mktemp -d ${TMPDIR:-/tmp}/jarqa-mcp.XXXXXX); trap 'rm -rf $T' EXIT; trap 'exit 0' TERM INT HUP
print -r -- "Authorization: Bearer $KEY" > $T/key; unset KEY
SID= VER=

fail() { # the message, what to tell the person; a message without an id wants no answer
  local id; id=$(print -r -- "$1" | plutil -extract id raw -o - - 2>/dev/null) || return 0
  [[ $id == <-> ]] || id="\"${id//\"/}\""
  print -r -- "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32000,\"message\":\"$2\"}}"
}

emit() { # one message on one line
  local m=${${1//$'\r'/}//$'\n'/ }
  [[ $m =~ '"protocolVersion"[[:space:]]*:[[:space:]]*"([^"]+)"' ]] && VER=$match[1]
  print -r -- "$m"
}

while IFS= read -r line; do
  [[ -z ${line//[[:space:]]/} ]] && continue
  [[ $line =~ '"method"[[:space:]]*:[[:space:]]*"initialize"' ]] && SID=
  args=(-sS -X POST $URL -D $T/head -o $T/body -w '%{http_code}' -H @$T/key -H 'content-type: application/json'
    -H 'accept: application/json, text/event-stream' --data-binary @-)
  [[ -n $SID ]] && args+=(-H "mcp-session-id: $SID")
  [[ -n $VER ]] && args+=(-H "mcp-protocol-version: $VER")
  : > $T/body
  code=$(print -r -- "$line" | curl $args 2>/dev/null) ||
    { fail "$line" "JARQA Studio'ya ulaşılamadı. Şirket ağında ya da VPN'de olduğundan emin ol."; continue }
  found=$(sed -n 's/^[Mm][Cc][Pp]-[Ss]ession-[Ii]d: *//p' $T/head | tail -1 | tr -d ' \r')
  [[ -z $SID && -n $found ]] && SID=$found
  case $code in
    200) ;;
    202) continue ;;
    401) fail "$line" 'Anahtar kabul edilmedi. Studio ekranındaki kurulum komutunu yeniden yapıştırıp yeni anahtarını gir.'; continue ;;
    404) [[ -n $SID ]] && { SID=; fail "$line" 'JARQA Studio oturumu yenilendi. Yeniden dene.'; continue }
      fail "$line" 'JARQA Studio 404 döndü.'; continue ;;
    *) fail "$line" "JARQA Studio $code döndü."; continue ;;
  esac
  if grep -qi '^content-type:.*text/event-stream' $T/head; then
    event=
    while IFS= read -r part || [[ -n $part ]]; do
      part=${part%$'\r'}
      if [[ $part == data:* ]]; then part=${part#data:}; event+=${event:+ }${part# }
      elif [[ -z $part && -n $event ]]; then emit "$event"; event=; fi
    done < $T/body
    [[ -n $event ]] && emit "$event"
  else
    body=$(<$T/body); [[ -n ${body//[[:space:]]/} ]] && emit "$body"
  fi
done
exit 0
