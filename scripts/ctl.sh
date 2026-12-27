#!/system/bin/sh
# yamabiko_ksu 统一控制接口：service.sh / action.sh / KernelSU WebUI 共用。
PATH=/data/adb/ksu/bin:/data/adb/ap/bin:/system/bin:/system/xbin:/vendor/bin:/sbin:/data/adb/magisk
# Go 静态程序在 Android 上需显式指定系统 CA 目录；同时兼容 Android 14+ Conscrypt APEX 与旧版目录。
if [ -z "${SSL_CERT_DIR:-}" ]; then
  if [ -d /apex/com.android.conscrypt/cacerts ] && [ -d /system/etc/security/cacerts ]; then
    SSL_CERT_DIR=/apex/com.android.conscrypt/cacerts:/system/etc/security/cacerts
  elif [ -d /apex/com.android.conscrypt/cacerts ]; then
    SSL_CERT_DIR=/apex/com.android.conscrypt/cacerts
  elif [ -d /system/etc/security/cacerts ]; then
    SSL_CERT_DIR=/system/etc/security/cacerts
  fi
  [ -n "${SSL_CERT_DIR:-}" ] && export SSL_CERT_DIR
fi

SCRIPT_DIR=${0%/*}
MODDIR=${YAMABIKO_MODDIR:-$(CDPATH= cd "$SCRIPT_DIR/.." 2>/dev/null && pwd)}
DATA_DIR=${YAMABIKO_DATA_DIR:-/data/adb/yamabiko}
RUNTIME_DIR=${YAMABIKO_RUNTIME_DIR:-/data/local/tmp/yamabiko_ksu}
BB=${YAMABIKO_BUSYBOX:-}
if [ -z "$BB" ]; then
  for candidate in /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox /data/adb/magisk/busybox; do
    if [ -x "$candidate" ]; then BB=$candidate; break; fi
  done
fi
[ -n "$BB" ] && [ -x "$BB" ] || BB=

SCRIPT="$MODDIR/scripts/ctl.sh"
PROP_FILE="$MODDIR/module.prop"
BIN="$MODDIR/bin/yamabiko"
HELPER=${YAMABIKO_HELPER:-"$MODDIR/bin/ybhelper"}
SUMS="$MODDIR/bin/yamabiko.sha256"
CONFIG="$DATA_DIR/yamabiko.toml"
BACKUP="$DATA_DIR/yamabiko.toml.bak"
TEMPLATE="$MODDIR/config/yamabiko.toml"
SAFETY="$DATA_DIR/safety.conf"
LOG="$DATA_DIR/run.log"
PID_FILE="$DATA_DIR/yamabiko.pid"
SUP_PID_FILE="$DATA_DIR/supervisor.pid"
SUP_LOCK="$DATA_DIR/supervisor.lock"
STOP_FILE="$DATA_DIR/stop_requested"
BREAKER="$DATA_DIR/circuit_breaker"
COUNT_FILE="$DATA_DIR/boot_fail_count"
IDENTITY_FILE="$DATA_DIR/identity"
STARTED_FILE="$DATA_DIR/started_at"
OWNER_FILE="$DATA_DIR/runtime_owner"
RUNTIME_BIN="$RUNTIME_DIR/yamabiko"
RUNTIME_CONFIG="$RUNTIME_DIR/yamabiko.toml"
BASE_DESC='yamabiko 本地 SOCKS5 与原版服务/设置/Names/日志/设备面板；BoxProxy 兼容、开机保护与熔断。'

ensure_dirs() {
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR" 2>/dev/null
  [ -f "$SAFETY" ] || cp "$MODDIR/config/safety.conf" "$SAFETY"
  [ -f "$CONFIG" ] || cp "$TEMPLATE" "$CONFIG"
  chmod 600 "$SAFETY" "$CONFIG" 2>/dev/null
}

update_module_desc() {
  tag=$1
  [ -f "$PROP_FILE" ] && [ -w "$PROP_FILE" ] || return 0
  tmp="$PROP_FILE.tmp"
  awk -v desc="description=[$tag] $BASE_DESC" '
    /^description=/ { print desc; updated=1; next }
    { print }
    END { if (!updated) print desc }
  ' "$PROP_FILE" > "$tmp" 2>/dev/null && chmod 644 "$tmp" && mv "$tmp" "$PROP_FILE" 2>/dev/null || rm -f "$tmp"
}

module_version() {
  val=
  [ -r "$PROP_FILE" ] && val=$(sed -n 's/^version=//p' "$PROP_FILE" | tail -n 1 | tr -d '\r')
  [ -n "$val" ] || val=unknown
  printf '%s\n' "$val"
}

safety_value() {
  key=$1
  fallback=$2
  value=
  [ -r "$SAFETY" ] && value=$(sed -n "s/^${key}=//p" "$SAFETY" | tail -n 1 | tr -d '\r')
  [ -n "$value" ] || value=$fallback
  printf '%s\n' "$value"
}

load_safety() {
  MAX_BOOT_FAIL=$(safety_value MAX_BOOT_FAIL 3)
  AUTOSTART=$(safety_value AUTOSTART 1)
  RUN_UID=$(safety_value RUN_UID 10999)
  RUN_GID=$(safety_value RUN_GID 3003)
  ALLOW_LAN=$(safety_value ALLOW_LAN 0)
  TEST_URL=$(safety_value TEST_URL https://api.ipify.org/)
  case "$MAX_BOOT_FAIL" in 2|3|4|5) ;; *) MAX_BOOT_FAIL=3 ;; esac
  case "$AUTOSTART" in 0|1) ;; *) AUTOSTART=1 ;; esac
  case "$ALLOW_LAN" in 0|1) ;; *) ALLOW_LAN=0 ;; esac
  case "$RUN_UID" in ''|*[!0-9]*) RUN_UID=10999 ;; esac
  case "$RUN_GID" in ''|*[!0-9]*) RUN_GID=3003 ;; esac
}

write_safety() {
  tmp="$SAFETY.tmp"
  printf 'MAX_BOOT_FAIL=%s\nAUTOSTART=%s\nRUN_UID=%s\nRUN_GID=%s\nALLOW_LAN=%s\nTEST_URL=%s\n' \
    "$MAX_BOOT_FAIL" "$AUTOSTART" "$RUN_UID" "$RUN_GID" "$ALLOW_LAN" "$TEST_URL" > "$tmp"
  chmod 600 "$tmp" 2>/dev/null
  mv "$tmp" "$SAFETY"
}

json_escape() {
  printf '%s' "$1" | awk '
    BEGIN { ORS="" }
    NR > 1 { printf "\\n" }
    {
      gsub(/\\/, "\\\\")
      gsub(/"/, "\\\"")
      gsub(/\r/, "\\r")
      gsub(/\t/, "\\t")
      printf "%s", $0
    }
  '
}

json_result() {
  ok=$1
  message=$2
  if [ "$ok" = 1 ]; then first=true; else first=false; fi
  printf '{"ok":%s,"message":"%s"}\n' "$first" "$(json_escape "$message")"
}

# 不在检查函数里写入调用方的 pid。按 NUL 分隔的完整参数校验，不能靠进程名或端口杀进程。
pid_exe() {
  case "$1" in ''|0*|1|*[!0-9]*) return 1 ;; esac
  proc_exe=$(readlink "/proc/$1/exe" 2>/dev/null) || return 1
  # 免重启更新后，正在使用的旧文件已被替换。
  printf '%s\n' "${proc_exe%" (deleted)"}"
}

core_pid_alive() {
  [ "$(pid_exe "$1")" = "$RUNTIME_BIN" ] || return 1
  printf '%s\0' "$RUNTIME_BIN" -config "$RUNTIME_CONFIG" | cmp -s - "/proc/$1/cmdline" 2>/dev/null
}

sup_pid_alive() {
  case "$(pid_exe "$1")" in
    */busybox)
      [ -n "$BB" ] && printf '%s\0' "$BB" sh "$SCRIPT" __supervise | cmp -s - "/proc/$1/cmdline" 2>/dev/null ;;
    */sh|*/mksh|*/dash|*/bash|*/ash)
      printf '%s\0' sh "$SCRIPT" __supervise | cmp -s - "/proc/$1/cmdline" 2>/dev/null ;;
    *) return 1 ;;
  esac
}

