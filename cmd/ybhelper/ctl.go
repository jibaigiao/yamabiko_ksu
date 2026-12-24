package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

var allowedControlPaths = map[string]bool{
	"/status":        true,
	"/switch":        true,
	"/nodes":         true,
	"/connections":   true,
	"/logs":          true,
	"/subscription":  true,
	"/names":         true,
	"/names/try":     true,
	"/config":        true,
	"/config/fields": true,
	"/metrics":       true,
	"/healthz":       true,
	"/socks/keys":    true,
	"/socks/qr":      true,
	"/quit":          true,
}

func validateControlAddress(addr string) (network, target, baseURL string, err error) {
	if strings.HasPrefix(addr, "unix:") {
		sock := strings.TrimPrefix(addr, "unix:")
		if sock == "" || !filepath.IsAbs(sock) && !strings.HasPrefix(sock, "/") {
			return "", "", "", errors.New("unix control socket must resolve to an absolute path")
		}
		if strings.Contains(sock, "..") {
			return "", "", "", fmt.Errorf("invalid control socket path %q", addr)
		}
		return "unix", sock, "http://localhost", nil
	}
	host, portStr, splitErr := net.SplitHostPort(addr)
	if splitErr != nil {
		return "", "", "", fmt.Errorf("invalid control address %q", addr)
	}
	port, pErr := strconv.Atoi(portStr)
	if pErr != nil || port < 1 || port > 65535 {
		return "", "", "", fmt.Errorf("invalid control port in %q", addr)
	}
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return "", "", "", fmt.Errorf("control address must be loopback: %q", addr)
	}
	normAddr := net.JoinHostPort(host, portStr)
	return "tcp", normAddr, "http://" + normAddr, nil
}

func newControlHTTPClient(network, target string, timeout time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: timeout}
	tr := &http.Transport{
		Proxy:             nil, // Never allow HTTP_PROXY env to hijack local control requests
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, target)
		},
	}
	return &http.Client{
		Transport: tr,
		Timeout:   timeout,
	}
}

func writeStatusCode(path string, code int) {
	if path == "" {
		return
	}
	_ = writeFileAtomic(path, []byte(fmt.Sprintf("%d\n", code)), 0o600)
}

func doControlRequest(client *http.Client, baseURL, method, path string, query url.Values, body []byte, statusFile string) (int, []byte, error) {
	fullURL := baseURL + path
	if len(query) > 0 {
		fullURL += "?" + query.Encode()
	}
	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, fullURL, bodyReader)
	if err != nil {
		writeStatusCode(statusFile, 0)
		return 0, nil, err
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		writeStatusCode(statusFile, 0)
		return 0, nil, err
	}
	defer resp.Body.Close()

	writeStatusCode(statusFile, resp.StatusCode)
	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, respBytes, fmt.Errorf("control API returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBytes)))
	}
	return resp.StatusCode, respBytes, nil
}

func runCtl(args []string) int {
	fs := flag.NewFlagSet("ctl", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	addr := fs.String("addr", "127.0.0.1:9301", "loopback or unix: control address")
	method := fs.String("method", "GET", "HTTP method (GET, POST, DELETE)")
	path := fs.String("path", "/status", "control API path")
	exitNode := fs.String("exit", "", "exit/node name")
	lane := fs.String("lane", "", "lane name")
	subURL := fs.String("url", "", "subscription URL")
	name := fs.String("name", "", "name query")
	index := fs.Int("index", -1, "QR link index")
	after := fs.Int("after", -1, "log line cursor")
	bodyB64 := fs.String("body-base64", "", "base64 JSON request body")
	output := fs.String("output", "", "write response body to this file")
	statusFile := fs.String("status-file", "", "write HTTP status code")
	withStatus := fs.Bool("with-status", false, "wrap /nodes with active /status")
	parseNodes := fs.Bool("parse-nodes", false, "list configured nodes offline")
	configPath := fs.String("config", "", "parse this TOML instead of HTTP")
	timeout := fs.Duration("timeout", 10*time.Second, "request timeout")

	if err := fs.Parse(args); err != nil {
		return 2
	}

	if *parseNodes {
		if *configPath == "" {
			fmt.Fprintln(os.Stderr, "-config is required with -parse-nodes")
			return 2
		}
		env, err := ParseNodesOffline(*configPath)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(env)
		return 0
	}

	m := strings.ToUpper(strings.TrimSpace(*method))
	if m != http.MethodGet && m != http.MethodPost && m != http.MethodDelete {
		fmt.Fprintln(os.Stderr, "HTTP method is not allowed")
		return 2
	}
	if !allowedControlPaths[*path] {
		fmt.Fprintf(os.Stderr, "control path is not allowed: %s\n", *path)
		return 2
	}
	if *withStatus && *path != "/nodes" {
		fmt.Fprintln(os.Stderr, "-with-status is only valid for /nodes")
		return 2
	}

	var body []byte
	if *bodyB64 != "" {
		decoded, err := base64.StdEncoding.DecodeString(*bodyB64)
		if err != nil {
			fmt.Fprintf(os.Stderr, "invalid base64 request body: %v\n", err)
			return 2
		}
		if len(decoded) > maxConfigBytes {
			fmt.Fprintln(os.Stderr, "request body exceeds 1 MiB")
			return 2
		}
		body = decoded
	}

	network, target, baseURL, err := validateControlAddress(*addr)
	if err != nil {
		writeStatusCode(*statusFile, 0)
		fmt.Fprintln(os.Stderr, err)
		return 2
	}

	q := url.Values{}
	if *exitNode != "" {
		q.Set("exit", *exitNode)
	}
	if *lane != "" {
		q.Set("lane", *lane)
	}
	if *subURL != "" {
		q.Set("url", *subURL)
	}
	if *name != "" {
		q.Set("name", *name)
	}
	if *index >= 0 {
		q.Set("i", strconv.Itoa(*index))
	} else if *path == "/socks/qr" {
		q.Set("i", "0")
	}
	if *after >= 0 {
		q.Set("after", strconv.Itoa(*after))
	}

	client := newControlHTTPClient(network, target, *timeout)
	_, respBody, err := doControlRequest(client, baseURL, m, *path, q, body, *statusFile)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}

	if *withStatus {
		var rawNodes json.RawMessage
		if err := json.Unmarshal(respBody, &rawNodes); err != nil {
			fmt.Fprintf(os.Stderr, "/nodes returned invalid JSON: %v\n", err)
			return 1
		}
		var st struct {
			Active string `json:"active"`
		}
		if _, stBody, stErr := doControlRequest(client, baseURL, http.MethodGet, "/status", nil, nil, ""); stErr == nil {
			_ = json.Unmarshal(stBody, &st)
		}
		wrapped := struct {
			Active string          `json:"active"`
			Nodes  json.RawMessage `json:"nodes"`
		}{
			Active: st.Active,
			Nodes:  rawNodes,
		}
		outBytes, err := json.Marshal(wrapped)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		respBody = append(outBytes, '\n')
	}

	if *output != "" {
		if err := writeFileAtomic(*output, respBody, 0o600); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	}

	_, _ = os.Stdout.Write(respBody)
	if len(respBody) > 0 && respBody[len(respBody)-1] != '\n' {
		_, _ = os.Stdout.Write([]byte{'\n'})
	}
	return 0
}
