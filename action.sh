#!/system/bin/sh
MODDIR=${0%/*}
export YAMABIKO_MODDIR="$MODDIR"
sh "$MODDIR/scripts/ctl.sh" summary
echo ''
echo '== 最近模块日志 (25 行) =='
LOG=/data/adb/yamabiko/run.log
[ -f "$LOG" ] && tail -n 25 "$LOG" || echo '（暂无模块日志）'
