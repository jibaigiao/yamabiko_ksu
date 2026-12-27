package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestParseNodesAndCheckConfig(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "yamabiko.toml")

	// Multi-line share-links with URL-encoded UTF-8 #fragment + single quotes + comments containing # and "
	tomlText := `
# comment with "quotes" and tun = "ignored"
password = 'my-secret'
active = "香港-01"
socks-listen = '127.0.0.1:10809'
control = "unix:yamabiko.sock"
exits = ["unused=1.1.1.1:15300"]
nodes = [
  "tsubasa://pw1@hk.example.com:443?transport=faketcp-auto&obfs=tls#%E9%A6%99%E6%B8%AF-01",
  'tsubasa://pw2@jp.example.com:15300#JP-UDP',
]

[route]
domestic = "cn"
`
	if err := os.WriteFile(cfg, []byte(tomlText), 0o600); err != nil {
		t.Fatal(err)
	}

	env, err := ParseNodesOffline(cfg)
	if err != nil {
		t.Fatalf("ParseNodesOffline failed: %v", err)
	}
	if env.Active != "香港-01" || len(env.Nodes) != 2 {
		t.Fatalf("unexpected envelope: %+v", env)
	}
	if env.Nodes[0].Name != "香港-01" || env.Nodes[0].Transport != "faketcp-auto" || !env.Nodes[0].Configured {
		t.Fatalf("unexpected node[0]: %+v", env.Nodes[0])
	}
	if env.Nodes[1].Name != "JP-UDP" || env.Nodes[1].Transport != "udp" {
		t.Fatalf("unexpected node[1]: %+v", env.Nodes[1])
	}

	chk := CheckConfig(cfg, false)
	if !chk.OK || !chk.FakeTCP || chk.Template || chk.Listen != "127.0.0.1:10809" {
		t.Fatalf("CheckConfig unexpected: %+v", chk)
	}

	// Reject TUN, [lanes], [gateway], public control, and LAN listen when allowLAN=false
	badCases := []struct {
		name     string
		toml     string
		allowLAN bool
	}{
		{"tun", "tun = \"yb0\"\nsocks-listen = \"127.0.0.1:10809\"\n", false},
		{"tun_addr_nonempty", "tun-addr = \"10.9.0.2/24\"\nsocks-listen = \"127.0.0.1:10809\"\n", false},
		{"tun_mtu_bad", "tun-mtu = 100\nsocks-listen = \"127.0.0.1:10809\"\n", false},
		{"lanes", "socks-listen = \"127.0.0.1:10809\"\n[lanes]\nwork = \"n1\"\n", false},
		{"gateway", "socks-listen = \"127.0.0.1:10809\"\n[gateway]\nenabled = true\n", false},
		{"lan_off", "socks-listen = \"0.0.0.0:10809\"\n", false},
		{"public_ip_lan_on", "socks-listen = \"8.8.8.8:10809\"\n", true},
		{"public_control", "socks-listen = \"127.0.0.1:10809\"\ncontrol = \"0.0.0.0:9301\"\n", true},
		{"traversal_unix", "socks-listen = \"127.0.0.1:10809\"\ncontrol = \"unix:../escape.sock\"\n", false},
	}
	for _, tc := range badCases {
		p := filepath.Join(dir, tc.name+".toml")
		_ = os.WriteFile(p, []byte(tc.toml), 0o600)
		if res := CheckConfig(p, tc.allowLAN); res.OK {
			t.Errorf("case %s should have been rejected, got OK", tc.name)
		}
	}

	// Accept 0.0.0.0 and Tailscale 100.64/10 when allowLAN=true
	for _, goodListen := range []string{"0.0.0.0:10809", "192.168.50.2:10809", "100.100.1.2:10809"} {
		p := filepath.Join(dir, "lan.toml")
		_ = os.WriteFile(p, []byte(`socks-listen = "`+goodListen+`"`+"\n"), 0o600)
		if res := CheckConfig(p, true); !res.OK {
			t.Errorf("allowLAN=true rejected %s: %s", goodListen, res.Message)
		}
	}
}

func TestCheckTCPPorts(t *testing.T) {
	busy, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	addr := busy.Addr().String()
	_, port, _ := net.SplitHostPort(addr)
	path := filepath.Join(t.TempDir(), "ports.toml")
	if err := os.WriteFile(path, []byte(`socks-listen = "`+addr+`"`), 0o600); err != nil {
		t.Fatal(err)
	}
	args := []string{"-config", path, "-plain-error"}
	if runCheckConfig(args) != 0 || runCheckConfig(append(args, "-check-ports")) != 1 {
		t.Fatal("port probe must be opt-in and reject an occupied SOCKS port")
	}
	cfg := CheckConfig(path, false)
	if err := checkTCPPorts(cfg); err == nil || !strings.Contains(err.Error(), "socks-listen") ||
		!strings.Contains(err.Error(), "端口已被占用") || !strings.Contains(err.Error(), port) {
		t.Fatalf("missing SOCKS port diagnostic: %v", err)
	}
	busy.Close()
	cfg.Control = "localhost:" + port
	if err := checkTCPPorts(cfg); err == nil || !strings.Contains(err.Error(), "control") {
		t.Fatalf("missed control/SOCKS conflict: %v", err)
	}
	cfg.Control = "unix:yamabiko.sock"
	if err := checkTCPPorts(cfg); err != nil {
		t.Fatalf("probe leaked a listener or checked a Unix socket: %v", err)
	}
}

