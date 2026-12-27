package main

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const maxConfigBytes = 1024 * 1024

type NodeView struct {
	Name       string `json:"name"`
	Server     string `json:"server"`
	Transport  string `json:"transport"`
	Configured bool   `json:"configured,omitempty"`
	OK         bool   `json:"ok,omitempty"`
	RTTMS      int64  `json:"rtt_ms,omitempty"`
}

type NodeEnvelope struct {
	Active string     `json:"active"`
	Nodes  []NodeView `json:"nodes"`
}

type ConfigCheckResult struct {
	OK        bool   `json:"ok"`
	Listen    string `json:"listen"`
	Control   string `json:"control"`
	Active    string `json:"active"`
	FakeTCP   bool   `json:"faketcp"`
	Template  bool   `json:"template"`
	HasCtrl   bool   `json:"control_configured"`
	Message   string `json:"message,omitempty"`
}

type tomlAssignment struct {
	Section string
	Key     string
	RawVal  string
}

// parseTOMLAssignments extracts [section] key = value entries while properly
// handling single/double quotes, escape sequences, inline # comments, and
// multi-line [...] arrays.
func parseTOMLAssignments(content string) ([]tomlAssignment, error) {
	var out []tomlAssignment
	section := ""
	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	i := 0
	for i < len(lines) {
		trimmed := strings.TrimSpace(stripComment(lines[i]))
		i++
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "[") {
			if strings.HasPrefix(trimmed, "[[") {
				end := strings.Index(trimmed, "]]")
				if end < 0 {
					return nil, fmt.Errorf("TOML 语法错误：未闭合的节标题 %s", trimmed)
				}
				section = strings.TrimSpace(trimmed[2:end])
			} else {
				end := strings.Index(trimmed, "]")
				if end < 0 {
					return nil, fmt.Errorf("TOML 语法错误：未闭合的节标题 %s", trimmed)
				}
				section = strings.TrimSpace(trimmed[1:end])
			}
			continue
		}
		eq := findUnquotedByte(trimmed, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:eq])
		valBuf := strings.TrimSpace(trimmed[eq+1:])
		for bracketDelta(valBuf) > 0 && i < len(lines) {
			nextPart := strings.TrimSpace(stripComment(lines[i]))
			i++
			if nextPart != "" {
				valBuf += " " + nextPart
			}
		}
		if bracketDelta(valBuf) != 0 {
			return nil, fmt.Errorf("TOML 语法错误：键 %s 的数组括号未闭合", key)
		}
		out = append(out, tomlAssignment{
			Section: section,
			Key:     key,
			RawVal:  valBuf,
		})
	}
	return out, nil
}

// Older templates mention REPLACE_ME in the instructions even after the user
// fills in both values. A '#' inside a password or share link is not a comment.
func hasTemplateValue(content string) bool {
	for line := range strings.Lines(content) {
		if strings.Contains(stripComment(line), "REPLACE_ME") {
			return true
		}
	}
	return false
}

func stripComment(line string) string {
	inDouble := false
	inSingle := false
	escaped := false
	for idx := 0; idx < len(line); idx++ {
		ch := line[idx]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		switch ch {
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case '#':
			return line[:idx]
		}
	}
	return line
}

func findUnquotedByte(s string, target byte) int {
	inDouble := false
	inSingle := false
	escaped := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if ch == '"' {
			inDouble = true
		} else if ch == '\'' {
			inSingle = true
		} else if ch == target {
			return i
		}
	}
	return -1
}

func bracketDelta(s string) int {
	inDouble := false
	inSingle := false
	escaped := false
	depth := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		switch ch {
		case '"':
			inDouble = true
		case '\'':
			inSingle = true
		case '[':
			depth++
		case ']':
			depth--
		}
	}
	return depth
}

func unquoteTOMLString(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if len(raw) < 2 {
		return "", false
	}
	if raw[0] == '\'' && raw[len(raw)-1] == '\'' {
		return raw[1 : len(raw)-1], true
	}
	if raw[0] == '"' && raw[len(raw)-1] == '"' {
		val, err := strconv.Unquote(raw)
		if err != nil {
			return raw[1 : len(raw)-1], true
		}
		return val, true
	}
	return "", false
}

