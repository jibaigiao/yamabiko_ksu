package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ProbeResult struct {
	OK          bool   `json:"ok"`
	LocalListen bool   `json:"local_listen"`
	SocksOK     bool   `json:"socks_ok"`
	ExitIP      string `json:"exit_ip"`
	DurationMS  int64  `json:"duration_ms"`
	Message     string `json:"message"`
}

var (
	androidRootOnce sync.Once
	androidRootPool *x509.CertPool
)

// loadRootPool loads system CAs plus Android Conscrypt APEX (Android 14+) and
// legacy /system/etc/security/cacerts (both PEM and raw DER certificates).
func loadRootPool() *x509.CertPool {
	androidRootOnce.Do(func() {
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		dirs := []string{
			"/apex/com.android.conscrypt/cacerts",
			"/system/etc/security/cacerts",
		}
		if envDirs := os.Getenv("SSL_CERT_DIR"); envDirs != "" {
			dirs = append(filepath.SplitList(envDirs), dirs...)
		}
		seen := map[string]bool{}
		added := 0
		for _, dir := range dirs {
			if dir == "" || seen[dir] {
				continue
			}
			seen[dir] = true
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, ent := range entries {
				if ent.IsDir() {
					continue
				}
				raw, err := os.ReadFile(filepath.Join(dir, ent.Name()))
				if err != nil || len(raw) == 0 {
					continue
				}
				if pool.AppendCertsFromPEM(raw) {
					added++
					continue
				}
				if cert, err := x509.ParseCertificate(raw); err == nil {
					pool.AddCert(cert)
					added++
				}
			}
		}
		if added > 0 {
			androidRootPool = pool
		}
	})
	return androidRootPool
}

func normalizeLocalProxyAddr(proxyAddr string) (string, error) {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(proxyAddr))
	if err != nil {
		return "", fmt.Errorf("无效代理地址 %q: %w", proxyAddr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return "", fmt.Errorf("无效代理端口 %q", portStr)
	}
	if host == "" || host == "0.0.0.0" {
		host = "127.0.0.1"
	} else if host == "::" {
		host = "::1"
	}
	return net.JoinHostPort(host, portStr), nil
}