# 热更新可能丢失两份 PID 文件。pgrep 只选候选者，发信号前仍须核对路径和每个参数。
module_pids() {
  for candidate in $(read_pid "$SUP_PID_FILE"; read_pid "$PID_FILE"; pgrep -f '(/scripts/ctl.sh __supervise$|/yamabiko -config )' 2>/dev/null); do
    if sup_pid_alive "$candidate" || core_pid_alive "$candidate"; then
      printf '%s\n' "$candidate"
    fi
  done | sort -un
}

read_pid() {
  file=$1
  pid=
  [ -r "$file" ] && pid=$(cat "$file" 2>/dev/null)
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  printf '%s\n' "$pid"
}

protect_oom() {
  target_pid=$1
  case "$target_pid" in ''|*[!0-9]*) return 0 ;; esac
  [ -w "/proc/$target_pid/oom_score_adj" ] && printf '%s' '-500' > "/proc/$target_pid/oom_score_adj" 2>/dev/null || true
}

detach_app_cgroup() {
  target_pid=$1
  case "$target_pid" in ''|*[!0-9]*) return 1 ;; esac
  # WebUI 从管理器进程启动时会继承 apps/uid_* cgroup；迁回根组并下调 OOM 评分后长期后台运行。
  for cg in /sys/fs/cgroup/cgroup.procs /dev/cpuset/cgroup.procs \
    /dev/cpuctl/cgroup.procs /dev/blkio/cgroup.procs /dev/freezer/cgroup.procs \
    /acct/cgroup.procs; do
    [ -w "$cg" ] && printf '%s' "$target_pid" > "$cg" 2>/dev/null || true
  done
  protect_oom "$target_pid"
  return 0
}

reset_count() {
  ensure_dirs
  printf '0\n' > "$COUNT_FILE.tmp"
  mv "$COUNT_FILE.tmp" "$COUNT_FILE"
  sync
}

rotate_log() {
  [ -f "$LOG" ] || return 0
  size=$(wc -c < "$LOG" 2>/dev/null)
  case "$size" in ''|*[!0-9]*) size=0 ;; esac
  if [ "$size" -gt 1048576 ]; then
    tail -n 400 "$LOG" > "$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG" || : > "$LOG"
  fi
  return 0
}

log_line() {
  ensure_dirs
  rotate_log
  printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >> "$LOG"
}

require_helper() {
  if [ ! -x "$HELPER" ]; then
    echo 'ybhelper 辅助工具缺失或不可执行' >&2
    return 1
  fi
}

toml_top_string() {
  key=$1
  file=${2:-$CONFIG}
  [ -r "$file" ] || return 0
  awk -v key="$key" '
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*\[/ { exit }
    $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
      line = $0
      sub("^[[:space:]]*" key "[[:space:]]*=[[:space:]]*", "", line)
      q = substr(line, 1, 1)
      if (q == "\"" || q == "\047") {
        line = substr(line, 2)
        idx = index(line, q)
        if (idx > 0) val = substr(line, 1, idx - 1)
      }
    }
    END { if (val != "") print val }
  ' "$file" 2>/dev/null
}

get_listen() {
  toml_top_string 'socks-listen' "${1:-$CONFIG}"
}

config_has_faketcp() {
  file=${1:-$CONFIG}
  transport=$(toml_top_string 'transport' "$file")
  case "$transport" in
    faketcp|faketcp-auto) return 0 ;;
  esac
  grep -Eq 'transport=faketcp(-auto)?([&#"'\'']|$)' "$file" 2>/dev/null
}

config_is_template() {
  grep -q 'REPLACE_ME' "$CONFIG" 2>/dev/null &&
    "$HELPER" check-config -config "$CONFIG" -is-template >/dev/null 2>&1
}

