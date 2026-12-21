#!/usr/bin/ucode
// CF 节点优选：状态渲染
//
// 作用：
//   1. 解析 CloudflareST 的 result.csv（兼容 6 列与 7 列）。
//   2. 只读体检 Open-Box / mihomo：只统计节点配置里对优选域名和当前优选 IP 的引用次数与版本号，
//      不输出任何节点凭据。
//   3. 生成 state.json、history.json，并把可公开的字段注入模板生成 /www/cf-status.html。
//
// 用法：
//   render_status.uc
//       重新渲染 state.json 与状态页（不改历史）
//   render_status.uc --finish <status> <trigger> <mode> <duration_sec> <note> <bypass_mode>
//       记录一次运行结果并渲染

'use strict';

import { readfile, writefile, rename, access, stat, popen } from 'fs';
import { cursor } from 'uci';

// 直连通道的说明，显示在状态里
const BYPASS_NOTE = '独立网络命名空间直连（不经过 Open-Box 透明代理，出口为家宽）';

const WORKDIR = '/root/cf_optimize';
const RESULT = `${WORKDIR}/result.csv`;
const STATE = `${WORKDIR}/state.json`;
const HISTORY = `${WORKDIR}/history.json`;
const TEMPLATE = `${WORKDIR}/cf-status.tpl.html`;
const STATUS_HTML = '/www/cf-status.html';
const RUNTIME = '/tmp/cf-optimize-runtime.json';
const LOCK = '/tmp/cf-optimize.lock';
const VERSION_CACHE = `${WORKDIR}/cfst.version`;
const CFST = `${WORKDIR}/CloudflareST`;

const MIHOMO_YAML = '/opt/open-box/etc/mihomo.yaml';
const MIHOMO_META = '/opt/open-box/meta.json';
const KERNEL_FILE = '/opt/open-box/etc/router-kernel';
const HOSTS = '/etc/hosts';

const STAGES = ['idle', 'starting', 'testing_latency', 'testing_speed', 'updating_hosts', 'rendering', 'done', 'stopped', 'failed'];

// 允许出现在免登录状态页里的字段
const PUBLIC_KEYS = [
	'generated_at', 'running', 'stage', 'stage_label', 'percent',
	'last_run_at', 'last_status', 'last_duration_sec', 'bypass_mode', 'bypass_note',
	'active_ip', 'active_ip_source', 'active_colo', 'active_latency_ms', 'active_loss_pct', 'active_speed_mbs',
	'cron_enabled', 'next_cron', 'integration', 'candidates', 'history', 'status_page_ready'
];

function die(msg) {
	warn(`[render_status] ${msg}\n`);
	exit(1);
}

// ---------- 基础工具 ----------
// 注意：ucode 严格模式下函数声明不会整体提升，函数必须定义在第一次调用之前。
// 本文件按"被调用者在前、调用者在后"的顺序排列，新增函数时请保持这一约定。
// 时间格式化。注意：这台路由器的 ucode（2026.01.16）里 localtime() 的 mon 已经是 1~12，不需要再加 1。
function fmt_time(ms) {
	const t = localtime(int(ms / 1000));
	return sprintf('%04d-%02d-%02d %02d:%02d:%02d', t.year, t.mon, t.mday, t.hour, t.min, t.sec);
}

function now_str() {
	return fmt_time(time() * 1000);
}

function atomic_write(path, content) {
	const tmp = `${path}.tmp`;
	if (writefile(tmp, content) == null) die(`无法写入 ${tmp}`);
	if (!rename(tmp, path)) die(`无法替换 ${path}`);
}

function read_text(path) {
	try {
		const raw = readfile(path);
		return (type(raw) == 'string') ? raw : null;
	}
	catch (e) { return null; }
}

function read_json(path, fallback) {
	const raw = read_text(path);
	if (raw == null || trim(raw) == '') return fallback;
	try {
		const v = json(raw);
		return (v != null) ? v : fallback;
	}
	catch (e) { return fallback; }
}

