#!/bin/zsh -f
# JARQA Studio device bridge for macOS.
#
# Runs the device commands of the person's own mobile tests on this computer: on a phone at the
# end of a cable, on an Android emulator or on an iPhone simulator. It dials out to Studio (a
# long poll), opens no port, and runs nothing but the device commands in FLAGS below and the
# install of the test app that Studio keeps or found for the test. It never removes an app or its
# data, and never updates itself: a new version arrives when the person pastes the install command
# again.
#
#   jarqa-kopru.zsh calistir   the loop launchd keeps running
#   jarqa-kopru.zsh durum      what is connected and which device a test would use
#   jarqa-kopru.zsh kapat      stop it and take it out of login
#
# On a Mac with memory for two devices (16 GB and more) `calistir` only starts and watches two
# copies of this script, one for Android and one for the iPhone ("parca", not for the person).
# Each opens a session of its own with Studio and drives its own platform only, so an iPhone test
# and an Android test run at the same time. With less memory there is one session for both, and
# one test at a time.
#
# For the tests: JARQA_DIR, JARQA_KEYCHAIN, JARQA_MOBILECLI, JARQA_HEADLESS, JARQA_DEVICES (the
# only device ids the bridge may see; comma separated) and JARQA_PARALEL (1: two sessions, 0: one,
# whatever the memory).
emulate -R zsh
setopt no_monitor no_notify no_bg_nice extended_glob typeset_silent
zmodload zsh/system zsh/datetime zsh/zselect
umask 077

typeset -gr VERSION=mac/4 PROTOCOL=1 CLI_VERSION=1.0.32 SELF=${0:a}
typeset -gr DIR=${JARQA_DIR:-$HOME/.jarqa}
typeset -gr LABEL=com.jarqa.device-bridge
typeset -gr AGENT=$HOME/Library/LaunchAgents/$LABEL.plist
typeset -gr CLI=${JARQA_MOBILECLI:-$DIR/mobilecli-$CLI_VERSION}
export PATH=/usr/bin:/bin:/usr/sbin:/sbin DO_NOT_TRACK=1 MOBILEMCP_DISABLE_TELEMETRY=1 LC_ALL=en_US.UTF-8
# The device program keeps a helper process with a private socket here. A folder of its own, so
# that it never meets the helper of another copy that this person may have installed. (Each half
# of a computer that runs two tests at once has its own below this one, see "parca".)
export MOBILECLI_HOME=$DIR/mobilecli

typeset -g BASE= T= ADB= EMULATOR= SELECTED= SENT_STATE= STATUS= CLOSE= FRAMES= AWAKE= GLANCE=
typeset -gi SCANNED=0 LAST_JOB=0 PICK=0 RC=0
typeset -ga IDS PLATFORMS KINDS NAMES VERSIONS AVDS SIM_IDS SIM_NAMES START
typeset -g ANDROID=no_tools IOS=no_xcode IPHONE=false
# Set in one half of a computer that runs two tests at once: its platform, the process that started
# it, the folder both halves share, and what its lines in the log begin with.
typeset -g PART= MAIN= ROOT= TAG=

# ---------------------------------------------------------------- small helpers

log() { local now; strftime -s now '%F %T' $EPOCHSECONDS; print -r -- "$now ${TAG:+$TAG }$1" >> $DIR/kopru.log; }

trim_log() { # one at a time: a second mover would put the fresh log over the old one
  local lock
  [[ -f $DIR/kopru.log ]] || return 0
  zsystem flock -t 0 -f lock $DIR/kopru.log 2>/dev/null || return 0
  (( $(stat -f %z $DIR/kopru.log 2>/dev/null || print 0) > 500000 )) && mv -f $DIR/kopru.log $DIR/kopru.log.eski
  zsystem flock -u $lock
}

