# 由 KernelSU / Magisk 安装器在解压和默认权限处理后 source。
ui_print 'yamabiko_ksu: verifying ARM64 and binary SHA256 checksums'
[ "$ARCH" = "arm64" ] || abort 'yamabiko_ksu only supports ARM64 devices.'
for bin_name in yamabiko ybhelper; do
  [ -f "$MODPATH/bin/$bin_name" ] || abort "Missing binary: $bin_name"
  chmod 755 "$MODPATH/bin/$bin_name"
done
(
  cd "$MODPATH/bin" || exit 1
  sha256sum -c yamabiko.sha256
) || abort 'Binary SHA256 mismatch; installation stopped.'

# 纯数据层模块；没有 system/，并显式跳过任何系统挂载。
touch "$MODPATH/skip_mount"
set_perm "$MODPATH/bin/yamabiko" 0 0 0755
set_perm "$MODPATH/bin/ybhelper" 0 0 0755
set_perm "$MODPATH/scripts/ctl.sh" 0 0 0755
set_perm "$MODPATH/post-fs-data.sh" 0 0 0755
set_perm "$MODPATH/service.sh" 0 0 0755
set_perm "$MODPATH/action.sh" 0 0 0755
set_perm "$MODPATH/uninstall.sh" 0 0 0755

DATA_DIR=/data/adb/yamabiko
mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"
if [ ! -f "$DATA_DIR/safety.conf" ]; then
  cp "$MODPATH/config/safety.conf" "$DATA_DIR/safety.conf"
elif ! grep -q '^ALLOW_LAN=' "$DATA_DIR/safety.conf" 2>/dev/null; then
  printf 'ALLOW_LAN=0\n' >> "$DATA_DIR/safety.conf"
fi
[ -f "$DATA_DIR/yamabiko.toml" ] || cp "$MODPATH/config/yamabiko.toml" "$DATA_DIR/yamabiko.toml"
chmod 600 "$DATA_DIR/safety.conf" "$DATA_DIR/yamabiko.toml"
# webroot 的权限和 SELinux 上下文交给 KernelSU 自动处理。
ui_print 'Persistent data: /data/adb/yamabiko (existing TOML preserved)'
ui_print 'Fill yamabiko.toml in WebUI before starting; no reboot is triggered.'