func parseTOMLStringArray(raw string) []string {
	raw = strings.TrimSpace(raw)
	if !strings.HasPrefix(raw, "[") || !strings.HasSuffix(raw, "]") {
		return nil
	}
	inner := raw[1 : len(raw)-1]
	var items []string
	i := 0
	for i < len(inner) {
		for i < len(inner) && (inner[i] == ' ' || inner[i] == '\t' || inner[i] == '\n' || inner[i] == ',') {
			i++
		}
		if i >= len(inner) {
			break
		}
		q := inner[i]
		if q != '"' && q != '\'' {
			for i < len(inner) && inner[i] != ',' {
				i++
			}
			continue
		}
		start := i
		i++
		if q == '\'' {
			for i < len(inner) && inner[i] != '\'' {
				i++
			}
		} else {
			esc := false
			for i < len(inner) {
				if esc {
					esc = false
					i++
					continue
				}
				if inner[i] == '\\' {
					esc = true
					i++
					continue
				}
				if inner[i] == '"' {
					break
				}
				i++
			}
		}
		if i < len(inner) {
			i++
			if val, ok := unquoteTOMLString(inner[start:i]); ok {
				items = append(items, val)
			}
		}
	}
	return items
}

func readConfigBounded(path string) (string, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", fmt.Errorf("配置文件不存在或不可读: %w", err)
	}
	if info.Size() == 0 {
		return "", errors.New("配置文件为空")
	}
	if info.Size() > maxConfigBytes {
		return "", errors.New("配置文件超过 1 MiB 限制")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func ParseNodesOffline(configPath string) (NodeEnvelope, error) {
	content, err := readConfigBounded(configPath)
	if err != nil {
		return NodeEnvelope{}, err
	}
	assigns, err := parseTOMLAssignments(content)
	if err != nil {
		return NodeEnvelope{}, err
	}
	active := ""
	globalTransport := "udp"
	var exits []string
	var nodes []string
	for _, a := range assigns {
		if a.Section != "" {
			continue
		}
		switch a.Key {
		case "active":
			if v, ok := unquoteTOMLString(a.RawVal); ok {
				active = v
			}
		case "transport":
			if v, ok := unquoteTOMLString(a.RawVal); ok && v != "" {
				globalTransport = v
			}
		case "exits":
			exits = parseTOMLStringArray(a.RawVal)
		case "nodes":
			nodes = parseTOMLStringArray(a.RawVal)
		}
	}

	var views []NodeView
	if len(nodes) > 0 {
		for idx, link := range nodes {
			nv := parseShareLink(link, idx+1, globalTransport)
			views = append(views, nv)
		}
	} else {
		for _, ex := range exits {
			eq := strings.IndexByte(ex, '=')
			if eq <= 0 {
				continue
			}
			name := strings.TrimSpace(ex[:eq])
			server := strings.TrimSpace(ex[eq+1:])
			if name == "" || server == "" {
				continue
			}
			views = append(views, NodeView{
				Name:       name,
				Server:     server,
				Transport:  globalTransport,
				Configured: true,
			})
		}
	}
	if active == "" && len(views) > 0 {
		active = views[0].Name
	}
	if views == nil {
		views = []NodeView{}
	}
	return NodeEnvelope{Active: active, Nodes: views}, nil
}

func parseShareLink(raw string, fallbackIndex int, defaultTransport string) NodeView {
	nv := NodeView{
		Name:       fmt.Sprintf("node%d", fallbackIndex),
		Transport:  defaultTransport,
		Configured: true,
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		nv.Server = strings.TrimSpace(raw)
		return nv
	}
	nv.Server = u.Host
	if u.Fragment != "" {
		if decoded, err := url.PathUnescape(u.Fragment); err == nil && decoded != "" {
			nv.Name = decoded
		} else {
			nv.Name = u.Fragment
		}
	} else {
		nv.Name = u.Host
	}
	if t := u.Query().Get("transport"); t != "" {
		nv.Transport = t
	}
	return nv
}

func isAllowedLANAddr(host string) bool {
	if host == "127.0.0.1" || host == "0.0.0.0" {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil || !addr.Is4() {
		return false
	}
	if addr.IsLoopback() || addr.IsPrivate() {
		return true
	}
	// RFC 6598 Carrier-Grade NAT / Tailscale (100.64.0.0/10)
	cgnat := netip.MustParsePrefix("100.64.0.0/10")
	return cgnat.Contains(addr)
}

func validateLoopbackHostPort(addr string) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("格式须为 地址:端口")
	}
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > 65535 {
		return errors.New("端口超出有效范围 (1~65535)")
	}
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return nil
	}
	return errors.New("仅允许绑定本机回环地址 (127.0.0.1 / localhost)")
}