json() { # a JSON string, at most 120 characters or as many as asked
  local s=${1[1,${2:-120}]}; s=${s//\\/\\\\}; s=${s//\"/\\\"}; print -rn -- "\"${s//[[:cntrl:]]/ }\""
}

# A sleep without a process. In small steps, because zselect starts over after a signal: one long
# step would keep a bridge that was told to stop alive until the whole pause had passed.
pause() { repeat $(( $1 * 5 )) zselect -t 20; }

put() { # name, text: the whole file or the old one; the setup reads these while the bridge writes them
  # Each half has a temporary name of its own: when the lock between them cannot be had, they
  # still never write into the same file. Not the pid: such names would pile up after a kill.
  local new=$DIR/.$1${PART:+.$PART}.yeni
  print -r -- "$2" > $new && mv -f $new $DIR/$1
}

limited() { # seconds, command…: timeout(1), which macOS does not have; 124 when time ran out
  local secs=$1 flag=$T/late.$sysparams[pid].$RANDOM pid guard rc; shift
  "$@" & pid=$!
  ( pause $secs; : > $flag; kill -TERM $pid; pause 2; kill -KILL $pid ) > /dev/null 2>&1 < /dev/null & guard=$!
  wait $pid; rc=$?
  kill -TERM $guard 2>/dev/null; wait $guard 2>/dev/null
  [[ -e $flag ]] && { rm -f $flag; return 124 }
  return $rc
}

# ---------------------------------------------------------------- what may run here

# The commands @mobilenext/mobile-mcp 1.0.23 sends that may run on this computer, with the flags
# each may carry besides --device. Studio checks the same list, more strictly, before it sends.
# Not here, so refused: files, servers, accounts, web views, clipboard, install, screen video.
typeset -gA FLAGS
FLAGS=(
  'device info' ''        'device orientation' ''   'device fold' ''
  'device location' ''    'device crashes' ''       'device logs' '--limit --filter'
  'apps list' ''          'apps foreground' ''      'apps launch' ''    'apps terminate' ''
  'io tap' ''             'io doubletap' ''         'io longpress' '--duration'
  'io swipe' ''           'io drag' '--hold'        'io button' ''
  'io text' ''            'io fill' ''
  'dump ui' '--format --full'
  'screenshot' '--format --output --quality --clip --max-size --scale'
  'url' ''                'agent status' ''         'agent install' ''
)

allowed() {
  [[ $# == 1 && $1 == --version ]] && return 0
  local key=$1 a address; local -i i=2 device=0 piped=0 early=0; local -a values
  if [[ $key == devices ]]; then
    for (( ; i <= $#; i++ )); do
      case "${@[i]} ${@[i + 1]}" in
        --include-offline\ *) ;;
        --platform\ (ios|android)|--type\ (real|emulator|simulator)) i+=1 ;;
        *) return 1 ;;
      esac
    done
    return 0
  fi
  (( ${+FLAGS[$key]} )) || { key="$1 $2"; i=3 }
  (( ${+FLAGS[$key]} )) || return 1
  for (( ; i <= $#; i++ )); do
    a=${@[i]}
    case $a in
      --) values+=("${(@)@[i + 1,-1]}"); break ;;
      --device) [[ -n $SELECTED && ${@[i + 1]} == $SELECTED ]] || return 1; device+=1; i+=1 ;;
      --output) [[ $key == screenshot && ${@[i + 1]} == - ]] || return 1; piped=1; i+=1 ;;
      --*) [[ " $FLAGS[$key] " == *" $a "* ]] || return 1; [[ $a == --full ]] || i+=1 ;;
      -*) [[ $key == 'device location' && $a == -[0-9.]##,(-|)[0-9.]## ]] || return 1; values+=($a) ;;
      *) values+=("$a"); early=1 ;;
    esac
  done
  (( device == 1 )) || return 1
  case $key in
    screenshot) (( piped )) ;;
    io\ (text|fill)) (( ! early && $#values == 1 )) ;;   # text that looks like a flag stays text
    apps\ (launch|terminate)) [[ $#values == 1 && $values[1] == [A-Za-z0-9_][A-Za-z0-9._-]# ]] ;;
    url)
      address=${(L)values[1]}
      [[ $#values == 1 && $address == [a-z][a-z0-9+.-]#:* ]] || return 1
      [[ $address != (file|content|intent|javascript|data|about|view-source):* ]] || return 1
      # Seen from an emulator or a simulator these are this computer's own services.
      [[ $address != http(s|):/#(*@|)(10.0.[23].2|localhost|127.*|0.0.0.0|\[*)([:/?#]*|) ]] ;;
  esac
}

label() { # what the log says about a command; never its arguments, they can carry a password
  case "$1 $2" in
    io\ (tap|doubletap|longpress)) print dokunma ;;
    io\ (text|fill)) print yazma ;;
    io\ (swipe|drag)) print kaydırma ;;
    'io button') print tuş ;;
    'dump ui') print 'ekran okuma' ;;
    screenshot\ *) print 'ekran görüntüsü' ;;
    apps\ *) print uygulama ;;
    url\ *) print 'adres açma' ;;
    agent\ *) print 'yardımcı uygulama' ;;
    *) print cihaz ;;
  esac
}

run_cli() { # where, arguments…: leaves out and err there, returns the exit code
  local where=$1; local -i secs=60 rc; shift
  allowed "$@" || { print -rn -- 'Bu işlem köprüde izinli değil.' > $where/err; return 126 }
  case "$1 $2" in
    screenshot\ *) secs=24 ;;
    'agent install') secs=170 ;;
    'device logs') secs=8 ;;
  esac
  limited $secs $CLI "$@" < /dev/null > $where/out 2> $where/err; rc=$?
  [[ "$1 $2" == 'device logs' && $rc == 124 ]] && rc=0   # the log never ends by itself
  return $rc
}

# ---------------------------------------------------------------- devices of this computer

find_tools() {
  local base; ADB= EMULATOR=
  [[ -r $DIR/android-home ]] && ANDROID_HOME=$(<$DIR/android-home)
  for base in $ANDROID_HOME $HOME/Library/Android/sdk $DIR/android; do
    [[ -x $base/platform-tools/adb ]] || continue
    # The device program looks here first, so both use the same adb; two versions would keep
    # restarting each other's server.
    export ANDROID_HOME=$base ANDROID_SDK_ROOT=$base; ADB=$base/platform-tools/adb
    [[ -x $base/emulator/emulator ]] && EMULATOR=$base/emulator/emulator
    break
  done
  if [[ -z $ADB ]]; then
    for base in /opt/homebrew/bin /usr/local/bin; do [[ -x $base/adb ]] && { ADB=$base/adb; break }; done
  fi
  PATH=${ADB:+${ADB:h}:}/usr/bin:/bin:/usr/sbin:/sbin
  # `xcrun` without a developer directory opens an installer window: look before calling it.
  unset DEVELOPER_DIR
  [[ $PART == ios ]] && ADB= EMULATOR=   # the iPhone half never calls adb or the emulator,
  [[ $PART == android ]] && return       # and the Android half never Xcode
  base=$(xcode-select -p 2>/dev/null)
  [[ $base == *.app/Contents/Developer && -d $base ]] || base=/Applications/Xcode.app/Contents/Developer
  [[ -d $base ]] && export DEVELOPER_DIR=$base
}

usable() { [[ -z $JARQA_DEVICES || ",$JARQA_DEVICES," == *",$1,"* ]]; }

running() { # id, platform, kind, name, version of every device that is on; tab separated
  local said; local -i rc
  limited 20 $CLI devices ${PART:+--platform} $PART > $T/devices.json 2> $T/devices.err < /dev/null; rc=$?
  if (( rc )); then
    # Why the device program failed, once and in this computer's own log only: the text can hold
    # a folder with the person's name, so nothing of it goes to Studio. Again when it changes.
    said=${${"$(<$T/devices.err)"%%$'\n'*}:-çıkış $rc}
    [[ -r $T/devices.said && $said == "$(<$T/devices.said)" ]] || log "cihaz programı çalışmadı: ${${said//[[:cntrl:]]/ }[1,300]}"
    print -r -- "$said" > $T/devices.said
    return 0
  fi
  rm -f $T/devices.said
  osascript -l JavaScript - $T/devices.json 2>/dev/null <<'JXA'
function run(a) {
  ObjC.import('Foundation');
  var s = $.NSString.stringWithContentsOfFileEncodingError(a[0], $.NSUTF8StringEncoding, null);
  var c = function (x) { return String(x == null ? '' : x).replace(/[\t\r\n]/g, ' ').slice(0, 120); };
  return (JSON.parse(s.js).data.devices || [])
    .filter(function (d) { return d.state === 'online'; })
    .map(function (d) { return [c(d.id), c(d.platform), d.type === 'real' ? 'phone' : c(d.type), c(d.name), c(d.version)].join('\t'); })
    .join('\n');
}
JXA
}