func TestTemplateDetection(t *testing.T) {
	cfg := filepath.Join(t.TempDir(), "yamabiko.toml")
	for _, tc := range []struct {
		name string
		body string
		want bool
	}{
		{"filled old template", `password = "p#ss" # REPLACE_ME
exits = ["main=127.0.0.1:15300"]`, false},
		{"quoted hash", `password = 'p#ss' # REPLACE_ME
exits = [
  # "main=REPLACE_ME:15300",
  "main=127.0.0.1:15300",
]`, false},
		{"unfilled password", `password = "REPLACE_ME"
exits = ["main=127.0.0.1:15300"]`, true},
		{"unfilled server", `password = 'p#ss'
exits = [
  "main=REPLACE_ME:15300", # example
]`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			text := "# 将两处 REPLACE_ME 替换为实际值\nsocks-listen = \"127.0.0.1:10809\"\n" + tc.body
			if err := os.WriteFile(cfg, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
			if res := CheckConfig(cfg, false); !res.OK || res.Template != tc.want {
				t.Fatalf("CheckConfig: %+v, want template=%v", res, tc.want)
			}
			if rc := runCheckConfig([]string{"-config", cfg, "-is-template"}); rc > 1 || (rc == 0) != tc.want {
				t.Fatalf("-is-template returned %d, want template=%v", rc, tc.want)
			}
		})
	}
}

func TestSanitizeConfig(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "runtime.toml")
	dst := filepath.Join(dir, "clean.toml")

	// Simulates composeTOML output with empty tun-addr, tun, tun-mtu
	composed := `password = "pw"
exits = ["a=1.1.1.1:15300", "b=2.2.2.2:15300"]
active = "a"
tun-addr = ""
tun      = "yamabiko0"
tun-mtu  = 1380
socks-listen = "127.0.0.1:10809"
control = "unix:yamabiko.sock"

[fec]
enabled = true
`
	if err := os.WriteFile(src, []byte(composed), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SanitizeConfig(src, dst, "b"); err != nil {
		t.Fatalf("SanitizeConfig failed: %v", err)
	}
	chk := CheckConfig(dst, false)
	if !chk.OK || chk.Active != "b" {
		t.Fatalf("sanitized config failed CheckConfig: %+v", chk)
	}
	raw, _ := os.ReadFile(dst)
	if strings.Contains(string(raw), "tun-addr") || strings.Contains(string(raw), "tun      =") {
		t.Fatalf("tun/tun-addr fields remained in sanitized output:\n%s", string(raw))
	}
	if !strings.Contains(string(raw), "tun-mtu  = 1380") {
		t.Fatalf("tun-mtu should be preserved for userspace stack:\n%s", string(raw))
	}

	// Verify real control-panel exported SOCKS config (with tun-mtu = 1380, paths = 2, control = 127.0.0.1:9301) passes directly
	panelCfg := filepath.Join(dir, "panel.toml")
	panelTOML := `# yamabiko.toml — written by the yamabiko control panel
password = "test-psk-value"
exits  = ["JP=203.0.113.10:15500"]
active = "JP"
tun-mtu  = 1380
mtu      = 1452
max-rate = "20M"
transport = "udp"
socks-listen = "127.0.0.1:10810"
dns = ["1.1.1.1", "8.8.8.8"]
window   = "auto"
policy   = "auto"
calibrate = true
pmtu      = true
reorder   = true
paths     = 2
keepalive = "15s"
control  = "127.0.0.1:9301"

[fec]
enabled = true
gen = 16
min = 1
target = 0.02
harq = true

[route]
domestic = "none"
direct = ["192.168.0.0/16", "127.0.0.0/8"]
ipv6 = "block"
`
	_ = os.WriteFile(panelCfg, []byte(panelTOML), 0o600)
	if panelRes := CheckConfig(panelCfg, false); !panelRes.OK || panelRes.Listen != "127.0.0.1:10810" {
		t.Fatalf("control-panel TOML rejected: %+v", panelRes)
	}
}