// 数字解析：非法返回 null
function num(v) {
	const t = type(v);
	if (t == 'int' || t == 'double') return +v;
	if (t != 'string' || !match(v, /^-?\d+(\.\d+)?$/)) return null;
	return +v;
}

function num_or(v, def) {
	const n = num(v);
	return (n == null) ? def : n;
}

function shellquote(s) {
	return `'${replace('' + s, "'", "'\\''")}'`;
}

// ---------- 配置 ----------
function cfg(c, key, def) {
	const v = c.get('cf_optimize', 'main', key);
	return (v == null || '' + v == '') ? def : '' + v;
}

function cfg_num(c, key, def, lo, hi) {
	const n = num(cfg(c, key, ''));
	if (n == null || n < lo || n > hi) return def;
	return n;
}

function cfg_flag(c, key) {
	return cfg(c, key, '0') == '1';
}

// ---------- 校验 ----------
// 注意：这台路由器的 ucode 里 index() 找不到时返回 -1 而不是 null，判断"包含"要用 >= 0，判断"不包含"要用 < 0。

function domain_ok(d) {
	// 与 cf-autoupdate.sh 的 domain_ok 保持一致；硬性拒绝 argotunnel.com
	if (type(d) != 'string' || length(d) == 0 || length(d) > 253) return false;
	if (index(d, 'argotunnel') >= 0 || index(d, 'trycloudflare') >= 0) return false;
	if (!match(d, /^[a-zA-Z0-9.-]+$/)) return false;
	if (index(d, '.') < 0) return false;
	for (let seg in split(d, '.')) {
		if (length(seg) == 0 || length(seg) > 63) return false;
		if (!match(seg, /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/)) return false;
	}
	return true;
}

function ip_ok(ip) {
	if (type(ip) != 'string' || length(ip) == 0 || length(ip) > 45) return false;
	if (match(ip, /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/)) {
		// 拒绝带前导零的写法（如 01.2.3.4）
		for (let o in split(ip, '.')) {
			if (length(o) > 1 && substr(o, 0, 1) == '0') return false;
			if (+o > 255) return false;
		}
		return true;
	}
	if (index(ip, ':') >= 0 && match(ip, /^[0-9a-fA-F:]+$/)) {
		// IPv6 字面量：最多一个 ::，每组 1~4 位十六进制
		const parts = split(ip, '::');
		if (length(parts) > 2) return false;
		let groups = 0;
		for (let part in parts) {
			if (part == '') continue;
			for (let g in split(part, ':')) {
				if (length(g) == 0 || length(g) > 4) return false;
				groups++;
			}
		}
		if (length(parts) == 1) return (groups == 8);
		return (groups <= 7);
	}
	return false;
}

// ---------- 测速结果 ----------
function parse_result(path) {
	const raw = read_text(path);
	if (raw == null) return { ok: false, rows: [], reason: 'result.csv 不存在' };

	const lines = split(trim(raw, ' \t\r\n'), /\r?\n/);
	const rows = [];

	for (let i, line in lines) {
		if (i == 0) continue; // 表头
		line = trim(line, ' \t\r');
		if (length(line) == 0) continue;
		const cols = split(line, ',');
		if (length(cols) < 6 || length(cols) > 7) continue;
		const ip = trim(cols[0], ' \t');
		const loss_pct = num(cols[3]);
		const latency_ms = num(cols[4]);
		const speed_mbs = num(cols[5]);
		if (!ip_ok(ip) || loss_pct == null || latency_ms == null) continue;
		push(rows, {
			ip,
			sent: num_or(cols[1], 0),
			received: num_or(cols[2], 0),
			loss_pct,
			latency_ms,
			speed_mbs: speed_mbs ?? 0,
			colo: (length(cols) >= 7) ? trim(cols[6], ' \t') : ''
		});
	}

	if (length(rows) == 0) return { ok: false, rows: [], reason: '没有可用的测速数据' };
	return { ok: true, rows };
}