simulators() { # udid and name of the iPhones that could be started, newest system first
  limited 20 xcrun simctl list -j devices available > $T/simulators.json 2>/dev/null < /dev/null || return 1
  osascript -l JavaScript - $T/simulators.json 2>/dev/null <<'JXA'
function run(a) {
  ObjC.import('Foundation');
  var s = $.NSString.stringWithContentsOfFileEncodingError(a[0], $.NSUTF8StringEncoding, null);
  var all = JSON.parse(s.js).devices, out = [];
  Object.keys(all).forEach(function (r) {
    var m = /iOS-(\d+)-(\d+)/.exec(r); if (!m) return;
    all[r].forEach(function (d) { if (/^iPhone/.test(d.name)) out.push([+m[1] * 100 + +m[2], d.udid, d.name]); });
  });
  out.sort(function (x, y) { return y[0] - x[0]; });
  return out.map(function (x) { return x[1] + '\t' + x[2]; }).join('\n');
}
JXA
}

avds() { # phones only: a watch, a television or a car cannot run the app
  local name where
  for name in ${(f)"$($EMULATOR -list-avds 2>/dev/null < /dev/null)"}; do
    where=${ANDROID_AVD_HOME:-$HOME/.android/avd}/$name.ini
    [[ $name == [A-Za-z0-9._-]## && -r $where ]] || continue
    where=$(sed -n 's/^path=//p' $where)
    grep -qE '^tag\.ids?=.*(wear|tv|automotive|desktop|xr|glasses)' $where/config.ini 2>/dev/null ||
      print -r -- $name
  done
}

glance() { # cheap enough for every poll: has a device come or gone?
  [[ -n $ADB ]] && $ADB devices 2>/dev/null < /dev/null
  [[ $PART == android ]] || pgrep -x launchd_sim   # one per open simulator
}

scan() {
  local line; local -a f
  IDS=() PLATFORMS=() KINDS=() NAMES=() VERSIONS=() AVDS=() SIM_IDS=() SIM_NAMES=()
  IPHONE=false SCANNED=$EPOCHSECONDS
  for line in ${(f)"$(running)"}; do
    f=("${(@ps:\t:)line}")
    usable $f[1] && [[ -z $PART || $f[2] == $PART ]] || continue
    # An iPhone needs Apple's signing first; the simulator is used instead.
    [[ $f[2] == ios && $f[3] == phone ]] && { IPHONE=true; continue }
    IDS+=("$f[1]") PLATFORMS+=("$f[2]") KINDS+=("$f[3]") NAMES+=("$f[4]") VERSIONS+=("$f[5]")
  done
  if [[ -n $EMULATOR ]]; then
    for line in ${(f)"$(avds)"}; do usable $line && AVDS+=($line); done
  fi
  # In a half, the other platform is always "nothing here": its own half tells Studio about it,
  # and a Studio that does not know of halves never picks this one for it.
  IOS=no_xcode
  if [[ $PART == android ]]; then IOS=no_simulator
  elif [[ -n $DEVELOPER_DIR ]] && line=$(simulators); then   # installed but never opened: it fails
    IOS=no_simulator
    for line in ${(f)line}; do
      f=("${(@ps:\t:)line}")
      usable $f[1] && { SIM_IDS+=($f[1]) SIM_NAMES+=("$f[2]"); IOS=startable }
    done
  fi
  (( ${PLATFORMS[(Ie)ios]} )) && IOS=ready
  if [[ $PART == ios ]]; then ANDROID=no_device
  elif (( ${PLATFORMS[(Ie)android]} )); then ANDROID=ready
  elif (( $#AVDS )); then ANDROID=startable
  elif [[ -z $ADB ]]; then ANDROID=no_tools
  elif $ADB devices 2>/dev/null < /dev/null | grep -q $'\tunauthorized'; then ANDROID=unauthorized
  else ANDROID=no_device; fi
  GLANCE=$(glance)
}

device_json() { # index in the running list, more fields
  print -rn -- "{\"id\":$(json "$IDS[$1]"),\"platform\":$(json "$PLATFORMS[$1]"),\"kind\":$(json "$KINDS[$1]"),\"name\":$(json "$NAMES[$1]"),\"osVersion\":$(json "$VERSIONS[$1]")$2}"
}

publish() { # tells Studio and the person when something changed; the name of a starting device
  local body state starting=null; local -a parts START; local -i i PICK
  [[ -n $1 ]] && starting=$(json "$1")
  for (( i = 1; i <= $#IDS && i <= 20; i++ )); do parts+=("$(device_json $i ',"online":true')"); done
  body="{\"android\":\"$ANDROID\",\"ios\":\"$IOS\",\"starting\":$starting,\"iphonePlugged\":$IPHONE,\"devices\":[${(j:,:)parts}]}"
  [[ $body == $SENT_STATE ]] && return 0
  if [[ -z $PART ]]; then
    put kopru.cihaz "$(choose android; describe Android $ANDROID; choose ios; describe iPhone $IOS)"
  else
    [[ $PART == ios ]] && state=$IOS || state=$ANDROID
    print -r -- "$(choose $PART; describe ${${TAG#\[}%\]} $state)" > $ROOT/cihaz.$PART; merge
  fi
  curl -sS -m 15 -o /dev/null -X PUT -H @$T/session -H 'content-type: application/json' \
    --data-binary "$body" $BASE/state 2>/dev/null && SENT_STATE=$body
}

describe() { # one line for the person; Studio has its own, longer sentences
  case $2 in
    ready) print -r -- "$1: $NAMES[PICK] hazır." ;;
    startable) print -r -- "$1: $START[3], test başlayınca kendiliğinden açılır." ;;
    unauthorized) print -r -- "$1: telefon takılı ama izin vermemiş. Telefon ekranındaki soruyu onayla." ;;
    no_device|no_tools) print -r -- "$1: telefon ya da emülatör yok. Telefonunu kabloyla takıp USB hata ayıklamasını aç ya da Android Studio'dan bir sanal cihaz oluştur." ;;
    *) print -r -- "$1: simülatör yok. App Store'dan Xcode'u kurup bir kez açınca kullanılır." ;;
  esac
}

choose() { # android | ios | any; real | virtual | any; one device's id → PICK (a running device) or START (platform, id, name)
  local want=$1 kind=${2:-any} only=$3 p last; local -i i first
  local -a order=($want); [[ $want == any ]] && order=(android ios)
  [[ $want == any && -n $PART ]] && order=($PART)   # a half has one platform only
  PICK=0 START=()
  if [[ -n $only ]]; then
    PICK=${IDS[(Ie)$only]}; (( PICK )) && return
    i=${AVDS[(Ie)$only]}; (( i )) && { START=(android $only "${only//_/ }"); return }
    i=${SIM_IDS[(Ie)$only]}; (( i )) && START=(ios $only "$SIM_NAMES[i]")
    return
  fi
  # A phone may be somebody's own: a test that was asked for on an emulator never goes there.
  [[ $kind == virtual ]] || for p in $order; do for (( i = 1; i <= $#IDS; i++ )); do
    [[ $PLATFORMS[i] == $p && $KINDS[i] == phone ]] && { PICK=$i; return }
  done; done
  [[ $kind == real && $want != ios ]] && return
  for p in $order; do
    first=0 last=; [[ -r $DIR/son-$p ]] && last=$(<$DIR/son-$p)
    for (( i = 1; i <= $#IDS; i++ )); do
      [[ $PLATFORMS[i] == $p && $KINDS[i] != phone ]] || continue
      [[ $IDS[i] == $last ]] && { PICK=$i; return }
      (( first )) || first=$i
    done
    (( first )) && { PICK=$first; return }
  done
  for p in $order; do
    last=; [[ -r $DIR/son-$p ]] && last=$(<$DIR/son-$p)
    if [[ $p == android ]] && (( $#AVDS )); then
      i=${AVDS[(Ie)$last]}; (( i )) || i=1; START=(android $AVDS[i] "${AVDS[i]//_/ }"); return
    elif [[ $p == ios ]] && (( $#SIM_IDS )); then
      i=${SIM_IDS[(Ie)$last]}; (( i )) || i=1; START=(ios $SIM_IDS[i] "$SIM_NAMES[i]"); return
    fi
  done
}

serial_of() { # a device's id → what adb calls it; an emulator's id is its name, read as the device program does
  local s
  for s in ${(f)"$($ADB devices 2>/dev/null < /dev/null | awk '$2 == "device" { print $1 }')"}; do
    [[ $s == $1 ]] ||
      [[ $s == emulator-* && $($ADB -s $s shell getprop ro.boot.qemu.avd_name 2>/dev/null < /dev/null | tr -d '\r') == $1 ]] || continue
    print -r -- $s; return 0
  done
  return 1
}

studio_dns() { # the servers that a VPN gave this Mac for Studio's own domain only; none without one
  # An emulator asks the general servers, which do not know the company's names as this Mac does.
  scutil --dns 2>/dev/null < /dev/null | awk -v host=.${${${BASE#*://}%%/*}%%:*} '
    /for scoped queries/ { exit }
    /^resolver / { domain = "" }
    $1 == "domain" { domain = "." $3 }
    /^ *nameserver/ && domain != "" && $3 ~ /^[0-9.]+$/ && !seen[$3]++ &&
      substr(host, length(host) - length(domain) + 1) == domain { print $3 }' | head -4 | paste -sd, -
}

start_android() { # avd, seconds
  local serial dns=$(studio_dns); local -i until=$(( EPOCHSECONDS + $2 ))
  [[ -n $dns ]] && log "$1 VPN'in DNS'iyle açılıyor"
  # Through a second shell, so that the emulator is nobody's child and outlives the bridge.
  ( $EMULATOR -avd $1 ${dns:+-dns-server} $dns ${JARQA_HEADLESS:+-no-window} ${JARQA_HEADLESS:+-no-audio} > /dev/null 2>&1 < /dev/null & )
  while (( EPOCHSECONDS < until )); do
    pause 2
    serial=$(serial_of $1) &&
      [[ $($ADB -s $serial shell getprop sys.boot_completed 2>/dev/null < /dev/null | tr -d '\r') == 1 ]] && return 0
  done
  return 1
}

start_ios() { # udid, seconds
  xcrun simctl boot $1 > /dev/null 2>&1 < /dev/null
  [[ -n $JARQA_HEADLESS ]] || open -g $DEVELOPER_DIR/Applications/Simulator.app > /dev/null 2>&1
  limited $2 xcrun simctl bootstatus $1 > /dev/null 2>&1 < /dev/null
}

prepare() { # where the answer goes, platform, kind, one device's id; Studio waits 240 seconds
  local out=$1 want=$2 kind=$3 only=$4 chosen=null failed=null result; local -i until=$(( EPOCHSECONDS + 225 ))
  [[ $want == (android|ios|any) ]] || want=any
  [[ $kind == (real|virtual) ]] || kind=any
  release; find_tools; scan
  if [[ -n $PART && $want == (android|ios) && $want != $PART ]]; then
    # The other platform belongs to the other half: no device from here, in the words this half
    # always has for it.
    PICK=0 START=(); [[ $want == ios ]] && result=$IOS || result=$ANDROID
  else choose $want $kind "$only"; fi
  if (( $#START )); then
    publish "$START[3]"; log "$START[3] açılıyor"
    start_$START[1] $START[2] 170 && scan
    PICK=${IDS[(Ie)$START[2]]}
    (( PICK )) || { result=start_failed failed=$(json "$START[3]"); log "$START[3] açılamadı" }
  fi
  if (( PICK )); then
    result=ready SELECTED=$IDS[PICK] chosen=$(device_json $PICK)
    print -rn -- $SELECTED > $DIR/son-$PLATFORMS[PICK]
    if [[ $PLATFORMS[PICK] == ios ]]; then   # the helper app, once per simulator
      limited 20 $CLI agent status --device $SELECTED > /dev/null 2>&1 < /dev/null ||
        limited $(( until - EPOCHSECONDS )) $CLI agent install --device $SELECTED > /dev/null 2>&1 < /dev/null
    fi
    caffeinate -is -w $$ > /dev/null 2>&1 < /dev/null & AWAKE=$!
    frames & FRAMES=$!
    log "test başladı: $NAMES[PICK]"
  elif [[ -z $result ]]; then
    [[ $want == ios ]] && result=$IOS || result=$ANDROID
    [[ $kind == virtual && $result == (ready|unauthorized) ]] && result=no_emulator
    [[ $kind == real && $want != ios && $result != unauthorized ]] && result=no_phone
    [[ -n $only ]] && result=device_gone
  fi
  print -rn -- "{\"status\":\"$result\",\"device\":$chosen,\"failed\":$failed,\"android\":\"$ANDROID\",\"ios\":\"$IOS\",\"iphonePlugged\":$IPHONE}" > $out
  publish
}

release() { # the test ended: the device stays as it is, the computer may sleep again
  [[ -n $FRAMES ]] && kill $FRAMES 2>/dev/null
  [[ -n $AWAKE ]] && kill $AWAKE 2>/dev/null
  [[ -n $SELECTED ]] && { log 'test bitti'; trim_log }
  SELECTED= FRAMES= AWAKE=
}

# ---------------------------------------------------------------- the test app

app() { # where, id, sha256, platform, package: that file on the chosen device; Studio waits 900 seconds
  local where=$1 sum=$3 package=$5 kind=apk result=installed reason= detail= serial= at file mark
  local -i until=$(( EPOCHSECONDS + 850 ))
  [[ -n $SELECTED && $2 == [A-Za-z0-9_-](#c1,64) && $sum == [a-f0-9](#c64) && $4 == $PLATFORMS[${IDS[(Ie)$SELECTED]}] &&
    $package == [A-Za-z0-9_][A-Za-z0-9._-](#c0,199) ]] || { print -rn -- 'Bu işlem köprüde izinli değil.' > $where/err; return 126 }
  [[ $4 == ios ]] && kind=zip
  file=$DIR/uygulama/$sum.$kind mark=$DIR/kurulu/${SELECTED//[^A-Za-z0-9._-]/_}.$package
  mkdir -p $file:h $mark:h
  if [[ $kind == apk ]] && ! serial=$(serial_of $SELECTED); then
    reason=other detail='Cihaz bağlı değil.'
  elif at=$(place); [[ -n $at && -r $mark && $(<$mark) == "$sum $at" ]]; then
    result=present
  else
    fetch $2 && put_on && print -rn -- "$sum $(place)" > $mark && detail=${${at:+kept}:-new}
  fi
  [[ -n $reason ]] && result=failed
  log "test uygulaması $package: $result${reason:+, $reason}${detail:+ (${detail[1,200]})}"
  print -rn -- "{\"status\":\"$result\",\"reason\":${${reason:+\"$reason\"}:-null},\"detail\":$(json "$detail" 200)}" > $where/out
}

# The four below work on the variables of app.

place() { # where the device keeps the app and since when: every install, by anybody, changes it
  if [[ -n $serial ]]; then
    limited 20 $ADB -s $serial shell dumpsys package $package 2>/dev/null < /dev/null | tr -d '\r' |
      grep -m2 -E '^ *(codePath|lastUpdateTime)='
  else limited 20 xcrun simctl get_app_container $SELECTED $package app 2>/dev/null < /dev/null; fi
}

intact() { [[ -f $1 && $(shasum -a 256 $1) == $sum\ * ]]; }

fetch() { # id: the file, whole, from Studio or from an earlier test
  # A half tidies up its own kind of file only: the other half may be fetching right now.
  local mine='*'; local -i began=$EPOCHSECONDS
  [[ -n $PART ]] && mine="*.$kind"
  intact $file && { touch $file; return 0 }
  rm -f $file $file:h/${~mine}.part(N)
  limited $(( until - EPOCHSECONDS - 180 )) curl -fsS --connect-timeout 10 -y 30 --retry 2 --retry-delay 2 \
    --retry-all-errors -o $file.part -H @$T/session $BASE/apps/$1 > /dev/null 2> $T/app.log < /dev/null
  case $? in
    0) intact $file.part || reason=checksum ;;
    23) reason=other detail='Bilgisayarda yer kalmamış.' ;;
    124) reason=download detail='İndirme zamanında bitmedi.' ;;
    *) reason=download detail=$(tail -1 $T/app.log) ;;
  esac
  [[ -n $reason ]] && { rm -f $file.part; return 1 }
  mv -f $file.part $file; rm -f $file:h/${~mine}(.Nom[4,-1])
  log "test uygulaması indirildi: $(( $(stat -f %z $file) / 1000000 )) MB, $(( EPOCHSECONDS - began )) sn"
}

put_on() { # adb and simctl themselves: both name the cause of a failure, the device program loses it
  local text; local -i rc; local -a found
  if [[ -n $serial ]]; then
    limited $(( until - EPOCHSECONDS )) $ADB -s $serial install -r -t -d $file > $T/app.log 2>&1 < /dev/null; rc=$?
  else
    mkdir $T/app; limited $(( until - EPOCHSECONDS )) ditto -x -k $file $T/app > /dev/null 2>&1 < /dev/null
    found=($T/app/(^__MACOSX/)#*.app(N/)); print 'Zip dosyası açılamadı ya da içinde .app yok.' > $T/app.log; rc=1
    [[ -n $found ]] && { limited $(( until - EPOCHSECONDS )) xcrun simctl install $SELECTED $found[1] > $T/app.log 2>&1 < /dev/null; rc=$? }
    rm -rf $T/app
  fi
  text=${(j: :)${(f)"$(<$T/app.log)"}}
  (( rc == 0 )) && [[ $text != *Failure\ \[* ]] && return 0
  detail=${${${text##*Failure \[}%%\]*}##*failed to install $file:[ ]#}
  detail=${${${${detail#An error *code=<->\): }%%(Underlying error|[[:space:]]##at com.android)*}//$file/uygulama}//$HOME/"~"}
  case $text in
    *INSTALL_FAILED_(UPDATE|SHARED_USER)_INCOMPATIBLE*) reason=signature ;;
    *VERSION_DOWNGRADE*) reason=older ;;
    *INSTALL_FAILED_(USER_RESTRICTED|ABORTED|VERIFICATION_)*|*'User restriction'*) reason=user_restricted ;;
    *INSUFFICIENT_STORAGE*|*'not enough space'*|*'No space left'*) reason=space ;;
    *INSTALL_FAILED_(OLDER_SDK|DEPRECATED_SDK|MISSING_)*|*'minimum OS version'*) reason=system
      [[ $text =~ '#([0-9]+)[^#]*#([0-9]+)' ]] && detail="en az Android API $match[1] istiyor, cihazda API $match[2] var"
      [[ $text =~ 'Have ([0-9.]+); need ([0-9.]+)' ]] && detail="en az iOS $match[2] istiyor, cihazda iOS $match[1] var" ;;
    *(NO_MATCHING_ABIS|CPU_ABI_INCOMPATIBLE)*|*'CPU architecture'*) reason=abi detail='işlemci türü uymuyor' ;;
    *) reason=other; (( rc == 124 )) && reason=timeout detail='' ;;
  esac
  return 1
}

# ---------------------------------------------------------------- talking to Studio

computer_id() { # the same after a reinstall, different on a computer cloned from this one; "ios": of its iPhone half
  local uuid=$(ioreg -rd1 -c IOPlatformExpertDevice | awk -F'"' '/IOPlatformUUID/ { print $4 }')
  print -rn -- "$uuid $USERNAME${1:+ $1}" | shasum -a 256 | cut -c1-32
}

open_session() { # 0 open, 1 no answer, 2 the key was refused, 3 this bridge is too old, 4 too many computers
  local key code body token id=$(computer_id) part=
  # The Android half keeps the computer's own id, so that the computer Studio already knows does
  # not turn into a second one; the iPhone half has an id of its own.
  [[ -n $PART ]] && part=",\"part\":{\"of\":\"$id\",\"platform\":\"$PART\"}"
  [[ $PART == ios ]] && id=$(computer_id ios)
  key=$(security find-generic-password -s ${JARQA_KEYCHAIN:-jarqa-studio-mcp} -a anahtar -w 2>/dev/null)
  [[ -n $key ]] || return 2
  print -r -- "Authorization: Bearer $key" > $T/key; unset key
  body="{\"protocol\":$PROTOCOL,\"bridge\":\"$VERSION\",\"computerId\":\"$id\",\"computer\":$(json "$(scutil --get ComputerName 2>/dev/null || hostname -s)"),\"os\":\"macos\",\"osVersion\":\"$(sw_vers -productVersion)\",\"mobilecli\":\"$CLI_VERSION\"$part}"
  code=$(curl -sS -m 20 -o $T/session.json -w '%{http_code}' -H @$T/key -H 'content-type: application/json' \
    --data-binary "$body" $BASE/sessions 2>/dev/null)
  rm -f $T/key
  # A gateway in front of Studio can answer 401 or 403 too, for example with the VPN off. Only
  # Studio's own answer, with its error code, means that the key is no longer good.
  if [[ $code == (401|409|426) && -n $(plutil -extract error.code raw -o - $T/session.json 2>/dev/null) ]]; then
    case $code in 401) return 2 ;; 426) return 3 ;; 409) return 4 ;; esac
  fi
  [[ $code == 20[01] ]] && token=$(plutil -extract session raw -o - $T/session.json 2>/dev/null)
  rm -f $T/session.json
  [[ $token == [A-Za-z0-9_-]## ]] || return 1
  print -r -- "Authorization: Bearer $token" > $T/session
  SENT_STATE=
}

# Posts the finished job (if there is one) and waits for the next, on one connection: every
# extra connection would cost the device command two more round trips.
exchange() { # lane, where, finished id, exit code → $where/next holds the codes and the job
  local where=$2; local -a post
  [[ -n $3 ]] && post=(-m 60 -o /dev/null -w '%{http_code}\n' -X POST -H @$T/session
    -H 'content-type: application/octet-stream' -H 'expect:' -H "x-exit: $4"
    -H "x-stderr: $(head -c 600 $where/err | base64)" --data-binary @$where/out
    $BASE/results/$3 --next)
  curl -sS $post -sS -m 35 -H @$T/session -w '\n%{http_code}' "$BASE/next?lane=$1" > $where/next 2>/dev/null < /dev/null &
  wait $!
}

decode() { # b<base64>… → reply; the dot keeps newlines at the end of a value
  local x v; reply=()
  for x in "$@"; do v=$(print -rn -- ${x#b} | base64 -D; print -n .); reply+=("${v%.}"); done
}

serve() { # one lane until its session ends: 0 closed by Studio, 1 connection lost, 2 session over
  local lane=$1 where=$2 id= took; local -a answer words reply; local -i code failures=0; local -F began
  : > $where/out; : > $where/err
  while true; do
    exchange $lane $where "$id" $RC
    answer=("${(@f)$(<$where/next)}")
    if [[ -n $id ]]; then
      [[ $answer[1] == (2*|4*) ]] && id=      # 404: Studio stopped waiting for this one
      answer=("${(@)answer[2,-1]}")
    fi
    code=${answer[-1]:-0} words=(${(s: :)answer[1]})
    # A sign-in page on the way can answer 200 too: a job is an id and a word, anything else no answer.
    [[ $code == 200 && "$words[1] $words[2]" != [A-Za-z0-9_-]##\ [a-z]## ]] && code=0
    case $code in
      200) failures=0 id=$words[1] ;;
      204) failures=0; [[ $lane == action ]] && idle; continue ;;
      401) return 2 ;;
      *) (( ++failures > 5 )) && return 1; pause $(( failures * 2 )); continue ;;
    esac
    began=$EPOCHREALTIME RC=0
    : > $where/out; : > $where/err
    decode "${(@)words[3,-1]}"
    case $words[2] in
      cli)
        run_cli $where "${reply[@]}"; RC=$?
        printf -v took '%.2f' $(( EPOCHREALTIME - began ))
        [[ $lane == action ]] && log "$(label $reply[1] $reply[2]) $took sn${${RC:#0}:+, çıkış $RC}" ;;
      prepare) [[ $lane == action ]] && prepare $where/out "${(@)reply[1,3]}" ;;
      app) [[ $lane == action ]] && { app $where "${(@)reply[1,4]}"; RC=$? } ;;
      release) release ;;
      close) CLOSE=$reply[1]; return 0 ;;
      *) RC=125; print -rn -- 'Köprü bu işi tanımıyor.' > $where/err ;;
    esac
    LAST_JOB=$EPOCHSECONDS
  done
}

frames() { # the live picture has its own lane, so a touch never waits for it
  trap - INT HUP; trap 'pkill -P $sysparams[pid]; exit 0' TERM
  while kill -0 $$ 2>/dev/null; do serve frame $T/frame; pause 3; done
}

idle() { # after every poll that brought nothing
  orphan && leave
  [[ -n $SELECTED ]] && { (( EPOCHSECONDS - LAST_JOB > 900 )) && release; return }   # Studio went away mid-test
  [[ $(glance) == $GLANCE ]] && (( EPOCHSECONDS - SCANNED < 600 )) && return
  find_tools; scan; publish
}

# ---------------------------------------------------------------- the loop and its commands

retire() { rm -f $AGENT $DIR/uygulama/*(.N); }   # not started again; the kept app files go too

tell() {
  [[ $1 == $STATUS ]] || log "$1"; STATUS=$1
  [[ -z $PART ]] && { put kopru.durum "$1"; return }
  print -r -- "$1" > $ROOT/durum.$PART; merge
}

# The two files the person and the setup read stay one each. "Bağlı." once both halves are
# connected and have told about their devices; before that the sentence of the half that is not.
merge() {
  local lock p line first=; local -i all=1; local -a lines
  zsystem flock -t 2 -f lock $ROOT/yaz 2>/dev/null   # the other half may be writing right now
  for p in android ios; do
    [[ -r $ROOT/cihaz.$p ]] && lines+=("$(<$ROOT/cihaz.$p)")
    [[ -s $ROOT/durum.$p ]] || { all=0; continue }
    line=$(<$ROOT/durum.$p); [[ $line == 'Bağlı.' || -n $first ]] || first=$line
  done
  if [[ -n $first ]]; then put kopru.durum "$first"; elif (( all )); then put kopru.durum 'Bağlı.'; fi
  (( $#lines )) && put kopru.cihaz "${(F)lines}"
  [[ -n $lock ]] && zsystem flock -u $lock
}

# A half whose starter is gone (killed, so it could not say so) ends by itself: the next bridge
# starts halves of its own. Its parent is then no longer the starter; that the starter's number
# is alive says nothing, another process may have it by now. Asked by the half itself only: in a
# subshell the parent is the half.
orphan() { [[ -n $PART ]] && (( sysparams[pid] == $$ && sysparams[ppid] != MAIN )); }

# The device program's helper listens on a socket in its folder, and a socket's path may be 103
# bytes at most: the bridge's folder up to 81 bytes, up to 73 where the computer runs in halves.
socket_fits() { setopt local_options no_multibyte; (( ${#MOBILECLI_HOME} + ${#:-/daemon.sock} <= 103 )); }

leave() { # "bilerek": Studio itself told this half to stop for good; the other half then stops too
  local -a rest
  trap - TERM INT HUP
  release
  [[ -s $T/session ]] && curl -sS -m 3 -o /dev/null -X DELETE -H @$T/session $BASE/sessions/current 2>/dev/null
  ( $CLI daemon stop > /dev/null 2>&1 < /dev/null & )   # not waited for: this runs inside a signal handler
  pkill -P $$
  [[ -n $PART && $1 == bilerek ]] && : > $ROOT/bitti.$PART
  [[ -n $T ]] && rm -rf $T
  if orphan; then rest=($ROOT/(android|ios)(N/)); (( $#rest )) || rm -rf $ROOT; fi   # the last one turns off the light
  exit 0   # launchd starts it again only after a crash, and at the next login
}

loop() {
  local lock
  mkdir -p $DIR; : >> $DIR/kopru.kilit
  zsystem flock -t 0 -f lock $DIR/kopru.kilit 2>/dev/null || { print 'Köprü zaten çalışıyor.'; return 0 }
  [[ -r $DIR/adres && -x $CLI ]] || { print 'Kurulum eksik. Studio ekranındaki komutu yeniden yapıştır.'; return 0 }
  BASE=$(<$DIR/adres)/api/device-bridge
  orphans
  rm -rf ${TMPDIR:-/tmp}/jarqa-kopru.*(N/U)   # left by a bridge that was cut off; only one runs at a time
  T=$(mktemp -d ${TMPDIR:-/tmp}/jarqa-kopru.XXXXXX) || return 1
  if parallel; then halves; fi   # does not come back
  trap leave TERM INT HUP
  trim_log
  connect
}

parallel() { # memory for an emulator and a simulator at the same time
  [[ $JARQA_PARALEL == [01] ]] && return $(( ! JARQA_PARALEL ))
  (( ${$(sysctl -n hw.memsize 2>/dev/null):-0} >= 16000000000 ))
}

orphans() { # halves that outlived a killed bridge would take their sessions back from the new ones
  local p; local -a found
  [[ -r $DIR/kopru.parca ]] || return 0
  for p in ${(f)"$(<$DIR/kopru.parca)"}; do
    [[ $p == <-> && $(ps -o command= -p $p 2>/dev/null) == *' parca '(android|ios)' '* ]] && found+=($p)
  done
  rm -f $DIR/kopru.parca
  (( $#found )) || return 0
  kill -TERM $found 2>/dev/null
  repeat 30; do
    for p in $found; do kill -0 $p 2>/dev/null || found=(${found:#$p}); done
    (( $#found )) || return 0
    zselect -t 10
  done
  kill -KILL $found 2>/dev/null
}

# Starts the two halves and watches them. A half that crashed is started again. A half that
# Studio told to stop for good (the key, the version, "Bağlantıyı kes") leaves a note: the other
# half hears the same from Studio and ends with its own answer, then this process ends too.
halves() {
  local last; local -a names=(android ios) pid=('' '') due=(0 0) wait_for=(2 2) born=(0 0); local -i i
  ROOT=$T; : > $ROOT/yaz
  trap stop TERM INT HUP
  trim_log
  while true; do
    for i in 1 2; do
      if [[ -z $pid[i] ]]; then
        (( EPOCHSECONDS < due[i] )) && continue
        rm -rf $ROOT/$names[i]; mkdir $ROOT/$names[i]
        /bin/zsh -f $SELF parca $names[i] $ROOT $$ &
        last=$!; pid[i]=$last born[i]=$EPOCHSECONDS   # "pid[i]=$!" would keep the two characters
        put kopru.parca "${(F)pid}"
      elif ! kill -0 $pid[i] 2>/dev/null; then
        wait $pid[i] 2>/dev/null
        if [[ -e $ROOT/bitti.$names[i] ]]; then
          repeat 100; do kill -0 $pid[3-i] 2>/dev/null || break; zselect -t 10; done   # not for ever, though
          stop
        fi
        log "$names[i] parçası beklenmedik biçimde kapandı, yeniden başlatılıyor"
        pid[i]=
        (( EPOCHSECONDS - born[i] > 60 )) && wait_for[i]=2
        (( due[i] = EPOCHSECONDS + wait_for[i], wait_for[i] = wait_for[i] < 60 ? wait_for[i] * 2 : 60 ))
      fi
    done
    zselect -t 20
  done
}

stop() { # told to end (launchd, "kapat", logout): both halves say so to Studio, nothing stays behind
  trap - TERM INT HUP
  pkill -TERM -P $$
  repeat 30; do pgrep -P $$ > /dev/null || break; zselect -t 10; done
  pkill -KILL -P $$
  rm -rf $ROOT; rm -f $DIR/kopru.parca
  exit 0
}

connect() { # a session with Studio, again and again; for the whole computer or for one half
  local -i wait_for=2 opened lost
  socket_fits || log "Klasör yolu çok uzun, cihaz programı çalışamaz: $MOBILECLI_HOME"
  while true; do
    orphan && leave
    mkdir -p $T/action $T/frame
    open_session
    case $? in
      1) tell 'Studio yanıt vermiyor. VPN açık mı? Yeniden deniyorum.'
        # Studio keeps a running test for 90 seconds: the tries stay close until then, after that
        # the test is over here too, or this computer would never sleep again.
        [[ -n $SELECTED ]] && { (( EPOCHSECONDS - lost > 60 )) && release || wait_for=4 }
        pause $wait_for; (( wait_for = wait_for < 60 ? wait_for * 2 : 60 )); continue ;;
      2) tell 'Anahtar kabul edilmedi. Studio ekranındaki komutu yeniden yapıştırıp yeni anahtarını gir.'; leave bilerek ;;
      3) tell 'Köprünün yeni sürümü var. Studio ekranındaki komutu yeniden yapıştır.'; leave bilerek ;;
      4) tell 'Bu anahtarla en çok 5 bilgisayar bağlanabilir. Studio ekranından birinin bağlantısını kes.'
        pause 60; continue ;;
    esac
    opened=$EPOCHSECONDS CLOSE= LAST_JOB=$EPOCHSECONDS
    find_tools; scan; publish
    tell 'Bağlı.'
    serve action $T/action
    case $CLOSE in
      key_revoked) retire; tell 'Anahtar Studio ekranından kaldırıldı, köprü kapandı.'; leave bilerek ;;
      stopped) retire; tell 'Bağlantı Studio ekranından kesildi, köprü kapandı.'; leave bilerek ;;
      shutdown) release; tell 'Studio yeniden başlıyor.' ;;
    esac
    lost=$EPOCHSECONDS   # some 30 seconds after the last answer: serve has tried again by itself
    # A session that ends at once must not turn into a storm of new ones.
    (( lost - opened > 60 )) && wait_for=2
    pause $wait_for; (( wait_for = wait_for < 60 ? wait_for * 2 : 60 ))
  done
}

case ${1:-durum} in
  calistir) loop ;;
  durum) cat $DIR/kopru.durum $DIR/kopru.cihaz 2>/dev/null || print 'Köprü henüz çalışmadı.' ;;
  kapat)
    launchctl bootout gui/$UID/$LABEL 2>/dev/null; retire; rm -f $DIR/kopru.cihaz $DIR/kopru.parca
    print 'Köprü kapatıldı. Yeniden açmak için Studio ekranındaki komutu yapıştır.' | tee $DIR/kopru.durum ;;
  parca)   # one half, started by "calistir": platform, the folder of both halves, the starter's process id
    [[ $2 == (android|ios) && $3:t == jarqa-kopru.* && -d $3/$2 && $4 == <-> && -r $DIR/adres ]] || exit 2
    PART=$2 ROOT=$3 MAIN=$4 T=$3/$2 BASE=$(<$DIR/adres)/api/device-bridge
    [[ $PART == ios ]] && TAG='[iPhone]' || TAG='[Android]'
    # Measured with the real program on an emulator and a simulator: one helper serves both
    # without an error or a delay, but a half that ends stops it, and the command the other half
    # is running just then fails. A helper each costs one more process of about 20 MB.
    export MOBILECLI_HOME=$DIR/mobilecli/$PART; mkdir -p $MOBILECLI_HOME
    trap leave TERM INT HUP
    connect ;;
  yalniz-tanimlar) ;;   # the tests load the functions without running anything
  *) print "Kullanım: ${0:t} calistir | durum | kapat"; exit 2 ;;
esac