check_config_layout() {
  file=$1
  shift
  load_safety
  VALIDATE_ERROR=
  if ! require_helper 2>/dev/null; then
    VALIDATE_ERROR='ybhelper 辅助工具缺失或不可执行'
    return 1
  fi
  if [ "$ALLOW_LAN" = 1 ]; then
    chk_out=$("$HELPER" check-config -config "$file" -allow-lan -plain-error "$@" 2>&1)
  else
    chk_out=$("$HELPER" check-config -config "$file" -plain-error "$@" 2>&1)
  fi
  rc=$?
  if [ "$rc" -ne 0 ]; then
    msg=$(printf '%s' "$chk_out" | tr -d '\r' | tail -n 1)
    [ -n "$msg" ] || msg='配置文件校验失败'
    VALIDATE_ERROR=$msg
    return 1
  fi
  return 0
}

validate_for_start() {
  check_config_layout "$CONFIG" "$@" || return 1
  if config_is_template; then
    VALIDATE_ERROR='配置仍是 REPLACE_ME 模板，请先在 WebUI 填写服务器与密码'
    return 1
  fi
  for required_bin in "$BIN" "$HELPER"; do
    if [ ! -x "$required_bin" ]; then
      VALIDATE_ERROR="模块二进制缺失或不可执行：${required_bin##*/}"
      return 1
    fi
  done
  if [ ! -r "$SUMS" ]; then
    VALIDATE_ERROR='二进制 SHA256 校验文件缺失'
    return 1
  fi
  if ! (cd "$MODDIR/bin" && sha256sum -c "$SUMS" >/dev/null 2>&1); then
    VALIDATE_ERROR='模块二进制 SHA256 校验不匹配，拒绝启动'
    return 1
  fi
  return 0
}

restore_runtime_owner() {
  target=$1
  [ -e "$target" ] || return 0
  owner=$(cat "$OWNER_FILE" 2>/dev/null)
  case "$owner" in
    [0-9]*:[0-9]*) ;;
    *) load_safety; owner="$RUN_UID:$RUN_GID" ;;
  esac
  chown "$owner" "$target" 2>/dev/null || true
  chmod 600 "$target" 2>/dev/null || true
}

prepare_runtime() {
  owner_uid=$1
  owner_gid=$2
  mkdir -p "$RUNTIME_DIR" || return 1
  rm -f "$RUNTIME_DIR"/*.sock 2>/dev/null
  # 仅在运行副本不存在或内容变化时才拷贝 12MB 核心二进制，减少闪存重复写入。
  if [ ! -x "$RUNTIME_BIN" ] || ! cmp -s "$BIN" "$RUNTIME_BIN" 2>/dev/null; then
    cp "$BIN" "$RUNTIME_BIN.tmp" || return 1
    mv "$RUNTIME_BIN.tmp" "$RUNTIME_BIN" || return 1
  fi
  cp "$CONFIG" "$RUNTIME_CONFIG.tmp" || return 1
  mv "$RUNTIME_CONFIG.tmp" "$RUNTIME_CONFIG" || return 1
  # 同步持久目录中的本地规则列表文件（如 list,cn.txt,direct），使相对路径规则生效。
  for list_file in "$DATA_DIR"/*.txt "$DATA_DIR"/*.list; do
    [ -f "$list_file" ] || continue
    cp "$list_file" "$RUNTIME_DIR/${list_file##*/}" 2>/dev/null || true
  done
  printf '%s:%s\n' "$owner_uid" "$owner_gid" > "$OWNER_FILE"
  chmod 600 "$OWNER_FILE" 2>/dev/null
  chown -R "$owner_uid:$owner_gid" "$RUNTIME_DIR" || return 1
  chmod 700 "$RUNTIME_DIR" "$RUNTIME_BIN" || return 1
  chmod 600 "$RUNTIME_CONFIG" || return 1
}