// ---------- 只读体检内核 ----------
function inspect_kernel(active_ip, hosts_domain) {
	const out = {
		engine: 'none',
		engine_version: '',
		use_system_hosts: null,
		cf_proxy_ref_count: 0,
		active_ip_ref_count: 0,
		in_use: false,
		note: '未找到 Open-Box 内核配置'
	};

	const meta = read_json(MIHOMO_META, null);
	const kernel = trim(read_text(KERNEL_FILE) ?? '', ' \t\r\n');
	const version = (type(meta) == 'object') ? meta : null;

	if (kernel == 'mihomo') {
		out.engine = 'mihomo';
		out.engine_version = (version?.mihomoVersion != null) ? '' + version.mihomoVersion : '';
	}
	else if (kernel == 'sing-box') {
		out.engine = 'sing-box';
		out.engine_version = (version?.singboxVersion != null) ? '' + version.singboxVersion : '';
	}
	else if (version != null) {
		out.engine = 'open-box';
		out.engine_version = (version.version != null) ? '' + version.version : '';
	}

	if (out.engine != 'mihomo') {
		out.note = (out.engine == 'none')
			? '未找到 Open-Box 内核配置'
			: `当前内核是 ${out.engine}，本插件只体检 mihomo 配置`;
		return out;
	}

	const cfg_raw = read_text(MIHOMO_YAML);
	if (cfg_raw == null) {
		out.note = '找不到 mihomo 配置文件，无法体检节点引用';
		return out;
	}

	let conf = null;
	try { conf = json(cfg_raw); }
	catch (e) { conf = null; }
	if (type(conf) != 'object') {
		out.note = 'mihomo 配置文件无法解析，无法体检节点引用';
		return out;
	}

	// 只读取 use-system-hosts 与节点 server 字段，统计次数
	if (type(conf.dns) == 'object') out.use_system_hosts = (conf.dns['use-system-hosts'] == true);

	const proxies = (type(conf.proxies) == 'array') ? conf.proxies : [];
	for (let p in proxies) {
		if (type(p) != 'object') continue;
		if (hosts_domain != '' && p.server == hosts_domain) out.cf_proxy_ref_count++;
		if (active_ip != '' && p.server == active_ip) out.active_ip_ref_count++;
	}

	out.in_use = (out.cf_proxy_ref_count + out.active_ip_ref_count > 0);
	if (out.in_use) {
		out.note = sprintf('有 %d 个节点的连接地址是优选地址', out.cf_proxy_ref_count + out.active_ip_ref_count);
		if (out.use_system_hosts == false && out.cf_proxy_ref_count > 0) {
			out.note += '；但内核未开启读取系统 hosts，优选域名解析不到优选 IP';
		}
	}
	else {
		out.note = '当前没有节点使用优选 IP（本插件只做测速与展示）';
	}
	return out;
}

// ---------- 其他只读信息 ----------
function process_alive(pid) {
	const p = num(pid);
	return (p != null && p > 1 && access(`/proc/${int(p)}`)) ? true : false;
}

function lock_pid() {
	const raw = trim(read_text(LOCK) ?? '', ' \t\r\n');
	return match(raw, /^[0-9]+$/) ? +raw : null;
}

// -h 输出的第一行是空行，所以读取全部输出后再匹配版本号，不能只取第一行。
function cfst_banner_version(bin) {
	let fd = popen(`timeout 5 ${shellquote(bin)} -h 2>/dev/null`, 'r');
	if (!fd) return '';
	const out = fd.read('all');
	fd.close();
	const m = match(out, /v[0-9]+\.[0-9]+\.[0-9]+/);
	return m ? m[0] : '';
}

function cfst_version() {
	// 先看本地缓存文件
	const cached = trim(read_text(VERSION_CACHE) ?? '', ' \t\r\n');
	if (match(cached, /^v?[0-9]+\.[0-9]+\.[0-9]+$/)) return cached;
	// 没有缓存时直接问程序：-h 的第一行就是版本号（CloudflareSpeedTest v2.3.5），不联网。
	// 不能用 -v：它会联网检查更新；也没有 -version 这个参数。
	return cfst_banner_version(CFST);
}

