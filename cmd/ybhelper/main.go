package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func runCheckConfig(args []string) int {
	fs := flag.NewFlagSet("check-config", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	configPath := fs.String("config", "", "path to yamabiko.toml")
	allowLAN := fs.Bool("allow-lan", false, "allow 0.0.0.0 and private LAN addresses in socks-listen")
	plainErr := fs.Bool("plain-error", false, "print plain error message on failure")
	isTemplate := fs.Bool("is-template", false, "only test for unfilled placeholders (exit 0 if present, 1 if absent)")
	checkPorts := fs.Bool("check-ports", false, "test for TCP listener conflicts before starting the core")
	if err := fs.Parse(args); err != nil || *configPath == "" {
		if *plainErr {
			fmt.Fprintln(os.Stdout, "缺少 -config 参数")
			return 2
		}
		res := ConfigCheckResult{OK: false, Message: "缺少 -config 参数"}
		_ = json.NewEncoder(os.Stdout).Encode(res)
		return 2
	}
	if *isTemplate {
		content, err := readConfigBounded(*configPath)
		if err != nil {
			return 2
		}
		if hasTemplateValue(content) {
			return 0
		}
		return 1
	}
	res := CheckConfig(*configPath, *allowLAN)
	if res.OK && *checkPorts {
		if err := checkTCPPorts(res); err != nil {
			res = ConfigCheckResult{Message: err.Error()}
		}
	}
	if *plainErr {
		if !res.OK {
			fmt.Fprintln(os.Stdout, res.Message)
			return 1
		}
		return 0
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(res)
	if res.OK {
		return 0
	}
	return 1
}

func runSanitizeConfig(args []string) int {
	fs := flag.NewFlagSet("sanitize-config", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	inPath := fs.String("in", "", "input TOML path")
	outPath := fs.String("out", "", "output TOML path")
	setActive := fs.String("set-active", "", "optional active node name to write")
	if err := fs.Parse(args); err != nil || *inPath == "" || *outPath == "" {
		fmt.Fprintln(os.Stderr, "usage: ybhelper sanitize-config -in <src> -out <dst> [-set-active <node>]")
		return 2
	}
	if err := SanitizeConfig(*inPath, *outPath, *setActive); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

func main() {
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(os.Args[0]), ".exe"))
	switch base {
	case "controlclient":
		os.Exit(runCtl(os.Args[1:]))
	case "socksprobe":
		os.Exit(runProbe(os.Args[1:]))
	}

	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: ybhelper <ctl|probe|check-config|sanitize-config> [flags]")
		os.Exit(2)
	}

	sub := os.Args[1]
	rest := os.Args[2:]
	switch sub {
	case "ctl":
		os.Exit(runCtl(rest))
	case "probe":
		os.Exit(runProbe(rest))
	case "check-config":
		os.Exit(runCheckConfig(rest))
	case "sanitize-config":
		os.Exit(runSanitizeConfig(rest))
	default:
		fmt.Fprintf(os.Stderr, "unknown subcommand: %s\n", sub)
		os.Exit(2)
	}
}
