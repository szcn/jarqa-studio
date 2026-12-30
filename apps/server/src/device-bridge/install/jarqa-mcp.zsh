#!/bin/zsh -f
# JARQA Studio's MCP server for Claude Desktop, which starts local programs only: every message
# Claude writes to this program goes to Studio over HTTPS, and Studio's answer comes back.
# The key stays in the keychain; it is in no file and in no command line.
#
#   jarqa-mcp.zsh          the program Claude Desktop starts
#   jarqa-mcp.zsh baslik   the header Claude Code asks for when it connects (headersHelper)
emulate -R zsh
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=en_US.UTF-8
umask 077
KEY=$(security find-generic-password -s ${JARQA_KEYCHAIN:-jarqa-studio-mcp} -a anahtar -w 2>/dev/null)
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