function refresh_cfst_version() {
	// 只在升级测速程序后调用；用 -h 读取版本号，不联网
	const ver = cfst_banner_version(CFST);
	if (match(ver, /^v?[0-9]+\.[0-9]+\.[0-9]+$/)) writefile(VERSION_CACHE, ver);
	return ver;
}

function hosts_entry_ip(domain) {
	if (!domain_ok(domain)) return '';
	const raw = read_text(HOSTS);
	if (raw == null) return '';
	for (let line in split(raw, /\r?\n/)) {
		line = trim(line, ' \t\r');
		if (length(line) == 0 || substr(line, 0, 1) == '#') continue;
		const f = split(line, /[ \t]+/);
		for (let i = 1; i < length(f); i++)
			if (f[i] == domain) return ip_ok(f[0]) ? f[0] : '';
	}
	return '';
}

function next_cron_time(hhmm) {
	// 定时任务为"每天 HH:MM"，返回下一次执行时间；无法解析时返回空
	const m = match(hhmm, /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/);
	if (!m) return '';
	const t = localtime(time());
	const day_start = time() - (t.hour * 3600 + t.min * 60 + t.sec);
	let target = day_start + (+m[1] * 3600 + +m[2] * 60);
	if (target <= time()) target += 86400;
	return fmt_time(target * 1000);
}

// ---------- 状态 ----------
function build_state(c, finish) {
	const prev = read_json(STATE, {});
	const runtime = read_json(RUNTIME, {});
	const history = read_json(HISTORY, []);
	const result = parse_result(RESULT);

	let running = false;
	let pid = null;
	if (runtime.running == true && process_alive(runtime.pid)) {
		running = true;
		pid = +runtime.pid;
	}
	else if (lock_pid() != null && process_alive(lock_pid())) {
		running = true;
		pid = lock_pid();
	}

	const hosts_domain = cfg(c, 'hosts_domain', 'cf-proxy.local');
	const candidates = result.rows;

	// 当前优选 IP：优先 UCI active_ip，其次旧 state.json active_ip，再其次候选池第 1 名。
	// 只从 UCI 读会在单独重渲染（无新测速参数）时把 active_ip 清空，导致两页显示「尚未测速」。
	let active_ip = cfg(c, 'active_ip', '');
	if (!ip_ok(active_ip) && ip_ok(prev?.active_ip))
		active_ip = prev.active_ip;
	if (!ip_ok(active_ip) && length(candidates) > 0)
		active_ip = candidates[0].ip;

	// 当前 IP 的指标：优先取本次结果里与之相同的一行
	let active_row = null;
	for (let r in candidates)
		if (r.ip == active_ip) { active_row = r; break; }

	// 本次运行结束时的信息；没结束或失败时沿用上次的状态文件
	const last = (finish != null) ? {
		last_run_at: now_str(),
		last_status: finish.status,
		last_error: (finish.status in [ 'failed', 'stopped' ]) ? finish.note : '',
		last_duration_sec: finish.duration,
		last_trigger: finish.trigger,
		last_mode: finish.mode
	} : {
		last_run_at: prev?.last_run_at ?? null,
		last_status: prev?.last_status ?? null,
		last_error: prev?.last_error ?? '',
		last_duration_sec: prev?.last_duration_sec ?? null,
		last_trigger: prev?.last_trigger ?? null,
		last_mode: prev?.last_mode ?? null
	};

	let bypass_mode = finish?.bypass ?? prev?.bypass_mode ?? 'unknown';
	if (bypass_mode != 'netns') bypass_mode = (bypass_mode in [ 'none' ]) ? 'none' : 'unknown';
	// 直连方式说明：netns 表示走独立网络命名空间（家宽直连）
	const bypass_note = (bypass_mode == 'netns') ? BYPASS_NOTE : (bypass_mode == 'none' ? '未经过直连通道' : '尚未测速');

	const stage = (runtime.stage in STAGES) ? runtime.stage : 'idle';
	const integration = inspect_kernel(active_ip, hosts_domain);

	const state = {
		schema: 1,
		generated_at: now_str(),
		running,
		pid,
		stage: running ? stage : (stage in [ 'starting', 'testing_latency', 'testing_speed', 'updating_hosts', 'rendering' ] ? 'idle' : stage),
		stage_label: runtime.stage_label ?? '',
		percent: running ? num_or(runtime.percent, 0) : 100,
		started_at: running ? (runtime.started_at ?? '') : '',
		last_run_at: last.last_run_at,
		last_status: last.last_status,
		last_error: last.last_error,
		last_duration_sec: last.last_duration_sec,
		last_trigger: last.last_trigger,
		last_mode: last.last_mode,
		cfst_version: cfst_version(),
		cfst_ready: access(CFST) ? true : false,
		bypass_mode,
		bypass_note,
		active_ip,
		active_ip_source: cfg(c, 'active_ip_source', ''),
		active_colo: active_row?.colo ?? prev?.active_colo ?? '',
		active_latency_ms: active_row?.latency_ms ?? prev?.active_latency_ms ?? null,
		active_loss_pct: active_row?.loss_pct ?? prev?.active_loss_pct ?? null,
		active_speed_mbs: active_row?.speed_mbs ?? prev?.active_speed_mbs ?? null,
		next_cron: cfg_flag(c, 'enabled') ? next_cron_time(cfg(c, 'cron_time', '04:00')) : '',
		cron_enabled: cfg_flag(c, 'enabled'),
		write_hosts: cfg_flag(c, 'write_hosts'),
		hosts_domain: domain_ok(hosts_domain) ? hosts_domain : '',
		hosts_entry_ip: hosts_entry_ip(hosts_domain),
		status_page_url: '/cf-status.html',
		status_page_ready: access(STATUS_HTML) ? true : false,
		integration,
		candidates,
		history: (type(history) == 'array') ? history : []
	};
	return state;
}