func TestControlClientEndpoints(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("/status", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"active":"node-b","version":"v310.29"}`))
	})
	mux.HandleFunc("/nodes", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"name":"node-a","ok":true,"rtt_ms":15},{"name":"node-b","ok":true,"rtt_ms":22}]`))
	})
	mux.HandleFunc("/switch", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Query().Get("exit") != "node-a" {
			http.Error(w, "bad switch", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte("saved; restart required"))
	})
	mux.HandleFunc("/socks/qr", func(w http.ResponseWriter, r *http.Request) {
		// Crucial contract check: -index maps to query key "i"!
		if r.URL.Query().Get("name") != "tablet" || r.URL.Query().Get("i") != "1" {
			http.Error(w, "wrong qr params: "+r.URL.RawQuery, http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte("PNGDATA"))
	})
	mux.HandleFunc("/config/fields", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !bytes.Contains(body, []byte(`"domestic":"cn"`)) {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte("saved"))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()
	addr := strings.TrimPrefix(srv.URL, "http://")

	dir := t.TempDir()
	statusFile := filepath.Join(dir, "status_code")
	qrFile := filepath.Join(dir, "qr.png")

	// 1. /switch 202 + status-file
	if rc := runCtl([]string{"-addr", addr, "-method", "POST", "-path", "/switch", "-exit", "node-a", "-status-file", statusFile}); rc != 0 {
		t.Fatalf("switch returned rc=%d", rc)
	}
	codeBytes, _ := os.ReadFile(statusFile)
	if strings.TrimSpace(string(codeBytes)) != "202" {
		t.Fatalf("expected status 202, got %q", string(codeBytes))
	}

	// 2. /socks/qr with -index 1 -> ?name=tablet&i=1 -> output file
	if rc := runCtl([]string{"-addr", addr, "-path", "/socks/qr", "-name", "tablet", "-index", "1", "-output", qrFile}); rc != 0 {
		t.Fatalf("socks/qr returned rc=%d", rc)
	}
	qrBytes, _ := os.ReadFile(qrFile)
	if string(qrBytes) != "PNGDATA" {
		t.Fatalf("unexpected qr output: %q", string(qrBytes))
	}

	// 3. /config/fields with -body-base64
	b64 := base64.StdEncoding.EncodeToString([]byte(`{"domestic":"cn"}`))
	if rc := runCtl([]string{"-addr", addr, "-method", "POST", "-path", "/config/fields", "-body-base64", b64}); rc != 0 {
		t.Fatalf("config/fields returned rc=%d", rc)
	}

	// 4. Reject non-loopback control address
	if _, _, _, err := validateControlAddress("192.168.1.2:9301"); err == nil {
		t.Fatal("expected non-loopback control address to be rejected")
	}
}

func TestSocks5ProbeEndToEnd(t *testing.T) {
	// Start local HTTP server returning an exit IP
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "yamabiko_ksu-socksprobe/1" {
			http.Error(w, "bad ua", http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte("203.0.113.88\n"))
	}))
	defer httpSrv.Close()

	// Start minimal RFC 1928 SOCKS5 server forwarding to httpSrv
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 260)
				// Greeting
				if _, err := io.ReadFull(conn, buf[:2]); err != nil {
					return
				}
				nMethods := int(buf[1])
				if _, err := io.ReadFull(conn, buf[:nMethods]); err != nil {
					return
				}
				_, _ = conn.Write([]byte{0x05, 0x00})

				// Request header
				if _, err := io.ReadFull(conn, buf[:4]); err != nil {
					return
				}
				var host string
				switch buf[3] {
				case 0x01:
					_, _ = io.ReadFull(conn, buf[:4])
					host = net.IP(buf[:4]).String()
				case 0x03:
					_, _ = io.ReadFull(conn, buf[:1])
					dlen := int(buf[0])
					_, _ = io.ReadFull(conn, buf[:dlen])
					host = string(buf[:dlen])
				}
				_, _ = io.ReadFull(conn, buf[:2])
				port := binary.BigEndian.Uint16(buf[:2])
				up, err := net.Dial("tcp", net.JoinHostPort(host, strconv.Itoa(int(port))))
				if err != nil {
					_, _ = conn.Write([]byte{0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
					return
				}
				defer up.Close()
				_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})
				go func() { _, _ = io.Copy(up, conn) }()
				_, _ = io.Copy(conn, up)
			}(c)
		}
	}()

	// Capture stdout from runProbe while testing 0.0.0.0:<port> normalization
	_, socksPort, _ := net.SplitHostPort(ln.Addr().String())
	oldStdout := os.Stdout
	rPipe, wPipe, _ := os.Pipe()
	os.Stdout = wPipe
	rc := runProbe([]string{"-proxy", "0.0.0.0:" + socksPort, "-url", httpSrv.URL})
	_ = wPipe.Close()
	os.Stdout = oldStdout

	out, _ := io.ReadAll(rPipe)
	if rc != 0 {
		t.Fatalf("runProbe failed rc=%d output=%s", rc, string(out))
	}
	var res ProbeResult
	if err := json.Unmarshal(out, &res); err != nil {
		t.Fatalf("invalid probe JSON: %v", err)
	}
	if !res.OK || !res.LocalListen || !res.SocksOK || res.ExitIP != "203.0.113.88" {
		t.Fatalf("unexpected probe result: %+v", res)
	}
}
