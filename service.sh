#!/system/bin/sh
# late_start 非阻塞阶段：系统启动完成即可拉起（无需等待 FBE 解锁后的 /sdcard）。
MODDIR=${0%/*}
if [ -f "$MODDIR/disable" ] || [ -f "$MODDIR/remove" ]; then
  exit 0
fi

while [ "$(getprop sys.boot_completed)" != "1" ]; do
  sleep 3
done
sleep 3

export YAMABIKO_MODDIR="$MODDIR"
exec sh "$MODDIR/scripts/ctl.sh" boot