function record_history(c, finish, result) {
	const limit = cfg_num(c, 'history_limit', 20, 1, 100);
	let history = read_json(HISTORY, []);
	if (type(history) != 'array') history = [];

	// "保留当前 IP"时，记录的 IP 是最终生效的 IP，其指标取结果中与之相同的一行
	let best = result.rows[0] ?? null;
	if (finish.status == 'kept') {
		best = null;
		for (let r in result.rows)
			if (r.ip == finish.active_ip) { best = r; break; }
	}
	if (finish.status in [ 'skipped_healthy', 'kept' ]) {
		const rec = {
			at: now_str(),
			status: finish.status,
			trigger: finish.trigger,
			mode: finish.mode,
			ip: finish.active_ip,
			colo: best?.colo ?? '',
			latency_ms: finish.latency_ms ?? best?.latency_ms ?? null,
			loss_pct: best?.loss_pct ?? null,
			speed_mbs: best?.speed_mbs ?? null,
			duration_sec: finish.duration,
			candidate_count: length(result.rows),
			error: '',
			note: finish.note
		};
		unshift(history, rec);
	}
	else {
		unshift(history, {
			at: now_str(),
			status: finish.status,
			trigger: finish.trigger,
			mode: finish.mode,
			ip: (finish.status in [ 'done' ]) ? (best?.ip ?? '') : '',
			colo: (finish.status == 'done') ? (best?.colo ?? '') : '',
			latency_ms: (finish.status == 'done') ? (best?.latency_ms ?? null) : null,
			loss_pct: (finish.status == 'done') ? (best?.loss_pct ?? null) : null,
			speed_mbs: (finish.status == 'done') ? (best?.speed_mbs ?? null) : null,
			duration_sec: finish.duration,
			candidate_count: (finish.status == 'done') ? length(result.rows) : 0,
			error: (finish.status in [ 'failed', 'no_result' ]) ? finish.note : '',
			note: finish.note
		});
	}

	if (length(history) > limit) history = slice(history, 0, limit);
	atomic_write(HISTORY, sprintf('%.J\n', history));
	return history;
}

