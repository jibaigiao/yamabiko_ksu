#!/system/bin/sh
# 极简、非联网、非阻塞：清理上次开机的陈旧运行态锁与 PID，并维护连续启动失败保护。
MODDIR=${YAMABIKO_MODDIR:-${0%/*}}
DATA_DIR=${YAMABIKO_DATA_DIR:-/data/adb/yamabiko}
RUNTIME_DIR=${YAMABIKO_RUNTIME_DIR:-/data/local/tmp/yamabiko_ksu}
COUNT_FILE="$DATA_DIR/boot_fail_count"
SAFETY="$DATA_DIR/safety.conf"
CONFIG="$DATA_DIR/yamabiko.toml"
HELPER=${YAMABIKO_HELPER:-"$MODDIR/bin/ybhelper"}
MAX_BOOT_FAIL=3
AUTOSTART=1

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR" 2>/dev/null

# 冷启动必清上次残留的 PID、守护锁与 socket，杜绝异常掉电后死锁或 PID 复用误杀系统进程。
rm -f "$DATA_DIR/yamabiko.pid" "$DATA_DIR/supervisor.pid" \
  "$DATA_DIR/identity" "$DATA_DIR/started_at" "$DATA_DIR/stop_requested" \
  "$RUNTIME_DIR"/*.sock 2>/dev/null
rmdir "$DATA_DIR/supervisor.lock" 2>/dev/null

[ -f "$MODDIR/disable" ] || [ -f "$MODDIR/remove" ] && exit 0

if [ -r "$SAFETY" ]; then
  value=$(sed -n 's/^MAX_BOOT_FAIL=//p' "$SAFETY" | tail -n 1 | tr -d '\r')
  case "$value" in 2|3|4|5) MAX_BOOT_FAIL=$value ;; esac
  auto=$(sed -n 's/^AUTOSTART=//p' "$SAFETY" | tail -n 1 | tr -d '\r')
  case "$auto" in 0|1) AUTOSTART=$auto ;; esac
fi

# 未开启开机自启或配置仍为 REPLACE_ME 模板时，本次开机不会启动核心，不累加失败计数。
# 仅命中关键字时再区分注释与实际占位值，不在此阶段运行核心或解析服务器地址。
if [ "$AUTOSTART" != "1" ] || [ ! -s "$CONFIG" ] ||
   { grep -q 'REPLACE_ME' "$CONFIG" 2>/dev/null &&
     "$HELPER" check-config -config "$CONFIG" -is-template >/dev/null 2>&1; }; then
  printf '0\n' > "$COUNT_FILE.tmp" && mv "$COUNT_FILE.tmp" "$COUNT_FILE"
  exit 0
fi

count=0
[ -r "$COUNT_FILE" ] && count=$(cat "$COUNT_FILE" 2>/dev/null)
case "$count" in ''|*[!0-9]*) count=0 ;; esac
count=$((count + 1))
printf '%s\n' "$count" > "$COUNT_FILE.tmp"
mv "$COUNT_FILE.tmp" "$COUNT_FILE"
sync

if [ "$count" -ge "$MAX_BOOT_FAIL" ]; then
  now=$(date '+%Y-%m-%dT%H:%M:%S%z' 2>/dev/null)
  printf '%s reason=continuous_boot_failure count=%s threshold=%s action=disable_module\n' \
    "$now" "$count" "$MAX_BOOT_FAIL" >> "$DATA_DIR/autodestroy.log"
  : > "$MODDIR/disable"
  printf '0\n' > "$COUNT_FILE.tmp" && mv "$COUNT_FILE.tmp" "$COUNT_FILE"
  if [ -w "$MODDIR/module.prop" ]; then
    sed 's/^description=.*/description=[已自动禁用：连续开机失败] yamabiko 本地 SOCKS5；重新启用前请检查日志与配置。/' \
      "$MODDIR/module.prop" > "$MODDIR/module.prop.tmp" 2>/dev/null && mv "$MODDIR/module.prop.tmp" "$MODDIR/module.prop"
  fi
  sync
fi
exit 0