func CheckConfig(configPath string, allowLAN bool) ConfigCheckResult {
	content, err := readConfigBounded(configPath)
	if err != nil {
		return ConfigCheckResult{OK: false, Message: err.Error()}
	}
	assigns, err := parseTOMLAssignments(content)
	if err != nil {
		return ConfigCheckResult{OK: false, Message: err.Error()}
	}

	res := ConfigCheckResult{
		Template: hasTemplateValue(content),
	}

	for _, a := range assigns {
		if a.Section == "lanes" {
			return ConfigCheckResult{OK: false, Message: "无 TUN 安全策略禁止启用 [lanes] 多隧道分流"}
		}
		if a.Section == "gateway" && a.Key == "enabled" && strings.TrimSpace(a.RawVal) == "true" {
			return ConfigCheckResult{OK: false, Message: "无 TUN 安全策略禁止启用 [gateway] 局域网网关"}
		}
		if a.Section != "" {
			continue
		}
		switch a.Key {
		case "tun-addr":
			v, ok := unquoteTOMLString(a.RawVal)
			if !ok || strings.TrimSpace(v) != "" {
				return ConfigCheckResult{OK: false, Message: "无 TUN 安全策略拒绝内核网卡配置 tun-addr（本模块仅支持 socks-listen 代理模式）"}
			}
		case "tun":
			v, ok := unquoteTOMLString(a.RawVal)
			if !ok || strings.TrimSpace(v) != "" {
				return ConfigCheckResult{OK: false, Message: "无 TUN 安全策略拒绝顶层字段 tun"}
			}
		case "tun-mtu":
			p, err := strconv.Atoi(strings.TrimSpace(a.RawVal))
			if err != nil || p < 576 || p > 65535 {
				return ConfigCheckResult{OK: false, Message: "tun-mtu 须为 576~65535 之间的整数"}
			}
		case "socks-listen":
			if v, ok := unquoteTOMLString(a.RawVal); ok {
				res.Listen = v
			}
		case "control":
			if v, ok := unquoteTOMLString(a.RawVal); ok {
				res.Control = v
				res.HasCtrl = v != ""
			}
		case "metrics":
			if v, ok := unquoteTOMLString(a.RawVal); ok && v != "" {
				if err := validateLoopbackHostPort(v); err != nil {
					return ConfigCheckResult{OK: false, Message: "metrics 安全校验失败：" + err.Error()}
				}
			}
		case "active":
			if v, ok := unquoteTOMLString(a.RawVal); ok {
				res.Active = v
			}
		case "transport":
			if v, ok := unquoteTOMLString(a.RawVal); ok && (v == "faketcp" || v == "faketcp-auto") {
				res.FakeTCP = true
			}
		case "nodes":
			for _, link := range parseTOMLStringArray(a.RawVal) {
				if strings.Contains(link, "transport=faketcp") {
					res.FakeTCP = true
				}
			}
		}
	}

	if res.Listen == "" {
		return ConfigCheckResult{OK: false, Message: `必须配置 socks-listen = "127.0.0.1:端口"`}
	}
	lHost, lPortStr, err := net.SplitHostPort(res.Listen)
	if err != nil {
		return ConfigCheckResult{OK: false, Message: "socks-listen 格式无效，应为 地址:端口"}
	}
	lPort, err := strconv.Atoi(lPortStr)
	if err != nil || lPort < 1 || lPort > 65535 {
		return ConfigCheckResult{OK: false, Message: "SOCKS5 端口超出范围 (1~65535)"}
	}
	if allowLAN {
		if !isAllowedLANAddr(lHost) {
			return ConfigCheckResult{OK: false, Message: "局域网接入模式下 socks-listen 仅允许 127.0.0.1、0.0.0.0 或私网 IPv4 地址"}
		}
	} else if lHost != "127.0.0.1" {
		return ConfigCheckResult{OK: false, Message: `默认仅允许 socks-listen = "127.0.0.1:端口"（如需局域网共享，请先在安全页开启“允许局域网接入”）`}
	}

	if res.HasCtrl {
		if strings.HasPrefix(res.Control, "unix:") {
			sock := strings.TrimPrefix(res.Control, "unix:")
			if sock == "" || strings.Contains(sock, "..") {
				return ConfigCheckResult{OK: false, Message: "control unix 套接字路径无效或包含 .."}
			}
		} else if err := validateLoopbackHostPort(res.Control); err != nil {
			return ConfigCheckResult{OK: false, Message: "控制面无鉴权，control 仅允许 unix: 或 127.0.0.1:端口"}
		}
	}

	if res.Control == "" {
		res.Control = "unix:yamabiko.sock"
	}
	res.OK = true
	return res
}