// ---------- 状态页 ----------
function public_state(state) {
	const pub = {};
	for (let k in PUBLIC_KEYS) pub[k] = state[k] ?? null;
	return pub;
}

function render_html(state) {
	const payload = replace(sprintf('%.J', public_state(state)), '</', '<\\/');
	let tpl = read_text(TEMPLATE);
	if (tpl == null || index(tpl, '__CF_STATE_JSON__') < 0) {
		// 模板尚未安装：生成一个简单的占位页，保证 /cf-status.html 不再是 404
		const s = state;
		tpl = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CF 节点优选状态</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;padding:24px;background:#f5f6f8;color:#222}
@media (prefers-color-scheme:dark){body{background:#111;color:#ddd}}
main{max-width:720px;margin:0 auto}h1{font-size:1.3rem}
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;background:#fff;padding:16px;border-radius:10px}
@media (prefers-color-scheme:dark){dl{background:#1c1c1c}}
dd{margin:0;font-family:ui-monospace,Consolas,monospace;word-break:break-all}
.note{font-size:.9rem;opacity:.75}
</style></head><body><main>
<h1>CF 节点优选状态</h1>
<dl>
<dt>最后测速</dt><dd>${s.last_run_at ?? '尚未测速'}</dd>
<dt>当前优选 IP</dt><dd>${s.active_ip ?? '无'}</dd>
<dt>机房</dt><dd>${s.active_colo ?? '-'}</dd>
<dt>延迟</dt><dd>${(s.active_latency_ms != null) ? s.active_latency_ms + ' ms' : '-'}</dd>
<dt>下载速度</dt><dd>${(s.active_speed_mbs != null) ? s.active_speed_mbs + ' MB/s' : '-'}</dd>
</dl>
<p class="note">${s.integration?.note ?? ''}</p>
<p class="note">状态页完整界面尚未安装，当前为简化显示。</p>
</main></body></html>
`;
	}
	else {
		tpl = replace(tpl, '__CF_STATE_JSON__', payload);
	}
	return tpl;
}

// ---------- 入口 ----------
function main() {
	const c = cursor();
	if (!c.load('cf_optimize')) die('无法加载配置 cf_optimize');

	const args = ARGV ?? [];
	let finish = null;
	if (length(args) >= 2 && args[0] == '--finish') {
		const status = '' + args[1];
		if (!(status in [ 'done', 'kept', 'skipped_healthy', 'no_result', 'failed', 'stopped' ])) die(`未知的运行状态: ${status}`);
		finish = {
			status,
			trigger: '' + (args[2] ?? 'manual'),
			mode: '' + (args[3] ?? 'normal'),
			duration: num_or(args[4], 0),
			note: substr('' + (args[5] ?? ''), 0, 200),
			bypass: (args[6] in [ 'netns', 'none' ]) ? args[6] : 'none',
			active_ip: cfg(c, 'active_ip', ''),
			latency_ms: null
		};
	}

	const result = parse_result(RESULT);

	if (finish != null) {
		if (finish.status == 'skipped_healthy') {
			// 说明文字形如"当前 IP 仍健康（123 ms），跳过全量测速"，从中取出延迟
			const m = match(finish.note, /（([0-9]+) ms）/);
			if (m) finish.latency_ms = +m[1];
		}
		record_history(c, finish, result);
	}

	if (args[0] == '--refresh-version') refresh_cfst_version();

	const state = build_state(c, finish);
	atomic_write(STATE, sprintf('%.J\n', state));
	atomic_write(STATUS_HTML, render_html(state));
	printf('ok status=%s candidates=%d running=%s\n', state.last_status ?? 'none', length(state.candidates), state.running);
}

main();
