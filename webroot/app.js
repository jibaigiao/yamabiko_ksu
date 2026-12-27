(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const KSU = !!(window.ksu && typeof window.ksu.exec === "function");
  const MOD = { dir: "/data/adb/modules/yamabiko_ksu", version: "" };
  const state = {
    page: "service", section: "servers", status: null, core: null, nodes: [], active: "",
    fields: null, fieldsLoaded: false, raw: false, rawText: "", rawLoaded: false,
    dirty: false, maxBootFailDirty: false, busy: false,
    history: [], lastBytes: null, connections: [], names: null, devices: null,
    coreLogLast: null, modLogSnapshot: null,
    pollSeq: 0, formSeq: 0, logSeq: 0
  };
  const pollLock = { status: false, conn: false, coreLog: false, modLog: false };
  const labels = {
    service: ["服务", "线路、流量与实时连接"],
    settings: ["设置", "原版七区配置与 Raw TOML"],
    names: ["Names", "名称分流与判定"],
    logs: ["日志", "核心日志与模块日志"],
    devices: ["设备", "SOCKS 密钥与局域网分享"],
    safety: ["安全", "启动保护、局域网权限与 BoxProxy 兼容"]
  };

  function el(tag, cls, textValue) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (textValue !== undefined && textValue !== null) node.textContent = String(textValue);
    return node;
  }
  function text(value, fallback = "—") {
    if (value === undefined || value === null || value === "") return fallback;
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  }
  function num(value) { const n = Number(value); return Number.isFinite(n) ? n : 0; }
  function bytes(n) {
    n = num(n); const units = ["B", "KiB", "MiB", "GiB", "TiB"]; let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
  }
  function rate(n) { return `${bytes(n)}/s`; }
  function duration(seconds) {
    seconds = Math.max(0, Math.floor(num(seconds)));
    const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60);
    return h ? `${h}h ${m}m` : `${m}m ${seconds % 60}s`;
  }
  function toast(message, tone = "") {
    if (KSU && typeof window.ksu.toast === "function" && !tone) {
      try { window.ksu.toast(String(message)); return; } catch (_) {}
    }
    const item = el("div", "toast", message);
    if (tone) item.dataset.tone = tone;
    $("toastRegion").appendChild(item);
    setTimeout(() => item.remove(), 3500);
  }
  function showError(context, err) {
    const lines = [`操作：${context}`, `错误：${err && err.message ? err.message : String(err)}`];
    if (err && err.errno !== undefined) lines.push(`errno：${err.errno}`);
    if (err && err.stderr) lines.push(`stderr：\n${err.stderr}`);
    if (err && err.stdout) lines.push(`stdout：\n${err.stdout}`);
    $("errorTitle").textContent = `${context}失败`;
    $("errorDetails").textContent = lines.join("\n");
    $("errorPanel").hidden = false;
    console.warn(context, err);
  }
  function quote(value) { return "'" + String(value).replace(/'/g, "'\\''") + "'"; }
  let callbackId = 0;
  function exec(command) {
    return new Promise((resolve, reject) => {
      if (!KSU) return reject(new Error("当前没有 KernelSU JS Bridge"));
      const name = `__yb_${Date.now()}_${++callbackId}`;
      window[name] = (errno, stdout, stderr) => {
        delete window[name];
        const result = { errno: Number(errno), stdout: String(stdout || ""), stderr: String(stderr || "") };
        if (result.errno !== 0) {
          let msg = result.stderr.trim();
          if (!msg && result.stdout.trim()) {
            try {
              const parsed = JSON.parse(result.stdout.trim());
              if (parsed && parsed.message) msg = parsed.message;
            } catch (_) { msg = result.stdout.trim(); }
          }
          const e = new Error(msg || `命令退出码 ${result.errno}`);
          Object.assign(e, result);
          reject(e);
        } else resolve(result);
      };
      try { window.ksu.exec(command, "{}", name); }
      catch (e) { delete window[name]; reject(e); }
    });
  }
  function ctl(args) {
    const command = ["sh", quote(`${MOD.dir}/scripts/ctl.sh`), ...args.map(quote)].join(" ");
    return exec(command);
  }
  async function raw(args) { return (await ctl(args)).stdout; }
  async function json(args) {
    const out = (await raw(args)).trim();
    if (!out) throw new Error(`${args[0]} 返回为空`);
    try { return JSON.parse(out); }
    catch (e) { const err = new Error(`${args[0]} 返回无效 JSON：${e.message}`); err.stdout = out; throw err; }
  }
  function b64(textValue) {
    const data = new TextEncoder().encode(textValue);
    let binary = "";
    for (let i = 0; i < data.length; i += 32768) {
      binary += String.fromCharCode.apply(null, data.subarray(i, i + 32768));
    }
    return btoa(binary);
  }
  function busy(on) {
    state.busy = on;
    document.querySelectorAll("[data-ksu], .node-switch").forEach(node => { node.disabled = on || !KSU; });
    $("operationState").hidden = !on;
    document.body.setAttribute("aria-busy", on ? "true" : "false");
  }
  async function action(context, fn) {
    if (state.busy || !KSU) return false;
    busy(true);
    $("operationState").textContent = `正在执行：${context}…`;
    $("errorPanel").hidden = true;
    try { await fn(); return true; }
    catch (e) { showError(context, e); toast(`${context}失败`, "bad"); return false; }
    finally { busy(false); }
  }
  function badge(node, value, tone = "muted") { node.textContent = value; node.dataset.tone = tone; }
  function replace(id, children) { $(id).replaceChildren(...children); }
  function fieldRow(label, value) {
    const row = el("div");
    row.append(el("dt", "", label), el("dd", "breakable", value));
    return row;
  }

  function resolveModule() {
    if (!KSU || typeof window.ksu.moduleInfo !== "function") return;
    try {
      const info = JSON.parse(window.ksu.moduleInfo());
      const path = info.moduleDir || info.module_dir || info.path;
      if (path && path.startsWith("/")) MOD.dir = path.replace(/\/+$/, "");
      if (info.version) MOD.version = String(info.version);
    } catch (_) {}
    $("modulePath").textContent = `${MOD.dir}/scripts/ctl.sh`;
  }

  function confirmDiscard() {
    if (!state.dirty) return true;
    return confirm("当前有未保存的配置修改，确定放弃修改吗？");
  }

  function markDirty(note) {
    state.dirty = true;
    const node = $("configState");
    node.textContent = note || "有未保存修改；请点击右上角“保存”";
    node.dataset.tone = "warn";
  }

  function setConfigNote(message, tone = "") {
    const node = $("configState");
    node.textContent = message;
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
  }

  function goPage(page) {
    state.page = page;
    document.querySelectorAll("[data-page-panel]").forEach(panel => {
      const active = panel.dataset.pagePanel === page;
      panel.hidden = !active;
      panel.classList.toggle("active", active);
    });
    document.querySelectorAll("[data-page]").forEach(button => {
      const active = button.dataset.page === page;
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    $("pageTitle").textContent = labels[page][0];
    $("pageSubtitle").textContent = labels[page][1];
    if (page === "settings" && !state.dirty) {
      if (state.raw) { if (!state.rawLoaded) loadRaw(); }
      else loadFields();
    }
    if (page === "names") refreshNames();
    if (page === "logs") { refreshCoreLogs(); refreshLog(); }
    if (page === "devices") refreshDevices();
    if (page === "safety") { state.maxBootFailDirty = false; refreshAutodestroy(); }
  }

  function goSection(section) {
    state.section = section;
    document.querySelectorAll("[data-section]").forEach(button => button.classList.toggle("selected", button.dataset.section === section));
    if (state.fields) renderFields();
  }

  function renderStatus() {
    const s = state.status || {}, c = state.core || {};
    const st = s.state === "running" && c.waiting ? "connecting" : s.state || "stopped";
    const running = st === "running";
    const statusMap = {
      running: ["运行中", "good", "good"],
      connecting: ["连接出口中", "warn", "warn"],
      circuit_breaker: ["已熔断", "bad", "bad"],
      disabled: ["模块已禁用", "bad", "bad"],
      template: ["待填模板", "warn", "warn"],
      stopped: ["已停止", "muted", "unknown"]
    };
    const [statusLabel, statusTone, markClass] = statusMap[st] || ["已停止", "muted", "unknown"];
    badge($("statusBadge"), statusLabel, statusTone);
    $("serviceMark").className = `service-mark ${markClass}`;

    const activeName = c.active || state.active || "";
    $("activeNode").textContent = activeName || (st === "template" ? "待填配置" : "未连接");
    const activeObj = state.nodes.find(n => n.name === activeName);
    $("activeServer").textContent = activeObj ? `${activeObj.server} (${activeObj.transport || "udp"})` : s.listen || "等待核心状态";
    $("coreVersion").textContent = c.version ? `yamabiko ${c.version}` : "—";
    $("moduleVersion").textContent = s.module_version || MOD.version || "—";
    $("statusListen").textContent = s.listen || "—";
    $("statusPid").textContent = s.pid || 0;
    $("statusUptime").textContent = s.uptime_seconds ? duration(s.uptime_seconds) : "—";
    $("statusIdentity").textContent = s.identity || "—";
    $("statusIds").textContent = `${text(s.run_uid)} / ${text(s.run_gid)}`;
    $("supervisorState").textContent = s.supervisor_running ? "运行中" : "已停止";

    $("controlPillText").textContent = s.control_ready ? "控制面已连接" : st === "connecting" ? "正在连接控制面" : "控制面未连接";
    $("controlPill").dataset.tone = s.control_ready ? "good" : (st === "circuit_breaker" || st === "disabled") ? "bad" : "warn";
    $("railState").textContent = running ? "服务在线" : st === "connecting" ? "正在连接" : st === "circuit_breaker" ? "服务熔断" : "服务离线";
    $("railDot").dataset.tone = running ? "good" : (st === "circuit_breaker" || st === "disabled") ? "bad" : st === "connecting" ? "warn" : "muted";
    $("railDot").classList.toggle("good", running);

    const readiness = $("controlReadiness");
    if (st === "connecting" && c.waiting) {
      readiness.textContent = "控制面已连接，正在等待出口握手。SOCKS5 监听尚未就绪。";
      readiness.dataset.tone = "warn";
    } else if (running && s.control_ready) {
      readiness.textContent = "核心与控制面已连接，可通过 SOCKS 自测确认出口连通性。";
      readiness.dataset.tone = "good";
    } else if (st === "circuit_breaker") {
      readiness.textContent = "60 秒内连续异常退出已触发熔断；请检查日志并在“安全”页解除熔断。";
      readiness.dataset.tone = "bad";
    } else if (st === "disabled") {
      readiness.textContent = "模块处于禁用状态（可能因连续开机失败自动保护）；请在管理器启用后重试。";
      readiness.dataset.tone = "bad";
    } else if (st === "template") {
      readiness.textContent = "当前仍为默认模板（REPLACE_ME），请前往“设置 -> Raw TOML”填写服务器与密码。";
      readiness.dataset.tone = "warn";
    } else if (st === "connecting") {
      readiness.textContent = "核心进程已启动，正在等待控制面套接字与出口握手就绪…";
      readiness.dataset.tone = "warn";
    } else {
      readiness.textContent = "核心当前未运行；点击“启动”拉起本地 SOCKS5 服务。";
      readiness.dataset.tone = "muted";
    }

    $("statusUpdated").textContent = `更新于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    $("autostartToggle").checked = !!s.autostart;
    $("proxyIdentity").checked = num(s.run_uid) === 0 && num(s.run_gid) === 3005;
    $("allowLanToggle").checked = !!s.allow_lan;
    badge($("securityModeBadge"), s.allow_lan ? "允许局域网" : "纯本地", s.allow_lan ? "warn" : "good");
    $("pageEyebrow").textContent = s.allow_lan ? "YAMABIKO / LAN + LOCAL" : "YAMABIKO / LOCAL";
    if (!state.maxBootFailDirty && document.activeElement !== $("maxBootFail")) {
      $("maxBootFail").value = String(s.max_boot_fail || 3);
    }
    $("safetySummary").textContent = `连续启动失败 ${num(s.boot_fail_count)} / ${num(s.max_boot_fail || 3)}；${s.circuit_breaker ? "运行熔断已触发" : "运行防护正常"}。`;
    badge($("safetyBadge"), s.circuit_breaker ? "熔断中" : "防护正常", s.circuit_breaker ? "bad" : "good");

    const stats = c.stats || {};
    $("downRate").textContent = state.downRate === undefined ? "—" : rate(state.downRate);
    $("upRate").textContent = state.upRate === undefined ? "—" : rate(state.upRate);
    $("downTotal").textContent = `总量 ${bytes(stats.bytes_down)}`;
    $("upTotal").textContent = `总量 ${bytes(stats.bytes_up)}`;
    $("metricRtt").textContent = stats.rtt_ms ? `${num(stats.rtt_ms).toFixed(1)} ms` : "—";
    $("metricMinRtt").textContent = `最短 ${stats.min_rtt_ms ? num(stats.min_rtt_ms).toFixed(1) : "—"} ms`;
    $("metricCapacity").textContent = stats.btlbw_mbps ? `${num(stats.btlbw_mbps).toFixed(2)} Mbit/s` : "—";
    $("metricLoss").textContent = c.stats ? `${num(stats.loss_pct).toFixed(2)}%` : "—";
    $("metricRecovered").textContent = text(stats.recovered, "0");
    $("metricDelivered").textContent = `交付 ${text(stats.delivered, "0")}`;
    $("metricWindow").textContent = stats.window_hi ? `${text(stats.window_lo)}–${text(stats.window_hi)} B` : "无";
    $("metricMtu").textContent = stats.max_wire ? `${text(stats.max_wire)} B` : "—";
    badge($("telemetryBadge"), c.active ? `${c.active} · ${stats.secured ? "已加密" : "握手未完成"}` : "等待数据", c.active ? (stats.secured ? "good" : "warn") : "muted");
    renderPaths(c.paths || [], stats.hops || []);
    drawChart();
  }

  function renderPaths(paths, hops) {
    const items = [];
    paths.forEach(path => {
      const row = el("div", "path-row");
      const head = el("div", "path-heading");
      head.append(el("strong", "", `路径 #${text(path.id)}`));
      const b = el("span", "badge", path.dead ? "失效" : path.active ? "当前承载" : "备用");
      b.dataset.tone = path.dead ? "bad" : path.active ? "good" : "muted";
      head.append(b);
      const line = el("div", path.dead ? "path-line dead" : "path-line");
      const meta = el("p", "path-stats");
      meta.append(
        el("span", "", `RTT ${path.rtt_ms !== undefined ? `${num(path.rtt_ms).toFixed(1)} ms` : "—"}`),
        el("span", "", `收 ${text(path.received, 0)} 包`),
        el("span", "", `发 ${text(path.sent, 0)} 包`)
      );
      row.append(head, line, meta);
      items.push(row);
    });
    if (hops.length) {
      const hopRow = el("div", "hop-row");
      const head = el("div", "path-heading");
      head.append(el("strong", "", "中继跳点 (Hops)"), el("span", "muted", `${hops.length} 跳`));
      const map = el("div", "hop-map");
      hops.forEach(hop => {
        const stop = el("div", "hop-stop");
        stop.append(
          el("strong", "", `Hop ${text(hop.hop)}`),
          el("span", "", `${num(hop.min_rtt_ms).toFixed(1)} ms · ${num(hop.loss_pct).toFixed(2)}% 丢包`)
        );
        map.append(stop);
      });
      hopRow.append(head, map);
      items.push(hopRow);
    }
    if (!items.length) items.push(el("p", "empty-state card", "当前没有 paths / hops 数据。"));
    replace("pathsBoard", items);
  }

  function drawChart() {
    const history = state.history;
    if (history.length < 2) {
      $("chartEmpty").hidden = false;
      $("trafficDownLine").setAttribute("d", "");
      $("trafficUpLine").setAttribute("d", "");
      $("trafficDownArea").setAttribute("d", "");
      return;
    }
    $("chartEmpty").hidden = true;
    const max = Math.max(1, ...history.flatMap(h => [h.down, h.up]));
    const points = key => history.map((h, i) => `${(i / (history.length - 1) * 600).toFixed(1)},${(125 - h[key] / max * 118).toFixed(1)}`).join(" ");
    $("trafficDownLine").setAttribute("d", `M${points("down").replace(/ /g, " L")}`);
    $("trafficUpLine").setAttribute("d", `M${points("up").replace(/ /g, " L")}`);
    $("trafficDownArea").setAttribute("d", `M0,129 L${points("down").replace(/ /g, " L")} L600,129 Z`);
    $("chartScale").textContent = `峰值 ${rate(max)} · 最近 ${history.length} 次采样`;
  }

  async function refreshStatus() {
    if (!KSU || pollLock.status) return;
    pollLock.status = true;
    const seq = ++state.pollSeq;
    try {
      const status = await json(["status"]);
      if (seq !== state.pollSeq) return;
      state.status = status;
      if (status.control_ready) {
        try { state.core = await json(["api_status"]); }
        catch (_) { state.core = null; }
      } else {
        state.core = null;
        state.downRate = undefined;
        state.upRate = undefined;
      }
      const stats = state.core && state.core.stats || {};
      if (state.lastBytes && state.core) {
        const elapsed = Math.max(0.1, (Date.now() - state.lastBytes.time) / 1000);
        const curDown = num(stats.bytes_down), curUp = num(stats.bytes_up);
        if (curDown >= state.lastBytes.down && curUp >= state.lastBytes.up) {
          state.downRate = (curDown - state.lastBytes.down) / elapsed;
          state.upRate = (curUp - state.lastBytes.up) / elapsed;
          state.history.push({ down: state.downRate, up: state.upRate });
          if (state.history.length > 120) state.history.shift();
        }
      }
      if (state.core) state.lastBytes = { time: Date.now(), down: num(stats.bytes_down), up: num(stats.bytes_up) };
      else state.lastBytes = null;
      renderStatus();
    } catch (_) {
      $("statusUpdated").textContent = "状态刷新失败";
    } finally {
      pollLock.status = false;
    }
  }

  async function refreshNodes() {
    if (!KSU) return;
    try {
      const result = await json(["get_nodes"]);
      state.nodes = Array.isArray(result.nodes) ? result.nodes : [];
      state.active = result.active || "";
      const items = [];
      state.nodes.forEach(node => {
        const isCurrent = node.name === state.active;
        const offline = node.configured === true;
        const ok = offline ? null : !!node.ok;
        const card = el("article", "node-item");
        card.dataset.active = isCurrent ? "true" : "false";

        const head = el("div", "node-heading");
        head.append(el("h3", "breakable", node.name));
        const dot = el("span", offline ? "node-state" : ok ? "node-state good" : "node-state bad");
        head.append(dot);

        const rtt = el("p", "node-rtt", offline ? "未测速" : ok ? `${num(node.rtt_ms)} ms` : "无应答");
        const detail = el("p", "node-detail mono", `${node.server || "—"} · ${node.transport || "udp"}`);
        const badges = el("div", "node-badges");
        if (isCurrent) {
          const b = el("span", "badge", "当前线路");
          b.dataset.tone = "good";
          badges.append(b);
        }
        const mark = el("span", "badge", offline ? "离线配置" : ok ? "可达" : "超时");
        mark.dataset.tone = offline ? "muted" : ok ? "good" : "bad";
        badges.append(mark);

        card.append(head, rtt, detail, badges);
        if (!isCurrent) {
          const button = el("button", "button node-switch", "切换到此节点");
          button.type = "button";
          button.dataset.ksu = "";
          button.disabled = state.busy || !KSU;
          button.addEventListener("click", () => action(`切换到 ${node.name}`, async () => {
            const res = await json(["switch_node", node.name]);
            toast(res.message || (res.restart_required ? "已保存目标节点，请重启核心" : `已切换到 ${node.name}`));
            if (res.restart_required) $("restartNotice").hidden = false;
            await Promise.all([refreshNodes(), refreshStatus()]);
          }));
          card.append(button);
        }
        items.push(card);
      });
      if (!items.length) items.push(el("p", "empty-state card", "配置中没有节点。"));
      replace("nodesList", items);
      $("nodesBadge").textContent = state.active ? `当前 ${state.active}` : `${state.nodes.length} 个节点`;
      $("nodesMeta").textContent = `${state.nodes.length} 个节点 · ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
      renderStatus();
    } catch (e) {
      $("nodesMeta").textContent = "节点读取失败";
      showError("读取节点", e);
    }
  }

  async function socksTest() {
    const result = await json(["test"]);
    $("testCard").hidden = false;
    $("testLocalListen").textContent = result.local_listen ? "监听中" : "未监听";
    $("testSocks").textContent = result.socks_ok ? "通过" : "失败";
    $("testDuration").textContent = `${num(result.duration_ms)} ms`;
    $("testExitIp").textContent = result.exit_ip || "—";
    $("testMessage").textContent = result.message || "—";
    badge($("testBadge"), result.socks_ok ? "通过" : "失败", result.socks_ok ? "good" : "bad");
  }

  function renderConnections() {
    const filter = $("connectionFilter").value.trim().toLowerCase();
    const rows = state.connections.filter(c => !filter || [c.app, c.proto, c.local, c.remote].some(v => String(v || "").toLowerCase().includes(filter)));
    const body = $("connectionsBody");
    body.replaceChildren();
    if (!rows.length) {
      const tr = el("tr");
      const td = el("td", "empty-cell", state.connections.length ? "没有匹配的连接" : "当前暂无活动连接");
      td.colSpan = 4;
      tr.append(td);
      body.append(tr);
    }
    rows.forEach(c => {
      const tr = el("tr");
      tr.append(
        el("td", "mono", c.proto || "—"),
        el("td", "breakable", `${c.app || "—"} / ${text(c.pid)}`),
        el("td", "mono breakable", c.local || "—"),
        el("td", "mono breakable", c.remote || "—")
      );
      body.append(tr);
    });
    $("connectionCount").textContent = `${rows.length} / ${state.connections.length}`;
    $("connectionsMeta").textContent = `更新于 ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
  }

  async function refreshConnections() {
    if (!KSU || pollLock.conn || !state.status || !state.status.control_ready) return;
    pollLock.conn = true;
    try {
      const list = await json(["get_connections"]);
      state.connections = Array.isArray(list) ? list : [];
      renderConnections();
    } catch (_) {
      $("connectionsMeta").textContent = "读取连接失败";
    } finally {
      pollLock.conn = false;
    }
  }

  const sections = {
    servers: ["exits", "node_specs", "active", "has_password", "password", "sub_url", "sub_updated", "sub_nodes"],
    routing: ["domestic", "direct", "route_rules", "route_ipv6", "dns", "route_split", "route_refresh", "lanes"],
    names: ["names_enabled", "names_auto", "names_remember", "names_domestic", "names_probe", "names_subnet", "names_serve_stale"],
    mode: ["tun_addr", "tun", "tun_mtu", "socks_listen", "control", "metrics", "apps_enabled", "apps_smart_dns", "apps_direct", "apps_smart", "apps_proxy"],
    wire: ["mtu", "max_rate", "conn_window", "transport", "tcp_sni", "tcp_insecure", "window", "policy", "calibrate", "pmtu", "reorder", "reorder_hold", "reorder_depth", "paths", "keepalive", "hop"],
    repair: ["fec_enabled", "fec_gen", "fec_min", "fec_target", "fec_harq", "cc_enabled", "obfs_enabled", "obfs_prefix", "look", "look_name"],
    upkeep: ["report", "autotune", "verbose", "streams_tcp", "streams_udp", "socks_allow", "socks_no_key", "gateway_enabled", "gateway_lan"]
  };
  const BOOL_KEYS = new Set([
    "names_enabled", "names_auto", "names_remember", "apps_enabled",
    "tcp_insecure", "calibrate", "pmtu", "reorder",
    "fec_enabled", "fec_harq", "cc_enabled", "obfs_enabled",
    "verbose", "streams_tcp", "streams_udp", "gateway_enabled"
  ]);
  const NUM_KEYS = new Set(["mtu", "tun_mtu", "reorder_depth", "paths", "fec_gen", "fec_min", "fec_target"]);
  const LIST_KEYS = new Set([
    "direct", "route_rules", "dns", "names_domestic", "names_probe",
    "apps_direct", "apps_smart", "apps_proxy", "socks_allow", "socks_no_key",
    "gateway_lan", "sub_nodes"
  ]);
  const choices = {
    transport: ["udp", "tcp", "auto", "faketcp", "faketcp-auto"],
    policy: ["auto", "padup", "split"],
    route_ipv6: ["block", "direct"],
    look: ["", "none", "quic", "tls"],
    obfs_prefix: ["none", "tls"],
    route_split: ["", "system", "client"]
  };
  const fieldLabels = {
    active: "启动节点",
    password: "共享 PSK（留空保持不变）",
    has_password: "PSK 状态",
    sub_url: "订阅 URL",
    sub_updated: "订阅上次更新时间",
    sub_nodes: "订阅节点（由核心维护）",
    domestic: "Home Country / domestic",
    direct: "直连 CIDR",
    route_rules: "路由规则（每行一条）",
    route_ipv6: "IPv6 策略",
    dns: "DNS（空表示使用系统 DNS）",
    route_split: "分流模式",
    route_refresh: "远程规则刷新周期",
    tun_mtu: "内层协议栈 MTU (tun-mtu)",
    socks_listen: "SOCKS5 监听地址",
    control: "控制面地址（推荐 unix:yamabiko.sock）",
    metrics: "Prometheus Metrics（仅 127.0.0.1）",
    apps_enabled: "按应用分流",
    apps_smart_dns: "Smart DNS",
    apps_direct: "Direct 应用",
    apps_smart: "Smart 应用",
    apps_proxy: "Proxy 应用",
    mtu: "外层 MTU",
    max_rate: "上传速率上限（如 30M）",
    conn_window: "连接接收窗口（如 32M）",
    transport: "传输协议",
    tcp_sni: "TCP TLS SNI",
    tcp_insecure: "跳过 TLS 证书校验",
    window: "丢包窗口（auto 或范围）",
    policy: "分片填充策略",
    calibrate: "启动自动校准",
    pmtu: "路径 MTU 探测",
    reorder: "接收端乱序重排",
    reorder_hold: "乱序最大等待（如 40ms）",
    reorder_depth: "乱序缓存包数",
    paths: "UDP 多路径数（auto 传输须为 1）",
    keepalive: "Keepalive 周期",
    hop: "会话端口轮换周期（如 10m）",
    fec_enabled: "启用 FEC 前向纠错",
    fec_gen: "FEC 分组大小 (gen)",
    fec_min: "FEC 最小冗余包 (min)",
    fec_target: "FEC 残余丢包率目标",
    fec_harq: "启用 HARQ 重传修复",
    cc_enabled: "实验性 CC 速率控制",
    obfs_enabled: "启用外层混淆",
    obfs_prefix: "混淆前缀",
    look: "协议伪装 (look)",
    look_name: "伪装目标域名 (look-name)",
    names_enabled: "启用 Names 域名分流",
    names_auto: "未命中规则自动探测",
    names_remember: "跨重启记住探测结果",
    names_domestic: "国内/直连 DNS",
    names_probe: "隧道探测 DNS（需支持 ECS）",
    names_subnet: "ECS 国内探测子网",
    names_serve_stale: "过期缓存兜底时长",
    report: "路径质量报告周期",
    autotune: "自动调优周期",
    verbose: "详细调试日志",
    streams_tcp: "TCP Streams 终结加速",
    streams_udp: "UDP Streams 模式",
    socks_allow: "额外允许网段（如 100.64.0.0/10）",
    socks_no_key: "免密钥内网设备 IP",
    gateway_enabled: "局域网网关（无 TUN 禁用）",
    gateway_lan: "网关网段"
  };

  function labelFor(key) { return fieldLabels[key] || key.replace(/_/g, " "); }

  // 独立控件构造器：仅通过 onChange 回传新值，绝不越权污染全局 state.fields。
  function buildControl(key, value, onChange, opts = {}) {
    if (opts.triBool || BOOL_KEYS.has(key) || typeof value === "boolean") {
      if (opts.strictBool) {
        const select = el("select", "input-full");
        [["true", "开启"], ["false", "关闭"]].forEach(([v, label]) => {
          const option = el("option", "", label);
          option.value = v;
          select.append(option);
        });
        select.value = value ? "true" : "false";
        select.addEventListener("change", () => onChange(select.value === "true"));
        return select;
      }
      const select = el("select", "input-full");
      [["__null__", "继承默认"], ["true", "开启"], ["false", "关闭"]].forEach(([v, label]) => {
        const option = el("option", "", label);
        option.value = v;
        select.append(option);
      });
      select.value = value === null || value === undefined ? "__null__" : value ? "true" : "false";
      select.addEventListener("change", () => {
        onChange(select.value === "__null__" ? undefined : select.value === "true");
      });
      return select;
    }

    const choiceList = opts.choices || (key === "domestic"
      ? ["none", ...(((state.fields && state.fields.defaults) || {}).countries || ["cn", "jp"])]
      : choices[key]);
    if (choiceList) {
      const select = el("select", "input-full");
      const current = String(value ?? "");
      choiceList.forEach(v => {
        const option = el("option", "", v || "（未设置）");
        option.value = v;
        select.append(option);
      });
      if (!choiceList.includes(current)) {
        const extra = el("option", "", current);
        extra.value = current;
        select.append(extra);
      }
      select.value = current;
      select.addEventListener("change", () => onChange(select.value));
      return select;
    }

    if (LIST_KEYS.has(key) || Array.isArray(value)) {
      const list = Array.isArray(value) ? value : [];
      const area = el("textarea", "textarea-list mono");
      area.value = list.join("\n");
      area.rows = Math.min(8, Math.max(3, list.length + 1));
      area.placeholder = "每行一项";
      area.readOnly = !!opts.readOnly;
      if (!opts.readOnly) {
        area.addEventListener("input", () => {
          onChange(area.value.split("\n").map(v => v.trim()).filter(Boolean));
        });
      }
      return area;
    }

    const isNum = opts.isNumber || NUM_KEYS.has(key) || typeof value === "number";
    const isPassword = opts.isPassword || key === "password";
    const input = el("input", "input-full");
    input.type = isNum ? "number" : isPassword ? "password" : "text";
    input.readOnly = !!opts.readOnly;
    if (isPassword) {
      input.autocomplete = "new-password";
      if (key === "password") {
        input.value = "";
        input.placeholder = state.fields && state.fields.has_password ? "已配置 PSK；不修改请留空" : "输入共享 PSK";
      } else {
        input.value = value ?? "";
        input.placeholder = opts.placeholder || "节点独立密码（可留空继承全局）";
      }
    } else {
      input.value = value ?? "";
      if (opts.placeholder) input.placeholder = opts.placeholder;
    }
    if (isNum) input.step = key === "fec_target" ? "any" : "1";
    if (!opts.readOnly) {
      input.addEventListener("input", () => {
        if (isNum) {
          const rawVal = input.value.trim();
          onChange(rawVal === "" ? undefined : Number(rawVal));
        } else {
          onChange(input.value);
        }
      });
    }
    return input;
  }

  function makeSettingRow(title, hintText, controlNode, fullWidth = false) {
    const row = el("div", fullWidth ? "setting-row full" : "setting-row");
    const words = el("div", "setting-words");
    words.append(el("strong", "", title));
    if (hintText) words.append(el("p", "hint", hintText));
    const ctrlWrap = el("div", "setting-control");
    ctrlWrap.append(controlNode);
    row.append(words, ctrlWrap);
    return row;
  }

  function renderExits() {
    const group = el("section", "config-group card");
    const head = el("div", "group-heading");
    head.append(el("h3", "", "Exits 简单节点列表（名称=地址:端口）"));
    group.append(head, el("p", "group-note", "所有 Exit 共享全局 PSK、传输协议与混淆配置；支持无缝热切换。"));
    const list = el("div");
    (state.fields.exits || []).forEach((entry, index) => {
      const eq = String(entry).indexOf("=");
      const name = eq >= 0 ? String(entry).slice(0, eq) : String(entry);
      const server = eq >= 0 ? String(entry).slice(eq + 1) : "";
      const row = el("div", "pair-row");
      const nameInput = el("input");
      nameInput.value = name;
      nameInput.placeholder = "节点名";
      const serverInput = el("input", "mono");
      serverInput.value = server;
      serverInput.placeholder = "host:port";
      const update = () => {
        state.fields.exits[index] = `${nameInput.value.trim()}=${serverInput.value.trim()}`;
        markDirty();
      };
      nameInput.addEventListener("input", update);
      serverInput.addEventListener("input", update);
      const remove = el("button", "small-remove", "删除");
      remove.type = "button";
      remove.addEventListener("click", () => {
        state.fields.exits.splice(index, 1);
        markDirty();
        renderFields();
      });
      row.append(nameInput, serverInput, remove);
      list.append(row);
    });
    const add = el("button", "button compact", "添加 Exit");
    add.type = "button";
    add.addEventListener("click", () => {
      (state.fields.exits ||= []).push(`node${state.fields.exits.length + 1}=example.com:15300`);
      markDirty();
      renderFields();
    });
    group.append(list, add);
    return group;
  }

  function renderNodeSpecs() {
    const group = el("section", "config-group card");
    const head = el("div", "group-heading");
    head.append(el("h3", "", "结构化 Nodes（每节点独立协议/密码）"));
    group.append(head);
    const specs = state.fields.node_specs;
    if (!Array.isArray(specs)) {
      group.append(el("p", "hint", "当前配置未使用可解析的结构化 nodes（或由 Raw TOML 自定义链接维护）。"));
      return group;
    }
    group.append(el("p", "group-note", "配置 nodes 后优先级高于上方 Exits；点击展开编辑单节点参数。"));
    specs.forEach((node, index) => {
      const details = el("details", "node-spec");
      if (!node.server || node.server === "example.com:15300") details.open = true;
      const summary = el("summary");
      const titleSpan = el("span", "", node.name || `节点 #${index + 1}`);
      const subSmall = el("small", "mono", `${node.server || "未填地址"} · ${node.transport || "udp"}`);
      summary.append(titleSpan, subSmall);

      const body = el("div", "node-spec-body");
      const specDefs = [
        ["name", "节点名称", { placeholder: "Main-UDP" }],
        ["server", "服务器 (host:port)", { placeholder: "example.com:15300" }],
        ["password", "独立密码", { isPassword: true }],
        ["transport", "传输协议", { choices: choices.transport }],
        ["obfs", "外层混淆", { strictBool: true }],
        ["obfs_prefix", "混淆前缀", { choices: choices.obfs_prefix }],
        ["sni", "TLS / QUIC SNI", { placeholder: "www.example.com" }],
        ["look", "伪装协议 (look)", { choices: choices.look }],
        ["via", "中继链密钥 (via)", { wide: true, placeholder: "可选 tsubasa-middle 链路密码" }]
      ];
      specDefs.forEach(([k, labelText, opt]) => {
        const wrap = el("label", opt.wide ? "wide" : "");
        wrap.textContent = labelText;
        const initial = k === "transport" ? (node.transport || "udp")
          : k === "obfs" ? (node.obfs !== false)
          : k === "obfs_prefix" ? (node.obfs_prefix || "tls")
          : (node[k] ?? "");
        const ctrl = buildControl(`spec_${k}`, initial, newVal => {
          node[k] = newVal;
          titleSpan.textContent = node.name || `节点 #${index + 1}`;
          subSmall.textContent = `${node.server || "未填地址"} · ${node.transport || "udp"}`;
          markDirty();
        }, opt);
        wrap.append(ctrl);
        body.append(wrap);
      });
      const actions = el("div", "node-spec-actions");
      const remove = el("button", "small-remove", "删除此节点");
      remove.type = "button";
      remove.addEventListener("click", () => {
        specs.splice(index, 1);
        markDirty();
        renderFields();
      });
      actions.append(remove);
      body.append(actions);
      details.append(summary, body);
      group.append(details);
    });
    const add = el("button", "button compact", "添加结构化节点");
    add.type = "button";
    add.addEventListener("click", () => {
      specs.push({ name: `node${specs.length + 1}`, server: "example.com:15300", password: "", transport: "udp", obfs: true, obfs_prefix: "tls", sni: "", look: "", via: "" });
      markDirty();
      renderFields();
    });
    group.append(add);
    return group;
  }

  function renderSubscriptionBox() {
    const box = el("section", "config-group card");
    const head = el("div", "group-heading");
    head.append(el("h3", "", "远程订阅"));
    box.append(head);
    const list = el("div", "setting-list");
    list.append(
      makeSettingRow(labelFor("sub_url"), "支持 http:// 或 https:// 订阅地址", buildControl("sub_url", state.fields.sub_url, v => {
        state.fields.sub_url = v;
        markDirty();
      }, { placeholder: "https://example.com/sub" }), true),
      makeSettingRow(labelFor("sub_updated"), "核心自动记录上次拉取时间", buildControl("sub_updated", state.fields.sub_updated || "尚未拉取", () => {}, { readOnly: true }))
    );
    const refresh = el("button", "button", "立即拉取 / 刷新订阅");
    refresh.type = "button";
    refresh.dataset.ksu = "";
    refresh.style.marginTop = "12px";
    refresh.addEventListener("click", () => action("刷新订阅", async () => {
      const res = await raw(["refresh_subscription", (state.fields.sub_url || "").trim()]);
      toast(res.trim() || "订阅已刷新");
      $("restartNotice").hidden = false;
      state.dirty = false;
      await Promise.all([refreshNodes(), loadFields()]);
    }));
    box.append(list, refresh);
    return box;
  }

  function renderFields() {
    if (!state.fields) {
      $("configFields").replaceChildren(el("p", "empty-state card", "正在读取配置字段…"));
      return;
    }
    const keys = sections[state.section] || [];
    const blocks = [];
    if (state.section === "servers") {
      blocks.push(renderExits(), renderNodeSpecs(), renderSubscriptionBox());
    }

    const listCard = el("section", "card setting-list");
    let rowCount = 0;
    const allowLan = !!(state.status && state.status.allow_lan);

    keys.forEach(key => {
      if (["exits", "node_specs", "sub_url", "sub_updated", "sub_nodes", "nodes"].includes(key)) return;
      if (["tun_addr", "tun", "lanes", "gateway_enabled", "gateway_lan"].includes(key)) {
        const row = el("div", "setting-row disabled-setting");
        const words = el("div", "setting-words");
        words.append(el("strong", "", labelFor(key)), el("p", "hint", "无 TUN 安全策略永久禁用，不会写入配置。"));
        row.append(words, el("span", "badge", "已禁用"));
        listCard.append(row);
        rowCount++;
        return;
      }
      if (key === "has_password") {
        const row = el("div", "setting-row");
        const words = el("div", "setting-words");
        words.append(el("strong", "", "全局 PSK 状态"), el("p", "hint", "出于安全原因，已有密钥原文不会回传到前端。"));
        const b = el("span", "badge", state.fields.has_password ? "已配置" : "未配置");
        b.dataset.tone = state.fields.has_password ? "good" : "warn";
        row.append(words, b);
        listCard.append(row);
        rowCount++;
        return;
      }

      let hint = "";
      if (key === "socks_listen") {
        hint = allowLan ? "当前已开启局域网接入：可填 127.0.0.1:10809 或 0.0.0.0:10809" : "当前为纯本机模式：仅允许 127.0.0.1:端口（局域网共享请在“安全”页开启）";
      } else if (key === "control") {
        hint = "推荐 unix:yamabiko.sock（防本机其他 App 越权访问），或 127.0.0.1:9301";
      }
      const isList = LIST_KEYS.has(key) || Array.isArray(state.fields[key]);
      const ctrl = buildControl(key, state.fields[key], newVal => {
        if (newVal === undefined) delete state.fields[key];
        else state.fields[key] = newVal;
        markDirty();
      });
      listCard.append(makeSettingRow(labelFor(key), hint, ctrl, isList));
      rowCount++;
    });

    if (rowCount > 0) blocks.push(listCard);
    $("configFields").replaceChildren(...blocks);
  }

  async function loadFields() {
    if (!KSU || state.raw) return;
    const seq = ++state.formSeq;
    try {
      const fields = await json(["get_config_fields"]);
      if (seq !== state.formSeq) return;
      state.fields = fields;
      state.fieldsLoaded = true;
      state.dirty = false;
      setConfigNote("结构化配置已加载；保存后需重启核心生效。", "good");
      renderFields();
    } catch (_) {
      state.fields = null;
      state.fieldsLoaded = false;
      setConfigNote("结构化表单需要运行中的核心控制面；首次填写或离线排错请切换到“Raw TOML”。");
      $("configFields").replaceChildren(el("p", "empty-state card", "核心未运行或控制面未就绪，请先切换到 Raw TOML 编辑并启动服务。"));
    }
  }

  async function saveFields() {
    if (!state.fields) throw new Error("结构化表单尚未加载，不能保存");
    const out = JSON.parse(JSON.stringify(state.fields));
    delete out.defaults;
    delete out.has_password;
    delete out.tun_addr;
    delete out.tun;
    delete out.lanes;
    delete out.gateway_enabled;
    delete out.gateway_lan;
    if (!out.password) delete out.password;
    const res = await raw(["save_fields", b64(JSON.stringify(out))]);
    toast(res.trim() || "结构化配置已保存");
    $("restartNotice").hidden = false;
    state.dirty = false;
    state.rawLoaded = false;
    await loadFields();
  }

  async function loadRaw() {
    const value = await raw(["get_config"]);
    state.rawText = value;
    state.rawLoaded = true;
    state.dirty = false;
    $("configEditor").value = value;
    setConfigNote("Raw TOML 已从持久配置读取。", "good");
  }

  async function saveRaw(restart) {
    const value = $("configEditor").value;
    const result = await json(["save_config", b64(value)]);
    toast(result.message || "配置已保存");
    state.rawText = value;
    state.dirty = false;
    state.fieldsLoaded = false;
    if (restart) {
      const restarted = await json(["restart"]);
      toast(restarted.message || "已提交重启");
      $("restartNotice").hidden = true;
      await Promise.all([refreshStatus(), refreshNodes()]);
    } else if (state.status && state.status.running) {
      $("restartNotice").hidden = false;
    }
  }

  async function importFile() {
    const file = $("configFile").files && $("configFile").files[0];
    if (!file) throw new Error("请先选择本机 TOML 文件");
    if (file.size > 256 * 1024) throw new Error("文件超过 256 KiB 限制");
    const buffer = await file.arrayBuffer();
    const value = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    if (value.includes("\0")) throw new Error("文件包含非法 NUL 字节，已拒绝");
    $("configEditor").value = value;
    $("configFileName").textContent = `已导入 ${file.name}（尚未保存，请确认后点击保存）`;
    markDirty(`已导入 ${file.name}，尚未保存`);
  }

  function renderNames() {
    const data = state.names || {};
    badge($("namesEnabled"), data.enabled ? "Names 已启用" : "Names 未启用", data.enabled ? "good" : "muted");
    const stats = [];
    Object.entries(data.stats || {}).forEach(([key, value]) => stats.push(fieldRow(key, text(value))));
    if (!stats.length) stats.push(fieldRow("统计", "暂无"));
    replace("namesStats", stats);
    const recent = Array.isArray(data.recent) ? data.recent : [];
    const rows = recent.map(item => {
      const card = el("article", "record-item card");
      card.append(
        el("strong", "breakable", item.name || item.host || item.domain || "—"),
        el("span", "badge", item.verdict || item.decision || "—"),
        el("p", "", item.by || item.reason || item.source || "—")
      );
      return card;
    });
    if (!rows.length) rows.push(el("p", "empty-state card", "暂无最近名称判定记录。"));
    replace("namesRecent", rows);
    $("namesRecentCount").textContent = `${recent.length} 条`;
  }

  async function refreshNames() {
    if (!KSU) return;
    try {
      state.names = await json(["get_names"]);
      renderNames();
    } catch (_) {
      $("namesRecentCount").textContent = "控制面未就绪";
    }
  }

  async function refreshCoreLogs() {
    if (!KSU || pollLock.coreLog) return;
    pollLock.coreLog = true;
    const seq = ++state.logSeq;
    try {
      const data = await json(["get_core_logs"]);
      if (seq !== state.logSeq) return;
      const lines = Array.isArray(data.lines) ? data.lines : [];
      const marker = `${data.last ?? ""}:${lines.length}`;
      if (marker !== state.coreLogLast) {
        state.coreLogLast = marker;
        const box = $("coreLogLines");
        const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
        const items = lines.map(line => {
          const item = el("li");
          item.append(el("span", "core-log-number mono", line.n), el("span", "core-log-text breakable", line.text));
          return item;
        });
        if (!items.length) items.push(el("li", "empty-log", "暂无核心日志。"));
        replace("coreLogLines", items);
        if (nearBottom) box.scrollTop = box.scrollHeight;
      }
      $("coreLogMeta").textContent = `last ${text(data.last, 0)} · ${lines.length} 行 · ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    } catch (_) {
      $("coreLogMeta").textContent = "控制面未就绪";
    } finally {
      pollLock.coreLog = false;
    }
  }

  async function refreshLog() {
    if (!KSU || pollLock.modLog) return;
    pollLock.modLog = true;
    try {
      const value = await raw(["get_log"]);
      const rendered = value || "（暂无模块日志）";
      if (rendered !== state.modLogSnapshot) {
        state.modLogSnapshot = rendered;
        $("logOutput").textContent = rendered;
      }
      $("logMeta").textContent = `最近 150 行 · ${new Date().toLocaleTimeString("zh-CN", { hour12: false })}`;
    } catch (_) {
      $("logMeta").textContent = "读取失败";
    } finally {
      pollLock.modLog = false;
    }
  }

  async function refreshAutodestroy() {
    if (!KSU) return;
    try {
      const value = await raw(["get_autodestroy"]);
      $("autodestroyOutput").textContent = value || "（暂无保护触发记录）";
    } catch (_) {
      $("autodestroyOutput").textContent = "读取失败";
    }
  }

  async function copyValue(value) {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(value);
    else {
      const area = el("textarea");
      area.value = value;
      document.body.append(area);
      area.select();
      if (!document.execCommand("copy")) { area.remove(); throw new Error("复制失败"); }
      area.remove();
    }
    toast("已复制到剪贴板");
  }

  function renderDevices() {
    const data = state.devices || {};
    const listen = data.listen || (state.status && state.status.listen) || "—";
    $("deviceListen").textContent = listen;
    const localOnly = String(listen).startsWith("127.0.0.1:");
    const allowLan = !!(state.status && state.status.allow_lan);
    const note = $("deviceModeNote");
    if (localOnly) {
      note.textContent = allowLan
        ? "已允许局域网接入，但当前 socks-listen 仍为 127.0.0.1；前往“设置 -> 模式”改为 0.0.0.0:端口 并重启后即可生成局域网链接与二维码。"
        : "当前为纯本机模式（127.0.0.1）：可预创建密钥，如需其他设备接入请先在“安全”页开启“允许局域网接入”并将 socks-listen 设为 0.0.0.0:端口。";
      note.dataset.tone = "warn";
    } else {
      note.textContent = "局域网共享已就绪：下方每台设备拥有独立认证链接与二维码。";
      note.dataset.tone = "good";
    }

    const keys = Array.isArray(data.keys) ? data.keys : [];
    const items = [];
    keys.forEach(device => {
      const card = el("article", "device-item");
      const head = el("div", "device-heading");
      const revoke = el("button", "text-button danger-text", "撤销密钥");
      revoke.type = "button";
      revoke.dataset.ksu = "";
      revoke.addEventListener("click", () => {
        if (!confirm(`确定撤销设备“${device.name}”的密钥？`)) return;
        action("撤销密钥", async () => {
          await raw(["delete_socks_key", device.name]);
          toast("设备密钥已撤销");
          await refreshDevices();
        });
      });
      head.append(el("span", "device-stub"), el("h3", "breakable", device.name), revoke);

      const content = el("div", "device-content");
      const links = Array.isArray(device.links) ? device.links : [];
      if (!links.length) {
        content.append(el("p", "hint", "纯本机监听下不生成局域网分享链接。"));
      } else {
        const list = el("div", "device-links");
        links.forEach((link, index) => {
          const row = el("div", "device-link");
          row.append(el("code", "mono", link));
          const copy = el("button", "button compact", "复制");
          copy.type = "button";
          copy.dataset.ksu = "";
          copy.addEventListener("click", () => action("复制链接", () => copyValue(link)));
          const qr = el("button", "button compact", "二维码");
          qr.type = "button";
          qr.dataset.ksu = "";
          qr.addEventListener("click", () => action("读取二维码", () => showQr(device.name, link, index)));
          row.append(copy, qr);
          list.append(row);
        });
        content.append(list);
      }
      card.append(head, content);
      items.push(card);
    });
    if (!items.length) items.push(el("p", "empty-state card", "尚未创建设备密钥。"));
    replace("deviceList", items);
    $("deviceCount").textContent = `${keys.length} 台设备`;
  }

  async function refreshDevices() {
    if (!KSU) return;
    try {
      state.devices = await json(["get_socks_keys"]);
      renderDevices();
    } catch (_) {
      const note = $("deviceModeNote");
      note.textContent = "核心控制面未就绪，启动服务后即可管理设备密钥。";
      note.dataset.tone = "muted";
    }
  }

  async function showQr(name, link, index) {
    const dlg = $("qrDialog");
    if (dlg.showModal) dlg.showModal();
    else dlg.setAttribute("open", "");
    $("qrLinkLabel").textContent = link;
    $("qrStatus").hidden = false;
    $("qrImage").hidden = true;
    const data = await raw(["get_socks_qr", name, String(index)]);
    $("qrImage").src = `data:image/png;base64,${data.trim()}`;
    $("qrImage").hidden = false;
    $("qrStatus").hidden = true;
  }

  function isEffectiveDark() {
    const mode = document.documentElement.dataset.theme || "system";
    if (mode === "dark") return true;
    if (mode === "light") return false;
    return !!(window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches);
  }

  function setTheme(mode) {
    document.documentElement.dataset.theme = mode;
    $("themeToggle").textContent = isEffectiveDark() ? "亮色" : "深色";
    try { localStorage.setItem("yb-theme", mode); } catch (_) {}
  }

  function switchConfigMode(toRaw) {
    if (state.raw === toRaw) return;
    if (!confirmDiscard()) return;
    state.raw = toRaw;
    state.dirty = false;
    $("formMode").classList.toggle("selected", !toRaw);
    $("formMode").setAttribute("aria-pressed", String(!toRaw));
    $("rawMode").classList.toggle("selected", toRaw);
    $("rawMode").setAttribute("aria-pressed", String(toRaw));
    $("formConfig").hidden = toRaw;
    $("rawConfig").hidden = !toRaw;
    if (toRaw) action("读取 Raw 配置", loadRaw);
    else loadFields();
  }

  function bind() {
    document.querySelectorAll("[data-page]").forEach(button => button.addEventListener("click", () => goPage(button.dataset.page)));
    document.querySelectorAll("[data-section]").forEach(button => button.addEventListener("click", () => goSection(button.dataset.section)));
    document.querySelectorAll("[data-go-settings]").forEach(button => button.addEventListener("click", () => {
      goPage("settings");
      if (state.raw) switchConfigMode(false);
      goSection(button.dataset.goSettings);
    }));
    $("themeToggle").addEventListener("click", () => setTheme(isEffectiveDark() ? "light" : "dark"));
    if (window.matchMedia) {
      try {
        matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
          if ((document.documentElement.dataset.theme || "system") === "system") setTheme("system");
        });
      } catch (_) {}
    }

    $("dismissError").addEventListener("click", () => { $("errorPanel").hidden = true; });
    $("dismissRestart").addEventListener("click", () => { $("restartNotice").hidden = true; });
    $("restartFromNotice").addEventListener("click", () => action("重启核心", async () => {
      const r = await json(["restart"]);
      toast(r.message);
      $("restartNotice").hidden = true;
      await Promise.all([refreshStatus(), refreshNodes()]);
    }));

    $("refreshStatus").addEventListener("click", () => action("刷新状态", refreshStatus));
    $("refreshNodes").addEventListener("click", () => action("节点测速", refreshNodes));
    [["startService", "start", "启动服务"], ["stopService", "stop", "停止服务"], ["restartService", "restart", "重启服务"]].forEach(([id, command, label]) => {
      $(id).addEventListener("click", () => action(label, async () => {
        const r = await json([command]);
        toast(r.message);
        if (command === "restart" || command === "stop") $("restartNotice").hidden = true;
        await Promise.all([refreshStatus(), refreshNodes()]);
      }));
    });
    $("runTest").addEventListener("click", () => action("SOCKS 自测", socksTest));
    $("refreshConnections").addEventListener("click", () => action("刷新连接", refreshConnections));
    $("connectionFilter").addEventListener("input", renderConnections);
    $("refreshMetrics").addEventListener("click", () => action("读取 Metrics", async () => {
      $("metricsOutput").textContent = await raw(["get_metrics"]);
    }));

    $("formMode").addEventListener("click", () => switchConfigMode(false));
    $("rawMode").addEventListener("click", () => switchConfigMode(true));
    $("reloadConfig").addEventListener("click", () => {
      if (!confirmDiscard()) return;
      action("重新读取配置", () => state.raw ? loadRaw() : loadFields());
    });
    $("saveConfig").addEventListener("click", () => action("保存配置", () => state.raw ? saveRaw(false) : saveFields()));
    $("saveRestartConfig").addEventListener("click", () => action("保存并重启", () => saveRaw(true)));
    $("importConfig").addEventListener("click", () => action("导入 TOML 文件", importFile));
    $("configEditor").addEventListener("input", () => markDirty("Raw TOML 有未保存修改"));

    $("resetConfig").addEventListener("click", () => {
      if (!confirm("确定将配置重置为默认 REPLACE_ME 模板？（原配置会自动备份为 .bak）")) return;
      action("重置配置", async () => {
        const r = await json(["reset_config"]);
        toast(r.message);
        state.dirty = false;
        if (state.raw) await loadRaw(); else await loadFields();
        await refreshStatus();
      });
    });
    $("restoreConfig").addEventListener("click", () => {
      if (!confirm("确定从 yamabiko.toml.bak 恢复上次备份？")) return;
      action("恢复备份", async () => {
        const r = await json(["restore_config"]);
        toast(r.message);
        state.dirty = false;
        if (state.raw) await loadRaw(); else await loadFields();
        await refreshStatus();
      });
    });

    $("refreshNames").addEventListener("click", () => action("刷新 Names", refreshNames));
    $("tryNameForm").addEventListener("submit", event => {
      event.preventDefault();
      action("判定名称", async () => {
        const name = $("tryNameInput").value.trim();
        if (!name) throw new Error("请输入要判定的域名");
        const result = await json(["try_name", name]);
        $("tryNameResult").hidden = false;
        const v = result.verdict || "—";
        const tone = v === "direct" ? "good" : v === "block" ? "bad" : "warn";
        badge($("tryVerdict"), v, tone);
        $("tryBy").textContent = result.by || "—";
      });
    });

    $("refreshCoreLogs").addEventListener("click", () => action("刷新核心日志", refreshCoreLogs));
    $("refreshLog").addEventListener("click", () => action("刷新模块日志", refreshLog));
    $("clearLog").addEventListener("click", () => {
      if (!confirm("确定清空模块日志？核心内存日志不受影响。")) return;
      action("清空模块日志", async () => {
        await raw(["clear_log"]);
        await refreshLog();
      });
    });
    $("refreshAutodestroy").addEventListener("click", () => action("读取保护历史", refreshAutodestroy));

    $("refreshDevices").addEventListener("click", () => action("刷新设备密钥", refreshDevices));
    $("createDeviceForm").addEventListener("submit", event => {
      event.preventDefault();
      action("创建设备密钥", async () => {
        const name = $("deviceName").value.trim();
        if (!name) throw new Error("请输入设备名");
        await raw(["create_socks_key", name]);
        $("deviceName").value = "";
        toast("设备密钥已创建");
        await refreshDevices();
      });
    });
    $("closeQr").addEventListener("click", () => {
      const dlg = $("qrDialog");
      if (dlg.close) dlg.close();
      else dlg.removeAttribute("open");
    });

    $("autostartToggle").addEventListener("change", async event => {
      const target = event.target.checked;
      const ok = await action("设置开机自启", async () => {
        const r = await json(["set_autostart", target ? "1" : "0"]);
        toast(r.message);
        await refreshStatus();
      });
      if (!ok) event.target.checked = !target;
    });
    $("proxyIdentity").addEventListener("change", async event => {
      const target = event.target.checked;
      const ok = await action("设置运行身份", async () => {
        const r = await json(["set_proxy_identity", target ? "boxproxy" : "standard"]);
        toast(r.message);
        if (state.status && state.status.running) $("restartNotice").hidden = false;
        await refreshStatus();
      });
      if (!ok) event.target.checked = !target;
    });
    $("allowLanToggle").addEventListener("change", async event => {
      const target = event.target.checked;
      const ok = await action("设置局域网接入", async () => {
        const r = await json(["set_allow_lan", target ? "1" : "0"]);
        toast(r.message);
        await refreshStatus();
        if (state.fields) renderFields();
      });
      if (!ok) event.target.checked = !target;
    });
    $("maxBootFail").addEventListener("change", () => { state.maxBootFailDirty = true; });
    $("saveMaxBootFail").addEventListener("click", () => action("保存失败保护阈值", async () => {
      const r = await json(["set_max_boot_fail", $("maxBootFail").value]);
      state.maxBootFailDirty = false;
      toast(r.message);
      await refreshStatus();
    }));
    $("resetSafety").addEventListener("click", () => {
      if (!confirm("确定清零连续失败计数并解除运行熔断？")) return;
      action("重置安全状态", async () => {
        const r = await json(["reset_safety"]);
        toast(r.message);
        await refreshStatus();
      });
    });
  }

  function nonKsu() {
    $("environmentBanner").hidden = false;
    document.querySelectorAll("[data-ksu]").forEach(node => { node.disabled = true; });
    badge($("statusBadge"), "环境不可用", "bad");
  }

  function init() {
    resolveModule();
    bind();
    let theme = "system";
    try { theme = localStorage.getItem("yb-theme") || "system"; } catch (_) {}
    setTheme(theme);
    if (!KSU) { nonKsu(); return; }
    refreshStatus();
    refreshNodes();
    refreshAutodestroy();
    setInterval(() => {
      if (!state.busy && !document.hidden) refreshStatus();
    }, 5000);
    setInterval(() => {
      if (state.busy || document.hidden) return;
      if (state.page === "service" && $("autoConnections").checked) refreshConnections();
      if (state.page === "logs" && $("autoCoreLogs").checked) refreshCoreLogs();
      if (state.page === "logs" && $("autoLogToggle").checked) refreshLog();
    }, 3000);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
  else init();
})();