// Only probe addresses approved by CheckConfig. Keep the first listener open
// during the second probe so a control/SOCKS collision is also detected.
func checkTCPPorts(cfg ConfigCheckResult) error {
	for _, ep := range []struct{ role, addr string }{
		{"SOCKS5 (socks-listen)", cfg.Listen},
		{"控制面 (control)", cfg.Control},
	} {
		if strings.HasPrefix(ep.addr, "unix:") {
			continue
		}
		addr, err := netip.ParseAddrPort(strings.Replace(ep.addr, "localhost:", "127.0.0.1:", 1))
		if err != nil {
			continue // Never resolve a name during a local port check.
		}
		ln, err := net.Listen("tcp", addr.String())
		if errors.Is(err, syscall.EADDRINUSE) {
			return fmt.Errorf("%s 端口已被占用（TCP %d），请停止冲突服务或修改端口", ep.role, addr.Port())
		}
		if err == nil {
			defer ln.Close()
		}
		// Other errors may depend on the core's UID or network availability.
	}
	return nil
}

// SanitizeConfig removes upstream composeTOML placeholder TUN fields (empty tun-addr
// and default tun device name when socks-listen is configured, while keeping tun-mtu
// for the userspace netstack and preserving non-empty tun-addr so CheckConfig can
// explicitly reject real TUN-mode configs), optionally updates `active`, and writes atomically.
func SanitizeConfig(inPath, outPath, setActive string) error {
	content, err := readConfigBounded(inPath)
	if err != nil {
		return err
	}
	if setActive != "" {
		if strings.ContainsAny(setActive, "\"\\\r\n\x00") {
			return errors.New("节点名包含非法字符")
		}
	}

	hasSocksListen := false
	hasRealTunAddr := false
	if assigns, parseErr := parseTOMLAssignments(content); parseErr == nil {
		for _, a := range assigns {
			if a.Section != "" {
				continue
			}
			if a.Key == "socks-listen" {
				if v, ok := unquoteTOMLString(a.RawVal); ok && strings.TrimSpace(v) != "" {
					hasSocksListen = true
				}
			}
			if a.Key == "tun-addr" {
				v, ok := unquoteTOMLString(a.RawVal)
				if !ok || strings.TrimSpace(v) != "" {
					hasRealTunAddr = true
				}
			}
		}
	}

	lines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")
	var out []string
	inSection := false
	activeWritten := false

	for i := 0; i < len(lines); i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(stripComment(line))

		if !inSection && strings.HasPrefix(trimmed, "[") {
			if setActive != "" && !activeWritten {
				out = append(out, fmt.Sprintf("active = %s", strconv.Quote(setActive)))
				activeWritten = true
			}
			inSection = true
		}

		if !inSection && trimmed != "" {
			if eq := findUnquotedByte(trimmed, '='); eq > 0 {
				key := strings.TrimSpace(trimmed[:eq])
				valPart := strings.TrimSpace(trimmed[eq+1:])
				if key == "tun-addr" {
					if v, ok := unquoteTOMLString(valPart); ok && strings.TrimSpace(v) == "" {
						continue
					}
				} else if key == "tun" && hasSocksListen && !hasRealTunAddr {
					continue
				}
				if key == "active" && setActive != "" {
					if !activeWritten {
						indent := line[:len(line)-len(strings.TrimLeft(line, " \t"))]
						out = append(out, fmt.Sprintf("%sactive = %s", indent, strconv.Quote(setActive)))
						activeWritten = true
					}
					continue
				}
			}
		}
		out = append(out, line)
	}

	if setActive != "" && !activeWritten {
		out = append(out, fmt.Sprintf("active = %s", strconv.Quote(setActive)))
	}

	result := strings.Join(out, "\n")
	if !strings.HasSuffix(result, "\n") {
		result += "\n"
	}
	return writeFileAtomic(outPath, []byte(result), 0o600)
}

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".yb-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(data); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
