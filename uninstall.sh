#!/system/bin/sh
MODDIR=${0%/*}
export YAMABIKO_MODDIR="$MODDIR"
sh "$MODDIR/scripts/ctl.sh" stop >/dev/null 2>&1 || exit 1
DATA_DIR=/data/adb/yamabiko
RUNTIME_DIR=/data/local/tmp/yamabiko_ksu
case "$RUNTIME_DIR" in
  /data/local/tmp/yamabiko_ksu) rm -rf "$RUNTIME_DIR" 2>/dev/null ;;
esac
# 默认保留持久 TOML、备份、safety.conf 与自毁审计记录，仅清理进程与运行时状态。
rm -f "$DATA_DIR/yamabiko.pid" "$DATA_DIR/supervisor.pid" \
  "$DATA_DIR/stop_requested" "$DATA_DIR/identity" "$DATA_DIR/started_at" \
  "$DATA_DIR/runtime_owner" "$DATA_DIR/circuit_breaker" "$DATA_DIR/boot_fail_count" \
  "$DATA_DIR/api_http_status" "$DATA_DIR/api_error.log" "$DATA_DIR/socks-qr.png" \
  "$DATA_DIR/control.lock" "$DATA_DIR/run.log"
rmdir "$DATA_DIR/supervisor.lock" 2>/dev/null
exit 0