clear_runtime() {
  # 停止时清理运行配置与 socket，保留缓存二进制与 fetched/ 规则缓存加速下次启动。
  rm -f "$RUNTIME_CONFIG" "$RUNTIME_CONFIG.tmp" "$RUNTIME_BIN.tmp" "$RUNTIME_DIR"/*.sock 2>/dev/null
  return 0
}

launch_process() {
  CHILD_PID=
  load_safety
  rotate_log
  if config_has_faketcp "$CONFIG"; then
    exec_uid=0
    exec_gid=$RUN_GID
    if [ "$exec_gid" != 0 ] && [ -z "$BB" ]; then
      exec_gid=0
    fi
    identity="root (0:$exec_gid, faketcp)"
  elif [ "$RUN_UID" = 0 ]; then
    exec_uid=0
    exec_gid=$RUN_GID
    if [ "$exec_gid" != 0 ] && [ -z "$BB" ]; then
      log_line "BoxProxy 模式需要 busybox setuidgid 设置 GID $exec_gid，当前环境缺失 busybox，拒绝退化为 0:0 以防透明代理回环"
      return 1
    fi
    identity="0:$exec_gid"
  elif [ -n "$BB" ]; then
    exec_uid=$RUN_UID
    exec_gid=$RUN_GID
    identity="$RUN_UID:$RUN_GID"
  else
    exec_uid=0
    exec_gid=0
    identity='root (0:0, busybox unavailable)'
  fi

  prepare_runtime "$exec_uid" "$exec_gid" || return 1
  printf '%s starting identity=%s listen=%s control=%s\n' \
    "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$identity" "$(get_listen)" "$(get_control)" >> "$LOG"

  if [ -n "$BB" ] && { [ "$exec_uid" != 0 ] || [ "$exec_gid" != 0 ]; }; then
    (
      cd "$RUNTIME_DIR" || exit 1
      exec "$BB" setuidgid "$exec_uid:$exec_gid" "$RUNTIME_BIN" -config "$RUNTIME_CONFIG"
    ) >> "$LOG" 2>&1 &
  else
    (
      cd "$RUNTIME_DIR" || exit 1
      exec "$RUNTIME_BIN" -config "$RUNTIME_CONFIG"
    ) >> "$LOG" 2>&1 &
  fi
  CHILD_PID=$!
  protect_oom "$CHILD_PID"
  printf '%s\n' "$CHILD_PID" > "$PID_FILE"
  printf '%s\n' "$identity" > "$IDENTITY_FILE"
  date '+%s' > "$STARTED_FILE"
  chmod 600 "$PID_FILE" "$IDENTITY_FILE" "$STARTED_FILE" 2>/dev/null
  update_module_desc "运行中 $(get_listen)"
  return 0
}

start_service() {
  ensure_dirs
  if [ -f "$MODDIR/disable" ] || [ -f "$MODDIR/remove" ]; then
    json_result 0 '模块已禁用或等待移除，无法启动'
    return 1
  fi
  if [ -f "$BREAKER" ]; then
    json_result 0 '熔断已触发，请先在安全面板解除熔断'
    return 1
  fi
  current_core=$(read_pid "$PID_FILE")
  current_sup=$(read_pid "$SUP_PID_FILE")
  if sup_pid_alive "$current_sup" && [ ! -f "$STOP_FILE" ]; then
    if core_pid_alive "$current_core"; then
      if cmp -s "$BIN" "/proc/$current_core/exe"; then
        json_result 1 "yamabiko 已在运行，PID=$current_core"
        return 0
      fi
    elif [ -z "$current_core" ] && [ "$(module_pids)" = "$current_sup" ]; then
      json_result 1 "守护进程已在运行，PID=$current_sup"
      return 0
    fi
  fi
  if ! validate_for_start; then
    log_line "启动拒绝：$VALIDATE_ERROR"
    json_result 0 "$VALIDATE_ERROR"
    return 1
  fi
  if [ -n "$(module_pids)" ]; then
    log_line '发现上次运行的模块进程，先等待旧守护与核心退出'
    stop_service quiet || return 1
  fi
  rm -f "$PID_FILE" "$SUP_PID_FILE"
  rmdir "$SUP_LOCK" 2>/dev/null
  # 旧进程退出后再查端口，避免把正常运行的自身监听误报为冲突。
  if ! check_config_layout "$CONFIG" -check-ports; then
    log_line "启动拒绝：$VALIDATE_ERROR"
    json_result 0 "$VALIDATE_ERROR"
    return 1
  fi
  rm -f "$STOP_FILE"
  rotate_log
  if [ -n "$BB" ]; then
    ASH_STANDALONE=1 nohup "$BB" sh "$SCRIPT" __supervise 9>&- >> "$LOG" 2>&1 < /dev/null &
  else
    nohup sh "$SCRIPT" __supervise 9>&- >> "$LOG" 2>&1 < /dev/null &
  fi
  sup=$!
  printf '%s\n' "$sup" > "$SUP_PID_FILE"
  detach_app_cgroup "$sup"
  json_result 1 "启动请求已提交，守护 PID=$sup"
}

stop_service() {
  ensure_dirs
  : > "$STOP_FILE" || return 1
  # 保持停止标记直到守护及核心全部退出，防止旧守护拉起子进程或删除新实例的配置。
  attempt=0
  while :; do
    remaining=$(module_pids)
    [ -n "$remaining" ] || break
    if [ "$attempt" -ge 6 ]; then
      log_line '停止超时，保留运行现场，取消启动'
      json_result 0 '旧进程仍在运行，已取消启动，请检查模块日志'
      return 1
    fi
    if [ "$attempt" -eq 0 ] || [ "$attempt" -eq 5 ]; then
      sig=TERM
      [ "$attempt" -eq 5 ] && sig=KILL
      for target in $remaining; do
        if sup_pid_alive "$target" || core_pid_alive "$target"; then
          kill -"$sig" "$target" 2>/dev/null || true
        fi
      done
    fi
    sleep 1
    attempt=$((attempt + 1))
  done
  rm -f "$PID_FILE" "$SUP_PID_FILE" "$IDENTITY_FILE" "$STARTED_FILE"
  rmdir "$SUP_LOCK" 2>/dev/null
  clear_runtime
  update_module_desc '已停止'
  log_line '停止请求完成'
  [ "${1:-}" = quiet ] || json_result 1 'yamabiko 已停止'
}

supervise() {
  ensure_dirs
  # 仅由持有控制锁的启动端清理旧锁，竞争失败的守护不能移除其他实例的锁。
  mkdir "$SUP_LOCK" 2>/dev/null || exit 0
  printf '%s\n' "$$" > "$SUP_PID_FILE"
  detach_app_cgroup "$$"
  trap 'rm -f "$SUP_PID_FILE"; rmdir "$SUP_LOCK" 2>/dev/null' EXIT
  trap ': > "$STOP_FILE"' INT TERM
  crashes=0
  window_start=$(date '+%s')
  while [ ! -f "$STOP_FILE" ] && [ ! -f "$BREAKER" ]; do
    rm -f "$PID_FILE"
    if ! validate_for_start -check-ports; then
      log_line "守护停止：$VALIDATE_ERROR"
      update_module_desc '配置待修正'
      break
    fi
    [ -f "$STOP_FILE" ] && break
    if ! launch_process; then
      log_line '运行目录准备或进程拉起失败'
      rc=1
    else
      child=$CHILD_PID
      stability_pid=
      boot_cnt=$(cat "$COUNT_FILE" 2>/dev/null)
      case "$boot_cnt" in ''|0|*[!0-9]*) ;; *)
        (
          sleep 30
          cur_pid=$(read_pid "$PID_FILE" 2>/dev/null)
          if [ ! -f "$STOP_FILE" ] && [ "$cur_pid" = "$child" ] && core_pid_alive "$child"; then
            reset_count
            log_line "进程稳定运行 30 秒，boot_fail_count 已清零（PID=$child）"
          fi
        ) &
        stability_pid=$!
        ;;
      esac
      wait "$child"
      rc=$?
      [ -n "$stability_pid" ] && kill "$stability_pid" 2>/dev/null
      log_line "yamabiko 退出：pid=$child code=$rc"
    fi
    clear_runtime
    rm -f "$PID_FILE" "$IDENTITY_FILE" "$STARTED_FILE"
    [ -f "$STOP_FILE" ] && break
    now=$(date '+%s')
    if [ $((now - window_start)) -ge 60 ]; then
      window_start=$now
      crashes=0
    fi
    crashes=$((crashes + 1))
    if [ "$crashes" -gt 5 ]; then
      printf '%s crashes=%s window=60s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$crashes" > "$BREAKER"
      chmod 600 "$BREAKER" 2>/dev/null
      update_module_desc '熔断已触发'
      log_line "60 秒内异常退出 $crashes 次，熔断并停止拉起"
      break
    fi
    sleep 2
  done
  clear_runtime
  rm -f "$PID_FILE" "$IDENTITY_FILE" "$STARTED_FILE"
  [ -f "$BREAKER" ] || update_module_desc '已停止'
  exit 0
}

get_control() {
  value=$(toml_top_string 'control' "$CONFIG")
  [ -n "$value" ] || value='unix:yamabiko.sock'
  case "$value" in
    unix:/*) ;;
    unix:*) value="unix:$RUNTIME_DIR/${value#unix:}" ;;
  esac
  printf '%s\n' "$value"
}

control_listener_ready() {
  [ -x "$HELPER" ] || return 1
  address=$(get_control)
  case "$address" in
    unix:*)
      socket=${address#unix:}
      [ -S "$socket" ] || return 1
      ;;
  esac
  "$HELPER" ctl -addr "$address" -path /healthz -timeout 1s >/dev/null 2>&1
}

status_json() {
  ensure_dirs
  load_safety
  pid=$(read_pid "$PID_FILE" 2>/dev/null)
  running=false
  pid_json=0
  uptime=0
  if core_pid_alive "$pid"; then
    running=true
    pid_json=$pid
    started=$(cat "$STARTED_FILE" 2>/dev/null)
    case "$started" in ''|*[!0-9]*) started=0 ;; esac
    [ "$started" -gt 0 ] && uptime=$(( $(date '+%s') - started ))
  fi
  sup=$(read_pid "$SUP_PID_FILE" 2>/dev/null)
  supervisor=false
  sup_pid_alive "$sup" && supervisor=true
  breaker=false
  disabled=false
  template=false
  config_exists=false
  faketcp=false
  [ -f "$BREAKER" ] && breaker=true
  { [ -f "$MODDIR/disable" ] || [ -f "$MODDIR/remove" ]; } && disabled=true
  [ -f "$CONFIG" ] && config_exists=true
  config_is_template && template=true
  config_has_faketcp "$CONFIG" && faketcp=true
  control_configured=false
  control_ready=false
  if [ -n "$(toml_top_string 'control' "$CONFIG")" ]; then
    control_configured=true
    [ "$running" = true ] && control_listener_ready && control_ready=true
  fi
  if [ "$breaker" = true ]; then
    state=circuit_breaker
  elif [ "$disabled" = true ]; then
    state=disabled
  elif [ "$running" = true ] && [ "$control_configured" = true ] && [ "$control_ready" = false ]; then
    state=connecting
  elif [ "$running" = true ]; then
    state=running
  elif [ "$template" = true ]; then
    state=template
  else
    state=stopped
  fi
  listen=$(get_listen)
  [ -n "$listen" ] || listen=127.0.0.1:10809
  identity=$(cat "$IDENTITY_FILE" 2>/dev/null)
  [ "$running" = true ] && [ -n "$identity" ] || identity='not running'
  count=$(cat "$COUNT_FILE" 2>/dev/null)
  case "$count" in ''|*[!0-9]*) count=0 ;; esac
  autostart=false
  [ "$AUTOSTART" = 1 ] && autostart=true
  allow_lan=false
  [ "$ALLOW_LAN" = 1 ] && allow_lan=true
  mod_ver=$(module_version)
  printf '{"ok":true,"module_version":"%s","state":"%s","running":%s,"pid":%s,"uptime_seconds":%s,"listen":"%s","control":"%s","identity":"%s","run_uid":%s,"run_gid":%s,"autostart":%s,"allow_lan":%s,"boot_fail_count":%s,"max_boot_fail":%s,"circuit_breaker":%s,"module_disabled":%s,"supervisor_running":%s,"config_exists":%s,"config_template":%s,"faketcp":%s,"control_configured":%s,"control_ready":%s}\n' \
    "$(json_escape "$mod_ver")" "$state" "$running" "$pid_json" "$uptime" \
    "$(json_escape "$listen")" "$(json_escape "$(get_control)")" "$(json_escape "$identity")" \
    "$RUN_UID" "$RUN_GID" "$autostart" "$allow_lan" "$count" "$MAX_BOOT_FAIL" \
    "$breaker" "$disabled" "$supervisor" "$config_exists" "$template" "$faketcp" \
    "$control_configured" "$control_ready"
}

status_summary() {
  ensure_dirs
  load_safety
  pid=$(read_pid "$PID_FILE" 2>/dev/null)
  sup=$(read_pid "$SUP_PID_FILE" 2>/dev/null)
  listen=$(get_listen)
  [ -n "$listen" ] || listen=127.0.0.1:10809
  active=$(toml_top_string 'active' "$CONFIG")
  [ -n "$active" ] || active='(未指定)'
  echo "== yamabiko_ksu $(module_version) =="
  if [ -f "$BREAKER" ]; then
    echo "状态      : 熔断已触发 ($(cat "$BREAKER" 2>/dev/null))"
  elif core_pid_alive "$pid"; then
    started=$(cat "$STARTED_FILE" 2>/dev/null)
    case "$started" in ''|*[!0-9]*) up=0 ;; *) up=$(( $(date '+%s') - started )) ;; esac
    ready='未就绪'
    control_listener_ready && ready='已就绪'
    echo "状态      : 运行中 (PID=$pid, 运行 ${up}s, 控制面${ready})"
  elif config_is_template; then
    echo "状态      : 待填写配置模板 (REPLACE_ME)"
  else
    echo "状态      : 已停止"
  fi
  sup_state='已停止'
  sup_pid_alive "$sup" && sup_state="运行中 (PID=$sup)"
  echo "守护进程  : $sup_state"
  echo "活动节点  : $active"
  echo "SOCKS监听 : $listen (局域网接入=$ALLOW_LAN)"
  echo "控制地址  : $(get_control)"
  echo "运行身份  : $RUN_UID:$RUN_GID (开机自启=$AUTOSTART)"
  cnt=$(cat "$COUNT_FILE" 2>/dev/null)
  case "$cnt" in ''|*[!0-9]*) cnt=0 ;; esac
  echo "启动保护  : 连续失败 $cnt / $MAX_BOOT_FAIL"
}

save_config() {
  payload=$1
  ensure_dirs
  if [ -z "$payload" ] || [ "${#payload}" -gt 1048576 ]; then
    json_result 0 'Base64 配置为空或超过 1 MiB'
    return 1
  fi
  tmp="$CONFIG.new"
  if ! printf '%s' "$payload" | base64 -d > "$tmp" 2>/dev/null; then
    rm -f "$tmp"
    json_result 0 'Base64 解码失败，原配置未改动'
    return 1
  fi
  # 自动清洗原版控制面板导出的空 tun-addr 与占位 tun 名称（真实非空 tun-addr 仍会被保留并在下方拦截）。
  if require_helper 2>/dev/null; then
    "$HELPER" sanitize-config -in "$tmp" -out "$tmp" 2>/dev/null || true
  fi
  if ! check_config_layout "$tmp"; then
    rm -f "$tmp"
    json_result 0 "$VALIDATE_ERROR"
    return 1
  fi
  [ -f "$CONFIG" ] && cp "$CONFIG" "$BACKUP"
  chmod 600 "$tmp" "$BACKUP" 2>/dev/null
  mv "$tmp" "$CONFIG"
  chmod 600 "$CONFIG" 2>/dev/null
  if [ -f "$RUNTIME_CONFIG" ]; then
    cp "$CONFIG" "$RUNTIME_CONFIG.tmp" && mv "$RUNTIME_CONFIG.tmp" "$RUNTIME_CONFIG"
    restore_runtime_owner "$RUNTIME_CONFIG"
  fi
  log_line '配置已通过 Base64 原子保存，旧配置备份为 yamabiko.toml.bak'
  json_result 1 '配置已安全保存，已生成 .bak 备份'
}

reset_config() {
  ensure_dirs
  [ -f "$CONFIG" ] && cp "$CONFIG" "$BACKUP"
  cp "$TEMPLATE" "$CONFIG.new"
  chmod 600 "$CONFIG.new" "$BACKUP" 2>/dev/null
  mv "$CONFIG.new" "$CONFIG"
  log_line '配置已重置为 REPLACE_ME 模板'
  json_result 1 '已重置为模板；原配置已备份'
}

restore_config() {
  ensure_dirs
  if [ ! -f "$BACKUP" ]; then
    json_result 0 '没有可恢复的 yamabiko.toml.bak'
    return 1
  fi
  if ! check_config_layout "$BACKUP"; then
    json_result 0 "备份文件未通过当前安全策略校验：$VALIDATE_ERROR"
    return 1
  fi
  cp "$BACKUP" "$CONFIG.new" || return 1
  chmod 600 "$CONFIG.new"
  mv "$CONFIG.new" "$CONFIG"
  if [ -f "$RUNTIME_CONFIG" ]; then
    cp "$CONFIG" "$RUNTIME_CONFIG.tmp" && mv "$RUNTIME_CONFIG.tmp" "$RUNTIME_CONFIG"
    restore_runtime_owner "$RUNTIME_CONFIG"
  fi
  log_line '已从 yamabiko.toml.bak 恢复配置'
  json_result 1 '上次备份已恢复'
}

run_test() {
  ensure_dirs
  load_safety
  listen=$(get_listen)
  [ -n "$listen" ] || listen=127.0.0.1:10809
  if ! require_helper 2>/dev/null; then
    printf '{"ok":false,"local_listen":false,"socks_ok":false,"exit_ip":"","duration_ms":0,"message":"ybhelper 工具缺失"}\n'
    return 1
  fi
  last_output=
  for url in "$TEST_URL" "https://ifconfig.me/ip" "https://icanhazip.com/"; do
    [ -n "$url" ] || continue
    output=$("$HELPER" probe -proxy "$listen" -url "$url" -timeout 12s 2>&1)
    last_output=$output
    if printf '%s' "$output" | grep -q '"socks_ok":true'; then
      log_line "SOCKS 自测成功 url=$url result=$output"
      printf '%s\n' "$output"
      return 0
    fi
    log_line "SOCKS 自测地址失败，准备回退 url=$url result=$output"
  done
  log_line "SOCKS 自测全部地址失败 result=$last_output"
  printf '%s\n' "$last_output"
}

core_is_running() {
  pid=$(read_pid "$PID_FILE" 2>/dev/null)
  core_pid_alive "$pid"
}

get_nodes() {
  require_helper || return 1
  if core_is_running && control_listener_ready; then
    if "$HELPER" ctl -addr "$(get_control)" -path /nodes -with-status -timeout 15s; then
      return 0
    fi
    log_line '原版 /nodes 暂不可用，改为显示本地配置节点'
  fi
  "$HELPER" ctl -parse-nodes -config "$CONFIG"
}

persist_active() {
  node=$1
  require_helper || return 1
  [ -f "$CONFIG" ] && cp "$CONFIG" "$BACKUP" && chmod 600 "$BACKUP" 2>/dev/null
  "$HELPER" sanitize-config -in "$CONFIG" -out "$CONFIG" -set-active "$node" || return 1
  chmod 600 "$CONFIG" 2>/dev/null
  if [ -f "$RUNTIME_CONFIG" ]; then
    "$HELPER" sanitize-config -in "$RUNTIME_CONFIG" -out "$RUNTIME_CONFIG" -set-active "$node" || return 1
    restore_runtime_owner "$RUNTIME_CONFIG"
  fi
  log_line "active 已持久化为 $node"
}

rollback_runtime_config() {
  if [ -f "$CONFIG" ] && [ -d "$RUNTIME_DIR" ]; then
    cp "$CONFIG" "$RUNTIME_CONFIG.rollback" 2>/dev/null && mv "$RUNTIME_CONFIG.rollback" "$RUNTIME_CONFIG" 2>/dev/null
    restore_runtime_owner "$RUNTIME_CONFIG"
  fi
}

sync_runtime_config() {
  require_helper || return 1
  if [ ! -f "$RUNTIME_CONFIG" ]; then
    echo '运行配置副本不存在，无法同步' >&2
    return 1
  fi
  # 310 原版 composeTOML 即使 SOCKS 模式也会写空 tun-addr、默认 tun 名称与 tun-mtu；
  # 使用 ybhelper 基于 TOML 语法安全剥离 TUN 字段，并恢复运行进程属主，防止非 root 核心后续失权。
  "$HELPER" sanitize-config -in "$RUNTIME_CONFIG" -out "$RUNTIME_CONFIG" || return 1
  restore_runtime_owner "$RUNTIME_CONFIG"
  if ! check_config_layout "$RUNTIME_CONFIG"; then
    err_msg=$VALIDATE_ERROR
    rollback_runtime_config
    echo "$err_msg（已回滚运行配置文件，请重启核心以丢弃内存变更）" >&2
    return 1
  fi
  [ -f "$CONFIG" ] && cp "$CONFIG" "$BACKUP" && chmod 600 "$BACKUP" 2>/dev/null
  cp "$RUNTIME_CONFIG" "$CONFIG.new" || return 1
  chmod 600 "$CONFIG.new"
  mv "$CONFIG.new" "$CONFIG"
  log_line '已将原版控制 API 更新的运行配置同步到持久配置'
}

node_exists() {
  node=$1
  needle=$(json_escape "$node")
  "$HELPER" ctl -parse-nodes -config "$CONFIG" 2>/dev/null | grep -F "\"name\":\"$needle\"" >/dev/null
}

offline_switch() {
  node=$1
  if ! node_exists "$node"; then
    json_result 0 "配置中不存在节点：$node"
    return 1
  fi
  if ! persist_active "$node"; then
    json_result 0 'active 持久化失败，请检查日志'
    return 1
  fi
  log_line "控制面未连接，已离线保存目标节点 $node，等待启动或重启核心生效"
  printf '{"ok":true,"http_status":0,"restart_required":true,"offline_saved":true,"message":"控制面未连接，已将 active 保存为 %s；启动或重启核心后生效"}\n' \
    "$(json_escape "$node")"
}

switch_node() {
  node=$1
  case "$node" in
    ''|*'"'*|*\'*|*\\*)
      json_result 0 '节点名为空或含不支持的引号/反斜杠'
      return 1
      ;;
  esac
  if [ "${#node}" -gt 128 ] || printf '%s' "$node" | grep -q '[[:cntrl:]]'; then
    json_result 0 '节点名过长或含控制字符'
    return 1
  fi
  require_helper || return 1
  if ! core_is_running || ! control_listener_ready; then
    offline_switch "$node"
    return $?
  fi
  status_file="$DATA_DIR/api_http_status"
  error_file="$DATA_DIR/api_error.log"
  response=$("$HELPER" ctl -addr "$(get_control)" -method POST -path /switch \
    -exit "$node" -timeout 40s -status-file "$status_file" 2> "$error_file")
  rc=$?
  code=$(cat "$status_file" 2>/dev/null)
  case "$code" in ''|*[!0-9]*) code=0 ;; esac
  if [ "$rc" -ne 0 ]; then
    if [ "$code" = 0 ]; then
      offline_switch "$node"
      return $?
    fi
    cat "$error_file" >&2
    return "$rc"
  fi
  if ! persist_active "$node"; then
    json_result 0 '核心已接受切换，但 active 持久化失败，请检查日志'
    return 1
  fi
  if [ "$code" = 202 ]; then
    printf '{"ok":true,"http_status":202,"restart_required":true,"message":"%s"}\n' \
      "$(json_escape "$response")"
  else
    [ -n "$response" ] || response='{}'
    printf '{"ok":true,"http_status":%s,"restart_required":false,"status":%s}\n' "$code" "$response"
  fi
}

refresh_subscription() {
  subscription=$1
  require_helper || return 1
  if [ "${#subscription}" -gt 2048 ] || printf '%s' "$subscription" | grep -q '[[:cntrl:]]'; then
    echo '订阅 URL 过长或含控制字符' >&2
    return 1
  fi
  if [ -n "$subscription" ]; then
    case "$subscription" in
      http://*|https://*) ;;
      *) echo '订阅 URL 必须以 http:// 或 https:// 开头' >&2; return 1 ;;
    esac
  fi
  restore_runtime_owner "$RUNTIME_CONFIG"
  if [ -n "$subscription" ]; then
    response=$("$HELPER" ctl -addr "$(get_control)" -method POST -path /subscription \
      -url "$subscription" -timeout 25s)
  else
    response=$("$HELPER" ctl -addr "$(get_control)" -method POST -path /subscription -timeout 25s)
  fi
  rc=$?
  [ "$rc" -eq 0 ] || return "$rc"
  sync_runtime_config || return 1
  printf '%s\n' "$response"
}

save_fields() {
  payload=$1
  require_helper || return 1
  if [ -z "$payload" ] || [ "${#payload}" -gt 1048576 ]; then
    echo '结构化配置 Base64 为空或过大' >&2
    return 1
  fi
  restore_runtime_owner "$RUNTIME_CONFIG"
  response=$("$HELPER" ctl -addr "$(get_control)" -method POST -path /config/fields \
    -body-base64 "$payload" -timeout 15s)
  rc=$?
  [ "$rc" -eq 0 ] || return "$rc"
  sync_runtime_config || return 1
  printf '%s\n' "$response"
}

device_key_action() {
  action=$1
  name=$2
  require_helper || return 1
  case "$name" in
    ''|*[!A-Za-z0-9_.-]*) echo '设备名只能包含字母、数字、点、下划线和连字符' >&2; return 1 ;;
  esac
  restore_runtime_owner "$RUNTIME_CONFIG"
  response=$("$HELPER" ctl -addr "$(get_control)" -method "$action" -path /socks/keys \
    -name "$name" -timeout 12s)
  rc=$?
  [ "$rc" -eq 0 ] || return "$rc"
  sync_runtime_config || return 1
  printf '%s\n' "$response"
}

get_socks_qr() {
  name=$1
  index=$2
  require_helper || return 1
  case "$name" in
    ''|*[!A-Za-z0-9_.-]*) echo '设备名无效' >&2; return 1 ;;
  esac
  case "$index" in ''|*[!0-9]*) echo 'QR 索引无效' >&2; return 1 ;; esac
  [ "$index" -le 20 ] || { echo 'QR 索引过大' >&2; return 1; }
  qr="$DATA_DIR/socks-qr.$$.png"
  if ! "$HELPER" ctl -addr "$(get_control)" -path /socks/qr -name "$name" -index "$index" \
    -output "$qr" -timeout 12s; then
    rm -f "$qr"
    return 1
  fi
  base64 < "$qr"
  rm -f "$qr"
}

api_get() {
  path=$1
  timeout=${2:-10s}
  require_helper || return 1
  "$HELPER" ctl -addr "$(get_control)" -path "$path" -timeout "$timeout"
}

try_name() {
  name=$1
  require_helper || return 1
  if [ -z "$name" ] || [ "${#name}" -gt 253 ] || printf '%s' "$name" | grep -q '[[:cntrl:]]'; then
    echo '名称无效：长度须为 1~253 且不含控制字符' >&2
    return 1
  fi
  "$HELPER" ctl -addr "$(get_control)" -path /names/try -name "$name" -timeout 8s
}

ensure_dirs
cmd=${1:-status}
# 管理器和开机服务可能同时发出请求。锁只覆盖启停操作，不传给常驻守护。
case "$cmd" in
  start|stop|restart|boot)
    # mksh 默认给 exec 新开的描述符设置 close-on-exec，显式传给 flock。
    exec 9>"$DATA_DIR/control.lock"
    if [ -n "$BB" ]; then
      "$BB" flock -n 9 9>&9
    else
      flock -n 9 9>&9
    fi
    if [ "$?" -ne 0 ]; then
      json_result 0 '另一项启停操作正在进行，或系统不支持 flock'
      exit 1
    fi
    ;;
esac

case "$cmd" in
  status) status_json ;;
  summary) status_summary ;;
  start) start_service ;;
  stop) stop_service ;;
  restart) stop_service quiet && start_service ;;
  boot)
    load_safety
    if [ "$AUTOSTART" != 1 ]; then
      log_line 'AUTOSTART=0，本次不开机自启；WebUI 仍可手动控制'
      reset_count
      update_module_desc '未自启'
      json_result 1 '开机自启已关闭，失败计数已清零'
    elif config_is_template; then
      log_line '配置仍为 REPLACE_ME 模板，本次不启动；失败计数已清零'
      reset_count
      update_module_desc '待填配置'
      json_result 1 '配置模板未填写，失败计数已清零'
    else
      start_service
    fi
    ;;
  __supervise) supervise ;;
  get_config) cat "$CONFIG" ;;
  save_config) save_config "${2:-}" ;;
  reset_config) reset_config ;;
  restore_config) restore_config ;;
  set_autostart)
    load_safety
    case "${2:-}" in 0|1) AUTOSTART=$2 ;; *) json_result 0 'AUTOSTART 只能为 0 或 1'; exit 1 ;; esac
    write_safety
    log_line "AUTOSTART 已设置为 $AUTOSTART"
    json_result 1 "开机自启已设置为 $AUTOSTART（模块本身未禁用）"
    ;;
  set_allow_lan)
    load_safety
    case "${2:-}" in 0|1) ALLOW_LAN=$2 ;; *) json_result 0 'ALLOW_LAN 只能为 0 或 1'; exit 1 ;; esac
    if [ "$ALLOW_LAN" = 0 ]; then
      cur_listen=$(get_listen "$CONFIG")
      case "$cur_listen" in
        127.0.0.1:*|'') ;;
        *)
          json_result 0 "当前配置 socks-listen 为 $cur_listen；请先改回 127.0.0.1:端口 后再关闭局域网接入"
          exit 1
          ;;
      esac
    fi
    write_safety
    log_line "ALLOW_LAN 已设置为 $ALLOW_LAN"
    if [ "$ALLOW_LAN" = 1 ]; then
      json_result 1 '已允许局域网接入；可在设置中将 socks-listen 改为 0.0.0.0:端口 并用设备密钥分享'
    else
      json_result 1 '已锁定为纯本机 127.0.0.1 模式'
    fi
    ;;
  set_proxy_identity)
    load_safety
    case "${2:-}" in
      standard) RUN_UID=10999; RUN_GID=3003 ;;
      boxproxy) RUN_UID=0; RUN_GID=3005 ;;
      *) json_result 0 '身份模式只能为 standard 或 boxproxy'; exit 1 ;;
    esac
    write_safety
    log_line "代理运行身份已设置为 $RUN_UID:$RUN_GID（${2}）"
    json_result 1 "运行身份已保存为 $RUN_UID:$RUN_GID；请重启核心生效"
    ;;
  set_max_boot_fail)
    load_safety
    case "${2:-}" in 2|3|4|5) MAX_BOOT_FAIL=$2 ;; *) json_result 0 '保护阈值只能为 2~5'; exit 1 ;; esac
    write_safety
    log_line "MAX_BOOT_FAIL 已设置为 $MAX_BOOT_FAIL"
    json_result 1 "连续开机失败保护阈值已设置为 $MAX_BOOT_FAIL"
    ;;
  reset_safety)
    reset_count
    rm -f "$BREAKER"
    if ! core_is_running; then
      update_module_desc '已停止'
    fi
    log_line '失败计数与熔断状态已清零'
    json_result 1 '失败计数已清零，熔断已解除'
    ;;
  get_nodes) get_nodes ;;
  switch_node) switch_node "${2:-}" ;;
  api_status) api_get /status 8s ;;
  get_connections) api_get /connections 8s ;;
  get_core_logs) api_get /logs 8s ;;
  get_subscription) api_get /subscription 8s ;;
  refresh_subscription) refresh_subscription "${2:-}" ;;
  get_names) api_get /names 8s ;;
  try_name) try_name "${2:-}" ;;
  get_config_fields) api_get /config/fields 8s ;;
  save_fields) save_fields "${2:-}" ;;
  get_socks_keys) api_get /socks/keys 8s ;;
  create_socks_key) device_key_action POST "${2:-}" ;;
  delete_socks_key) device_key_action DELETE "${2:-}" ;;
  get_socks_qr) get_socks_qr "${2:-}" "${3:-0}" ;;
  get_metrics) api_get /metrics 8s ;;
  test) run_test ;;
  get_log) [ -f "$LOG" ] && tail -n 150 "$LOG" ;;
  clear_log) : > "$LOG"; json_result 1 '日志已清空' ;;
  get_autodestroy) [ -f "$DATA_DIR/autodestroy.log" ] && cat "$DATA_DIR/autodestroy.log" ;;
  *) json_result 0 "未知接口：$cmd"; exit 2 ;;
esac