func socks5Dial(ctx context.Context, proxyAddr, targetAddr string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(targetAddr)
	if err != nil {
		return nil, err
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return nil, fmt.Errorf("invalid target port %q", portStr)
	}

	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	cleanup := func(e error) (net.Conn, error) {
		_ = conn.Close()
		return nil, e
	}

	// RFC 1928 method negotiation: VER=5, NMETHODS=1, NO AUTH=0x00
	if _, err := conn.Write([]byte{0x05, 0x01, 0x00}); err != nil {
		return cleanup(err)
	}
	var methodResp [2]byte
	if _, err := io.ReadFull(conn, methodResp[:]); err != nil {
		return cleanup(err)
	}
	if methodResp[0] != 0x05 || methodResp[1] != 0x00 {
		return cleanup(fmt.Errorf("SOCKS5 authentication rejected: 0x%02x", methodResp[1]))
	}

	// Build CONNECT request: VER=5, CMD=1 (CONNECT), RSV=0
	req := []byte{0x05, 0x01, 0x00}
	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			req = append(req, 0x01)
			req = append(req, ip4...)
		} else {
			req = append(req, 0x04)
			req = append(req, ip.To16()...)
		}
	} else {
		if len(host) == 0 || len(host) > 255 {
			return cleanup(errors.New("SOCKS5 target hostname length invalid"))
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	var portBytes [2]byte
	binary.BigEndian.PutUint16(portBytes[:], uint16(portNum))
	req = append(req, portBytes[:]...)

	if _, err := conn.Write(req); err != nil {
		return cleanup(err)
	}

	var respHead [4]byte
	if _, err := io.ReadFull(conn, respHead[:]); err != nil {
		return cleanup(err)
	}
	if respHead[0] != 0x05 {
		return cleanup(fmt.Errorf("invalid SOCKS5 version %d", respHead[0]))
	}
	if respHead[1] != 0x00 {
		return cleanup(fmt.Errorf("SOCKS5 connect failed, reply code %d", respHead[1]))
	}

	// Consume BND.ADDR + BND.PORT
	var skipLen int
	switch respHead[3] {
	case 0x01:
		skipLen = 4 + 2
	case 0x04:
		skipLen = 16 + 2
	case 0x03:
		var domLen [1]byte
		if _, err := io.ReadFull(conn, domLen[:]); err != nil {
			return cleanup(err)
		}
		skipLen = int(domLen[0]) + 2
	default:
		return cleanup(fmt.Errorf("invalid SOCKS5 address type %d", respHead[3]))
	}
	if _, err := io.CopyN(io.Discard, conn, int64(skipLen)); err != nil {
		return cleanup(err)
	}

	return conn, nil
}

func emitProbe(res ProbeResult) int {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(res)
	if res.OK {
		return 0
	}
	return 1
}

func runProbe(args []string) int {
	fs := flag.NewFlagSet("probe", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	proxyFlag := fs.String("proxy", "127.0.0.1:10809", "local SOCKS5 address")
	urlFlag := fs.String("url", "https://api.ipify.org/", "HTTP(S) URL returning an IP")
	timeoutFlag := fs.Duration("timeout", 12*time.Second, "overall timeout")

	if err := fs.Parse(args); err != nil {
		return emitProbe(ProbeResult{Message: err.Error()})
	}

	start := time.Now()
	proxyAddr, err := normalizeLocalProxyAddr(*proxyFlag)
	if err != nil {
		return emitProbe(ProbeResult{Message: err.Error()})
	}

	ctx, cancel := context.WithTimeout(context.Background(), *timeoutFlag)
	defer cancel()

	// Step 1: Verify local SOCKS5 port is actually listening
	var preDial net.Dialer
	probeConn, err := preDial.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return emitProbe(ProbeResult{
			LocalListen: false,
			DurationMS:  time.Since(start).Milliseconds(),
			Message:     fmt.Sprintf("本地端口未监听 (%s): %v", proxyAddr, err),
		})
	}
	_ = probeConn.Close()

	// Step 2: End-to-end HTTP(S) probe over SOCKS5
	tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
	if pool := loadRootPool(); pool != nil {
		tlsCfg.RootCAs = pool
	}
	tr := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
		TLSClientConfig:   tlsCfg,
		DialContext: func(dialCtx context.Context, _, addr string) (net.Conn, error) {
			return socks5Dial(dialCtx, proxyAddr, addr)
		},
	}
	client := &http.Client{Transport: tr}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSpace(*urlFlag), nil)
	if err != nil {
		return emitProbe(ProbeResult{
			LocalListen: true,
			DurationMS:  time.Since(start).Milliseconds(),
			Message:     fmt.Sprintf("测试 URL 无效: %v", err),
		})
	}
	req.Header.Set("User-Agent", "yamabiko_ksu-socksprobe/1")
	req.Header.Set("Accept", "text/plain, application/json;q=0.8, */*;q=0.5")

	resp, err := client.Do(req)
	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		return emitProbe(ProbeResult{
			LocalListen: true,
			SocksOK:     false,
			DurationMS:  elapsed,
			Message:     fmt.Sprintf("代理转发失败: %v", err),
		})
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return emitProbe(ProbeResult{
			LocalListen: true,
			SocksOK:     false,
			DurationMS:  elapsed,
			Message:     fmt.Sprintf("读取响应失败: %v", err),
		})
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return emitProbe(ProbeResult{
			LocalListen: true,
			SocksOK:     false,
			DurationMS:  elapsed,
			Message:     fmt.Sprintf("远端返回 HTTP %d", resp.StatusCode),
		})
	}

	exitIP := extractExitText(string(rawBody))
	return emitProbe(ProbeResult{
		OK:          true,
		LocalListen: true,
		SocksOK:     true,
		ExitIP:      exitIP,
		DurationMS:  elapsed,
		Message:     fmt.Sprintf("SOCKS5 连通正常 (%s)", *urlFlag),
	})
}

func extractExitText(body string) string {
	line := strings.TrimSpace(body)
	if idx := strings.IndexAny(line, "\r\n"); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	if ip := net.ParseIP(line); ip != nil {
		return ip.String()
	}
	if len(line) > 64 {
		return line[:64]
	}
	return line
}
