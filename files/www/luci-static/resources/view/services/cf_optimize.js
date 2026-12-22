'use strict';
'require view';
'require rpc';
'require ui';
'require poll';

/*
 * Cloudflare 节点优选 —— LuCI JS 视图（v1 + v2 增量）
 *
 * 定位：仅测速与状态展示。定时默认关闭、写 /etc/hosts 默认关闭、不改 Open-Box 分流。
 * 所有动态文本一律通过 textContent / 文本节点写入，不拼接 HTML 字符串。
 * 所有颜色走 CSS 自定义属性：优先复用主题变量，缺失时用本文件内的亮/暗兜底色。
 */

/* ------------------------------------------------------------------ *
 * 1. RPC 声明（ubus 对象 luci.cf_optimize）
 * ------------------------------------------------------------------ */

var callGetStatus = rpc.declare({
	object: 'luci.cf_optimize', method: 'getStatus', params: [], expect: { '': {} }
});
var callGetLog = rpc.declare({
	object: 'luci.cf_optimize', method: 'getLog', params: ['lines'], expect: { '': {} }
});
var callSaveConfig = rpc.declare({
	object: 'luci.cf_optimize', method: 'saveConfig',
	params: ['config', 'tg_bot_token', 'clear_tg_token'], expect: { '': {} }
});
var callStartRun = rpc.declare({
	object: 'luci.cf_optimize', method: 'startRun', params: ['mode'], expect: { '': {} }
});
var callStopRun = rpc.declare({
	object: 'luci.cf_optimize', method: 'stopRun', params: [], expect: { '': {} }
});
var callSetActiveIp = rpc.declare({
	object: 'luci.cf_optimize', method: 'setActiveIp', params: ['ip'], expect: { '': {} }
});
var callClearLog = rpc.declare({
	object: 'luci.cf_optimize', method: 'clearLog', params: [], expect: { '': {} }
});
var callExportCsv = rpc.declare({
	object: 'luci.cf_optimize', method: 'exportCsv', params: [], expect: { '': {} }
});
var callProbeIp = rpc.declare({
	object: 'luci.cf_optimize', method: 'probeIp', params: ['ip'], expect: { '': {} }
});
var callCheckBypass = rpc.declare({
	object: 'luci.cf_optimize', method: 'checkBypass', params: [], expect: { '': {} }
});
var callGetIpList = rpc.declare({
	object: 'luci.cf_optimize', method: 'getIpList', params: ['version'], expect: { '': {} }
});
var callSaveIpList = rpc.declare({
	object: 'luci.cf_optimize', method: 'saveIpList', params: ['version', 'content'], expect: { '': {} }
});
var callUpdateIpList = rpc.declare({
	object: 'luci.cf_optimize', method: 'updateIpList', params: ['version'], expect: { '': {} }
});
var callCheckCfstUpdate = rpc.declare({
	object: 'luci.cf_optimize', method: 'checkCfstUpdate', params: [], expect: { '': {} }
});
var callUpgradeCfst = rpc.declare({
	object: 'luci.cf_optimize', method: 'upgradeCfst', params: ['channel'], expect: { '': {} }
});
var callSendTestTelegram = rpc.declare({
	object: 'luci.cf_optimize', method: 'sendTestTelegram', params: ['chat_id', 'token'], expect: { '': {} }
});

/* ------------------------------------------------------------------ *
 * 2. 常量与文案
 * ------------------------------------------------------------------ */

var STAGE_LABELS = {
	idle: '空闲',
	starting: '正在启动',
	testing_latency: '延迟测速中',
	testing_speed: '下载测速中',
	updating_hosts: '更新 Hosts 中',
	rendering: '整理结果中',
	done: '已完成',
	stopped: '已停止',
	failed: '已失败'
};

var STATUS_LABELS = {
	ok: '成功',
	done: '已完成',
	failed: '失败',
	stopped: '已停止',
	skipped_healthy: '旧 IP 健康 · 已跳过',
	no_result: '无达标 IP'
};

/* 无达标 IP（no_result）：可操作说明，统一用于 KPI 卡提示与运行结束反馈 */
var NO_RESULT_HINT = '没有候选 IP 达到当前阈值，可在「参数与定时」里放宽延迟 / 丢包 / 速度下限后重测。';

/* 「允许手动测速」总开关关闭且未在测速时，禁用按钮的 title / aria-label 与可见提示共用的文案 */
var MANUAL_LOCK_HINT = '已锁定 · 开启后可手动测速';

/* probeIp.ports 四态字符串（open / refused / timeout / unknown）+ 旧布尔 false 兼容态 off */
var PORT_STATE_LABELS = { open: '通', refused: '拒绝', timeout: '超时', unknown: '未知', off: '断' };

var TRIGGER_LABELS = {
	manual: '手动',
	cron: '定时',
	schedule: '定时',
	auto: '自动',
	full: '强制全量',
	ping_only: '纯延迟',
	startup: '启动时',
	boot: '启动时'
};

var IP_VERSION_LABELS = { '4': 'IPv4', '6': 'IPv6', custom: '自定义段' };
var IP_LIST_META = {
	'4': { file: 'ip.txt', label: 'IPv4' },
	'6': { file: 'ipv6.txt', label: 'IPv6' },
	custom: { file: 'ip_custom.txt', label: '自定义段' }
};
var TG_MODE_LABELS = { always: '总是通知', change_or_fail: '仅变更或失败', fail_only: '仅失败' };
var CFST_CHANNEL_LABELS = { direct: '直连（direct）', ghfast: '加速镜像（ghfast）' };
var COLO_PRESETS = ['HKG', 'NRT', 'KIX', 'SIN'];
var PORT_LIST = ['80', '443', '2052', '2082'];
var SNIPPET_STORAGE_KEY = 'cf_optimize.snippet_placeholders_v1';
var SNIPPET_DEFAULTS = { domain: 'your-domain.example', port: '443', sni: 'your-sni.example' };

/*
 * 预设场景 → 字段值对照表（前端约定，契约未给出具体数值）：
 *   ping_only  纯延迟体检：disable_download=true，0 大流量，不下载
 *   lite       轻量省流量：5 个 × 5 s，速度下限 1 MB/s，参考流量约 25 MB
 *   latency    极速低延迟：延迟上限 180 ms（低于大带宽的 300），速度下限 2 MB/s
 *   bandwidth  大带宽下载：速度下限 8 MB/s（高于极速的 2），15 个 × 10 s，约 150 MB
 * 预设只回填「测速目标 + 阈值与流量控制」两组字段，不改动定时、Hosts、防抖、健康检查、Telegram。
 */
var PRESETS = {
	ping_only: {
		key: 'ping_only', label: '纯延迟体检', sub: '0 大流量',
		fields: { ip_version: '4', cfcolo: [], latency_max: 300, loss_max_pct: 20, speed_min: 0, download_num: 5, download_time: 5, threads: 50, disable_download: true }
	},
	lite: {
		key: 'lite', label: '轻量省流量', sub: '约 25 MB',
		fields: { ip_version: '4', cfcolo: [], latency_max: 300, loss_max_pct: 20, speed_min: 1, download_num: 5, download_time: 5, threads: 30, disable_download: false }
	},
	latency: {
		key: 'latency', label: '极速低延迟', sub: '约 80 MB',
		fields: { ip_version: '4', cfcolo: [], latency_max: 180, loss_max_pct: 10, speed_min: 2, download_num: 10, download_time: 8, threads: 50, disable_download: false }
	},
	bandwidth: {
		key: 'bandwidth', label: '大带宽下载', sub: '约 150 MB',
		fields: { ip_version: '4', cfcolo: [], latency_max: 300, loss_max_pct: 10, speed_min: 8, download_num: 15, download_time: 10, threads: 30, disable_download: false }
	}
};
var PRESET_ORDER = ['ping_only', 'lite', 'latency', 'bandwidth'];
var PRESET_KEYS = ['latency', 'bandwidth', 'lite', 'ping_only', 'custom'];

var FORM_BOUNDS = {
	latency_max: { min: 1, max: 5000, step: 1, int: true, unit: 'ms', label: '延迟上限' },
	loss_max_pct: { min: 0, max: 100, step: 0.1, int: false, unit: '%', label: '丢包上限' },
	speed_min: { min: 0, max: 1000, step: 0.1, int: false, unit: 'MB/s', label: '下载速度下限' },
	download_num: { min: 1, max: 100, step: 1, int: true, unit: '个', label: '测速数量' },
	download_time: { min: 1, max: 60, step: 1, int: true, unit: 's', label: '单次下载时长' },
	threads: { min: 1, max: 200, step: 1, int: true, unit: '个', label: '并发线程数' },
	history_limit: { min: 1, max: 200, step: 1, int: true, unit: '条', label: '历史记录保留条数' },
	debounce_speed_pct: { min: 0, max: 500, step: 1, int: true, unit: '%', label: '速度提升阈值' },
	debounce_latency_ms: { min: 0, max: 5000, step: 1, int: true, unit: 'ms', label: '延迟改善阈值' }
};

var DEFAULT_FORM = {
	enabled: false,
	cron_time: '04:00',
	ip_version: '4',
	cfcolo: [],
	latency_max: 180,
	loss_max_pct: 10,
	speed_min: 2,
	download_num: 10,
	download_time: 8,
	threads: 50,
	write_hosts: false,
	hosts_domain: '',
	history_limit: 20,
	preset: 'latency',
	disable_download: false,
	debounce_enabled: false,
	debounce_speed_pct: 20,
	debounce_latency_ms: 15,
	health_check_first: false,
	tg_enabled: false,
	tg_notify_mode: 'change_or_fail',
	tg_chat_id: ''
};

/* 静态内联 SVG 图标路径（全部为常量，不含任何动态值） */
var ICONS = {
	play: ['M7 5l12 7-12 7z'],
	stop: ['M6 6h12v12H6z'],
	bolt: ['M13 2 4 14h7l-1 8 9-12h-7l1-8z'],
	globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18', 'M3 12h18', 'M12 3c3.5 3.5 3.5 14.5 0 18', 'M12 3c-3.5 3.5-3.5 14.5 0 18'],
	external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
	refresh: ['M20 11a8 8 0 0 0-14.5-3.5L4 9', 'M4 4v5h5', 'M4 13a8 8 0 0 0 14.5 3.5L20 15', 'M20 20v-5h-5'],
	download: ['M12 4v11', 'M7 10l5 5 5-5', 'M5 20h14'],
	copy: ['M9 9h10v10H9z', 'M5 15V5h10'],
	check: ['M5 12l5 5L20 7'],
	trash: ['M4 7h16', 'M9 7V4h6v3', 'M6 7l1 13h10l1-13', 'M10 11v6', 'M14 11v6'],
	save: ['M5 4h11l3 3v13H5z', 'M8 4v5h7V4', 'M8 20v-6h8v6'],
	x: ['M6 6l12 12', 'M18 6L6 18'],
	alert: ['M12 4l9 16H3z', 'M12 10v4', 'M12 17h.01'],
	info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18', 'M12 11v6', 'M12 7.5h.01'],
	list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
	sliders: ['M4 6h8', 'M16 6h4', 'M4 12h2', 'M10 12h10', 'M4 18h6', 'M14 18h6', 'M14 4v4', 'M8 10v4', 'M12 16v4'],
	clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18', 'M12 7v5l3.5 2'],
	terminal: ['M5 7l5 5-5 5', 'M12 17h7'],
	server: ['M4 5h16v6H4z', 'M4 13h16v6H4z', 'M8 8h.01', 'M8 16h.01'],
	cpu: ['M7 7h10v10H7z', 'M9 3v4', 'M15 3v4', 'M9 17v4', 'M15 17v4', 'M3 9h4', 'M3 15h4', 'M17 9h4', 'M17 15h4'],
	shield: ['M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', 'M8.5 12l2.5 2.5 4.5-5'],
	layers: ['M12 3l9 5-9 5-9-5z', 'M3 13l9 5 9-5', 'M3 17l9 5 9-5'],
	search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14', 'M20 20l-4-4'],
	chevron: ['M6 9l6 6 6-6'],
	activity: ['M3 12h4l3-8 4 16 3-8h4']
};

var LOG_LINES = 120;

/* ------------------------------------------------------------------ *
 * 3. 通用工具（格式化、换算、校验、剪贴板、下载）
 * ------------------------------------------------------------------ */

function isObj(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toNum(v) {
	if (typeof v === 'number')
		return isFinite(v) ? v : null;
	if (typeof v === 'string') {
		var s = v.trim();
		if (!s)
			return null;
		var n = Number(s);
		return isFinite(n) ? n : null;
	}
	return null;
}

function clampNum(n, lo, hi) {
	return Math.min(hi, Math.max(lo, n));
}

function roundNum(n, digits) {
	var p = Math.pow(10, digits || 0);
	return Math.round((n + Number.EPSILON) * p) / p;
}

function asBool(v) {
	return v === true || v === 1 || v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

function strVal(v, fallback) {
	if (typeof v === 'string') {
		var s = v.trim();
		return s || (fallback || '');
	}
	if (typeof v === 'number' && isFinite(v))
		return String(v);
	return fallback || '';
}

function fmtNum(n, maxDigits) {
	if (n === null || n === undefined || !isFinite(n))
		return '';
	var r = roundNum(n, maxDigits === undefined ? 2 : maxDigits);
	return String(r);
}

function fmtInt(n) {
	var v = toNum(n);
	if (v === null)
		return '';
	return String(Math.round(v));
}

/* 延迟统一输出 ms（最多保留 1 位小数，整数不补 .0） */
function fmtLatency(v) {
	var n = toNum(v);
	if (n === null || n < 0)
		return '';
	return fmtNum(n, 1) + ' ms';
}

/* 速度统一 MB/s（兆字节每秒），绝不用其它单位；<=0 视为无数据 */
function fmtSpeed(v) {
	var n = toNum(v);
	if (n === null || n <= 0)
		return '';
	return fmtNum(n, 2) + ' MB/s';
}

/*
 * 丢包率归一化（用于 active_loss_pct / candidates[].loss_pct / history[].loss_pct）
 *
 * 契约约定：后端输出 0–100 的百分比值（0 → 0%，5 → 5%）。
 * 兼容旧写法：若数值是 (0, 1) 之间的小数（严格小于 1），按比例换算为百分数（0.05 → 5%）。
 * 边界：0 → 0%；1 按主约定视为 1%（不是 100%）；负数 → 0%；>100 → 100%。
 * 注意：UCI 配置里的 loss_max 用另一套函数（uciLossToPct / lossPctToUci），那里 1 表示 100%。
 */
function normalizeLossPct(v) {
	var n = toNum(v);
	if (n === null)
		return null;
	if (n <= 0)
		return 0;
	if (n < 1)
		n = n * 100;
	return roundNum(clampNum(n, 0, 100), 2);
}

function fmtLoss(v) {
	var n = normalizeLossPct(v);
	return n === null ? '' : fmtNum(n, 2) + '%';
}

/*
 * UCI 配置 loss_max（0..1 小数）→ 表单百分数。
 * 0.05 → 5；1 → 100（UCI 边界，1 即 100%）；0 → 0。
 * 空值 / 非法值 → null（由调用方回退默认值）。
 * 容错：若后端误给 >1 且 ≤100 的值，按百分数原样展示，避免把 5 误当 100%。
 */
function uciLossToPct(v) {
	var n = toNum(v);
	if (n === null)
		return null;
	if (n <= 0)
		return 0;
	if (n <= 1)
		return roundNum(n * 100, 2);
	if (n <= 100)
		return roundNum(n, 2);
	return 100;
}

/* 表单百分数 → UCI 配置 loss_max（0..1 小数）：5 → 0.05；100 → 1；0 → 0 */
function lossPctToUci(pct) {
	var n = toNum(pct);
	if (n === null)
		return 0;
	return roundNum(clampNum(n, 0, 100) / 100, 4);
}

function normalizeIpVersion(v) {
	if (v === 6 || v === '6')
		return '6';
	var s = String(v === null || v === undefined ? '' : v).toLowerCase();
	return (s === '6' || s === 'ipv6' || s === 'v6') ? '6' : '4';
}

/* cfcolo 读取：后端可能是 "HKG,NRT" 字符串或数组，统一成去重的大写代码数组 */
function readColoList(v) {
	var out = [];
	function add(x) {
		var s = String(x === null || x === undefined ? '' : x).trim().toUpperCase();
		if (s && out.indexOf(s) === -1)
			out.push(s);
	}
	if (Array.isArray(v))
		v.forEach(add);
	else if (typeof v === 'string')
		v.split(/[\s,;]+/).forEach(add);
	return out;
}

function normalizeCronTime(v) {
	var s = strVal(v);
	var m = s.match(/^(\d{1,2}):(\d{2})/);
	if (!m)
		return '04:00';
	var h = parseInt(m[1], 10);
	var mi = parseInt(m[2], 10);
	if (h < 0 || h > 23 || mi < 0 || mi > 59)
		return '04:00';
	return (h < 10 ? '0' : '') + h + ':' + m[2];
}

/* hosts_domain 红线：等于或以 argotunnel.com 结尾（忽略大小写、前后空白与末尾点）一律拦截 */
function isForbiddenHostsDomain(v) {
	var s = String(v === null || v === undefined ? '' : v).trim().toLowerCase().replace(/\.+$/, '');
	return s === 'argotunnel.com' || s.slice(-15) === '.argotunnel.com';
}

function isValidHostsDomain(v) {
	var s = String(v === null || v === undefined ? '' : v).trim().replace(/\.+$/, '');
	if (!s || s.length > 253)
		return false;
	return /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(s);
}

/* 占位符只允许单行文本：去掉控制字符与换行，防止破坏 YAML / URI 结构 */
function sanitizeSingleLine(v, maxLen) {
	var s = String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
	if (maxLen && s.length > maxLen)
		s = s.slice(0, maxLen);
	return s;
}

/* 错误对象 → 可读单行文本，避免出现 [object Object] */
function errorText(err, fallback) {
	if (typeof err === 'string' && err.trim())
		return err.trim();
	if (typeof err === 'number' && isFinite(err))
		return String(err);
	if (isObj(err)) {
		if (typeof err.message === 'string' && err.message.trim())
			return err.message.trim();
		if (typeof err.error === 'string' && err.error.trim())
			return err.error.trim();
	}
	return fallback || '请求失败，请稍后重试';
}

function parseTimeish(s) {
	if (typeof s !== 'string' || !s.trim())
		return null;
	var t = Date.parse(s.trim().replace(' ', 'T'));
	return isFinite(t) ? t : null;
}

function pad2(n) {
	return (n < 10 ? '0' : '') + n;
}

function formatBytes(n) {
	var v = toNum(n);
	if (v === null || v < 0)
		return '';
	if (v < 1024)
		return Math.round(v) + ' B';
	if (v < 1024 * 1024)
		return fmtNum(v / 1024, 1) + ' KB';
	return fmtNum(v / (1024 * 1024), 2) + ' MB';
}

function formatDuration(v) {
	var n = toNum(v);
	if (n === null || n < 0)
		return '';
	if (n < 60)
		return fmtNum(n, 1) + ' s';
	var m = Math.floor(n / 60);
	var s = Math.round(n - m * 60);
	if (s === 60) {
		m += 1;
		s = 0;
	}
	return m + ' 分 ' + s + ' 秒';
}

/* 元信息栏「耗时」专用格式：198 →「3 分 18 秒」、18 →「18 秒」、缺失/非法 →「—」。
 * 不改动 formatDuration（历史表与最近结果仍用它的「18.0 s」写法）。 */
function formatDurationText(v) {
	var n = toNum(v);
	if (n === null || n < 0)
		return '—';
	var total = Math.round(n);
	if (total < 60)
		return total + ' 秒';
	var m = Math.floor(total / 60);
	var s = total - m * 60;
	return m + ' 分 ' + s + ' 秒';
}

/* 元信息栏「测速核心」：'1.19.34' / 'v1.19.34' →「cfst v1.19.34」，空 →「—」 */
function formatCfstVersion(v) {
	var t = strVal(v).replace(/^[vV]/, '');
	return t ? 'cfst v' + t : '—';
}

/* 静态 SVG 命名空间探测：字符串是纯常量，不含任何动态值，节点也不挂载到文档 */
var SVG_NS = (function() {
	var probe = document.createElement('div');
	probe.innerHTML = '<svg></svg>';
	return (probe.firstChild && probe.firstChild.namespaceURI) || '';
})();

function svgEl(tag, attrs) {
	var node = document.createElementNS(SVG_NS, tag);
	if (attrs) {
		Object.keys(attrs).forEach(function(k) {
			var v = attrs[k];
			if (v === null || v === undefined || v === false)
				return;
			if (k === 'text') {
				node.textContent = String(v);
			} else {
				node.setAttribute(k, v === true ? '' : String(v));
			}
		});
	}
	for (var i = 2; i < arguments.length; i++)
		appendChild(node, arguments[i]);
	return node;
}

function svgIcon(name, extraClass) {
	var svg = svgEl('svg', {
		viewBox: '0 0 24 24',
		class: 'cf-ico' + (extraClass ? ' ' + extraClass : ''),
		'aria-hidden': 'true',
		focusable: 'false'
	});
	var filled = (name === 'play' || name === 'stop');
	(ICONS[name] || ICONS.info).forEach(function(d) {
		svg.appendChild(svgEl('path', {
			d: d,
			fill: filled ? 'currentColor' : 'none',
			stroke: filled ? 'none' : 'currentColor',
			'stroke-width': '2',
			'stroke-linecap': 'round',
			'stroke-linejoin': 'round'
		}));
	});
	return svg;
}

/* 原生 DOM 构建器：attrs 支持 class / text / style 对象 / on* 事件 / 普通属性 */
function appendChild(parent, child) {
	if (child === null || child === undefined || child === false)
		return;
	if (Array.isArray(child)) {
		child.forEach(function(c) { appendChild(parent, c); });
		return;
	}
	if (typeof child === 'object' && child.nodeType) {
		parent.appendChild(child);
		return;
	}
	parent.appendChild(document.createTextNode(String(child)));
}

function el(tag, attrs) {
	var node = document.createElement(tag);
	if (attrs) {
		Object.keys(attrs).forEach(function(k) {
			var v = attrs[k];
			if (v === null || v === undefined || v === false)
				return;
			if (k === 'class') {
				node.className = v;
			} else if (k === 'text') {
				node.textContent = String(v);
			} else if (k === 'style' && typeof v === 'object') {
				Object.keys(v).forEach(function(sk) { node.style[sk] = v[sk]; });
			} else if (k.indexOf('on') === 0 && typeof v === 'function') {
				node.addEventListener(k.slice(2), v);
			} else if (v === true) {
				node.setAttribute(k, '');
			} else {
				node.setAttribute(k, String(v));
			}
		});
	}
	for (var i = 2; i < arguments.length; i++)
		appendChild(node, arguments[i]);
	return node;
}

function clearNode(node) {
	while (node && node.firstChild)
		node.removeChild(node.firstChild);
}

function setText(node, text) {
	if (node)
		node.textContent = text === null || text === undefined ? '' : String(text);
}

function fallbackCopy(text) {
	var ta = document.createElement('textarea');
	ta.value = text;
	ta.setAttribute('readonly', 'readonly');
	ta.setAttribute('aria-hidden', 'true');
	ta.style.position = 'fixed';
	ta.style.top = '-1000px';
	ta.style.left = '-1000px';
	ta.style.opacity = '0';
	ta.style.fontSize = '16px';
	document.body.appendChild(ta);
	var ok = false;
	try {
		ta.focus();
		ta.select();
		ta.setSelectionRange(0, ta.value.length);
		ok = document.execCommand('copy');
	} catch (e) {
		ok = false;
	}
	document.body.removeChild(ta);
	return ok;
}

/* 复制：优先 navigator.clipboard（需安全上下文），失败回退隐藏 textarea + execCommand */
function copyToClipboard(text) {
	return new Promise(function(resolve) {
		var finished = false;
		function finish(ok) {
			if (!finished) {
				finished = true;
				resolve(ok);
			}
		}
		try {
			if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
				navigator.clipboard.writeText(text).then(function() {
					finish(true);
				}, function() {
					finish(fallbackCopy(text));
				});
				return;
			}
		} catch (e) {
			/* 继续走兜底 */
		}
		finish(fallbackCopy(text));
	});
}

/* 未登记状态的原始值清理：去控制字符（含 \t \n \r、C1 控制符、零宽字符与行分隔符）、合并空白、限长 40 字符 */
function sanitizeStatusRaw(kind) {
	var s = strVal(kind);
	if (!s)
		return '';
	s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
	if (s.length > 40)
		s = s.slice(0, 40) + '…';
	return s;
}

function statusLabel(kind) {
	var k = strVal(kind);
	if (!k)
		return '未知';
	if (STATUS_LABELS[k])
		return STATUS_LABELS[k];
	var raw = sanitizeStatusRaw(k);
	if (!raw)
		return '其他状态';
	return '其他状态（' + raw + '）';
}

function statusTone(kind) {
	var k = strVal(kind);
	if (k === 'ok' || k === 'done')
		return 'ok';
	if (k === 'failed')
		return 'danger';
	if (k === 'stopped')
		return 'muted';
	if (k === 'skipped_healthy')
		return 'info';
	if (k === 'no_result')
		return 'warn';
	return 'muted';
}

function triggerLabel(v) {
	var s = strVal(v);
	if (!s)
		return '—';
	return TRIGGER_LABELS[s.toLowerCase()] || s;
}

/* 流量参考估算：disable_download 为真 → 0 MB；否则 download_num × download_time（1 MB/s 基准） */
function estimateTrafficMb(form) {
	if (form.disable_download)
		return 0;
	var n = toNum(form.download_num);
	var t = toNum(form.download_time);
	if (n === null || t === null || n <= 0 || t <= 0)
		return null;
	return roundNum(n * t, 1);
}

/* ------------------------------------------------------------------ *
 * 4. 样式（全部限定在 .cf-opt 根容器内；颜色均通过自定义属性）
 * ------------------------------------------------------------------ */

var STYLE_TEXT = `.cf-opt, .cf-opt *, .cf-opt *::before, .cf-opt *::after { box-sizing: border-box; }
.cf-opt {
	/* 颜色一律取自旁路由原生 Argon 主题的 :root 变量：
	   --primary / --dark-primary / --background-color / --gray-dark / --gray / --light / --lighter /
	   --success / --warning / --danger / --info / --white；主题没有的颜色用 color-mix() 从主题变量派生。
	   回退值只用 Bootstrap 4 默认色（Argon 基于 Bootstrap 4），不再自带一套配色。 */
	--cf-bg: var(--background-color, #ffffff);
	--cf-surface: var(--white, #ffffff);
	--cf-surface-2: color-mix(in srgb, var(--lighter, #e9ecef) 45%, var(--white, #ffffff));
	--cf-input-bg: var(--white, #ffffff);
	--cf-text: var(--gray-dark, #212529);
	/* 弱化文字：主题 --gray(#8898aa) 在白色卡片上只有约 3:1，与正文色 --gray-dark 各半混色后在白卡上约 5.7:1、页面底约 5.3:1 */
	--cf-muted: color-mix(in srgb, var(--gray, #6c757d) 50%, var(--gray-dark, #212529));
	--cf-border: var(--lighter, #e9ecef);
	--cf-border-strong: var(--light, #ced4da);
	--cf-input-border: color-mix(in srgb, var(--light, #ced4da) 40%, var(--white, #ffffff));
	--cf-table-head-bg: var(--lighter, #e9ecef);
	--cf-bar-track: var(--lighter, #e9ecef);
	--cf-accent: var(--primary, #0069d9);
	--cf-accent-strong: var(--primary, #0069d9);
	--cf-link: var(--primary, #0069d9);
	--cf-accent-soft: color-mix(in srgb, var(--primary, #0069d9) 10%, var(--white, #ffffff));
	--cf-on-accent: #ffffff;

	--cf-ok: var(--success, #28a745);
	--cf-ok-ink: color-mix(in srgb, var(--success, #28a745) 35%, var(--gray-dark, #212529));
	--cf-ok-bg: color-mix(in srgb, var(--success, #28a745) 10%, var(--white, #ffffff));
	--cf-ok-border: color-mix(in srgb, var(--success, #28a745) 32%, var(--white, #ffffff));
	--cf-warn: var(--warning, #ffc107);
	--cf-warn-ink: color-mix(in srgb, var(--warning, #ffc107) 35%, var(--gray-dark, #212529));
	--cf-warn-bg: color-mix(in srgb, var(--warning, #ffc107) 10%, var(--white, #ffffff));
	--cf-warn-border: color-mix(in srgb, var(--warning, #ffc107) 32%, var(--white, #ffffff));
	--cf-danger: var(--danger, #dc3545);
	--cf-danger-ink: color-mix(in srgb, var(--danger, #dc3545) 50%, var(--gray-dark, #212529));
	--cf-danger-bg: color-mix(in srgb, var(--danger, #dc3545) 10%, var(--white, #ffffff));
	--cf-danger-border: color-mix(in srgb, var(--danger, #dc3545) 32%, var(--white, #ffffff));
	--cf-info: var(--info, #17a2b8);
	--cf-info-ink: color-mix(in srgb, var(--info, #17a2b8) 40%, var(--gray-dark, #212529));
	--cf-info-bg: color-mix(in srgb, var(--info, #17a2b8) 10%, var(--white, #ffffff));
	--cf-info-border: color-mix(in srgb, var(--info, #17a2b8) 32%, var(--white, #ffffff));
	--cf-speed: var(--success, #28a745);
	--cf-speed-soft: color-mix(in srgb, var(--success, #28a745) 14%, var(--white, #ffffff));

	--cf-btn-bg: #f0f0f0;
	/* 原生 .cbi-button 浅色文字是 --gray(#8898aa)，在 #f0f0f0 上仅约 2.6:1 不可读；改用主题正文色 --gray-dark */
	--cf-btn-text: var(--gray-dark, #212529);

	--cf-terminal-bg: var(--lighter, #e9ecef);
	--cf-terminal-text: var(--gray-dark, #212529);
	--cf-terminal-border: var(--light, #ced4da);
	--cf-overlay: rgba(0, 0, 0, 0.5);
	--cf-shadow: 0 0 1rem 0 rgba(136, 152, 170, 0.15);
	--cf-shadow-hover: 3px 4px 8px rgba(94, 114, 228, 0.1);
	--cf-tooltip-bg: var(--white, #ffffff);
	--cf-tooltip-text: var(--gray-dark, #212529);
	--cf-toast-bg: var(--gray-dark, #212529);
	--cf-toast-text: #ffffff;
	--cf-toast-ok-bg: color-mix(in srgb, var(--success, #28a745) 45%, var(--gray-dark, #212529));
	--cf-toast-danger-bg: color-mix(in srgb, var(--danger, #dc3545) 70%, var(--gray-dark, #212529));

	--cf-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
	--cf-radius: 4px;

	position: relative;
	/* 根容器：全宽铺满（与 Argon 顶部标题栏及其他「服务」插件左右齐平），不设 max-width 上限、不居中；
	   显式 width:100% + min-width:0，在按内容定宽的 flex 居中父容器（真实 Argon 主题）里也等于父容器可用宽度。
	   这里刻意不加 container-type / contain: inline-size——根节点做尺寸隔离会被按内容定宽的父容器压到只剩内边距；
	   布局断点改由 JS 测量本节点内容宽度并切换 cf-w-* 类名（见样式末尾响应式区）。 */
	width: 100%;
	max-width: none;
	min-width: 0;
	box-sizing: border-box;
	margin: 0;
	/* 左右不留内边距：卡片左右边缘与 Argon 顶部蓝色标题栏、其他「服务」插件齐平；上下各留 20px */
	padding: 20px 0;
	background: var(--cf-bg);
	color: var(--cf-text);
	font-family: inherit;
	font-size: 14px;
	line-height: 1.5;
	-webkit-text-size-adjust: 100%;
	overflow-wrap: break-word;
	color-scheme: light;
}

/* 深色：由 JS 读取主题元素的实际背景色后给根节点加 .cf-dark（真实 Argon 的 dark.css 无前缀、无媒体查询、按需加载）。
   这里只重设插件自己的 --cf-* 变量（数值照搬 Argon dark.css），不使用系统配色媒体查询、不依赖任何主题类名。 */
.cf-opt.cf-dark {
	--cf-bg: #1e1e1e;
	--cf-surface: #1e1e1e;
	--cf-surface-2: #252526;
	--cf-input-bg: transparent;
	--cf-text: #cccccc;
	--cf-muted: color-mix(in srgb, #cccccc 72%, #1e1e1e);
	--cf-border: #252526;
	--cf-border-strong: #3c3c3c;
	--cf-input-border: #3c3c3c;
	--cf-table-head-bg: #252526;
	--cf-bar-track: #282a2c;
	--cf-accent: var(--dark-primary, var(--primary, #0069d9));
	--cf-accent-strong: var(--dark-primary, var(--primary, #0069d9));
	--cf-link: #a5b2ff;
	--cf-accent-soft: color-mix(in srgb, #a5b2ff 14%, #1e1e1e);
	--cf-on-accent: #ffffff;
	--cf-ok: #2dce89;
	--cf-ok-ink: #2dce89;
	--cf-ok-bg: color-mix(in srgb, #2dce89 10%, #1e1e1e);
	--cf-ok-border: color-mix(in srgb, #2dce89 32%, #1e1e1e);
	--cf-warn: #fb6340;
	/* 深色下 #fb6340 直接放在 10% 同色淡底上只有约 3.8:1，向白色混 25% 后约 4.9:1 */
	--cf-warn-ink: color-mix(in srgb, #fb6340 75%, #ffffff);
	--cf-warn-bg: color-mix(in srgb, #fb6340 10%, #1e1e1e);
	--cf-warn-border: color-mix(in srgb, #fb6340 32%, #1e1e1e);
	--cf-danger: #f5365c;
	/* 深色下 #f5365c 直接放在 10% 同色淡底上只有约 4.0:1，向白色混 40% 后约 5.3:1 */
	--cf-danger-ink: color-mix(in srgb, #f5365c 60%, #ffffff);
	--cf-danger-bg: color-mix(in srgb, #f5365c 10%, #1e1e1e);
	--cf-danger-border: color-mix(in srgb, #f5365c 32%, #1e1e1e);
	--cf-info: #11cdef;
	--cf-info-ink: #11cdef;
	--cf-info-bg: color-mix(in srgb, #11cdef 10%, #1e1e1e);
	--cf-info-border: color-mix(in srgb, #11cdef 32%, #1e1e1e);
	--cf-speed: #2dce89;
	--cf-speed-soft: color-mix(in srgb, #2dce89 14%, #1e1e1e);
	--cf-btn-bg: #707070;
	--cf-btn-text: #ffffff;
	--cf-terminal-bg: #252526;
	--cf-terminal-text: #cccccc;
	--cf-terminal-border: #3c3c3c;
	--cf-overlay: rgba(0, 0, 0, 0.6);
	--cf-shadow: 0 0 0.5rem 0 rgba(0, 0, 0, 0.35);
	--cf-shadow-hover: none;
	--cf-tooltip-bg: #333333;
	--cf-tooltip-text: #cccccc;
	--cf-toast-bg: #cccccc;
	--cf-toast-text: #1e1e1e;
	--cf-toast-ok-bg: color-mix(in srgb, #2dce89 50%, #1e1e1e);
	--cf-toast-danger-bg: color-mix(in srgb, #f5365c 55%, #1e1e1e);
	color-scheme: dark;
}

/* 兜底暗色：只在页面完全不存在 Argon 主题变量时由 JS 加上 .cf-fallback（Bootstrap 4 深色值） */
.cf-opt.cf-fallback.cf-dark {
	--cf-bg: #212529;
	--cf-surface: #343a40;
	--cf-surface-2: #343a40;
	--cf-input-bg: transparent;
	--cf-text: #e9ecef;
	--cf-muted: #adb5bd;
	--cf-border: #495057;
	--cf-border-strong: #6c757d;
	--cf-input-border: #6c757d;
	--cf-table-head-bg: #343a40;
	--cf-bar-track: #495057;
	--cf-accent: #0069d9;
	--cf-accent-strong: #0069d9;
	--cf-link: color-mix(in srgb, #0069d9 55%, #ffffff);
	--cf-accent-soft: color-mix(in srgb, #0069d9 22%, #343a40);
	--cf-ok: #28a745;
	--cf-ok-ink: color-mix(in srgb, #28a745 45%, #ffffff);
	--cf-ok-bg: color-mix(in srgb, #28a745 16%, #343a40);
	--cf-ok-border: color-mix(in srgb, #28a745 40%, #343a40);
	--cf-warn: #ffc107;
	--cf-warn-ink: #ffc107;
	--cf-warn-bg: color-mix(in srgb, #ffc107 14%, #343a40);
	--cf-warn-border: color-mix(in srgb, #ffc107 36%, #343a40);
	--cf-danger: #dc3545;
	--cf-danger-ink: color-mix(in srgb, #dc3545 45%, #ffffff);
	--cf-danger-bg: color-mix(in srgb, #dc3545 16%, #343a40);
	--cf-danger-border: color-mix(in srgb, #dc3545 40%, #343a40);
	--cf-info: #17a2b8;
	--cf-info-ink: color-mix(in srgb, #17a2b8 45%, #ffffff);
	--cf-info-bg: color-mix(in srgb, #17a2b8 16%, #343a40);
	--cf-info-border: color-mix(in srgb, #17a2b8 40%, #343a40);
	--cf-speed: #28a745;
	--cf-speed-soft: color-mix(in srgb, #28a745 20%, #343a40);
	--cf-btn-bg: #6c757d;
	--cf-btn-text: #ffffff;
	--cf-terminal-bg: #212529;
	--cf-terminal-text: #e9ecef;
	--cf-terminal-border: #495057;
	--cf-shadow: 0 0 0.5rem 0 rgba(0, 0, 0, 0.35);
	--cf-shadow-hover: none;
	--cf-tooltip-bg: #343a40;
	--cf-tooltip-text: #e9ecef;
	--cf-toast-bg: #e9ecef;
	--cf-toast-text: #212529;
	--cf-toast-ok-bg: #1e7e34;
	--cf-toast-danger-bg: #b02a37;
}

.cf-opt [hidden] { display: none !important; }
.cf-opt .cf-ico { width: 16px; height: 16px; flex: 0 0 auto; display: inline-block; vertical-align: -3px; }
.cf-opt .cf-mono { font-family: var(--cf-mono); font-variant-numeric: tabular-nums; }
.cf-opt .cf-muted { color: var(--cf-muted); }
.cf-opt .cf-strong { font-weight: 600; }
.cf-opt .cf-small { font-size: 12px; }
.cf-opt .cf-wrap-any { overflow-wrap: anywhere; word-break: break-word; }
.cf-opt .cf-num { font-variant-numeric: tabular-nums; }
.cf-opt .cf-sr-only {
	position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px;
	overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}

/* ---------- 主题全局规则隔离（Argon / Bootstrap 的语义标签默认样式） ---------- */
/* 1) 伪元素：Argon 的 header::after 会画 2rem 高的主题色条盖住页头（插件页头已改为 div[role=banner]）；
   这里再把插件自己的容器/面板伪元素统一关掉，防止主题给 header / .card / 面板等加装饰条。
   注意：以下插件自用的伪元素不在关闭范围内——.cf-kv + .cf-kv::before（「 · 」分隔）、
   .cf-kv-k::after（空格）、折卡模式下的 .cf-cand-table td::before / .cf-history-table td::before（字段名）、
   移动端 .cf-btn::after / .cf-icon-btn::after（透明触控热区，不改变视觉尺寸） */
.cf-opt::before, .cf-opt::after,
.cf-opt .cf-header::before, .cf-opt .cf-header::after { content: none !important; display: none !important; }
.cf-opt .cf-progress-card::before, .cf-opt .cf-progress-card::after,
.cf-opt .cf-kpi::before, .cf-opt .cf-kpi::after,
.cf-opt .cf-card::before, .cf-opt .cf-card::after,
.cf-opt .cf-panel::before, .cf-opt .cf-panel::after,
.cf-opt .cf-form-group::before, .cf-opt .cf-form-group::after,
.cf-opt .cf-tabs::before, .cf-opt .cf-tabs::after,
.cf-opt .cf-banner::before, .cf-opt .cf-banner::after,
.cf-opt .cf-alert::before, .cf-opt .cf-alert::after,
.cf-opt .cf-empty::before, .cf-opt .cf-empty::after,
.cf-opt .cf-modal-backdrop::before, .cf-opt .cf-modal-backdrop::after,
.cf-opt .cf-modal::before, .cf-opt .cf-modal::after,
.cf-opt .cf-modal-head::before, .cf-opt .cf-modal-head::after,
.cf-opt .cf-modal-body::before, .cf-opt .cf-modal-body::after,
.cf-opt .cf-modal-foot::before, .cf-opt .cf-modal-foot::after,
.cf-opt .cf-save-bar::before, .cf-opt .cf-save-bar::after,
.cf-opt .cf-table-scroll-wrap::before, .cf-opt .cf-table-scroll-wrap::after,
.cf-opt .cf-table-scroll::before, .cf-opt .cf-table-scroll::after,
.cf-opt .cf-toast-stack::before, .cf-opt .cf-toast-stack::after { content: none; display: none; }

/* 2) 语义标签兜底：插件用到的标签为 div/span/button/p/h1/h2/h3/input/select/option/textarea/label/
   table/thead/tbody/tr/th/td/pre/strong/fieldset/a/section/wbr/style + svg 图元；
   主题（Bootstrap/Argon）对这些标签的全局 margin / border / padding / 字体规则一律在插件类名内覆盖 */
.cf-opt section { margin: 0; }
.cf-opt h1, .cf-opt h2, .cf-opt h3 { margin: 0; color: var(--cf-text); }
.cf-opt p { margin: 0; }
.cf-opt label { margin: 0; }
.cf-opt a { color: var(--cf-link); }
.cf-opt table { border-collapse: collapse; border-spacing: 0; margin: 0; background-color: transparent; }
.cf-opt th, .cf-opt td { border-top: 0; background-color: transparent; }
.cf-opt pre { margin: 0; }
.cf-opt fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
.cf-opt strong { font-weight: 600; }

/* ---------- 按钮（规格取自 Argon .btn / .cbi-button：14px normal、8px 12px、4px 圆角、40px 高、浅灰底；悬停仅淡阴影） ---------- */
.cf-opt button { font-family: inherit; margin: 0; }
.cf-opt .cf-btn {
	display: inline-flex; align-items: center; justify-content: center; gap: 6px;
	height: auto; min-height: 40px; padding: 8px 12px;
	border: 1px solid transparent; border-radius: var(--cf-radius);
	background-color: var(--cf-btn-bg); color: var(--cf-btn-text);
	font-size: 14px; font-weight: 400; line-height: 1.5; text-align: center;
	cursor: pointer; text-decoration: none; white-space: normal; max-width: 100%;
	box-shadow: none;
	transition: box-shadow .15s ease, background-color .15s ease, border-color .15s ease, color .15s ease, opacity .15s ease;
	touch-action: manipulation;
	-webkit-tap-highlight-color: transparent;
}
.cf-opt .cf-btn:hover, .cf-opt .cf-btn:focus { box-shadow: var(--cf-shadow-hover); }
.cf-opt .cf-btn:focus-visible,
.cf-opt .cf-tab:focus-visible,
.cf-opt .cf-chip:focus-visible,
.cf-opt .cf-preset:focus-visible,
.cf-opt .cf-seg-btn:focus-visible,
.cf-opt .cf-link:focus-visible,
.cf-opt .cf-icon-btn:focus-visible {
	outline: 2px solid var(--cf-accent); outline-offset: 2px;
}
.cf-opt .cf-btn:disabled, .cf-opt .cf-btn[aria-disabled="true"] {
	opacity: .5; cursor: not-allowed; box-shadow: none;
}
.cf-opt .cf-btn--primary { background-color: var(--cf-accent); border-color: var(--cf-accent) !important; color: var(--cf-on-accent); }
.cf-opt .cf-btn--danger { background-color: var(--cf-danger); border-color: var(--cf-danger) !important; color: #ffffff; }
.cf-opt .cf-btn--ghost { background-color: transparent; border-color: transparent !important; color: var(--cf-link); }
.cf-opt .cf-btn--danger-ghost { background-color: var(--cf-btn-bg); color: var(--cf-danger-ink); }
.cf-opt .cf-btn--sm { min-height: 30px; padding: 4px 8px; font-size: 12.5px; line-height: 1.4; gap: 4px; white-space: nowrap; }
.cf-opt .cf-btn--block { width: 100%; }
.cf-opt .cf-btn .cf-btn-sub {
	display: inline-block; font-size: 11.5px; font-weight: 400; padding: 0; border: 0; border-radius: 0;
	background: transparent; color: inherit; opacity: .82; white-space: nowrap;
}
.cf-opt .cf-icon-btn {
	display: inline-flex; align-items: center; justify-content: center;
	width: 40px; height: 40px; padding: 0; border: 1px solid transparent; border-radius: var(--cf-radius);
	background-color: var(--cf-btn-bg); color: var(--cf-btn-text); cursor: pointer; flex: 0 0 auto; box-shadow: none;
	transition: box-shadow .15s ease, color .15s ease;
	touch-action: manipulation;
}
.cf-opt .cf-icon-btn:hover, .cf-opt .cf-icon-btn:focus { box-shadow: var(--cf-shadow-hover); color: var(--cf-text); }
.cf-opt .cf-link { color: var(--cf-link); text-decoration: underline; text-underline-offset: 2px; cursor: pointer; background: none !important; border: 0 !important; padding: 0 !important; font: inherit; }
.cf-opt .cf-btn.is-loading, .cf-opt .cf-link.is-loading { cursor: progress; }
.cf-opt .cf-spinner {
	width: 14px; height: 14px; border-radius: 50%; flex: 0 0 auto;
	border: 2px solid currentColor; border-right-color: transparent;
	animation: cf-spin .8s linear infinite; display: inline-block;
}
@keyframes cf-spin { to { transform: rotate(360deg); } }

/* ---------- 头部 ---------- */
.cf-opt .cf-header {
	display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap;
	min-width: 0; max-width: 100%;
	background: var(--cf-surface); border: 0; border-radius: var(--cf-radius); padding: 16px;
	box-shadow: var(--cf-shadow);
}
.cf-opt .cf-header-main { min-width: 0; flex: 1 1 420px; }
.cf-opt .cf-title-row { display: flex; align-items: center; gap: 12px; min-width: 0; }
.cf-opt .cf-title { margin: 0; padding: 0; border: 0; font-size: 18px; line-height: 1.4; font-weight: 600; color: var(--cf-text); min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-subtitle { margin: 2px 0 0; font-size: 13px; font-weight: 400; color: var(--cf-muted); min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-state-line { margin: 8px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--cf-muted); min-width: 0; overflow-wrap: anywhere; }
/* 元信息栏（原独立页面独有的 上次测速时间 / 耗时 / 测速核心）：朴素一行文字，窄屏只在条目之间换行，数字不拆断 */
.cf-opt .cf-meta-line { margin: 4px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--cf-muted); min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.cf-opt .cf-meta-item { display: inline-block; white-space: nowrap; max-width: 100%; }
.cf-opt .cf-pills { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.cf-opt .cf-pills:empty { display: none; }
.cf-opt .cf-pill {
	display: inline-flex; align-items: center; gap: 5px; padding: 1px 6px;
	border-radius: var(--cf-radius); font-size: 12px; font-weight: 400; line-height: 1.5;
	border: 1px solid var(--cf-border); background: var(--cf-surface-2); color: var(--cf-text);
	overflow-wrap: anywhere;
}
.cf-opt .cf-pill .cf-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: 0 0 auto; }
.cf-opt .cf-pill--ok { background: var(--cf-ok-bg); color: var(--cf-ok-ink); border-color: var(--cf-ok-border); }
.cf-opt .cf-pill--warn { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }
.cf-opt .cf-pill--danger { background: var(--cf-danger-bg); color: var(--cf-danger-ink); border-color: var(--cf-danger-border); }
.cf-opt .cf-pill--info { background: var(--cf-info-bg); color: var(--cf-info-ink); border-color: var(--cf-info-border); }
.cf-opt .cf-pill--muted { background: var(--cf-surface-2); color: var(--cf-muted); border-color: var(--cf-border); }
.cf-opt .cf-pill--accent { background: var(--cf-accent-soft); color: var(--cf-link); border-color: var(--cf-border); }
.cf-opt .cf-pill--running .cf-dot { animation: cf-pulse 1.2s ease-in-out infinite; }
@keyframes cf-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }

/* 顶栏按钮区：固定两行、整体靠右——第 1 行是「允许手动测速」开关栏，第 2 行是操作栏（见 buildHeader）
   flex: 1 0 auto：与标题区放得下时并排在右上角；放不下换行后占满整行，两行仍靠右（不依赖宽度档位） */
.cf-opt .cf-actions { display: flex; flex-direction: column; flex-wrap: nowrap; gap: 8px; align-items: flex-end; justify-content: flex-start; flex: 1 0 auto; min-width: 0; max-width: 100%; }
.cf-opt .cf-actions-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: flex-end; min-width: 0; max-width: 100%; }
.cf-opt .cf-actions .cf-btn { flex: 0 0 auto; max-width: 100%; white-space: nowrap; }
.cf-opt .cf-actions .cf-btn--primary { min-width: 0; }
.cf-opt .cf-actions-sep { align-self: stretch; width: 1px; background: var(--cf-border); margin: 0 4px; flex: 0 0 auto; }
.cf-opt .cf-hint-line { flex: 1 1 100%; text-align: right; font-size: 12px; color: var(--cf-muted); margin: 0; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
/* 操作栏里的紧凑按钮：统一 36px 高、单行短文案；触控热区由 ::after 扩到 ≥44px（不改变视觉尺寸） */
.cf-opt .cf-actions .cf-btn { min-height: 36px; padding: 6px 12px; position: relative; }
.cf-opt .cf-actions .cf-btn::after { content: ''; position: absolute; left: 50%; top: 50%; width: max(44px, 100%); height: max(44px, 100%); transform: translate(-50%, -50%); }
/* 操作栏里被「允许手动测速」锁定的按钮：不用半透明（浅底上淡到看不清），改为中性底 + 文字用次要色，仍一眼可辨为不可用；【出口自检】不受锁定影响，不在本规则内 */
.cf-opt .cf-actions .cf-btn:disabled { opacity: 1; background-color: var(--cf-surface); border-color: var(--cf-border-strong) !important; color: var(--cf-muted); }
/* 「强制全量」：中性底 + 柔和琥珀描边（取主题警告色的淡化混色），不用大红底色——红色只留给运行中的【停止测速】 */
.cf-opt .cf-btn--caution { background-color: var(--cf-surface); border-color: var(--cf-warn-border) !important; color: var(--cf-warn-ink); }
.cf-opt .cf-btn--caution:disabled { border-color: var(--cf-border) !important; }
/* 「允许手动测速」滑块开关：颜色全部取自现有主题变量；轨道圆角 .5rem（8px，与主题小部件一致）、圆点 50%，不引入新配色 */
.cf-opt .cf-switch { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; padding: 4px 6px 4px 4px; margin: 0; cursor: pointer; white-space: nowrap; max-width: 100%; min-width: 0; font-size: 14px; line-height: 1.4; color: var(--cf-text); }
.cf-opt .cf-switch.is-busy { cursor: progress; }
.cf-opt .cf-switch > input[type="checkbox"] { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; padding: 0; }
.cf-opt .cf-switch-track { position: relative; flex: 0 0 auto; width: 34px; height: 18px; border-radius: .5rem; background: var(--cf-border-strong); border: 0; transition: background-color .15s ease; }
.cf-opt .cf-switch-track::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--cf-surface); box-shadow: 0 1px 2px 0 rgba(0, 0, 0, .16); transition: transform .15s ease; }
.cf-opt .cf-switch > input[type="checkbox"]:checked + .cf-switch-track { background: var(--cf-accent); }
.cf-opt .cf-switch > input[type="checkbox"]:checked + .cf-switch-track::after { transform: translateX(16px); }
.cf-opt .cf-switch > input[type="checkbox"]:focus-visible + .cf-switch-track { outline: 2px solid var(--cf-accent); outline-offset: 2px; }
.cf-opt .cf-switch > input[type="checkbox"]:disabled ~ .cf-switch-track { opacity: .5; }
.cf-opt .cf-switch-state { color: var(--cf-muted); font-size: 12.5px; }
.cf-opt .cf-banner {
	display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap;
	border: 1px solid var(--cf-border); background: var(--cf-surface-2); color: var(--cf-text);
	border-radius: var(--cf-radius); padding: 8px 12px; font-size: 13px; margin-top: 12px;
}
.cf-opt .cf-banner .cf-ico { margin-top: 2px; }
.cf-opt .cf-banner-text { flex: 1 1 200px; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.cf-opt .cf-banner--danger { background: var(--cf-danger-bg); color: var(--cf-danger-ink); border-color: var(--cf-danger-border); }
.cf-opt .cf-banner--warn { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }
.cf-opt .cf-banner--ok { background: var(--cf-ok-bg); color: var(--cf-ok-ink); border-color: var(--cf-ok-border); }
.cf-opt .cf-banner--info { background: var(--cf-info-bg); color: var(--cf-info-ink); border-color: var(--cf-info-border); }
.cf-opt .cf-banner .cf-btn { flex: 0 0 auto; }

/* ---------- 进度 / 结果 ---------- */
.cf-opt .cf-progress-card {
	margin-top: 16px; background: var(--cf-surface); border: 0; border-radius: var(--cf-radius);
	padding: 16px; box-shadow: var(--cf-shadow);
}
.cf-opt .cf-progress-card.is-fading { opacity: 0; transition: opacity .5s ease; }
.cf-opt .cf-progress-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-width: 0; }
.cf-opt .cf-progress-title { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; margin: 0; min-width: 0; }
.cf-opt .cf-progress-stage { font-size: 13px; color: var(--cf-muted); font-weight: 400; }
.cf-opt .cf-progress-pct { font-family: var(--cf-mono); font-variant-numeric: tabular-nums; font-size: 14px; font-weight: 500; color: var(--cf-link); }
.cf-opt .cf-progress-track { height: 8px; border-radius: 8px; background: var(--cf-bar-track); overflow: hidden; margin-top: 12px; position: relative; }
.cf-opt .cf-progress-bar { height: 100%; width: 0%; border-radius: inherit; background: var(--cf-accent); transition: width .35s ease; }
.cf-opt .cf-progress-bar--indeterminate {
	width: 38% !important; position: absolute; left: 0; top: 0; bottom: 0;
	animation: cf-indeterminate 1.25s ease-in-out infinite;
}
@keyframes cf-indeterminate { 0% { left: -40%; } 100% { left: 100%; } }
.cf-opt .cf-progress-log {
	margin: 12px 0 0; padding: 8px 12px; border-radius: var(--cf-radius); background: var(--cf-terminal-bg); color: var(--cf-terminal-text);
	border: 1px solid var(--cf-terminal-border); font-family: var(--cf-mono); font-size: 12px; line-height: 1.6;
	max-height: 132px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
}
.cf-opt .cf-progress-result { display: flex; align-items: flex-start; gap: 8px; margin-top: 12px; padding: 8px 12px; border-radius: var(--cf-radius); border: 1px solid var(--cf-border); background: var(--cf-surface-2); color: var(--cf-text); }
.cf-opt .cf-progress-result--ok { background: var(--cf-ok-bg); color: var(--cf-ok-ink); border-color: var(--cf-ok-border); }
.cf-opt .cf-progress-result--danger { background: var(--cf-danger-bg); color: var(--cf-danger-ink); border-color: var(--cf-danger-border); }
.cf-opt .cf-progress-result--info { background: var(--cf-info-bg); color: var(--cf-info-ink); border-color: var(--cf-info-border); }
.cf-opt .cf-progress-result--warn { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }
.cf-opt .cf-progress-result--muted { background: var(--cf-surface-2); color: var(--cf-text); border-color: var(--cf-border); }
.cf-opt .cf-progress-result-body { flex: 1 1 auto; min-width: 0; }
.cf-opt .cf-progress-result-title { font-weight: 600; }
.cf-opt .cf-progress-result-detail { margin-top: 2px; font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }

/* ---------- KPI ---------- */
.cf-opt .cf-kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px; margin-top: 16px; min-width: 0; max-width: 100%; }
.cf-opt .cf-kpi-grid > * { min-width: 0; }
.cf-opt .cf-kpi {
	background: var(--cf-surface); border: 0; border-radius: var(--cf-radius);
	padding: 16px; min-width: 0; display: flex; flex-direction: column; gap: 8px;
	box-shadow: var(--cf-shadow);
}
.cf-opt .cf-kpi-body { min-width: 0; }
.cf-opt .cf-kpi-label { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; font-weight: 400; color: var(--cf-muted); }
.cf-opt .cf-kpi-value { font-size: 26px; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; min-width: 0; }
.cf-opt .cf-kpi-value--ip { font-family: var(--cf-mono); font-size: 20px; }
.cf-opt .cf-kpi-unit { font-size: 13px; font-weight: 400; color: var(--cf-muted); margin-left: 4px; }
.cf-opt .cf-kpi-sub { font-size: 12.5px; color: var(--cf-muted); overflow-wrap: anywhere; }
.cf-opt .cf-kpi-hint { font-size: 12.5px; line-height: 1.5; color: var(--cf-warn-ink); overflow-wrap: anywhere; }
.cf-opt .cf-kpi-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.cf-opt .cf-kpi-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: auto; }
.cf-opt .cf-kpi-empty { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.cf-opt .cf-kpi-empty-title { font-size: 15px; font-weight: 500; color: var(--cf-text); }
.cf-opt .cf-kpi-empty-desc { font-size: 12.5px; color: var(--cf-muted); }
/* 对接与定时状态卡：标签作为行内前缀，说明文字铺满卡片内容宽度并自然流式换行（不再按标签列切成窄条） */
.cf-opt .cf-kpi-lines { display: block; line-height: 1.55; min-width: 0; }
.cf-opt .cf-kv { display: inline; font-size: 12.5px; }
.cf-opt .cf-kv + .cf-kv::before { content: ' · '; color: var(--cf-muted); }
.cf-opt .cf-kv-k { color: var(--cf-muted); }
.cf-opt .cf-kv-k::after { content: ' '; }
.cf-opt .cf-kv-v { overflow-wrap: anywhere; }
.cf-opt .cf-kpi-body > .cf-alert { margin-top: 8px; }

/* 小标签（参照 Bootstrap 4 .badge：小字号、4px 圆角、细边框 + 极淡底，不用饱和色大面积底） */
.cf-opt .cf-badge { display: inline-flex; align-items: center; min-height: 0; padding: 1px 6px; border-radius: var(--cf-radius); font-size: 12px; font-weight: 400; line-height: 1.5; border: 1px solid var(--cf-border); background: var(--cf-surface-2); color: var(--cf-text); white-space: nowrap; }
.cf-opt .cf-badge--auto { background: var(--cf-info-bg); color: var(--cf-info-ink); border-color: var(--cf-info-border); }
.cf-opt .cf-badge--manual { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }
.cf-opt .cf-badge--colo { background: var(--cf-surface-2); color: var(--cf-text); border-color: var(--cf-border); font-family: var(--cf-mono); }
.cf-opt .cf-badge--ok { background: var(--cf-ok-bg); color: var(--cf-ok-ink); border-color: var(--cf-ok-border); }
.cf-opt .cf-badge--danger { background: var(--cf-danger-bg); color: var(--cf-danger-ink); border-color: var(--cf-danger-border); }
.cf-opt .cf-badge--info { background: var(--cf-info-bg); color: var(--cf-info-ink); border-color: var(--cf-info-border); }
.cf-opt .cf-badge--muted { background: var(--cf-surface-2); color: var(--cf-muted); border-color: var(--cf-border); }
.cf-opt .cf-badge--warn { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }

/* ---------- Tab 栏（参照 Argon .tabs li：14px、激活项主色文字 + 3px 主色下划线；唯一允许横向滚动的区域） ----------
 * contain: inline-size：只给这块「横向不可折行的大块」做尺寸隔离，使其不再把 .cf-opt 的最小内容宽度顶到 ~600px
 * （真实 Argon 下 .cf-opt 在按内容定宽的父容器里会按 min-content 撑宽）；块内无 fixed/absolute 后代，布局隔离无副作用 */
.cf-opt .cf-tabs {
	display: flex; gap: 0; margin: 16px 0; padding: 0;
	overflow-x: auto; overflow-y: hidden; -webkit-overflow-scrolling: touch;
	scrollbar-width: none; -ms-overflow-style: none; scroll-snap-type: x proximity;
	border-bottom: 1px solid var(--cf-border); min-width: 0; max-width: 100%;
	background: transparent;
	contain: inline-size;
}
.cf-opt .cf-tabs::-webkit-scrollbar { display: none; }
.cf-opt .cf-tab {
	flex: 0 0 auto; scroll-snap-align: center; display: inline-flex; align-items: center; gap: 4px;
	min-height: 44px; padding: 10px 12px; border: 0 !important; border-bottom: 3px solid transparent !important; margin-bottom: 0;
	background: transparent; color: var(--cf-muted); font-size: 14px; font-weight: 400; line-height: 1.5;
	cursor: pointer; white-space: nowrap; touch-action: manipulation; border-radius: var(--cf-radius);
}
.cf-opt .cf-tab:focus-visible { outline-offset: -3px; }
.cf-opt .cf-tab:hover { color: var(--cf-text); background: transparent; }
.cf-opt .cf-tab[aria-selected="true"] { color: var(--cf-link); border-bottom-color: var(--cf-accent) !important; }
.cf-opt .cf-tab-count { font-size: 12px; font-weight: 400; padding: 0; border: 0; border-radius: 0; background: transparent; color: var(--cf-muted); font-variant-numeric: tabular-nums; }
.cf-opt .cf-tab[aria-selected="true"] .cf-tab-count { background: transparent; color: inherit; }
.cf-opt .cf-panel { min-width: 0; max-width: 100%; outline: none; }

/* ---------- 卡片 / 表格（参照 .cbi-section：白底、无边框、4px 圆角、0 0 1rem rgba(136,152,170,.15) 柔和大范围淡阴影） ---------- */
.cf-opt .cf-card {
	background: var(--cf-surface); border: 0; border-radius: var(--cf-radius);
	padding: 16px; min-width: 0; max-width: 100%; box-shadow: var(--cf-shadow);
}
.cf-opt .cf-card + .cf-card { margin-top: 16px; }
/* 表格卡片尺寸隔离：历史记录卡片与候选池卡片里包着表格，表格最小内容宽度（11 列约 1000px）不得传导到祖先；
   配合卡片内的 .cf-table-scroll 滚动容器，整页与 .cf-opt 不被撑宽，表格在容器内横向滚动查看。
   只作用于这两张卡片（不作用于根节点或包住全部内容的容器）；卡内无 fixed 后代，渐隐条在滚动容器外、以 .cf-table-scroll-wrap 为定位基准 */
.cf-opt .cf-history-card, .cf-opt .cf-candidates-card { contain: inline-size; }
.cf-opt .cf-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; min-width: 0; max-width: 100%; }
.cf-opt .cf-card-head > * { min-width: 0; max-width: 100%; }
.cf-opt .cf-card-title { margin: 0; padding: 0; border: 0; border-radius: 0; background: transparent; width: auto; font-size: 15px; line-height: 1.4; font-weight: 600; display: flex; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-card-sub { margin: 2px 0 0; font-size: 12px; color: var(--cf-muted); min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.cf-opt .cf-toolbar-left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.cf-opt .cf-toolbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; max-width: 100%; }
.cf-opt .cf-table { width: 100%; border-collapse: collapse; border-spacing: 0; margin: 0; font-size: 12.5px; background-color: transparent; }
.cf-opt .cf-table th {
	text-align: left; font-size: 12px; font-weight: 600; color: var(--cf-text);
	padding: 8px; border-top: 0 !important; border-bottom: 1px solid var(--cf-border) !important; white-space: nowrap; vertical-align: bottom;
	background-color: var(--cf-table-head-bg) !important;
}
.cf-opt .cf-table td { padding: 8px; border-top: 0 !important; border-bottom: 1px solid var(--cf-border) !important; vertical-align: middle; min-width: 0; background-color: transparent; color: var(--cf-text); }
.cf-opt .cf-td-main { min-width: 0; }

/* 表格滚动兜底：容器比表格窄时只表格区域内部横向滚动，整页与卡片不被撑宽（折卡模式下不产生滚动条与渐隐）。
 * contain: inline-size：只给滚动容器做尺寸隔离，使 11 列表格的最小内容宽度（~905px）不再传导到 .cf-opt；
 * 左右渐隐条放在外层 .cf-table-scroll-wrap（本容器之外），不受裁剪影响；本容器内无 fixed/absolute 后代。 */
.cf-opt .cf-table-scroll-wrap { position: relative; min-width: 0; max-width: 100%; }
.cf-opt .cf-table-scroll { overflow-x: auto; overflow-y: hidden; max-width: 100%; min-width: 0; -webkit-overflow-scrolling: touch; overscroll-behavior-x: contain; contain: inline-size; }
.cf-opt .cf-table-fade { display: block; position: absolute; top: 0; bottom: 0; width: 28px; pointer-events: none; opacity: 0; transition: opacity .15s ease; }
.cf-opt .cf-table-fade--left { left: 0; background: linear-gradient(to right, var(--cf-surface), transparent); }
.cf-opt .cf-table-fade--right { right: 0; background: linear-gradient(to left, var(--cf-surface), transparent); }
.cf-opt .cf-table-scroll-wrap.can-scroll-left .cf-table-fade--left { opacity: 1; }
.cf-opt .cf-table-scroll-wrap.can-scroll-right .cf-table-fade--right { opacity: 1; }
.cf-opt .cf-scroll-hint { margin-top: 8px; font-size: 12px; line-height: 1.5; color: var(--cf-muted); text-align: center; }
.cf-opt .cf-table tbody tr:last-child td { border-bottom: 0 !important; }
.cf-opt .cf-table .cf-col-rank { width: 34px; color: var(--cf-muted); font-variant-numeric: tabular-nums; }
.cf-opt .cf-cell-ip { font-family: var(--cf-mono); font-size: 12.5px; overflow-wrap: anywhere; word-break: break-word; }
.cf-opt .cf-cell-actions { white-space: normal; }
.cf-opt .cf-row-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0; }
.cf-opt .cf-row-actions .cf-btn { padding-left: 8px; padding-right: 8px; }
.cf-opt .cf-speed-cell { display: flex; flex-direction: column; gap: 4px; min-width: 108px; }
.cf-opt .cf-speed-text { font-family: var(--cf-mono); font-variant-numeric: tabular-nums; font-size: 12.5px; }
.cf-opt .cf-bar { height: 6px; width: 100%; min-width: 84px; border-radius: 8px; background: var(--cf-bar-track); overflow: hidden; }
.cf-opt .cf-bar-fill { height: 100%; border-radius: inherit; background: var(--cf-accent); }
.cf-opt .cf-bar-fill--speed { background: var(--cf-speed); }
.cf-opt .cf-subline { display: block; margin-top: 2px; font-size: 12px; color: var(--cf-muted); }
.cf-opt .cf-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; text-align: center; padding: 28px 16px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface-2); color: var(--cf-muted); }
.cf-opt .cf-empty .cf-ico { width: 24px; height: 24px; color: var(--cf-muted); }
.cf-opt .cf-empty-title { font-size: 15px; font-weight: 500; color: var(--cf-text); }
.cf-opt .cf-empty-desc { font-size: 12.5px; max-width: 460px; }
.cf-opt .cf-alert { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border-radius: var(--cf-radius); border: 1px solid var(--cf-border); background: var(--cf-surface-2); color: var(--cf-text); font-size: 13px; margin-top: 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
.cf-opt .cf-alert .cf-ico { margin-top: 2px; }
.cf-opt .cf-alert--ok { background: var(--cf-ok-bg); color: var(--cf-ok-ink); border-color: var(--cf-ok-border); }
.cf-opt .cf-alert--danger { background: var(--cf-danger-bg); color: var(--cf-danger-ink); border-color: var(--cf-danger-border); }
.cf-opt .cf-alert--warn { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }
.cf-opt .cf-alert--info { background: var(--cf-info-bg); color: var(--cf-info-ink); border-color: var(--cf-info-border); }

/* 候选池复测结果 */
.cf-opt .cf-probe-box { display: flex; flex-direction: column; gap: 8px; padding: 8px 12px; border: 1px solid var(--cf-border); border-radius: var(--cf-radius); background: var(--cf-surface-2); margin-top: 2px; }
.cf-opt .cf-probe-line { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; font-size: 12.5px; }
.cf-opt .cf-probe-line .cf-ico { width: 15px; height: 15px; }
.cf-opt .cf-port-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.cf-opt .cf-port-badge { display: inline-flex; align-items: center; gap: 4px; min-height: 0; padding: 1px 6px; border-radius: var(--cf-radius); font-family: var(--cf-mono); font-size: 12px; font-weight: 400; line-height: 1.5; border: 1px solid var(--cf-border); background: var(--cf-surface-2); color: var(--cf-text); }
.cf-opt .cf-port-badge--open { background: var(--cf-ok-bg); color: var(--cf-ok-ink); border-color: var(--cf-ok-border); }
.cf-opt .cf-port-badge--refused { background: var(--cf-warn-bg); color: var(--cf-warn-ink); border-color: var(--cf-warn-border); }
.cf-opt .cf-port-badge--timeout { background: var(--cf-danger-bg); color: var(--cf-danger-ink); border-color: var(--cf-danger-border); }
.cf-opt .cf-port-badge--unknown { background: var(--cf-surface-2); color: var(--cf-text); border-color: var(--cf-border); }
.cf-opt .cf-port-badge--off { background: var(--cf-surface-2); color: var(--cf-text); border-color: var(--cf-border); }
.cf-opt .cf-port-summary { font-size: 12px; color: var(--cf-muted); overflow-wrap: anywhere; }
.cf-opt .cf-probe-error { color: var(--cf-danger-ink); font-size: 12.5px; overflow-wrap: anywhere; white-space: pre-wrap; }
.cf-opt .cf-probe-ok { color: var(--cf-ok-ink); font-weight: 500; }
.cf-opt .cf-probe-bad { color: var(--cf-danger-ink); font-weight: 500; }
.cf-opt .cf-cand-table tr.cf-has-probe td { border-bottom-color: transparent !important; }
.cf-opt .cf-cand-table tr.cf-probe-row td { padding-top: 0; padding-bottom: 12px; }
.cf-opt .cf-probe-row .cf-probe-box { margin-top: 0; }

/* ---------- 表单 ---------- */
.cf-opt .cf-form-fs { border: 0; margin: 0; padding: 0; min-width: 0; }
.cf-opt .cf-form-fs[disabled] { opacity: .72; }
.cf-opt .cf-form-group { background: var(--cf-surface); border: 0; border-radius: var(--cf-radius); padding: 16px; min-width: 0; max-width: 100%; box-shadow: var(--cf-shadow); }
.cf-opt .cf-form-group + .cf-form-group { margin-top: 16px; }
.cf-opt .cf-group-head { margin-bottom: 12px; min-width: 0; }
.cf-opt .cf-group-title { margin: 0; padding: 0; border: 0; border-radius: 0; background: transparent; width: auto; font-size: 15px; line-height: 1.4; font-weight: 600; display: flex; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-group-desc { margin: 4px 0 0; font-size: 12px; color: var(--cf-muted); min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; min-width: 0; max-width: 100%; }
.cf-opt .cf-grid > * { min-width: 0; }
.cf-opt .cf-grid--3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.cf-opt .cf-grid--4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.cf-opt .cf-field { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.cf-opt .cf-field--full { grid-column: 1 / -1; }
.cf-opt .cf-field-label { display: block; font-size: 13px; font-weight: 400; color: var(--cf-text); }
.cf-opt .cf-field-hint { font-size: 12px; color: var(--cf-muted); line-height: 1.5; overflow-wrap: anywhere; }
.cf-opt .cf-field-error { font-size: 12px; color: var(--cf-danger-ink); font-weight: 400; line-height: 1.45; overflow-wrap: anywhere; }
.cf-opt .cf-req { color: var(--cf-danger-ink); margin-left: 2px; }

/* 输入控件：字号 16px 下限（移动端不触发缩放）；!important 用于压过主题的 .cbi-input-*；外观对齐 Argon（4px 圆角、#dee2e6 边框、主色聚焦边框 + 淡阴影） */
.cf-opt input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]),
.cf-opt select,
.cf-opt textarea {
	font-size: max(16px, 1em) !important;
	touch-action: manipulation;
	font-family: inherit;
	color: var(--cf-text);
	background-color: var(--cf-input-bg);
	background-image: none;
	border: 1px solid var(--cf-input-border);
	border-radius: var(--cf-radius);
	width: 100%;
	max-width: 100%;
	min-width: 0;
	height: auto;
	min-height: 40px;
	padding: 8px 12px;
	margin: 0;
	line-height: 1.4;
	box-shadow: none;
	-webkit-appearance: none;
	appearance: none;
}
.cf-opt input::placeholder, .cf-opt textarea::placeholder { color: var(--cf-muted); opacity: .78; }
.cf-opt input:focus, .cf-opt select:focus, .cf-opt textarea:focus {
	outline: none; border-color: var(--cf-accent); box-shadow: var(--cf-shadow-hover);
}
.cf-opt.cf-dark input:focus, .cf-opt.cf-dark select:focus, .cf-opt.cf-dark textarea:focus { box-shadow: none; }
.cf-opt input:disabled, .cf-opt select:disabled, .cf-opt textarea:disabled { opacity: .5; cursor: not-allowed; }
.cf-opt input[type="number"] { font-variant-numeric: tabular-nums; }
.cf-opt input[type="time"] { min-height: 40px; }
.cf-opt input[type="time"]::-webkit-calendar-picker-indicator { opacity: .7; cursor: pointer; }
.cf-opt .cf-input-wrap { position: relative; display: block; width: 100%; min-width: 0; }
.cf-opt .cf-select-wrap { position: relative; display: block; width: 100%; min-width: 0; }
.cf-opt .cf-select-wrap select { padding-right: 36px; cursor: pointer; }
.cf-opt .cf-select-wrap .cf-ico { position: absolute; right: 12px; top: 50%; transform: translateY(-50%); pointer-events: none; color: var(--cf-muted); width: 16px; height: 16px; }
.cf-opt textarea { resize: vertical; }
.cf-opt .cf-textarea--mono { font-family: var(--cf-mono) !important; font-size: max(16px, 1em) !important; line-height: 1.55; white-space: pre; overflow-wrap: normal; overflow-x: auto; }
.cf-opt .cf-textarea--iplist { min-height: 280px; white-space: pre-wrap !important; overflow-wrap: anywhere; word-break: break-word; overflow-x: hidden; }
.cf-opt .cf-field--invalid input, .cf-opt .cf-field--invalid select, .cf-opt .cf-field--invalid textarea { border-color: var(--cf-danger) !important; }

.cf-opt .cf-check { display: flex; align-items: flex-start; gap: 10px; min-height: 44px; padding: 8px 2px; cursor: pointer; }
.cf-opt .cf-check input[type="checkbox"] { width: 16px; height: 16px; margin: 3px 0 0; position: static; top: auto; right: auto; flex: 0 0 auto; accent-color: var(--cf-accent); cursor: pointer; }
.cf-opt .cf-check-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 14px; font-weight: 400; color: var(--cf-text); }
.cf-opt .cf-check-desc { font-size: 12px; font-weight: 400; color: var(--cf-muted); line-height: 1.5; }
.cf-opt .cf-field-hint.cf-manual-hint { margin: 2px 0 0; color: var(--cf-muted); }
.cf-opt .cf-radio-group { display: flex; flex-wrap: wrap; gap: 8px; }
.cf-opt .cf-radio { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; padding: 8px 12px; border: 1px solid var(--cf-input-border); border-radius: var(--cf-radius); background: var(--cf-input-bg); cursor: pointer; font-size: 14px; font-weight: 400; color: var(--cf-text); }
.cf-opt .cf-radio input[type="radio"] { width: 16px; height: 16px; margin: 0; position: static; top: auto; right: auto; accent-color: var(--cf-accent); flex: 0 0 auto; cursor: pointer; }
.cf-opt .cf-radio.is-checked { border-color: var(--cf-accent); background: var(--cf-accent-soft); }
.cf-opt .cf-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.cf-opt .cf-chip { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; padding: 8px 12px; border-radius: var(--cf-radius); border: 1px solid var(--cf-input-border); background: var(--cf-input-bg); color: var(--cf-text); font-size: 14px; font-weight: 400; line-height: 1.5; cursor: pointer; touch-action: manipulation; }
.cf-opt .cf-chip:hover { border-color: var(--cf-accent); }
.cf-opt .cf-chip[aria-pressed="true"] { background: var(--cf-accent); border-color: var(--cf-accent); color: var(--cf-on-accent); }
.cf-opt.cf-dark .cf-chip[aria-pressed="true"], .cf-opt.cf-dark .cf-preset[aria-pressed="true"] { border-color: var(--cf-accent) !important; }
.cf-opt .cf-chip .cf-chip-x { font-size: 12px; opacity: .8; }

.cf-opt .cf-preset-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; min-width: 0; max-width: 100%; }
.cf-opt .cf-preset-grid > * { min-width: 0; }
.cf-opt .cf-preset { display: flex; flex-direction: column; align-items: flex-start; justify-content: center; gap: 2px; text-align: left; min-height: 64px; padding: 10px 12px; border-radius: var(--cf-radius); border: 1px solid var(--cf-input-border); background: var(--cf-surface-2); color: var(--cf-text); line-height: 1.5; cursor: pointer; touch-action: manipulation; min-width: 0; max-width: 100%; }
.cf-opt .cf-preset:hover { border-color: var(--cf-accent); }
.cf-opt .cf-preset[aria-pressed="true"] { border-color: var(--cf-accent); background: var(--cf-accent-soft); }
.cf-opt .cf-preset-name { font-size: 14px; font-weight: 500; line-height: 1.3; }
.cf-opt .cf-preset-sub { font-size: 12px; color: var(--cf-muted); font-weight: 400; }
.cf-opt .cf-preset[aria-pressed="true"] .cf-preset-sub { color: var(--cf-link); }
.cf-opt .cf-preset-state { margin-top: 10px; font-size: 12px; color: var(--cf-muted); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cf-opt .cf-estimate { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border-radius: var(--cf-radius); background: var(--cf-info-bg); color: var(--cf-info-ink); border: 1px solid var(--cf-info-border); font-size: 13px; margin-top: 12px; }
.cf-opt .cf-estimate .cf-ico { margin-top: 2px; }
.cf-opt .cf-estimate strong { font-variant-numeric: tabular-nums; font-weight: 600; }
.cf-opt .cf-estimate-sub { display: block; margin-top: 2px; font-size: 12px; opacity: .9; }
.cf-opt .cf-debounce-hint { margin: 0; padding: 8px 12px; border-radius: var(--cf-radius); background: var(--cf-surface-2); border: 1px solid var(--cf-border); font-size: 13px; color: var(--cf-text); }
.cf-opt .cf-debounce-hint.is-off { color: var(--cf-muted); }
.cf-opt .cf-inline-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start; min-width: 0; max-width: 100%; }
.cf-opt .cf-inline-row > .cf-field { flex: 1 1 200px; }
.cf-opt .cf-token-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; max-width: 100%; }
.cf-opt .cf-token-row .cf-input-wrap { flex: 1 1 220px; min-width: 0; }
.cf-opt .cf-cfst-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; min-width: 0; max-width: 100%; }
.cf-opt .cf-cfst-item { background: var(--cf-surface-2); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: 8px 12px; min-width: 0; }
.cf-opt .cf-cfst-k { font-size: 12px; color: var(--cf-muted); }
.cf-opt .cf-cfst-v { margin-top: 2px; font-size: 13.5px; font-weight: 500; font-family: var(--cf-mono); overflow-wrap: anywhere; }
.cf-opt .cf-channel-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; margin-top: 12px; min-width: 0; max-width: 100%; }
.cf-opt .cf-channel-row .cf-field { flex: 1 1 200px; }
.cf-opt .cf-form-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: flex-end; margin-top: 14px; min-width: 0; max-width: 100%; }
.cf-opt .cf-save-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-top: 16px; padding: 12px 16px; background: var(--cf-surface); border: 0; border-radius: var(--cf-radius); box-shadow: var(--cf-shadow); min-width: 0; max-width: 100%; }
.cf-opt .cf-save-state { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--cf-muted); min-width: 0; max-width: 100%; }
.cf-opt .cf-save-buttons { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; max-width: 100%; }

/* ---------- IP 库 ---------- */
.cf-opt .cf-seg { display: inline-flex; flex-wrap: wrap; gap: 4px; padding: 4px; border-radius: var(--cf-radius); background: var(--cf-surface-2); border: 1px solid var(--cf-border); min-width: 0; max-width: 100%; }
.cf-opt .cf-seg-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 44px; padding: 8px 12px; border-radius: var(--cf-radius); border: 1px solid transparent !important; background: transparent; color: var(--cf-muted); font-size: 14px; font-weight: 400; line-height: 1.5; cursor: pointer; touch-action: manipulation; white-space: nowrap; }
.cf-opt .cf-seg-btn:hover { color: var(--cf-text); }
.cf-opt .cf-seg-btn[aria-pressed="true"] { background: var(--cf-surface); color: var(--cf-link); border-color: var(--cf-border-strong) !important; }
.cf-opt .cf-seg-btn .cf-seg-count { font-size: 12px; font-weight: 400; padding: 0; border-radius: 0; background: transparent; color: var(--cf-muted); font-variant-numeric: tabular-nums; }
.cf-opt .cf-seg-btn[aria-pressed="true"] .cf-seg-count { background: transparent; color: inherit; }
.cf-opt .cf-iplist-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; font-size: 12px; color: var(--cf-muted); margin: 12px 0 10px; min-width: 0; max-width: 100%; }
.cf-opt .cf-iplist-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 10px; min-width: 0; max-width: 100%; }
.cf-opt .cf-iplist-toolbar-group { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; min-width: 0; max-width: 100%; }
.cf-opt .cf-char-count { font-size: 12px; color: var(--cf-muted); font-variant-numeric: tabular-nums; }

/* ---------- 历史 / 图表 ---------- */
.cf-opt .cf-chart-card { min-width: 0; }
.cf-opt .cf-chart-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 8px; min-width: 0; max-width: 100%; }
.cf-opt .cf-chart-legend { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; font-size: 12px; color: var(--cf-muted); min-width: 0; max-width: 100%; }
.cf-opt .cf-legend-item { display: inline-flex; align-items: center; gap: 6px; }
.cf-opt .cf-legend-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--cf-accent); flex: 0 0 auto; }
.cf-opt .cf-legend-dot--speed { background: var(--cf-speed); }
.cf-opt .cf-chart-toggle { display: inline-flex; flex-wrap: wrap; gap: 6px; }
.cf-opt .cf-chart-wrap { position: relative; width: 100%; min-width: 0; margin-top: 4px; }
.cf-opt .cf-chart-svg { display: block; width: 100%; height: auto; max-width: 100%; touch-action: pan-y; user-select: none; -webkit-user-select: none; }
.cf-opt .cf-chart-axis-text { fill: var(--cf-muted); font-family: inherit; font-size: 11.5px; font-variant-numeric: tabular-nums; }
.cf-opt .cf-chart-unit-text { fill: var(--cf-text); font-family: inherit; font-size: 12px; font-weight: 500; }
.cf-opt .cf-chart-grid { stroke: var(--cf-border); stroke-width: 1; }
.cf-opt .cf-chart-axis { stroke: var(--cf-border-strong); stroke-width: 1; }
.cf-opt .cf-chart-line { fill: none; stroke: var(--cf-accent); stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.cf-opt .cf-chart-line--speed { stroke: var(--cf-speed); }
.cf-opt .cf-chart-area { fill: var(--cf-accent-soft); stroke: none; opacity: .8; }
.cf-opt .cf-chart-area--speed { fill: var(--cf-speed-soft); }
.cf-opt .cf-chart-dot { fill: var(--cf-surface); stroke: var(--cf-accent); stroke-width: 2; }
.cf-opt .cf-chart-dot--speed { stroke: var(--cf-speed); }
.cf-opt .cf-chart-guide { stroke: var(--cf-border-strong); stroke-width: 1; stroke-dasharray: 4 4; }
.cf-opt .cf-chart-focus { fill: var(--cf-accent); stroke: var(--cf-surface); stroke-width: 2.5; }
.cf-opt .cf-chart-focus--speed { fill: var(--cf-speed); }
.cf-opt .cf-chart-tip {
	position: absolute; z-index: 5; pointer-events: none; background: var(--cf-tooltip-bg); color: var(--cf-tooltip-text);
	border-radius: var(--cf-radius); padding: 8px 10px; font-size: 12px; line-height: 1.55; box-shadow: var(--cf-shadow);
	min-width: 150px; max-width: 230px; border: 1px solid var(--cf-border);
}
.cf-opt .cf-tip-title { font-weight: 600; margin-bottom: 3px; overflow-wrap: anywhere; }
.cf-opt .cf-tip-row { display: flex; justify-content: space-between; gap: 12px; }
.cf-opt .cf-tip-k { opacity: .78; }
.cf-opt .cf-tip-v { font-family: var(--cf-mono); font-variant-numeric: tabular-nums; font-weight: 500; white-space: nowrap; }
.cf-opt .cf-chart-empty { padding: 28px 16px; }
.cf-opt .cf-history-card { margin-top: 16px; }
/* 候选池下方紧凑趋势卡片：独立 .cf-card（不在带 contain: inline-size 的候选池卡片内），绘图复用 renderTrendChart(compact) */
.cf-opt .cf-trend-card { min-width: 0; }
.cf-opt .cf-trend-wrap { margin-top: 2px; }
.cf-opt .cf-trend-empty { margin: 0; padding: 18px 4px; font-size: 12.5px; line-height: 1.5; color: var(--cf-muted); text-align: center; overflow-wrap: anywhere; }

/* ---------- 日志 ---------- */
.cf-opt .cf-log-meta { display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 12px; color: var(--cf-muted); align-items: center; }
.cf-opt .cf-log-pre {
	margin: 12px 0 0; padding: 12px; border-radius: var(--cf-radius); background: var(--cf-terminal-bg); color: var(--cf-terminal-text);
	border: 1px solid var(--cf-terminal-border); font-family: var(--cf-mono); font-size: 12px; line-height: 1.6;
	min-height: 220px; max-height: 460px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
	tab-size: 2;
}
.cf-opt .cf-log-pre--empty { color: var(--cf-muted); }
.cf-opt .cf-log-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

/* ---------- 弹窗 ---------- */
.cf-opt .cf-modal-backdrop {
	position: fixed; inset: 0; z-index: 900; display: flex; align-items: center; justify-content: center;
	padding: 16px; background: var(--cf-overlay);
}
.cf-opt .cf-modal {
	width: 100%; max-width: 560px; max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px);
	display: flex; flex-direction: column; background: var(--cf-surface); color: var(--cf-text);
	border: 1px solid var(--cf-border); border-radius: var(--cf-radius); box-shadow: var(--cf-shadow); overflow: hidden;
}
.cf-opt .cf-modal--wide { max-width: 660px; }
.cf-opt .cf-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 12px 12px 10px 16px; border-bottom: 1px solid var(--cf-border); flex: 0 0 auto; min-width: 0; }
.cf-opt .cf-modal-head > * { min-width: 0; }
.cf-opt .cf-modal-title { margin: 2px 0 0; padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; color: var(--cf-text); font-size: 16px; font-weight: 600; line-height: 1.35; min-width: 0; overflow-wrap: anywhere; }
.cf-opt .cf-modal-sub { margin: 2px 0 0; font-size: 12px; color: var(--cf-muted); overflow-wrap: anywhere; }
.cf-opt .cf-modal-body { padding: 16px; overflow-y: auto; overflow-x: hidden; min-height: 0; flex: 1 1 auto; }
.cf-opt .cf-modal-foot { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding: 12px 16px 16px; border-top: 1px solid var(--cf-border); flex: 0 0 auto; }
.cf-opt .cf-confirm-msg { margin: 0; font-size: 14px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.cf-opt .cf-snippet-warn { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border-radius: var(--cf-radius); background: var(--cf-warn-bg); color: var(--cf-warn-ink); border: 1px solid var(--cf-warn-border); font-size: 13px; font-weight: 400; margin-bottom: 12px; }
.cf-opt .cf-snippet-warn .cf-ico { margin-top: 2px; }
.cf-opt .cf-snippet-grid { display: grid; grid-template-columns: 1.4fr .7fr 1.2fr; gap: 10px; margin-bottom: 12px; min-width: 0; max-width: 100%; }
.cf-opt .cf-snippet-grid > * { min-width: 0; }
.cf-opt .cf-snippet-formats { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.cf-opt .cf-code {
	margin: 0; padding: 12px; border-radius: var(--cf-radius); background: var(--cf-terminal-bg); color: var(--cf-terminal-text);
	border: 1px solid var(--cf-terminal-border); font-family: var(--cf-mono); font-size: 12px; line-height: 1.6;
	white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow: auto; min-height: 120px;
}
.cf-opt .cf-modal-meta { font-size: 12px; color: var(--cf-muted); margin: 0 0 10px; overflow-wrap: anywhere; }
.cf-opt .cf-bypass-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; min-width: 0; max-width: 100%; }
.cf-opt .cf-bypass-grid > * { min-width: 0; }
.cf-opt .cf-bypass-item { border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: 8px 12px; background: var(--cf-surface-2); min-width: 0; }
.cf-opt .cf-bypass-k { font-size: 12px; color: var(--cf-muted); }
.cf-opt .cf-bypass-v { margin-top: 2px; font-size: 13px; font-weight: 500; overflow-wrap: anywhere; }
.cf-opt .cf-bypass-v .cf-mono { font-size: 12.5px; }
.cf-opt .cf-bypass-note { margin: 10px 0 0; font-size: 12px; color: var(--cf-muted); white-space: pre-wrap; overflow-wrap: anywhere; }

/* ---------- Toast ---------- */
.cf-opt .cf-toast-stack {
	position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 950;
	display: flex; flex-direction: column; align-items: center; gap: 8px; width: min(92vw, 440px); pointer-events: none;
}
.cf-opt .cf-toast {
	max-width: 100%; padding: 8px 12px; border-radius: var(--cf-radius); background: var(--cf-toast-bg); color: var(--cf-toast-text);
	font-size: 13px; font-weight: 400; line-height: 1.5; box-shadow: var(--cf-shadow); white-space: pre-wrap; overflow-wrap: anywhere;
	animation: cf-toast-in .18s ease-out;
}
.cf-opt .cf-toast--ok { background: var(--cf-toast-ok-bg); color: #ffffff; }
.cf-opt .cf-toast--danger { background: var(--cf-toast-danger-bg); color: #ffffff; }
.cf-opt .cf-toast.is-leaving { opacity: 0; transition: opacity .2s ease; }
@keyframes cf-toast-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }

/* ---------- 响应式：布局断点一律以插件根容器 .cf-opt 的实际内容宽度为准（JS 测量切类名） ----------
 * 不在 .cf-opt 根节点或包住全部内容的内层容器上加 container-type / contain: inline-size：
 *   真实 Argon 主题里 .cf-opt 处在按内容定宽的 flex 居中容器中，根节点做尺寸隔离可能被压到只剩内边距。
 *   改由 JS（applyRootWidthClasses）测量 .cf-opt 内容宽度并切换 cf-w-* 类名；ResizeObserver + window.resize 触发，旧浏览器无 ResizeObserver 时仍由 resize 触发。
 * 断点阈值 = 原视口阈值换算成根容器内容宽度（视口 ≤760 时根 padding 12，否则 padding 20 且 max-width 1240）：
 *   旧视口 980/981 → 内容 940/941；1080 → 1040；1280 → 1200（视口 1240 起根宽已封顶 1240、内容 1200）；760 → 736；680 → 656；420 → 396。
 * 横向不可折行的大块（.cf-tabs、.cf-table-scroll）单独加 contain: inline-size，避免把 .cf-opt 的最小内容宽度顶大。 */
@media (max-width: 760px) {
	/* 根容器自身的 padding 仍按视口（JS 测量内容宽度时读取实际 padding） */
	.cf-opt { padding: 12px; }
}
/* 历史记录最优 IP 分段：IPv6 按冒号切成 .cf-ip-seg（段内不断行），段间 <wbr> 提供换行点；移动端卡片同样按段折行；
   非 IP 异常文本 .cf-ip-raw 允许任意换行，避免撑破容器 */
.cf-opt .cf-history-table td.cf-h-ip .cf-ip-seg { white-space: nowrap; }
.cf-opt .cf-history-table td.cf-h-ip .cf-ip-raw { overflow-wrap: anywhere; word-break: break-word; }

/* 宽屏（容器内容宽度 ≥1200px）：第 4 张 KPI（对接与定时状态）文案较长，略加宽该列，让说明文字自然铺满（1440 下 4 行） */
.cf-opt.cf-w-ge1200 .cf-kpi-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1.35fr); }
/* 历史记录桌面表格（容器内容宽度 ≥941px）：原子值（时间/状态/触发方式/机房/延迟/丢包/速度/耗时/候选数）不得断行；
   最优 IP：IPv4 与 IPv6 分段均段内不断行，IPv6 仅允许在冒号分段边界换行（未压缩 39 字符地址在窄桌面折成两行，不撑破表格）；
   错误信息列吸收剩余宽度、限制最大宽度（320px）并设最小宽度 120px（窄桌面不被挤没，在卡片内换行）；
   时间列只允许在日期与时间之间的空格处断开（容器 ≥1200 保持单行） */
.cf-opt.cf-w-ge941 .cf-history-table td { white-space: nowrap; }
.cf-opt.cf-w-ge941 .cf-history-table td > .cf-td-main { min-width: 0; }
.cf-opt.cf-w-ge941 .cf-history-table td.cf-h-ip > .cf-td-main { white-space: normal; overflow-wrap: normal; word-break: normal; }
.cf-opt.cf-w-ge941 .cf-history-table td.cf-h-time > .cf-td-main { white-space: normal; }
.cf-opt.cf-w-ge941 .cf-history-table td.cf-h-time .cf-nowrap { white-space: nowrap; }
.cf-opt.cf-w-ge941 .cf-history-table td.cf-h-err { white-space: normal; }
.cf-opt.cf-w-ge941 .cf-history-table td.cf-h-err > .cf-td-main { min-width: 120px; max-width: 320px; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
/* 窄桌面（941–1199）：IP 列保底 160px（压缩写法 IPv6 仍单行；未压缩长地址在段间折行，不撑破表格） */
.cf-opt.cf-w-ge941:not(.cf-w-ge1200) .cf-history-table td.cf-h-ip > .cf-td-main { min-width: 160px; }
/* 941–989（原视口 981–1029）：11 列同时为原子值、错误列最小 120px 与 IP 列 160px 让路，收紧单元格左右内边距（表格不超出卡片内容宽度） */
.cf-opt.cf-w-ge941:not(.cf-w-ge990) .cf-history-table th, .cf-opt.cf-w-ge941:not(.cf-w-ge990) .cf-history-table td { padding-left: 4px; padding-right: 4px; }
/* 990–1060（原视口 1030–1100）：左右内边距 6px */
.cf-opt.cf-w-ge990:not(.cf-w-ge1061) .cf-history-table th, .cf-opt.cf-w-ge990:not(.cf-w-ge1061) .cf-history-table td { padding-left: 6px; padding-right: 6px; }
/* 宽屏（容器 ≥1200px）：历史时间列保持单行（放在 ge941 块之后覆盖 white-space:normal） */
.cf-opt.cf-w-ge1200 .cf-history-table td.cf-h-time > .cf-td-main { white-space: nowrap; }
/* 中窄容器（原视口 ≤1080px）：KPI 2 列 */
.cf-opt.cf-w-le1040 .cf-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cf-opt.cf-w-le1040 .cf-grid--4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cf-opt.cf-w-le1040 .cf-cfst-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }

/* 窄容器（原视口 ≤980px）：候选池与历史记录表格折成卡片，完整显示每个字段与操作按钮 */
.cf-opt.cf-w-le940 .cf-cand-table thead { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.cf-opt.cf-w-le940 .cf-cand-table, .cf-opt.cf-w-le940 .cf-cand-table tbody, .cf-opt.cf-w-le940 .cf-cand-table tr, .cf-opt.cf-w-le940 .cf-cand-table td { display: block; width: 100%; }
.cf-opt.cf-w-le940 .cf-cand-table tr { background: var(--cf-surface-2); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: 8px 12px; margin-bottom: 10px; }
.cf-opt.cf-w-le940 .cf-cand-table tr:last-child { margin-bottom: 0; }
.cf-opt.cf-w-le940 .cf-cand-table td { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 6px 0; border: 0 !important; text-align: right; min-width: 0; }
.cf-opt.cf-w-le940 .cf-cand-table td::before { content: attr(data-label); flex: 0 0 auto; max-width: 42%; text-align: left; font-size: 12px; font-weight: 400; color: var(--cf-muted); padding-top: 3px; }
.cf-opt.cf-w-le940 .cf-cand-table td[data-label=""]::before { display: none; }
.cf-opt.cf-w-le940 .cf-cand-table td > .cf-td-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; text-align: right; }
.cf-opt.cf-w-le940 .cf-cand-table td.cf-cell-detail { display: block; text-align: left; padding-top: 2px; }
.cf-opt.cf-w-le940 .cf-cand-table td.cf-cell-actions { display: block; text-align: left; padding-top: 8px; }
.cf-opt.cf-w-le940 .cf-cand-table td.cf-cell-actions::before { display: block; max-width: none; padding: 0 0 6px; }
.cf-opt.cf-w-le940 .cf-cand-table .cf-row-actions { justify-content: flex-start; }
.cf-opt.cf-w-le940 .cf-cand-table .cf-row-actions .cf-btn { flex: 1 1 calc(50% - 6px); }
.cf-opt.cf-w-le940 .cf-cand-table .cf-speed-cell { align-items: flex-end; width: 100%; min-width: 0; }
.cf-opt.cf-w-le940 .cf-cand-table .cf-bar { min-width: 0; max-width: 200px; }
.cf-opt.cf-w-le940 .cf-cand-table .cf-col-rank { color: var(--cf-muted); }
.cf-opt.cf-w-le940 .cf-cand-table tr.cf-has-probe { margin-bottom: 0; border-bottom-left-radius: 0; border-bottom-right-radius: 0; border-bottom-color: transparent; padding-bottom: 2px; }
.cf-opt.cf-w-le940 .cf-cand-table tr.cf-probe-row { margin-top: 0; border-top: 0; border-top-left-radius: 0; border-top-right-radius: 0; padding: 0 12px 12px; }
.cf-opt.cf-w-le940 .cf-cand-table tr.cf-probe-row td { display: block; width: 100%; padding: 0; text-align: left; }
.cf-opt.cf-w-le940 .cf-cand-table tr.cf-probe-row td::before { display: none; }

.cf-opt.cf-w-le940 .cf-history-table thead { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.cf-opt.cf-w-le940 .cf-history-table, .cf-opt.cf-w-le940 .cf-history-table tbody, .cf-opt.cf-w-le940 .cf-history-table tr, .cf-opt.cf-w-le940 .cf-history-table td { display: block; width: 100%; }
.cf-opt.cf-w-le940 .cf-history-table tr { background: var(--cf-surface-2); border: 1px solid var(--cf-border); border-radius: var(--cf-radius); padding: 8px 12px; margin-bottom: 10px; }
.cf-opt.cf-w-le940 .cf-history-table tr:last-child { margin-bottom: 0; }
.cf-opt.cf-w-le940 .cf-history-table td { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 6px 0; border: 0 !important; text-align: right; min-width: 0; }
.cf-opt.cf-w-le940 .cf-history-table td::before { content: attr(data-label); flex: 0 0 auto; max-width: 40%; text-align: left; font-size: 12px; font-weight: 400; color: var(--cf-muted); padding-top: 2px; }
.cf-opt.cf-w-le940 .cf-history-table td > .cf-td-main { flex: 1 1 auto; min-width: 0; text-align: right; overflow-wrap: anywhere; }
.cf-opt.cf-w-le940 .cf-history-table td[data-label="错误信息"] > .cf-td-main { white-space: pre-wrap; }

/* 移动端容器（原视口 ≤760px） */
.cf-opt.cf-w-le736 .cf-header { padding: 14px; }
.cf-opt.cf-w-le736 .cf-title { font-size: 18px; }
/* 触控热区 ≥44px：用透明伪元素把可点区域扩到 44×44，不加大按钮视觉尺寸（视觉高度与主题一致 40px / 30px） */
.cf-opt.cf-w-le736 .cf-btn, .cf-opt.cf-w-le736 .cf-icon-btn { position: relative; }
.cf-opt.cf-w-le736 .cf-btn::after, .cf-opt.cf-w-le736 .cf-icon-btn::after {
	content: ''; position: absolute; left: 50%; top: 50%; width: max(44px, 100%); height: max(44px, 100%);
	transform: translate(-50%, -50%);
}
.cf-opt.cf-w-le736 .cf-icon-btn { width: 44px; height: 44px; }
.cf-opt.cf-w-le736 input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="range"]):not([type="button"]):not([type="submit"]):not([type="reset"]),
.cf-opt.cf-w-le736 select,
.cf-opt.cf-w-le736 textarea { min-height: 44px; }
.cf-opt.cf-w-le656 .cf-actions { flex: 1 1 100%; align-items: stretch; }
/* 手机端操作栏（内容宽 ≤656，含 390 / 360）：按钮区占满整行、【立即测速】独占一行、其余按钮两个一行；分隔线隐藏；开关栏靠左 */
.cf-opt.cf-w-le656 .cf-actions-row { justify-content: stretch; }
.cf-opt.cf-w-le656 .cf-actions .cf-btn { flex: 1 1 calc(50% - 4px); }
.cf-opt.cf-w-le656 .cf-actions .cf-btn--primary { flex-basis: 100%; }
.cf-opt.cf-w-le656 .cf-actions-sep { display: none; }
.cf-opt.cf-w-le656 .cf-switch.cf-manual-toggle { flex: 1 1 auto; padding: 4px 2px; }
.cf-opt.cf-w-le736 .cf-hint-line { text-align: left; }
.cf-opt.cf-w-le736 .cf-card, .cf-opt.cf-w-le736 .cf-form-group, .cf-opt.cf-w-le736 .cf-progress-card, .cf-opt.cf-w-le736 .cf-kpi { padding: 14px; }
.cf-opt.cf-w-le736 .cf-grid, .cf-opt.cf-w-le736 .cf-grid--3, .cf-opt.cf-w-le736 .cf-grid--4 { grid-template-columns: minmax(0, 1fr); }
.cf-opt.cf-w-le736 .cf-preset-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.cf-opt.cf-w-le736 .cf-cfst-grid { grid-template-columns: minmax(0, 1fr); }
.cf-opt.cf-w-le736 .cf-snippet-grid { grid-template-columns: minmax(0, 1fr); }
.cf-opt.cf-w-le736 .cf-bypass-grid { grid-template-columns: minmax(0, 1fr); }
.cf-opt.cf-w-le736 .cf-save-bar { align-items: stretch; }
.cf-opt.cf-w-le736 .cf-save-buttons { width: 100%; }
.cf-opt.cf-w-le736 .cf-save-buttons .cf-btn { flex: 1 1 100%; }
.cf-opt.cf-w-le736 .cf-toolbar-right { width: 100%; }
.cf-opt.cf-w-le736 .cf-toolbar-right .cf-btn { flex: 1 1 auto; }
.cf-opt.cf-w-le736 .cf-iplist-toolbar-group { width: 100%; }
.cf-opt.cf-w-le736 .cf-iplist-toolbar-group .cf-btn { flex: 1 1 auto; }
.cf-opt.cf-w-le736 .cf-modal-backdrop { padding: 10px 10px 0; align-items: flex-end; }
.cf-opt.cf-w-le736 .cf-modal { max-width: none; border-radius: var(--cf-radius) var(--cf-radius) 0 0; max-height: calc(100vh - 24px); max-height: calc(100dvh - 24px); }
.cf-opt.cf-w-le736 .cf-modal-body { padding: 14px; }
.cf-opt.cf-w-le736 .cf-modal-head { padding: 12px 8px 10px 14px; }
.cf-opt.cf-w-le736 .cf-modal-foot { padding: 10px 14px calc(12px + env(safe-area-inset-bottom, 0px)); }
.cf-opt.cf-w-le736 .cf-modal-foot .cf-btn { flex: 1 1 auto; }

/* 小容器（原视口 ≤680px）：KPI 2 列，第 1 / 第 4 张跨行占满（仅 2 列时生效） */
.cf-opt.cf-w-le656 .cf-kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.cf-opt.cf-w-le656 .cf-kpi--ip, .cf-opt.cf-w-le656 .cf-kpi--integration { grid-column: 1 / -1; }
.cf-opt.cf-w-le656 .cf-kpi-value { font-size: 23px; }
.cf-opt.cf-w-le656 .cf-kpi-value--ip { font-size: 18px; }
.cf-opt.cf-w-le656 .cf-seg { display: flex; width: 100%; }
.cf-opt.cf-w-le656 .cf-seg-btn { flex: 1 1 auto; justify-content: center; padding-left: 8px; padding-right: 8px; }

/* 更窄容器：KPI 单列，撤销跨行声明（跨行只在网格确实是 2 列时生效），网格宽度等于父容器可用宽度 */
.cf-opt.cf-w-le480 .cf-kpi-grid { grid-template-columns: minmax(0, 1fr); gap: 12px; }
.cf-opt.cf-w-le480 .cf-kpi--ip, .cf-opt.cf-w-le480 .cf-kpi--integration { grid-column: auto; }

/* 极窄容器（原视口 ≤420px） */
.cf-opt.cf-w-le396 .cf-seg { flex-direction: column; }
.cf-opt.cf-w-le396 .cf-seg-btn { width: 100%; }
.cf-opt.cf-w-le396 .cf-actions .cf-btn { flex-basis: 100%; }
.cf-opt.cf-w-le396 .cf-cand-table .cf-row-actions .cf-btn { flex-basis: 100%; }
@media (prefers-reduced-motion: reduce) {
	.cf-opt *, .cf-opt *::before, .cf-opt *::after { animation-duration: .001ms !important; animation-iteration-count: 1 !important; transition-duration: .001ms !important; scroll-behavior: auto !important; }
}`;

/* ------------------------------------------------------------------ *
 * 5. 状态归一化与历史排序
 * ------------------------------------------------------------------ */

function normalizeStatus(raw) {
	var s = isObj(raw) ? raw : {};
	var cfg = isObj(s.config) ? s.config : {};
	var integ = isObj(s.integration) ? s.integration : {};
	var candidates = Array.isArray(s.candidates) ? s.candidates.filter(isObj) : [];
	var history = Array.isArray(s.history) ? s.history.filter(isObj) : [];

	return {
		raw: s,
		running: s.running === true,
		pid: toNum(s.pid),
		stage: strVal(s.stage, 'idle'),
		stage_label: strVal(s.stage_label),
		percent: toNum(s.percent),
		started_at: strVal(s.started_at),
		last_run_at: strVal(s.last_run_at),
		last_status: strVal(s.last_status),
		last_error: strVal(s.last_error),
		last_duration_sec: toNum(s.last_duration_sec),
		cfst_version: strVal(s.cfst_version),
		cfst_ready: asBool(s.cfst_ready),
		bypass_mode: strVal(s.bypass_mode),
		active_ip: strVal(s.active_ip),
		active_ip_source: strVal(s.active_ip_source),
		active_colo: strVal(s.active_colo),
		active_latency_ms: toNum(s.active_latency_ms),
		active_loss_pct: normalizeLossPct(s.active_loss_pct),
		active_speed_mbs: toNum(s.active_speed_mbs),
		next_cron: strVal(s.next_cron),
		cron_enabled: asBool(s.cron_enabled),
		write_hosts: asBool(s.write_hosts),
		hosts_domain: strVal(s.hosts_domain),
		hosts_entry_ip: strVal(s.hosts_entry_ip),
		integration: {
			present: isObj(s.integration),
			engine: strVal(integ.engine),
			engine_version: strVal(integ.engine_version),
			use_system_hosts: asBool(integ.use_system_hosts),
			cf_proxy_ref_count: toNum(integ.cf_proxy_ref_count),
			active_ip_ref_count: toNum(integ.active_ip_ref_count),
			in_use: asBool(integ.in_use),
			note: strVal(integ.note)
		},
		candidates: candidates,
		history: history,
		configRaw: cfg,
		tg_token_configured: asBool(s.tg_token_configured),
		latest_cfst_version: strVal(s.latest_cfst_version),
		ip_list_v4_count: toNum(s.ip_list_v4_count),
		ip_list_v6_count: toNum(s.ip_list_v6_count),
		ip_list_custom_count: toNum(s.ip_list_custom_count)
	};
}

/*
 * 历史记录排序兼容：契约未规定 history 顺序。
 * 若首尾时间可解析且首 < 尾，视为升序（旧→新），取末尾 limit 条；
 * 否则按常见约定视为降序（新→旧），取开头 limit 条。
 * 返回：display = 新→旧（表格用）；chronological = 旧→新（趋势图用）。
 */
function getRecentHistory(history, limit) {
	var arr = Array.isArray(history) ? history.filter(isObj) : [];
	var n = limit || 20;
	if (arr.length <= 1)
		return { display: arr.slice(), chronological: arr.slice() };
	var firstT = parseTimeish(arr[0].at);
	var lastT = parseTimeish(arr[arr.length - 1].at);
	if (firstT !== null && lastT !== null && firstT < lastT) {
		var recentAsc = arr.slice(-n);
		return { display: recentAsc.slice().reverse(), chronological: recentAsc };
	}
	var recentDesc = arr.slice(0, n);
	return { display: recentDesc, chronological: recentDesc.slice().reverse() };
}

/*
 * 候选池唯一口径：只剔除 ip 为空（或非对象）的条目，不按 ip 去重、不丢弃有效条目。
 * 候选池标题「Top N 候选池」、副标题「共 N 个候选」、Tab 徽章「(N)」与表格行数一律由本函数结果得出，
 * 保证四个数字永远出自同一份列表；序号按过滤后的位置连续编号。
 */
function candidateRows(status) {
	var s = isObj(status) ? status : {};
	var arr = Array.isArray(s.candidates) ? s.candidates : [];
	var out = [];
	for (var i = 0; i < arr.length; i++) {
		var c = arr[i];
		if (isObj(c) && strVal(c.ip))
			out.push(c);
	}
	return out;
}

/* ------------------------------------------------------------------ *
 * 6. 配置 ↔ 表单模型
 * ------------------------------------------------------------------ */

function numOr(v, fallback) {
	var n = toNum(v);
	return n === null ? fallback : n;
}

function formFromConfig(rawConfig) {
	var raw = isObj(rawConfig) ? rawConfig : {};
	var preset = strVal(raw.preset);
	if (PRESET_KEYS.indexOf(preset) === -1)
		preset = 'custom';
	var tgMode = strVal(raw.tg_notify_mode);
	if (!TG_MODE_LABELS[tgMode])
		tgMode = DEFAULT_FORM.tg_notify_mode;
	var lossPct = uciLossToPct(raw.loss_max);
	var cronTime = raw.cron_time === undefined || raw.cron_time === null || raw.cron_time === '' ? DEFAULT_FORM.cron_time : normalizeCronTime(raw.cron_time);

	return {
		enabled: asBool(raw.enabled),
		cron_time: cronTime,
		ip_version: raw.ip_version === undefined || raw.ip_version === null || raw.ip_version === '' ? DEFAULT_FORM.ip_version : normalizeIpVersion(raw.ip_version),
		cfcolo: readColoList(raw.cfcolo),
		latency_max: numOr(raw.latency_max, DEFAULT_FORM.latency_max),
		loss_max_pct: lossPct === null ? DEFAULT_FORM.loss_max_pct : lossPct,
		speed_min: numOr(raw.speed_min, DEFAULT_FORM.speed_min),
		download_num: numOr(raw.download_num, DEFAULT_FORM.download_num),
		download_time: numOr(raw.download_time, DEFAULT_FORM.download_time),
		threads: numOr(raw.threads, DEFAULT_FORM.threads),
		write_hosts: asBool(raw.write_hosts),
		hosts_domain: strVal(raw.hosts_domain),
		history_limit: numOr(raw.history_limit, DEFAULT_FORM.history_limit),
		preset: preset,
		disable_download: asBool(raw.disable_download),
		debounce_enabled: asBool(raw.debounce_enabled),
		debounce_speed_pct: numOr(raw.debounce_speed_pct, DEFAULT_FORM.debounce_speed_pct),
		debounce_latency_ms: numOr(raw.debounce_latency_ms, DEFAULT_FORM.debounce_latency_ms),
		health_check_first: asBool(raw.health_check_first),
		tg_enabled: asBool(raw.tg_enabled),
		tg_notify_mode: tgMode,
		tg_chat_id: strVal(raw.tg_chat_id)
	};
}

function configSig(rawConfig) {
	var raw = isObj(rawConfig) ? rawConfig : {};
	return JSON.stringify({
		form: formFromConfig(raw),
		cfcoloMode: Array.isArray(raw.cfcolo) ? 'array' : 'string'
	});
}

/* 供 rpc.declare 之后统一调用：把异常、null、{ok:false} 都归一成 {ok, data, error} */
function rpcCall(fn, args) {
	var promise;
	try {
		promise = fn.apply(null, args || []);
	} catch (e) {
		return Promise.resolve({ ok: false, error: errorText(e), data: null, thrown: true });
	}
	return Promise.resolve(promise).then(function(res) {
		if (res === null || res === undefined)
			return { ok: false, error: '后端未返回数据', data: null, thrown: false };
		if (!isObj(res))
			return { ok: false, error: '后端返回格式异常', data: null, thrown: false };
		if (res.ok === false)
			return { ok: false, error: errorText(res.error, '操作失败'), data: res, thrown: false };
		return { ok: true, data: res, error: '', thrown: false };
	}, function(err) {
		return { ok: false, error: errorText(err), data: null, thrown: true };
	});
}

function loadInitial() {
	return rpcCall(callGetStatus, []).then(function(res) {
		return { statusRes: res };
	});
}

/* ------------------------------------------------------------------ *
 * 7. 视图实例
 * ------------------------------------------------------------------ */

function createApp(initial) {
	var state = {
		destroyed: false,
		status: null,
		statusLoaded: false,
		statusError: '',
		statusFails: 0,
		nextStatusDue: 0,
		nextLogDue: 0,
		statusInFlight: false,
		logInFlight: false,
		logSeq: 0,
		activeTab: 'candidates',
		timers: new Set(),
		busy: { start: false, startMode: '', stop: false, bypass: false, export: false, clearLog: false, logRefresh: false, save: false, cfstCheck: false, cfstUpgrade: false, tgTest: false, setActive: '', probe: {}, iplistSave: false, iplistUpdate: false, manual: false },
		manual: { pending: null },
		sawRunning: false,
		awaitingRunStart: null,
		fastPollTimer: null,
		fastPollAttempts: 0,
		lastRunMode: '',
		objectUrls: new Set(),
		historyRenderedKey: '',
		recentResult: null,
		recentFadeTimer: null,
		recentHideTimer: null,
		probe: {},
		cfstUpdate: null,
		cfstChannel: 'direct',
		log: { loaded: false, loading: false, text: '', size_bytes: null, updated_at: '', error: '' },
		iplist: {
			active: '4',
			items: {
				'4': { loaded: false, loading: false, content: '', savedContent: '', line_count: null, updated_at: '', error: '', saveError: '', notice: '' },
				'6': { loaded: false, loading: false, content: '', savedContent: '', line_count: null, updated_at: '', error: '', saveError: '', notice: '' },
				custom: { loaded: false, loading: false, content: '', savedContent: '', line_count: null, updated_at: '', error: '', saveError: '', notice: '' }
			}
		},
		form: {
			loaded: false,
			dirty: false,
			preset: 'latency',
			cfcoloMode: 'string',
			colos: [],
			clearToken: false,
			baselineSig: '',
			notice: null,
			saving: false
		},
		chart: { metric: 'latency', lastWidth: 0, lastSig: '' },
		trend: { metric: 'latency', lastWidth: 0 },
		historySig: '',
		candidatesSig: ''
	};

	var refs = {
		root: null,
		style: null,
		header: {},
		progress: {},
		kpi: {},
		tabs: {},
		panels: {},
		form: { inputs: {}, chips: {}, radios: {}, errors: {} },
		candidates: {},
		iplist: {},
		history: {},
		trend: {},
		log: {},
		toastStack: null
	};

	var pollTickFn = null;
	var resizeObserver = null;
	var themeObserver = null;
	var themeHeadObserver = null;
	var darkMediaQuery = null;
	var darkMediaHandler = null;
	var modal = { backdrop: null, dialog: null, previousFocus: null, keyHandler: null, onClose: null };

	/* ---------- 定时器与轮询清理辅助 ---------- */

	function addTimer(fn, ms) {
		var id = window.setTimeout(function() {
			state.timers.delete(id);
			if (state.destroyed)
				return;
			fn();
		}, ms);
		state.timers.add(id);
		return id;
	}

	function removeTimer(id) {
		if (id === null || id === undefined)
			return;
		window.clearTimeout(id);
		state.timers.delete(id);
	}

	function clearTimers() {
		state.timers.forEach(function(id) { window.clearTimeout(id); });
		state.timers.clear();
	}

	/* ---------- Toast ---------- */

	function toast(message, kind) {
		if (!refs.toastStack || state.destroyed)
			return;
		var msg = strVal(message, '操作完成');
		while (refs.toastStack.children.length >= 4)
			refs.toastStack.removeChild(refs.toastStack.firstChild);
		var node = el('div', {
			class: 'cf-toast' + (kind === 'danger' ? ' cf-toast--danger' : (kind === 'ok' ? ' cf-toast--ok' : '')),
			role: kind === 'danger' ? 'alert' : 'status',
			text: msg
		});
		refs.toastStack.appendChild(node);
		addTimer(function() {
			node.classList.add('is-leaving');
			addTimer(function() {
				if (node.parentNode)
					node.parentNode.removeChild(node);
			}, 240);
		}, 3200);
	}

	function copyText(text, okMessage) {
		var value = text === null || text === undefined ? '' : String(text);
		if (!value) {
			toast('没有可复制的内容', 'danger');
			return;
		}
		copyToClipboard(value).then(function(ok) {
			toast(ok ? (okMessage || '已复制') : '复制失败，请手动选择文本复制', ok ? 'ok' : 'danger');
		});
	}

	function loadingButtonContent(btn, loading, loadingText, iconName, label, subLabel) {
		clearNode(btn);
		if (loading) {
			btn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			btn.appendChild(el('span', { text: loadingText }));
		} else {
			if (iconName)
				btn.appendChild(svgIcon(iconName));
			btn.appendChild(el('span', { text: label }));
			if (subLabel)
				btn.appendChild(el('span', { class: 'cf-btn-sub', text: subLabel }));
		}
	}

	/* ---------- 弹窗（自建 DOM，支持焦点陷阱、Esc 关闭、焦点归还） ---------- */

	function getFocusable(container) {
		if (!container)
			return [];
		var nodes = container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
		return Array.prototype.slice.call(nodes).filter(function(n) {
			return n.offsetWidth > 0 || n.offsetHeight > 0 || n === document.activeElement;
		});
	}

	function closeModal(skipRestore) {
		if (!modal.backdrop)
			return;
		var onClose = modal.onClose;
		var prev = modal.previousFocus;
		document.removeEventListener('keydown', modal.keyHandler, true);
		if (modal.backdrop.parentNode)
			modal.backdrop.parentNode.removeChild(modal.backdrop);
		modal.backdrop = null;
		modal.dialog = null;
		modal.previousFocus = null;
		modal.keyHandler = null;
		modal.onClose = null;
		if (!skipRestore && prev && prev.focus && document.documentElement.contains(prev)) {
			try { prev.focus(); } catch (e) { /* 忽略 */ }
		}
		if (onClose) {
			try { onClose(); } catch (e) { /* 忽略 */ }
		}
	}

	function openModal(opts) {
		closeModal(true);
		modal.previousFocus = document.activeElement;
		modal.onClose = opts.onClose || null;

		var titleId = 'cf-modal-title';
		var backdrop = el('div', { class: 'cf-modal-backdrop' });
		var dialog = el('div', {
			class: 'cf-modal' + (opts.wide ? ' cf-modal--wide' : ''),
			role: opts.role || 'dialog',
			'aria-modal': 'true',
			'aria-labelledby': titleId,
			tabindex: '-1'
		});
		var closeBtn = el('button', {
			type: 'button', class: 'cf-icon-btn', 'aria-label': '关闭弹窗', title: '关闭',
			onclick: function() { closeModal(); }
		}, svgIcon('x'));
		var head = el('div', { class: 'cf-modal-head' },
			el('div', { style: { minWidth: '0' } },
				el('h2', { class: 'cf-modal-title', id: titleId, text: opts.title || '' }),
				opts.subtitle ? el('p', { class: 'cf-modal-sub', text: opts.subtitle }) : null
			),
			closeBtn
		);
		var body = el('div', { class: 'cf-modal-body' });
		if (opts.content)
			appendChild(body, opts.content);
		dialog.appendChild(head);
		dialog.appendChild(body);

		var focusables = [];
		if (opts.actions && opts.actions.length) {
			var foot = el('div', { class: 'cf-modal-foot' });
			opts.actions.forEach(function(a) {
				var btn = el('button', {
					type: 'button',
					class: a.class || 'cf-btn',
					disabled: !!a.disabled,
					text: a.label || '确定'
				});
				if (a.onclick)
					btn.addEventListener('click', function(ev) { a.onclick(ev, btn); });
				foot.appendChild(btn);
				focusables.push(btn);
			});
			dialog.appendChild(foot);
		}
		backdrop.appendChild(dialog);
		backdrop.addEventListener('click', function(ev) {
			if (ev.target === backdrop)
				closeModal();
		});

		modal.keyHandler = function(ev) {
			if (!modal.backdrop)
				return;
			if (ev.key === 'Escape') {
				ev.preventDefault();
				ev.stopPropagation();
				closeModal();
				return;
			}
			if (ev.key === 'Tab') {
				var list = getFocusable(dialog);
				if (!list.length) {
					ev.preventDefault();
					dialog.focus();
					return;
				}
				var first = list[0];
				var last = list[list.length - 1];
				if (ev.shiftKey) {
					if (document.activeElement === first || !dialog.contains(document.activeElement)) {
						ev.preventDefault();
						last.focus();
					}
				} else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
					ev.preventDefault();
					first.focus();
				}
			}
		};
		document.addEventListener('keydown', modal.keyHandler, true);

		modal.backdrop = backdrop;
		modal.dialog = dialog;
		refs.root.appendChild(backdrop);

		var target = null;
		if (opts.initialFocus && typeof opts.initialFocus === 'function')
			target = opts.initialFocus();
		else if (opts.initialFocus)
			target = opts.initialFocus;
		if (!target && typeof opts.initialFocusIndex === 'number' && focusables[opts.initialFocusIndex])
			target = focusables[opts.initialFocusIndex];
		if (!target) {
			var all = getFocusable(dialog);
			target = all.length ? all[0] : dialog;
		}
		try { target.focus(); } catch (e) { /* 忽略 */ }
		return { dialog: dialog, body: body, close: closeModal };
	}

	function confirmDialog(opts) {
		return new Promise(function(resolve) {
			var settled = false;
			function done(val) {
				if (settled)
					return;
				settled = true;
				resolve(val);
			}
			openModal({
				title: opts.title || '请确认',
				content: el('p', { class: 'cf-confirm-msg', text: opts.message || '' }),
				actions: [
					{ label: opts.cancelLabel || '取消', class: 'cf-btn', onclick: function() { done(false); closeModal(); } },
					{ label: opts.confirmLabel || '确认', class: 'cf-btn ' + (opts.danger ? 'cf-btn--danger' : 'cf-btn--primary'), onclick: function() { done(true); closeModal(); } }
				],
				initialFocusIndex: 0,
				onClose: function() { done(false); }
			});
		});
	}

	/* ---------- 头部 ---------- */

	function buildHeader() {
		var h = refs.header;
		h.pills = el('div', { class: 'cf-pills', 'aria-live': 'polite' });

		h.primaryBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--primary', onclick: onPrimaryClick });
		h.pingBtn = el('button', { type: 'button', class: 'cf-btn', onclick: function() { handleStartRun('ping_only'); } });
		h.bypassBtn = el('button', { type: 'button', class: 'cf-btn', onclick: handleCheckBypass });
		h.forceBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--caution', hidden: true, onclick: function() { handleStartRun('full'); } });
		/* 「允许手动测速」总开关（顶栏）：与参数页开关同源，切换即持久化 */
		h.manualInput = el('input', { type: 'checkbox', id: 'cf-h-manual_enabled' });
		h.manualInput.addEventListener('change', handleManualToggle);
		/* 滑块式开关：轨道 + 文案 + 一行短状态字（已锁定 / 已开启），不再用裸复选框、不再另起一行提示 */
		h.manualState = el('span', { class: 'cf-switch-state' });
		h.manualToggle = el('label', { class: 'cf-switch cf-manual-toggle', for: 'cf-h-manual_enabled' },
			h.manualInput,
			el('span', { class: 'cf-switch-track', 'aria-hidden': 'true' }),
			el('span', { text: '允许手动测速' }),
			h.manualState
		);

		h.statusLine = el('p', { class: 'cf-state-line', 'aria-live': 'polite' });
		h.metaLine = el('p', { class: 'cf-meta-line', hidden: true });

		/* 顶栏按钮区固定两行、靠右：第 1 行开关栏，第 2 行操作栏（测速三项 | 出口自检） */
		h.switchRow = el('div', { class: 'cf-actions-row cf-actions-row--switch' }, h.manualToggle);
		h.sep = el('span', { class: 'cf-actions-sep', 'aria-hidden': 'true' });
		h.actionRow = el('div', { class: 'cf-actions-row cf-actions-row--actions' },
			h.primaryBtn, h.pingBtn, h.forceBtn, h.sep, h.bypassBtn
		);
		/* 「若旧 IP 健康…」改为「立即测速」的 title 提示，不再在按钮下方单独占一行 */
		var actions = el('div', { class: 'cf-actions' },
			h.switchRow, h.actionRow
		);

		h.statusErrorText = el('div', { class: 'cf-banner-text' });
		h.statusRetryBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', text: '重试', onclick: function() { refreshStatus(); } });
		h.statusError = el('div', { class: 'cf-banner cf-banner--danger', role: 'alert', hidden: true },
			svgIcon('alert'), h.statusErrorText, h.statusRetryBtn);

		/* 页头用 div[role=banner] 而非 <header>：避免 Argon 主题的 header::after 色条等全局标签规则命中 */
		var header = el('div', { class: 'cf-header', role: 'banner' },
			el('div', { class: 'cf-header-main' },
				el('div', { class: 'cf-title-row' },
					el('div', { style: { minWidth: '0' } },
						el('h1', { class: 'cf-title', text: 'Cloudflare 节点优选' }),
						el('p', { class: 'cf-subtitle', text: '测速与状态看板' })
					)
				),
				h.statusLine,
				h.metaLine,
				h.pills
			),
			actions
		);
		return el('div', null, header, h.statusError);
	}

	/* ---------- 手动测速总开关（顶栏 + 参数与定时 Tab，同一状态） ---------- */

	/* 已保存配置里的 manual_enabled：仅严格布尔 true 视为开启，缺失或其它类型一律按关闭 */
	function manualEnabled() {
		return !!(state.status && state.status.configRaw && state.status.configRaw.manual_enabled === true);
	}

	/* 两处开关的显示值：保存请求进行中先显示目标值，失败后回落到已保存值（回滚） */
	function manualShown() {
		if (state.busy.manual && state.manual.pending !== null)
			return state.manual.pending === true;
		return manualEnabled();
	}

	/* 同步顶栏与参数页两处开关的 checked / disabled，以及「已锁定」可见提示 */
	function renderManualControls() {
		var h = refs.header;
		var f = refs.form;
		var shown = manualShown();
		var busy = state.busy.manual;
		var running = !!(state.status && state.status.running);
		var headerLocked = state.statusLoaded && !shown && !running;
		if (h.manualInput) {
			h.manualInput.checked = shown;
			h.manualInput.disabled = busy || !state.statusLoaded;
		}
		if (h.manualToggle) {
			h.manualToggle.classList.toggle('is-busy', busy);
			h.manualToggle.setAttribute('aria-busy', busy ? 'true' : 'false');
		}
		/* 顶栏开关旁的短状态字：一行，不另起提示。运行中即使开关关闭也不锁按钮，但开关状态仍如实显示为「已锁定」 */
		if (h.manualState)
			setText(h.manualState, shown ? '已开启' : '已锁定');

		if (f.manualInput) {
			f.manualInput.checked = shown;
			f.manualInput.disabled = busy || !state.form.loaded;
		}
		if (f.manualLabel) {
			f.manualLabel.classList.toggle('is-busy', busy);
			f.manualLabel.setAttribute('aria-busy', busy ? 'true' : 'false');
		}
		if (f.manualHint)
			f.manualHint.hidden = !(state.form.loaded && !shown);
	}

	/*
	 * 切换「允许手动测速」：只提交「已保存配置 + manual_enabled」，绝不带参数页未保存的脏值。
	 * 请求体：callSaveConfig([config, null, false]) → saveConfig(config, tg_bot_token=null, clear_tg_token=false)。
	 * 请求期间两处开关都不可操作；成功后更新 configRaw / 基线签名并刷新状态；失败则两处开关回滚并提示错误。
	 */
	function handleManualToggle(ev) {
		var target = ev && ev.target;
		var want = !!(target && target.checked);
		if (state.destroyed || state.busy.manual || !state.statusLoaded || !state.status) {
			renderManualControls();
			return;
		}
		var prev = manualEnabled();
		if (want === prev) {
			renderManualControls();
			return;
		}
		var raw = isObj(state.status.configRaw) ? state.status.configRaw : {};
		var payload = {};
		Object.keys(raw).forEach(function(k) { payload[k] = raw[k]; });
		delete payload.tg_bot_token;
		payload.manual_enabled = want;
		state.busy.manual = true;
		state.manual.pending = want;
		renderHeader();
		rpcCall(callSaveConfig, [payload, null, false]).then(function(res) {
			if (state.destroyed)
				return;
			state.busy.manual = false;
			state.manual.pending = null;
			if (!res.ok) {
				renderHeader();
				toast('切换「允许手动测速」失败：' + res.error, 'danger');
				return;
			}
			var saved = (res.data && isObj(res.data.config)) ? res.data.config : payload;
			var nextCron = strVal(res.data && res.data.next_cron);
			if (state.status) {
				state.status.configRaw = saved;
				if (nextCron)
					state.status.next_cron = nextCron;
				state.status.cron_enabled = asBool(saved.enabled);
				state.status.write_hosts = asBool(saved.write_hosts);
				state.status.hosts_domain = strVal(saved.hosts_domain);
			}
			if (state.form.loaded) {
				if (!state.form.dirty)
					fillForm(saved);
				else
					state.form.baselineSig = configSig(saved);
			}
			renderHeader();
			renderKpis();
			renderCandidates();
			toast(want ? '已开启手动测速' : '已关闭手动测速，手动测速按钮已锁定', 'ok');
			refreshStatus();
		});
	}

	/* 元信息栏：原独立页面独有的 上次测速时间 / 耗时 / 测速核心，整合进单页页头（纯文本，不新增卡片） */
	function renderMetaLine() {
		var h = refs.header;
		if (!h.metaLine)
			return;
		clearNode(h.metaLine);
		var s = state.status;
		if (!state.statusLoaded || !s) {
			h.metaLine.hidden = true;
			return;
		}
		var parts = [
			'上次测速时间：' + (strVal(s.last_run_at) || '—'),
			'耗时：' + formatDurationText(s.last_duration_sec),
			'测速核心：' + formatCfstVersion(s.cfst_version)
		];
		parts.forEach(function(text, i) {
			if (i > 0)
				h.metaLine.appendChild(document.createTextNode(' '));
			h.metaLine.appendChild(el('span', { class: 'cf-meta-item', text: text + (i < parts.length - 1 ? ' ·' : '') }));
		});
		h.metaLine.hidden = false;
	}

	function renderHeader() {
		var h = refs.header;
		var s = state.status;
		clearNode(h.pills);
		var statusLine = '';
		if (!state.statusLoaded) {
			if (state.statusError) {
				h.pills.appendChild(el('span', { class: 'cf-pill cf-pill--danger' }, el('span', { class: 'cf-dot' }), '状态读取失败'));
				statusLine = '状态读取失败';
			} else {
				h.pills.appendChild(el('span', { class: 'cf-pill cf-pill--muted' }, el('span', { class: 'cf-dot' }), '加载中…'));
				statusLine = '正在读取状态…';
			}
		} else if (s) {
			var pills = [];
			if (s.running) {
				var st = s.stage_label || STAGE_LABELS[s.stage] || '正在运行';
				pills.push({ text: '运行中 · ' + st, tone: 'info', running: true });
			} else {
				pills.push({ text: '空闲', tone: 'muted' });
			}
			if (!s.cron_enabled)
				pills.push({ text: '定时已关闭', tone: 'muted' });
			if (!s.cfst_ready)
				pills.push({ text: '测速核心未就绪', tone: 'warn' });
			if (s.last_status === 'failed')
				pills.push({ text: '上次失败', tone: 'danger' });
			if (s.last_status === 'no_result')
				pills.push({ text: '上次无达标 IP', tone: 'warn' });
			pills.forEach(function(p) {
				h.pills.appendChild(el('span', { class: 'cf-pill cf-pill--' + p.tone + (p.running ? ' cf-pill--running' : '') },
					el('span', { class: 'cf-dot' }), p.text));
			});

			/* 顶部一行合并状态：引擎版本 · 是否接入节点 · 是否写入 /etc/hosts（替代原来的页头胶囊 + 候选池双提示 + KPI 大段说明） */
			var integ = s.integration || {};
			var enginePart = integ.engine
				? ('引擎 ' + integ.engine + (integ.engine_version ? ' ' + integ.engine_version : ''))
				: '引擎 未检测到';
			var usePart = integ.in_use ? '当前已接入节点' : '当前未接入节点（仅测速与展示）';
			var hostsPart;
			if (s.write_hosts) {
				hostsPart = '写入 /etc/hosts';
				if (s.hosts_domain)
					hostsPart += '：' + s.hosts_domain + (s.hosts_entry_ip ? ' → ' + s.hosts_entry_ip : '');
			} else {
				hostsPart = '未写入 /etc/hosts';
			}
			statusLine = enginePart + ' · ' + usePart + ' · ' + hostsPart;
		}
		if (h.statusLine)
			setText(h.statusLine, statusLine);
		renderMetaLine();

		/* 状态读取失败提示：有旧数据时提示刷新失败；无数据时提示无法读取 */
		if (state.statusError) {
			h.statusError.hidden = false;
			setText(h.statusErrorText, (state.statusLoaded ? '状态刷新失败，正在退避重试：' : '无法读取插件状态：') + state.statusError);
		} else {
			h.statusError.hidden = true;
			setText(h.statusErrorText, '');
		}

		var running = !!(s && s.running);
		var ready = state.statusLoaded;
		var busyStart = state.busy.start;
		var busyStop = state.busy.stop;
		/* 手动测速锁定：manual_enabled !== true 且未在运行 → 三个测速入口禁用；运行中【停止测速】始终可用 */
		var locked = ready && !manualEnabled() && !running;

		/* 主按钮：立即测速 / 停止测速 */
		var healthFirstForTitle = !!(s && asBool(s.configRaw.health_check_first));
		h.primaryBtn.className = 'cf-btn ' + (running ? 'cf-btn--danger' : 'cf-btn--primary');
		if (busyStop) {
			loadingButtonContent(h.primaryBtn, true, '停止中…');
			h.primaryBtn.disabled = true;
		} else if (busyStart) {
			loadingButtonContent(h.primaryBtn, true, '启动中…');
			h.primaryBtn.disabled = true;
		} else if (running) {
			loadingButtonContent(h.primaryBtn, false, '', 'stop', '停止测速');
			h.primaryBtn.disabled = !ready;
		} else {
			loadingButtonContent(h.primaryBtn, false, '', 'play', '立即测速');
			h.primaryBtn.disabled = !ready || locked;
		}
		if (locked && !busyStart && !busyStop) {
			h.primaryBtn.title = MANUAL_LOCK_HINT;
			h.primaryBtn.setAttribute('aria-label', '立即测速（' + MANUAL_LOCK_HINT + '）');
		} else {
			/* 开启「健康检查优先」时，把「旧 IP 健康将跳过全量测速」写进按钮提示 */
			h.primaryBtn.title = healthFirstForTitle ? '若旧 IP 健康，将自动跳过全量测速' : '';
			if (healthFirstForTitle)
				h.primaryBtn.setAttribute('aria-label', '立即测速（若旧 IP 健康，将自动跳过全量测速）');
			else
				h.primaryBtn.removeAttribute('aria-label');
		}

		/* 纯延迟体检：「0 大流量秒测」移到 title 提示，不再贴着按钮文字 */
		h.pingBtn.disabled = !ready || running || busyStart || busyStop || locked;
		if (busyStart && state.busy.startMode === 'ping_only')
			loadingButtonContent(h.pingBtn, true, '启动中…');
		else
			loadingButtonContent(h.pingBtn, false, '', 'bolt', '纯延迟体检');
		if (locked) {
			h.pingBtn.title = MANUAL_LOCK_HINT;
			h.pingBtn.setAttribute('aria-label', '纯延迟体检（' + MANUAL_LOCK_HINT + '）');
		} else {
			h.pingBtn.title = '只测延迟，0 大流量秒测';
			h.pingBtn.setAttribute('aria-label', '纯延迟体检（0 大流量秒测）');
		}

		/* 出口直连自检（不受手动测速开关限制） */
		h.bypassBtn.disabled = state.busy.bypass;
		if (state.busy.bypass)
			loadingButtonContent(h.bypassBtn, true, '自检中…');
		else
			loadingButtonContent(h.bypassBtn, false, '', 'shield', '出口自检');

		/* 健康检查优先时的强制全量入口：中性底 + 柔和描边，不再用大红底色 */
		var healthFirst = healthFirstForTitle;
		h.forceBtn.hidden = !healthFirst;
		h.forceBtn.disabled = !ready || running || busyStart || busyStop || locked;
		if (busyStart && state.busy.startMode === 'full')
			loadingButtonContent(h.forceBtn, true, '启动中…');
		else
			loadingButtonContent(h.forceBtn, false, '', 'refresh', '强制全量');
		if (locked) {
			h.forceBtn.title = MANUAL_LOCK_HINT;
			h.forceBtn.setAttribute('aria-label', '强制全量测速（' + MANUAL_LOCK_HINT + '）');
		} else {
			h.forceBtn.removeAttribute('title');
			h.forceBtn.removeAttribute('aria-label');
		}

		renderManualControls();
	}

	function onPrimaryClick() {
		var running = !!(state.status && state.status.running);
		if (running)
			handleStopRun();
		else
			handleStartRun('normal');
	}

	/* ---------- 进度 / 最近结果 ---------- */

	function clearRecentResult() {
		if (state.recentFadeTimer)
			removeTimer(state.recentFadeTimer);
		if (state.recentHideTimer)
			removeTimer(state.recentHideTimer);
		state.recentFadeTimer = null;
		state.recentHideTimer = null;
		state.recentResult = null;
		renderProgress();
	}

	function dismissRecentResult() {
		clearRecentResult();
	}

	function scheduleRecentDismiss() {
		if (state.recentFadeTimer)
			removeTimer(state.recentFadeTimer);
		if (state.recentHideTimer)
			removeTimer(state.recentHideTimer);
		state.recentFadeTimer = addTimer(function() {
			state.recentFadeTimer = null;
			if (refs.progress.card)
				refs.progress.card.classList.add('is-fading');
		}, 7500);
		state.recentHideTimer = addTimer(function() {
			state.recentHideTimer = null;
			state.recentResult = null;
			renderProgress();
		}, 8000);
	}

	function showRecentResult(s) {
		state.recentResult = {
			kind: s.last_status || '',
			at: Date.now(),
			active_ip: s.active_ip,
			active_colo: s.active_colo,
			active_latency_ms: s.active_latency_ms,
			active_loss_pct: s.active_loss_pct,
			active_speed_mbs: s.active_speed_mbs,
			last_error: s.last_error,
			last_run_at: s.last_run_at,
			duration: s.last_duration_sec
		};
		scheduleRecentDismiss();
		renderProgress();
	}

	function buildResultContent(r) {
		var title = '';
		var detail = '';
		var tone = 'muted';
		if (r.kind === 'ok' || r.kind === 'done') {
			tone = 'ok';
			title = '测速完成';
			var parts = [];
			if (r.active_colo) parts.push(r.active_colo);
			if (fmtLatency(r.active_latency_ms)) parts.push(fmtLatency(r.active_latency_ms));
			if (fmtSpeed(r.active_speed_mbs)) parts.push(fmtSpeed(r.active_speed_mbs));
			if (r.active_ip) {
				detail = '新的最优 IP：' + r.active_ip + (parts.length ? '（' + parts.join(' · ') + '）' : '');
			} else {
				detail = '测速完成，但后端未返回最优 IP。';
			}
			if (formatDuration(r.duration))
				detail += ' · 耗时 ' + formatDuration(r.duration);
		} else if (r.kind === 'failed') {
			tone = 'danger';
			title = '测速失败';
			detail = r.last_error || '后端未返回错误信息。';
		} else if (r.kind === 'stopped') {
			tone = 'muted';
			title = '测速已停止';
			detail = '本次测速被手动停止，未更新最优结果。';
		} else if (r.kind === 'skipped_healthy') {
			tone = 'info';
			title = '旧 IP 健康 · 已跳过';
			detail = r.active_ip ? '旧 IP ' + r.active_ip + ' 仍然健康，跳过全量测速。' : '旧 IP 仍然健康，跳过全量测速。';
		} else if (r.kind === 'no_result') {
			tone = 'warn';
			title = '本次无达标 IP';
			detail = NO_RESULT_HINT;
		} else {
			tone = 'muted';
			title = '测速已结束';
			detail = r.last_error || '后端未返回结果状态。';
		}
		var iconName = tone === 'ok' ? 'check' : (tone === 'danger' ? 'alert' : (tone === 'info' ? 'shield' : (tone === 'warn' ? 'alert' : 'info')));
		return el('div', { class: 'cf-progress-result cf-progress-result--' + tone },
			svgIcon(iconName),
			el('div', { class: 'cf-progress-result-body' },
				el('div', { class: 'cf-progress-result-title', text: title }),
				el('div', { class: 'cf-progress-result-detail', text: detail })
			)
		);
	}

	function tailLines(text, count) {
		var lines = String(text || '').replace(/\r/g, '').split('\n').filter(function(l) { return l.trim() !== ''; });
		return lines.slice(-count).join('\n');
	}

	function renderProgress() {
		var card = refs.progress.card;
		var body = refs.progress.body;
		if (!card || !body)
			return;
		var s = state.status;
		var running = !!(s && s.running);
		var show = !!s && (running || !!state.recentResult);
		if (!show) {
			card.hidden = true;
			card.classList.remove('is-fading');
			clearNode(body);
			return;
		}
		card.hidden = false;
		card.classList.remove('is-fading');
		clearNode(body);

		if (running) {
			var stageText = s.stage_label || STAGE_LABELS[s.stage] || '正在运行';
			var pct = s.percent;
			var known = pct !== null && isFinite(pct);
			if (known)
				pct = clampNum(Math.round(pct), 0, 100);
			var pctText = known ? pct + '%' : '';
			var head = el('div', { class: 'cf-progress-head' },
				el('div', { class: 'cf-progress-title' },
					svgIcon('bolt'),
					el('span', { text: '正在测速' }),
					el('span', { class: 'cf-progress-stage', text: '· ' + stageText })
				),
				known ? el('span', { class: 'cf-progress-pct', text: pctText }) : el('span', { class: 'cf-progress-pct', text: '进行中' })
			);
			var track = el('div', {
				class: 'cf-progress-track',
				role: 'progressbar',
				'aria-valuemin': '0',
				'aria-valuemax': '100',
				'aria-valuetext': known ? (stageText + ' ' + pct + '%') : (stageText + ' 进行中'),
				'aria-label': '测速进度'
			});
			if (known) {
				track.setAttribute('aria-valuenow', String(pct));
				var bar = el('div', { class: 'cf-progress-bar' });
				bar.style.width = pct + '%';
				track.appendChild(bar);
			} else {
				track.appendChild(el('div', { class: 'cf-progress-bar cf-progress-bar--indeterminate' }));
			}
			var logText = tailLines(state.log.text, 5);
			var logPre = el('pre', { class: 'cf-progress-log', 'aria-label': '实时日志尾部摘要', text: logText || (state.log.loaded ? '暂无日志输出' : '正在获取运行日志…') });
			body.appendChild(head);
			body.appendChild(track);
			body.appendChild(logPre);
			return;
		}

		if (state.recentResult) {
			var r = state.recentResult;
			var iconName = (r.kind === 'ok' || r.kind === 'done') ? 'check' : (r.kind === 'failed' ? 'alert' : (r.kind === 'skipped_healthy' ? 'shield' : (r.kind === 'no_result' ? 'alert' : 'info')));
			var head2 = el('div', { class: 'cf-progress-head' },
				el('div', { class: 'cf-progress-title' }, svgIcon(iconName), el('span', { text: '上次测速结果' })),
				el('button', { type: 'button', class: 'cf-icon-btn', 'aria-label': '关闭结果提示', title: '关闭', onclick: dismissRecentResult }, svgIcon('x'))
			);
			body.appendChild(head2);
			body.appendChild(buildResultContent(r));
		}
	}

	/* ---------- KPI ---------- */

	function buildKpiCard(extraClass, label, bodyRefName) {
		var body = el('div', { class: 'cf-kpi-body' });
		refs.kpi[bodyRefName] = body;
		return el('section', { class: 'cf-kpi' + (extraClass ? ' ' + extraClass : ''), 'aria-label': label },
			el('div', { class: 'cf-kpi-label' }, el('span', { text: label })),
			body
		);
	}

	function buildKpis() {
		var grid = el('div', { class: 'cf-kpi-grid' },
			buildKpiCard('cf-kpi--ip', '当前最优 IP', 'ipBody'),
			buildKpiCard('', '平均延迟 & 丢包率', 'latBody'),
			buildKpiCard('', '峰值下载速度', 'speedBody'),
			buildKpiCard('cf-kpi--integration', '对接与定时状态', 'integBody')
		);
		return grid;
	}

	function emptyKpi(title, desc, showStart) {
		/* 快捷【立即测速】与顶栏三按钮同一锁定规则：manual_enabled !== true 且未在运行 → 禁用并注明锁定原因 */
		var locked = state.statusLoaded && !manualEnabled() && !(state.status && state.status.running);
		return el('div', { class: 'cf-kpi-empty' },
			el('div', { class: 'cf-kpi-empty-title', text: title }),
			desc ? el('div', { class: 'cf-kpi-empty-desc', text: desc }) : null,
			showStart ? el('button', {
				type: 'button', class: 'cf-btn cf-btn--sm cf-btn--primary', disabled: locked,
				title: locked ? MANUAL_LOCK_HINT : null,
				'aria-label': locked ? ('立即测速（' + MANUAL_LOCK_HINT + '）') : null,
				onclick: function() { handleStartRun('normal'); }
			}, svgIcon('play'), el('span', { text: '立即测速' })) : null
		);
	}

	function loadingKpi() {
		return el('div', { class: 'cf-kpi-sub', text: '正在读取状态…' });
	}

	function renderKpis() {
		var s = state.status;
		var ipBody = refs.kpi.ipBody;
		var latBody = refs.kpi.latBody;
		var speedBody = refs.kpi.speedBody;
		var integBody = refs.kpi.integBody;
		[ipBody, latBody, speedBody, integBody].forEach(function(b) { if (b) clearNode(b); });
		if (!s) {
			[ipBody, latBody, speedBody, integBody].forEach(function(b) { if (b) b.appendChild(state.statusError ? emptyKpi('状态读取失败', state.statusError, false) : loadingKpi()); });
			return;
		}

		/* KPI 1：当前最优 IP */
		if (!s.active_ip) {
			if (s.last_status === 'no_result')
				ipBody.appendChild(emptyKpi('本次无达标 IP', NO_RESULT_HINT, true));
			else
				ipBody.appendChild(emptyKpi('尚未测速', '完成一次测速后，这里会显示延迟低、速度好的最优 IP。', true));
		} else {
			var copyBtn = el('button', {
				type: 'button', class: 'cf-btn cf-btn--sm', 'aria-label': '复制当前最优 IP ' + s.active_ip, title: '复制 IP',
				onclick: function() { copyText(s.active_ip, '已复制当前最优 IP'); }
			}, svgIcon('copy'), el('span', { text: '复制' }));
			ipBody.appendChild(el('div', { class: 'cf-kpi-value cf-kpi-value--ip', text: s.active_ip }));
			ipBody.appendChild(el('div', { class: 'cf-kpi-row' },
				s.active_ip_source === 'auto' ? el('span', { class: 'cf-badge cf-badge--auto', text: '自动' }) : null,
				s.active_ip_source === 'manual' ? el('span', { class: 'cf-badge cf-badge--manual', text: '手动' }) : null,
				s.active_colo ? el('span', { class: 'cf-badge cf-badge--colo', text: s.active_colo }) : null,
				el('span', { class: 'cf-kpi-actions' }, copyBtn)
			));
			if (s.last_run_at)
				ipBody.appendChild(el('div', { class: 'cf-kpi-sub', text: '上次测速：' + s.last_run_at }));
		}

		/* KPI 2：平均延迟 & 丢包率 */
		var latText = fmtLatency(s.active_latency_ms);
		var lossText = fmtLoss(s.active_loss_pct);
		if (!latText && !lossText) {
			if (s.last_status === 'no_result')
				latBody.appendChild(emptyKpi('本次无达标 IP', '没有候选 IP 达到当前阈值，暂无延迟与丢包数据。', true));
			else
				latBody.appendChild(emptyKpi('尚未测速', '完成一次测速后显示平均延迟与丢包率。', true));
		} else {
			var latValue = el('div', { class: 'cf-kpi-value' });
			if (latText) {
				latValue.appendChild(document.createTextNode(latText.replace(/\s*ms$/, '')));
				latValue.appendChild(el('span', { class: 'cf-kpi-unit', text: 'ms' }));
			} else {
				latValue.appendChild(document.createTextNode('—'));
			}
			latBody.appendChild(latValue);
			latBody.appendChild(el('div', { class: 'cf-kpi-sub', text: '丢包率：' + (lossText || '—') }));
		}

		/* KPI 3：峰值下载速度（MB/s） */
		var speedText = fmtSpeed(s.active_speed_mbs);
		var cfg = s.configRaw;
		/* 纯延迟提示依据：配置关闭下载/预设为纯延迟、本次由页面发起纯延迟体检，或最近一条历史记录 mode=ping_only（后端 done 记录会带 mode） */
		var latestHist = getRecentHistory(s.history, 1).display[0] || null;
		var pingOnlyHint = asBool(cfg.disable_download) || strVal(cfg.preset) === 'ping_only' || state.lastRunMode === 'ping_only' || !!(latestHist && strVal(latestHist.mode) === 'ping_only');
		var hasRun = !!(s.last_run_at || s.last_status || s.active_ip || s.active_latency_ms !== null);
		if (speedText) {
			var speedValue = el('div', { class: 'cf-kpi-value' });
			speedValue.appendChild(document.createTextNode(speedText.replace(/\s*MB\/s$/, '')));
			speedValue.appendChild(el('span', { class: 'cf-kpi-unit', text: 'MB/s' }));
			speedBody.appendChild(speedValue);
			speedBody.appendChild(el('div', { class: 'cf-kpi-sub', text: '峰值下载速度（MB/s）' }));
		} else if (!hasRun) {
			speedBody.appendChild(emptyKpi('尚未测速', '完成一次测速后显示峰值下载速度（MB/s）。', true));
		} else if ((s.last_status === 'ok' || s.last_status === 'done') && pingOnlyHint) {
			speedBody.appendChild(emptyKpi('本次未测速下载（纯延迟模式）', '纯延迟体检不进行下载测速，因此没有 MB/s 数据。', true));
		} else if (s.last_status === 'skipped_healthy') {
			speedBody.appendChild(emptyKpi('沿用旧 IP，本次未重新下载测速', '旧 IP 健康时跳过全量测速，没有新的 MB/s 数据。', false));
		} else if (s.last_status === 'failed') {
			speedBody.appendChild(emptyKpi('本次测速失败，暂无下载速度', s.last_error || '请查看运行日志后重试。', true));
		} else if (s.last_status === 'stopped') {
			speedBody.appendChild(emptyKpi('测速已停止，暂无下载速度', '重新发起测速后可获取 MB/s 数据。', true));
		} else if (s.last_status === 'no_result') {
			speedBody.appendChild(emptyKpi('本次无达标 IP，暂无下载速度', NO_RESULT_HINT, true));
		} else {
			speedBody.appendChild(emptyKpi('本次未测速下载', '纯延迟模式或下载测速未完成时不会显示 MB/s 数据。', true));
		}

		/* KPI 4：对接与定时状态 */
		var integ = s.integration;
		integBody.appendChild(el('div', { class: 'cf-kpi-row' },
			integ.in_use
				? el('span', { class: 'cf-badge cf-badge--ok', text: '已接入节点' })
				: el('span', { class: 'cf-badge cf-badge--warn', text: '未接入节点 · 仅展示' }),
			s.last_status
				? el('span', { class: 'cf-badge cf-badge--' + statusTone(s.last_status), text: statusLabel(s.last_status) })
				: el('span', { class: 'cf-badge cf-badge--muted', text: '尚未测速' })
		));
		/* 第 4 张卡只保留这里独有的信息：上次测速结果（失败原因）、引擎引用与计数、定时、Hosts。
		   「是否接入节点」已由本卡顶部徽章表示，「是否写入 /etc/hosts」已在页头状态行里，
		   「上次测速时间」已在页头元信息行里——这三项不再在卡片里重复一遍，避免把整行卡片撑高。 */
		var lines = el('div', { class: 'cf-kpi-lines' });
		function addKv(k, v, valueClass) {
			if (v === null || v === undefined || v === '')
				return;
			lines.appendChild(el('div', { class: 'cf-kv' },
				el('span', { class: 'cf-kv-k', text: k }),
				el('span', { class: 'cf-kv-v' + (valueClass ? ' ' + valueClass : ''), text: v })
			));
		}
		if (s.last_status === 'failed' && s.last_error)
			addKv('上次错误', s.last_error, 'cf-wrap-any');
		var countParts = [];
		if (integ.cf_proxy_ref_count !== null)
			countParts.push('CF 代理引用 ' + fmtInt(integ.cf_proxy_ref_count) + ' 处');
		if (integ.active_ip_ref_count !== null)
			countParts.push('优选 IP 引用 ' + fmtInt(integ.active_ip_ref_count) + ' 处');
		if (countParts.length)
			addKv('引用计数', countParts.join(' · '));
		addKv('定时', s.cron_enabled ? ('已开启' + (s.next_cron ? ' · 下次 ' + s.next_cron : '')) : '已关闭（仅手动测速）');
		if (s.write_hosts) {
			var hostLine = s.hosts_domain || '未填域名';
			if (s.hosts_entry_ip)
				hostLine += ' → ' + s.hosts_entry_ip;
			addKv('Hosts', hostLine, 'cf-wrap-any');
		}
		integBody.appendChild(lines);
		if (s.last_status === 'no_result')
			integBody.appendChild(el('div', { class: 'cf-kpi-hint cf-wrap-any', text: NO_RESULT_HINT }));
		if (integ.note) {
			/* 需要用户处理的检测结果（如「检测到 N 个代理组无效…」）才用提示条；其余说明保持一行次要文字 */
			var noteActionable = /^检测到/.test(String(integ.note));
			integBody.appendChild(el('div', {
				class: noteActionable ? 'cf-alert cf-alert--warn cf-kpi-sub cf-wrap-any' : 'cf-kpi-sub cf-wrap-any',
				text: integ.note
			}));
		}
	}

	/* ---------- 主题明暗检测 ----------
	 * 真实 Argon 主题：变量挂在 :root（--background-color / --primary / --gray-dark / --white 等），深色模式按需加载 dark.css
	 * （无类名前缀、无媒体查询，只改元素的实际样式）。
	 * 所以只要页面存在主题变量，就只按主题元素（body / html）的实际背景色判断明暗，完全不看系统配色偏好与任何深色类名；
	 * 只有主题变量完全不存在（非 Argon 环境）时，才退回 prefers-color-scheme + 常见深色选择器兜底，并给根加 .cf-fallback。 */

	function readThemeVars() {
		var names = ['--background-color', '--primary', '--gray-dark', '--white'];
		var nodes = [document.documentElement, document.body];
		for (var n = 0; n < nodes.length; n++) {
			var node = nodes[n];
			if (!node)
				continue;
			var cs = null;
			try { cs = window.getComputedStyle(node); } catch (e) { cs = null; }
			if (!cs)
				continue;
			for (var i = 0; i < names.length; i++) {
				if (String(cs.getPropertyValue(names[i]) || '').trim())
					return true;
			}
		}
		return false;
	}

	function parseRgbColor(str) {
		var m = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i.exec(String(str || ''));
		if (!m)
			return null;
		return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
	}

	function isDarkRgb(c) {
		if (!c)
			return false;
		function lin(v) { return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }
		var lum = 0.2126 * lin(c.r / 255) + 0.7152 * lin(c.g / 255) + 0.0722 * lin(c.b / 255);
		return lum < 0.35;
	}

	function findOpaqueBg(el) {
		var node = el;
		while (node && node.nodeType === 1) {
			var cs = null;
			try { cs = window.getComputedStyle(node); } catch (e) { cs = null; }
			if (cs) {
				var c = parseRgbColor(cs.backgroundColor);
				if (c && c.a >= 0.5)
					return c;
			}
			node = node.parentElement;
		}
		return null;
	}

	function detectDarkMode(themed) {
		if (themed) {
			var bg = findOpaqueBg(document.body) || findOpaqueBg(document.documentElement);
			return !!(bg && isDarkRgb(bg));
		}
		/* 兜底：仅当主题变量完全不存在时 */
		try {
			if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
				return true;
		} catch (e) { /* 忽略 */ }
		var rootEl = document.documentElement;
		var bodyEl = document.body;
		if (rootEl && (rootEl.getAttribute('data-theme') === 'dark' || rootEl.getAttribute('data-darkmode') === 'true'))
			return true;
		if (bodyEl && (bodyEl.classList.contains('dark') || bodyEl.classList.contains('argon-dark') || bodyEl.getAttribute('data-theme') === 'dark' || bodyEl.getAttribute('data-darkmode') === 'true'))
			return true;
		return !!(document.querySelector && document.querySelector('.argon-dark'));
	}

	function syncThemeMode() {
		var root = refs.root;
		if (!root || state.destroyed)
			return;
		var themed = readThemeVars();
		var dark = detectDarkMode(themed);
		root.classList.toggle('cf-fallback', !themed);
		root.classList.toggle('cf-dark', dark);
	}

	function bindThemeWatchers() {
		try {
			if (typeof MutationObserver === 'function') {
				themeObserver = new MutationObserver(function() { syncThemeMode(); });
				var opts = { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-darkmode'] };
				if (document.documentElement)
					themeObserver.observe(document.documentElement, opts);
				if (document.body)
					themeObserver.observe(document.body, opts);
				/* Argon 切换深色时通常是在 head 里增删 dark.css 的 link / style 元素，监听 head 的子节点与属性变化 */
				themeHeadObserver = new MutationObserver(function() { syncThemeMode(); });
				if (document.head) {
					themeHeadObserver.observe(document.head, {
						childList: true, subtree: true,
						attributes: true, attributeFilter: ['media', 'href', 'disabled', 'rel']
					});
				}
			}
		} catch (e) { /* 忽略 */ }
		try {
			if (window.matchMedia) {
				darkMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
				darkMediaHandler = function() { syncThemeMode(); };
				if (typeof darkMediaQuery.addEventListener === 'function')
					darkMediaQuery.addEventListener('change', darkMediaHandler);
				else if (typeof darkMediaQuery.addListener === 'function')
					darkMediaQuery.addListener(darkMediaHandler);
			}
		} catch (e2) { /* 忽略 */ }
	}

	function unbindThemeWatchers() {
		if (themeObserver) {
			try { themeObserver.disconnect(); } catch (e) { /* 忽略 */ }
			themeObserver = null;
		}
		if (themeHeadObserver) {
			try { themeHeadObserver.disconnect(); } catch (e2) { /* 忽略 */ }
			themeHeadObserver = null;
		}
		if (darkMediaQuery && darkMediaHandler) {
			try {
				if (typeof darkMediaQuery.removeEventListener === 'function')
					darkMediaQuery.removeEventListener('change', darkMediaHandler);
				else if (typeof darkMediaQuery.removeListener === 'function')
					darkMediaQuery.removeListener(darkMediaHandler);
			} catch (e3) { /* 忽略 */ }
		}
		darkMediaQuery = null;
		darkMediaHandler = null;
	}

	/* ---------- 布局断点类：按根容器 .cf-opt 的实际内容宽度切换（不依赖 container-type，根节点不做尺寸隔离） ----------
	 * 阈值 = 原视口阈值换算成根容器内容宽度（视口 ≤760 时 padding 12，否则 padding 20 且 max-width 1240）：
	 *   980/981 → 940/941；1080 → 1040；1280 → 1200（视口 1240 起根宽封顶 1240、内容 1200）；760 → 736；680 → 656；420 → 396。
	 * 内容宽度用 getBoundingClientRect().width 减去左右 padding/border，保留小数（容器查询同样按内容盒精确比较）。 */

	var ROOT_W_CLASSES = [
		'cf-w-ge1200', 'cf-w-ge1061', 'cf-w-ge990', 'cf-w-ge941',
		'cf-w-le1040', 'cf-w-le940', 'cf-w-le736', 'cf-w-le656', 'cf-w-le480', 'cf-w-le396'
	];

	function applyRootWidthClasses() {
		var root = refs.root;
		if (!root || state.destroyed || !root.isConnected)
			return;
		var rect;
		try { rect = root.getBoundingClientRect(); } catch (e) { return; }
		if (!rect || !(rect.width > 0))
			return;
		var cs = null;
		try { cs = window.getComputedStyle(root); } catch (e) { cs = null; }
		var padL = cs ? (parseFloat(cs.paddingLeft) || 0) : 0;
		var padR = cs ? (parseFloat(cs.paddingRight) || 0) : 0;
		var borL = cs ? (parseFloat(cs.borderLeftWidth) || 0) : 0;
		var borR = cs ? (parseFloat(cs.borderRightWidth) || 0) : 0;
		var cw = rect.width - padL - padR - borL - borR;
		var want = {
			'cf-w-ge1200': cw >= 1200,
			'cf-w-ge1061': cw >= 1061,
			'cf-w-ge990': cw >= 990,
			'cf-w-ge941': cw >= 941,
			'cf-w-le1040': cw <= 1040,
			'cf-w-le940': cw <= 940,
			'cf-w-le736': cw <= 736,
			'cf-w-le656': cw <= 656,
			'cf-w-le480': cw <= 480,
			'cf-w-le396': cw <= 396
		};
		for (var i = 0; i < ROOT_W_CLASSES.length; i++) {
			var name = ROOT_W_CLASSES[i];
			var on = !!want[name];
			if (on) {
				if (!root.classList.contains(name))
					root.classList.add(name);
			} else if (root.classList.contains(name)) {
				root.classList.remove(name);
			}
		}
	}

	/* ---------- 表格滚动兜底（容器比表格窄时只表格区域内部横向滚动，整页与卡片不被撑宽） ---------- */

	function syncTableScroll(part) {
		if (!part || !part.tableScroll || !part.tableWrap || !part.table)
			return;
		var sc = part.tableScroll;
		var wrap = part.tableWrap;
		var visible = !wrap.hidden && !part.table.hidden && sc.clientWidth > 0;
		var max = sc.scrollWidth - sc.clientWidth;
		var can = visible && max > 1;
		wrap.classList[can ? 'add' : 'remove']('is-scrollable');
		wrap.classList[(can && sc.scrollLeft > 1) ? 'add' : 'remove']('can-scroll-left');
		wrap.classList[(can && sc.scrollLeft < max - 1) ? 'add' : 'remove']('can-scroll-right');
		if (part.scrollHint)
			part.scrollHint.hidden = !can;
	}

	function updateTableScrollHints() {
		syncTableScroll(refs.candidates);
		syncTableScroll(refs.history);
	}

	function bindTableScroll(part) {
		if (!part || !part.tableScroll)
			return;
		part.tableScroll.addEventListener('scroll', function() { syncTableScroll(part); }, { passive: true });
	}

	function setTableVisible(part, visible) {
		if (!part)
			return;
		if (part.table)
			part.table.hidden = !visible;
		if (part.tableWrap)
			part.tableWrap.hidden = !visible;
		if (part.scrollHint && !visible)
			part.scrollHint.hidden = true;
	}

	/* ---------- 候选池 ---------- */

	function candidateMaxSpeed(list) {
		var max = 0;
		list.forEach(function(c) {
			var v = toNum(c && c.speed_mbs);
			if (v !== null && v > max)
				max = v;
		});
		return max;
	}

	/* probeIp.ports 端口状态归一化：
	 * - 新契约四态字符串 open / refused / timeout / unknown（先 trim + 小写，容忍 "OPEN"、" Open "）
	 * - 旧布尔兼容：true → open；false → off（按原「断」展示，中性灰）
	 * - 其余任何值（null / undefined / 数字 / 拼错字符串 / 缺失）→ unknown，不抛错 */
	function normalizePortState(v) {
		if (v === true)
			return 'open';
		if (v === false)
			return 'off';
		if (typeof v === 'string') {
			var s = v.trim().toLowerCase();
			if (s === 'open' || s === 'refused' || s === 'timeout' || s === 'unknown')
				return s;
		}
		return 'unknown';
	}

	function buildProbeBox(ip, probeState) {
		var box = el('div', { class: 'cf-probe-box', 'data-probe-ip': ip });
		if (probeState.loading) {
			box.appendChild(el('div', { class: 'cf-probe-line' },
				el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }),
				el('span', { text: '正在复测 ' + ip + '（TCP 端口探测）…' })
			));
			return box;
		}
		if (probeState.error) {
			box.appendChild(el('div', { class: 'cf-probe-error', text: '复测失败：' + probeState.error }));
			return box;
		}
		var r = isObj(probeState.result) ? probeState.result : {};
		var line = el('div', { class: 'cf-probe-line' },
			el('span', { class: 'cf-strong', text: '复测结果' }),
			r.reachable === true ? el('span', { class: 'cf-probe-ok', text: '可达' }) : el('span', { class: 'cf-probe-bad', text: '不可达' }),
			r.colo ? el('span', { class: 'cf-badge cf-badge--colo', text: String(r.colo) }) : null,
			fmtLatency(r.latency_ms) ? el('span', { class: 'cf-mono', text: fmtLatency(r.latency_ms) }) : null,
			r.bypass_mode ? el('span', { class: 'cf-muted cf-mono', text: 'bypass ' + r.bypass_mode }) : null
		);
		box.appendChild(line);
		var ports = isObj(r.ports) ? r.ports : {};
		var unreachable = r.reachable === false;
		var badges = el('div', { class: 'cf-port-badges', 'aria-label': '端口探测结果' });
		var counts = { open: 0, refused: 0, timeout: 0, unknown: 0, off: 0 };
		PORT_LIST.forEach(function(p) {
			var raw = Object.prototype.hasOwnProperty.call(ports, p) ? ports[p] : undefined;
			var state = normalizePortState(raw);
			/* 不可达（reachable === false）时四个徽章统一「未知」，除非后端同时给出了明确的四态字符串 */
			var explicit = typeof raw === 'string' && (state === 'open' || state === 'refused' || state === 'timeout');
			if (unreachable && !explicit)
				state = 'unknown';
			counts[state] += 1;
			badges.appendChild(el('span', {
				class: 'cf-port-badge cf-port-badge--' + state,
				'data-port': p,
				'data-state': state,
				text: p + ' ' + PORT_STATE_LABELS[state]
			}));
		});
		box.appendChild(badges);
		/* 汇总按新状态重新定义：只有 open 计入「通」，refused / timeout 单独计数 */
		var summaryParts = [];
		if (counts.open) summaryParts.push(counts.open + ' 通');
		if (counts.timeout) summaryParts.push(counts.timeout + ' 超时');
		if (counts.refused) summaryParts.push(counts.refused + ' 拒绝');
		if (counts.unknown) summaryParts.push(counts.unknown + ' 未知');
		if (counts.off) summaryParts.push(counts.off + ' 断');
		box.appendChild(el('div', { class: 'cf-port-summary', text: '端口汇总：' + summaryParts.join(' · ') }));
		return box;
	}

	function renderCandidates() {
		var c = refs.candidates;
		if (!c.tbody || !c.table || !c.empty)
			return;
		var s = state.status;
		/* 标题 / 副标题 / Tab 徽章 / 表格行数 四处数字的唯一来源 */
		var list = s ? candidateRows(s) : [];
		var activeIp = s ? s.active_ip : '';
		var writeHosts = !!(s && s.write_hosts);
		var inUse = !!(s && s.integration.in_use);
		var maxSpeed = candidateMaxSpeed(list);

		/* 顶部提示：最多一条（需要用户处理的情况才显示）；引擎 / 接入 / Hosts 已合并到页头一行状态文字 */
		var hints = [];
		if (s && !inUse)
			hints.push({ tone: 'warn', text: '当前节点未引用优选 IP（仅展示）；测速结果与「设为当前」不会自动修改节点配置。' });
		else if (s && !writeHosts)
			hints.push({ tone: 'info', text: '「设为当前」仅记录为手动最优，未写入 Hosts（当前未开启写入 /etc/hosts）。' });
		clearNode(c.hint);
		hints.forEach(function(h) {
			c.hint.appendChild(el('div', { class: 'cf-banner cf-banner--' + h.tone }, svgIcon('info'), el('div', { class: 'cf-banner-text', text: h.text })));
		});
		c.hint.hidden = hints.length === 0;

		setText(c.title, list.length ? ('Top ' + list.length + ' 候选池') : '候选池');
		setText(c.count, s ? ('共 ' + list.length + ' 个候选' + (activeIp ? ' · 当前最优 ' + activeIp : '')) : '');

		/* 导出 CSV 按钮：加载态与禁用态 */
		if (c.exportBtn) {
			c.exportBtn.disabled = state.busy.export || !s;
			clearNode(c.exportBtn);
			if (state.busy.export) {
				c.exportBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
				c.exportBtn.appendChild(el('span', { text: '导出中…' }));
			} else {
				c.exportBtn.appendChild(svgIcon('download'));
				c.exportBtn.appendChild(el('span', { text: '导出 CSV' }));
			}
		}

		clearNode(c.tbody);
		if (!s) {
			setTableVisible(c, false);
			c.empty.hidden = false;
			clearNode(c.empty);
			if (state.statusError) {
				c.empty.appendChild(el('div', { class: 'cf-empty-title', text: '状态读取失败' }));
				c.empty.appendChild(el('div', { class: 'cf-empty-desc', text: state.statusError }));
				c.empty.appendChild(el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: function() { refreshStatus(); } }, svgIcon('refresh'), el('span', { text: '重试' })));
			} else {
				c.empty.appendChild(el('div', { class: 'cf-empty-title', text: '正在加载候选池…' }));
			}
			syncTableScroll(c);
			return;
		}
		if (!list.length) {
			setTableVisible(c, false);
			c.empty.hidden = false;
			clearNode(c.empty);
			c.empty.appendChild(el('div', { class: 'cf-empty-title', text: '暂无候选结果' }));
			c.empty.appendChild(el('div', { class: 'cf-empty-desc', text: '完成一次测速后，这里会列出延迟低、速度好的优选 IP。' }));
			var emptyLocked = state.statusLoaded && !manualEnabled() && !s.running;
			c.empty.appendChild(el('button', {
				type: 'button', class: 'cf-btn cf-btn--primary cf-btn--sm', disabled: emptyLocked,
				title: emptyLocked ? MANUAL_LOCK_HINT : null,
				'aria-label': emptyLocked ? ('立即测速（' + MANUAL_LOCK_HINT + '）') : null,
				onclick: function() { handleStartRun('normal'); }
			}, svgIcon('play'), el('span', { text: '立即测速' })));
			syncTableScroll(c);
			return;
		}
		c.empty.hidden = true;
		setTableVisible(c, true);

		/* list 已由 candidateRows 过滤掉空 ip 条目：idx 连续，不再出现断号 */
		list.forEach(function(cand, idx) {
			var ip = strVal(cand.ip);
			var colo = strVal(cand.colo);
			var received = fmtInt(cand.received);
			var sent = fmtInt(cand.sent);
			var loss = fmtLoss(cand.loss_pct);
			var lat = fmtLatency(cand.latency_ms);
			var speedVal = toNum(cand.speed_mbs);
			var speedText = fmtSpeed(cand.speed_mbs);
			var probeState = state.probe[ip];
			var hasProbe = !!probeState;

			var tr = el('tr', { class: hasProbe ? 'cf-has-probe' : '', 'data-ip': ip });
			tr.appendChild(el('td', { class: 'cf-col-rank', 'data-label': '#', text: String(idx + 1) }));

			tr.appendChild(el('td', { 'data-label': 'IP' },
				el('div', { class: 'cf-td-main' }, el('span', { class: 'cf-cell-ip', text: ip }))
			));

			tr.appendChild(el('td', { 'data-label': '机房' },
				el('div', { class: 'cf-td-main' }, colo ? el('span', { class: 'cf-badge cf-badge--colo', text: colo }) : el('span', { class: 'cf-muted', text: '—' }))
			));

			var recvMain = el('div', { class: 'cf-td-main' });
			if (received !== '' || sent !== '') {
				recvMain.appendChild(el('span', { class: 'cf-mono', text: (received || '—') + ' / ' + (sent || '—') }));
				recvMain.appendChild(el('span', { class: 'cf-subline', text: '丢包 ' + (loss || '—') }));
			} else {
				recvMain.appendChild(el('span', { class: 'cf-muted', text: '—' }));
				if (loss)
					recvMain.appendChild(el('span', { class: 'cf-subline', text: '丢包 ' + loss }));
			}
			tr.appendChild(el('td', { 'data-label': '已收 / 丢包' }, recvMain));

			tr.appendChild(el('td', { 'data-label': '延迟' },
				el('div', { class: 'cf-td-main' }, el('span', { class: 'cf-mono', text: lat || '—' }))
			));

			var speedMain = el('div', { class: 'cf-td-main' });
			if (speedText && speedVal !== null && speedVal > 0) {
				var pct = maxSpeed > 0 ? clampNum(Math.round((speedVal / maxSpeed) * 100), 0, 100) : 0;
				var fill = el('div', { class: 'cf-bar-fill cf-bar-fill--speed' });
				fill.style.width = pct + '%';
				speedMain.appendChild(el('div', { class: 'cf-speed-cell' },
					el('span', { class: 'cf-speed-text', text: speedText }),
					el('div', { class: 'cf-bar', role: 'img', 'aria-label': '相对本池最高速度 ' + pct + '%' }, fill)
				));
			} else {
				speedMain.appendChild(el('span', { class: 'cf-muted', text: '本次未测速' }));
			}
			tr.appendChild(el('td', { 'data-label': '下载速度' }, speedMain));

			var actions = el('div', { class: 'cf-row-actions' });
			actions.appendChild(el('button', {
				type: 'button', class: 'cf-btn cf-btn--sm', 'aria-label': '复制 IP ' + ip, title: '复制该 IP',
				onclick: function() { copyText(ip, '已复制 IP：' + ip); }
			}, svgIcon('copy'), el('span', { text: '复制' })));

			var isActive = activeIp && ip === activeIp;
			var setBusy = state.busy.setActive === ip;
			var setNote = writeHosts ? '设为当前最优，并写入 /etc/hosts' : '设为当前（仅记录为手动最优，未写入 Hosts）';
			var setBtn = el('button', {
				type: 'button', class: 'cf-btn cf-btn--sm', 'aria-label': setNote, title: setNote,
				disabled: isActive || !!state.busy.setActive,
				onclick: function() { handleSetActive(ip); }
			});
			if (setBusy) {
				setBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
				setBtn.appendChild(el('span', { text: '设置中…' }));
			} else if (isActive) {
				setBtn.appendChild(svgIcon('check'));
				setBtn.appendChild(el('span', { text: '已是当前' }));
			} else {
				setBtn.appendChild(svgIcon('check'));
				setBtn.appendChild(el('span', { text: '设为当前' }));
			}
			actions.appendChild(setBtn);

			var probing = !!(probeState && probeState.loading);
			var probeBtn = el('button', {
				type: 'button', class: 'cf-btn cf-btn--sm', 'aria-label': '复测 ' + ip, title: '实时复测机房、延迟与常用端口',
				disabled: probing,
				onclick: function() { handleProbe(ip); }
			});
			if (probing) {
				probeBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
				probeBtn.appendChild(el('span', { text: '复测中…' }));
			} else {
				probeBtn.appendChild(svgIcon('search'));
				probeBtn.appendChild(el('span', { text: '复测' }));
			}
			actions.appendChild(probeBtn);

			actions.appendChild(el('button', {
				type: 'button', class: 'cf-btn cf-btn--sm', 'aria-label': '生成 ' + ip + ' 的配置片段', title: '生成客户端配置片段（仅占位符，不含密钥）',
				onclick: function(ev) { openSnippetModal(ip, ev.currentTarget); }
			}, svgIcon('layers'), el('span', { text: '片段' })));

			tr.appendChild(el('td', { class: 'cf-cell-actions', 'data-label': '操作' }, actions));
			c.tbody.appendChild(tr);

			if (hasProbe) {
				var detailTr = el('tr', { class: 'cf-probe-row', 'data-probe-for': ip });
				var detailTd = el('td', { colspan: '7', class: 'cf-cell-detail', 'data-label': '' });
				detailTd.appendChild(buildProbeBox(ip, probeState));
				detailTr.appendChild(detailTd);
				c.tbody.appendChild(detailTr);
			}
		});
		syncTableScroll(c);
	}

	/* ---------- 动作：开始 / 停止 / 复测 / 设为当前 / 导出 / 自检 ---------- */

	function scheduleFastPoll(delay) {
		if (state.fastPollTimer)
			removeTimer(state.fastPollTimer);
		state.fastPollTimer = addTimer(function() {
			state.fastPollTimer = null;
			refreshStatus();
		}, delay);
	}

	function handleStartRun(mode) {
		mode = (mode === 'ping_only' || mode === 'full') ? mode : 'normal';
		if (state.destroyed || state.busy.start || state.busy.stop)
			return;
		if (!state.statusLoaded) {
			toast('尚未读取到插件状态，请稍后重试', 'danger');
			return;
		}
		if (state.status && state.status.running) {
			toast('测速正在进行中', 'info');
			return;
		}
		/* 入口兜底：手动测速已锁定时不发 startRun（按钮虽已禁用，仍防脚本/键盘等路径） */
		if (!manualEnabled()) {
			toast('手动测速已锁定：请先开启「允许手动测速」', 'danger');
			renderHeader();
			return;
		}
		clearRecentResult();
		state.busy.start = true;
		state.busy.startMode = mode;
		state.awaitingRunStart = {
			prevRunAt: state.status ? state.status.last_run_at : '',
			prevStatus: state.status ? state.status.last_status : '',
			attempts: 0
		};
		state.sawRunning = true;
		renderHeader();

		rpcCall(callStartRun, [mode]).then(function(res) {
			if (state.destroyed)
				return;
			state.busy.start = false;
			state.busy.startMode = '';
			if (!res.ok) {
				state.sawRunning = false;
				state.awaitingRunStart = null;
				renderHeader();
				toast('启动测速失败：' + res.error, 'danger');
				return;
			}
			state.lastRunMode = mode;
			var startMsg = mode === 'ping_only' ? '已开始纯延迟体检（0 大流量）' : (mode === 'full' ? '已开始强制全量测速' : '已开始测速');
			if (res.data && res.data.running === false) {
				/* 后端表示当前未在运行（例如已结束或拒绝）：保持 sawRunning，下一次状态刷新若已结束会进入完成反馈 */
				state.sawRunning = true;
				state.awaitingRunStart = null;
				toast(startMsg, 'ok');
				state.nextStatusDue = Date.now() + 100;
				refreshStatus();
				return;
			}
			/* 乐观进入运行态，随后快速轮询确认；避免按钮点击后 1 秒内没有反馈 */
			if (state.status) {
				state.status.running = true;
				state.status.stage = 'starting';
				state.status.stage_label = '正在启动';
				state.status.percent = 0;
			}
			toast(startMsg, 'ok');
			state.nextStatusDue = Date.now() + 400;
			scheduleFastPoll(500);
			loadLog(true);
			state.nextLogDue = Date.now() + 1500;
			renderHeader();
			renderProgress();
			renderKpis();
		});
	}

	function handleStopRun() {
		if (state.destroyed || state.busy.stop || state.busy.start)
			return;
		if (!state.status || !state.status.running)
			return;
		confirmDialog({
			title: '停止测速？',
			message: '确认停止当前正在进行的测速？已测得的中间结果可能不会保存。',
			confirmLabel: '停止测速',
			cancelLabel: '继续测速',
			danger: true
		}).then(function(ok) {
			if (!ok || state.destroyed)
				return;
			state.busy.stop = true;
			renderHeader();
			rpcCall(callStopRun, []).then(function(res) {
				if (state.destroyed)
					return;
				state.busy.stop = false;
				if (!res.ok) {
					renderHeader();
					toast('停止测速失败：' + res.error, 'danger');
					return;
				}
				toast('已发送停止指令', 'ok');
				state.awaitingRunStart = null;
				state.nextStatusDue = Date.now() + 100;
				scheduleFastPoll(350);
				renderHeader();
			});
		});
	}

	function handleSetActive(ip) {
		if (state.destroyed || !ip || state.busy.setActive)
			return;
		state.busy.setActive = ip;
		renderCandidates();
		rpcCall(callSetActiveIp, [ip]).then(function(res) {
			if (state.destroyed)
				return;
			state.busy.setActive = '';
			if (!res.ok) {
				renderCandidates();
				toast('设为当前失败：' + res.error, 'danger');
				return;
			}
			clearRecentResult();
			var writeHosts = !!(state.status && state.status.write_hosts);
			var hostsUpdated = res.data.hosts_updated === true;
			if (!writeHosts) {
				toast('已记录为手动最优（未写入 Hosts：写入 /etc/hosts 当前关闭）', 'ok');
			} else if (hostsUpdated) {
				toast('已设为当前最优，并已写入 Hosts', 'ok');
			} else {
				toast('已设为当前最优，但 Hosts 未更新，请检查运行日志', 'danger');
			}
			/* 乐观更新后刷新后端状态 */
			if (state.status) {
				state.status.active_ip = ip;
				state.status.active_ip_source = 'manual';
			}
			renderCandidates();
			renderKpis();
			refreshStatus();
		});
	}

	function handleProbe(ip) {
		if (state.destroyed || !ip)
			return;
		if (state.probe[ip] && state.probe[ip].loading)
			return;
		var prev = state.probe[ip] && state.probe[ip].result ? state.probe[ip].result : null;
		state.probe[ip] = { loading: true, result: prev, error: '' };
		renderCandidates();
		rpcCall(callProbeIp, [ip]).then(function(res) {
			if (state.destroyed)
				return;
			if (res.ok)
				state.probe[ip] = { loading: false, result: res.data, error: '' };
			else
				state.probe[ip] = { loading: false, result: null, error: res.error };
			renderCandidates();
		});
	}

	function sanitizeFilename(name, fallback) {
		var s = String(name === null || name === undefined ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]+/g, '_').trim();
		if (!s)
			s = fallback || 'download.bin';
		if (s.length > 120)
			s = s.slice(0, 120);
		return s;
	}

	function triggerDownload(filename, content, mime) {
		if (!state.objectUrls)
			state.objectUrls = new Set();
		var blob = new Blob([content], { type: mime || 'application/octet-stream' });
		var url = URL.createObjectURL(blob);
		state.objectUrls.add(url);
		var a = el('a', { href: url, download: filename, style: { display: 'none' } });
		document.body.appendChild(a);
		try { a.click(); } catch (e) { /* 忽略 */ }
		document.body.removeChild(a);
		addTimer(function() {
			try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
			if (state.objectUrls)
				state.objectUrls.delete(url);
		}, 1500);
	}

	function handleExportCsv() {
		if (state.destroyed || state.busy.export)
			return;
		state.busy.export = true;
		renderCandidates();
		rpcCall(callExportCsv, []).then(function(res) {
			if (state.destroyed)
				return;
			state.busy.export = false;
			renderCandidates();
			if (!res.ok) {
				toast('导出 CSV 失败：' + res.error, 'danger');
				return;
			}
			var content = typeof res.data.content === 'string' ? res.data.content : '';
			if (!content) {
				toast('导出 CSV 失败：后端返回内容为空', 'danger');
				return;
			}
			var filename = sanitizeFilename(res.data.filename, 'cf-optimize.csv');
			triggerDownload(filename, content, 'text/csv;charset=utf-8');
			toast('已开始下载 ' + filename, 'ok');
		});
	}

	function handleCheckBypass() {
		if (state.destroyed || state.busy.bypass)
			return;
		state.busy.bypass = true;
		renderHeader();
		rpcCall(callCheckBypass, []).then(function(res) {
			if (state.destroyed)
				return;
			state.busy.bypass = false;
			renderHeader();
			if (!res.ok) {
				toast('出口直连自检失败：' + res.error, 'danger');
				openBypassModal(null, res.error);
				return;
			}
			openBypassModal(res.data, '');
		});
	}

	function openBypassModal(r, err) {
		var content = el('div');
		if (err) {
			content.appendChild(el('div', { class: 'cf-alert cf-alert--danger', role: 'alert' }, svgIcon('alert'), el('span', { text: '自检失败：' + err })));
		} else {
			r = isObj(r) ? r : {};
			var directOk = r.direct_ok !== false;
			var bypassed = r.is_bypassed === true;
			var verdict;
			if (!directOk) {
				verdict = el('div', { class: 'cf-alert cf-alert--danger', role: 'status' }, svgIcon('alert'),
					el('span', { text: '直连失败：' + (bypassed ? '已绕过代理，但旁路直连探测未成功，测速结果可能不可靠。' : '未能绕过代理，且旁路直连探测未成功，测速结果可能不代表真实直连质量。') }));
			} else if (bypassed) {
				verdict = el('div', { class: 'cf-alert cf-alert--ok', role: 'status' }, svgIcon('check'),
					el('span', { text: '已绕过代理，走直连' }));
			} else {
				verdict = el('div', { class: 'cf-alert cf-alert--danger', role: 'status' }, svgIcon('alert'),
					el('span', { text: '未绕过，测速结果可能不代表真实直连质量' }));
			}
			content.appendChild(verdict);

			var grid = el('div', { class: 'cf-bypass-grid', style: { marginTop: '12px' } });
			function addBypassItem(title, ip, colo, loc, failed) {
				grid.appendChild(el('div', { class: 'cf-bypass-item' },
					el('div', { class: 'cf-bypass-k', text: title }),
					el('div', { class: 'cf-bypass-v cf-mono', text: failed ? '直连失败' : (strVal(ip) || '—') }),
					el('div', { class: 'cf-bypass-v', style: { fontWeight: '500', fontSize: '12.5px' }, text: '机房：' + (failed ? '—' : (strVal(colo) || '—')) + ' · 位置：' + (failed ? '—' : (strVal(loc) || '—')) })
				));
			}
			addBypassItem('默认出口（代理）', r.proxy_ip, r.proxy_colo, r.proxy_loc, false);
			addBypassItem('旁路出口（直连）', r.direct_ip, r.direct_colo, r.direct_loc, !directOk);
			content.appendChild(grid);

			var metaParts = [];
			if (strVal(r.bypass_mode))
				metaParts.push('bypass_mode：' + strVal(r.bypass_mode));
			metaParts.push('direct_ok：' + (directOk ? '是' : '否'));
			metaParts.push('is_bypassed：' + (bypassed ? '是' : '否'));
			content.appendChild(el('p', { class: 'cf-modal-meta', style: { marginTop: '10px' }, text: metaParts.join(' · ') }));
			if (strVal(r.note))
				content.appendChild(el('p', { class: 'cf-bypass-note', text: r.note }));
		}
		openModal({
			title: '出口直连自检',
			content: content,
			actions: [
				{ label: '关闭', class: 'cf-btn', onclick: function() { closeModal(); } },
				{ label: '重新自检', class: 'cf-btn', onclick: function() { closeModal(); handleCheckBypass(); } }
			],
			initialFocusIndex: 0
		});
	}

	/* ---------- 配置片段弹窗（纯前端，只保存占位值到 localStorage） ---------- */

	function readSnippetPlaceholders() {
		var out = { domain: SNIPPET_DEFAULTS.domain, port: SNIPPET_DEFAULTS.port, sni: SNIPPET_DEFAULTS.sni };
		try {
			var raw = window.localStorage.getItem(SNIPPET_STORAGE_KEY);
			if (raw) {
				var obj = JSON.parse(raw);
				if (isObj(obj)) {
					var d = sanitizeSingleLine(obj.domain, 120);
					var p = sanitizeSingleLine(obj.port, 8);
					var sn = sanitizeSingleLine(obj.sni, 120);
					if (d) out.domain = d;
					if (sn) out.sni = sn;
					if (p && /^\d{1,5}$/.test(p) && parseInt(p, 10) >= 1 && parseInt(p, 10) <= 65535)
						out.port = p;
				}
			}
		} catch (e) { /* 隐私模式 / 存储不可用时使用默认占位值 */ }
		return out;
	}

	function saveSnippetPlaceholders(vals) {
		try {
			window.localStorage.setItem(SNIPPET_STORAGE_KEY, JSON.stringify({
				domain: sanitizeSingleLine(vals.domain, 120),
				port: sanitizeSingleLine(vals.port, 8),
				sni: sanitizeSingleLine(vals.sni, 120)
			}));
		} catch (e) { /* 忽略存储失败 */ }
	}

	function buildSnippet(ip, format, vals) {
		var domain = sanitizeSingleLine(vals.domain, 120) || SNIPPET_DEFAULTS.domain;
		var sni = sanitizeSingleLine(vals.sni, 120) || SNIPPET_DEFAULTS.sni;
		var portNum = parseInt(sanitizeSingleLine(vals.port, 8), 10);
		if (!isFinite(portNum) || portNum < 1 || portNum > 65535)
			portNum = 443;
		var hostForUri = ip.indexOf(':') !== -1 ? '[' + ip + ']' : ip;

		if (format === 'yaml') {
			return [
				'# 仅示例：把 server 换为优选 IP，其余字段请按你自己的节点填写',
				'- name: cf-preferred-example',
				'  type: vless          # 按你的实际协议修改',
				'  server: ' + JSON.stringify(ip),
				'  port: ' + portNum,
				'  tls: true',
				'  servername: ' + JSON.stringify(sni),
				'  # 若使用 WebSocket / Host 头，可参考占位域名：' + JSON.stringify(domain),
				'  # 其余字段（认证信息、传输方式等）请自行补充；本片段不含任何密钥'
			].join('\n');
		}
		if (format === 'uri') {
			return 'vless://YOUR_UUID_HERE@' + hostForUri + ':' + portNum +
				'?encryption=none&security=tls&sni=' + encodeURIComponent(sni) +
				'&fp=chrome&type=ws&host=' + encodeURIComponent(domain) + '&path=%2F#cf-preferred-example';
		}
		if (format === 'text') {
			return [
				'通用替换说明：',
				'1. 打开你的代理客户端，编辑正在使用的节点（或新建节点）。',
				'2. 找到「服务器 / 地址 / server」字段，把它改成：' + ip,
				'3. 端口保持你原来的端口（示例占位：' + portNum + '）。',
				'4. SNI / Host 保持你原来的值（示例占位：' + sni + ' / ' + domain + '）。',
				'5. 本说明不包含密码、UUID 或密钥；请勿把含密钥的完整配置发给他人。'
			].join('\n');
		}
		return ip;
	}

	function openSnippetModal(ip, triggerEl) {
		var ph = readSnippetPlaceholders();
		var format = 'ip';
		var outputs = {};
		var formatDefs = [
			{ key: 'ip', label: '纯 IP' },
			{ key: 'yaml', label: 'Clash / mihomo YAML' },
			{ key: 'uri', label: 'Shadowrocket URI' },
			{ key: 'text', label: '通用替换说明' }
		];

		var warn = el('div', { class: 'cf-snippet-warn' }, svgIcon('alert'),
			el('span', { text: '请勿在此输入密码或 UUID。这里只填写域名 / 端口 / SNI 等占位值，仅保存在本机浏览器（localStorage）。' }));

		var domainInput = el('input', { type: 'text', id: 'cf-sn-domain', name: 'cf-sn-domain', maxlength: '120', autocomplete: 'off', spellcheck: 'false', placeholder: SNIPPET_DEFAULTS.domain });
		var portInput = el('input', { type: 'number', id: 'cf-sn-port', name: 'cf-sn-port', min: '1', max: '65535', step: '1', inputmode: 'numeric', autocomplete: 'off', placeholder: SNIPPET_DEFAULTS.port });
		var sniInput = el('input', { type: 'text', id: 'cf-sn-sni', name: 'cf-sn-sni', maxlength: '120', autocomplete: 'off', spellcheck: 'false', placeholder: SNIPPET_DEFAULTS.sni });
		domainInput.value = ph.domain;
		portInput.value = ph.port;
		sniInput.value = ph.sni;
		var portError = el('div', { class: 'cf-field-error', id: 'cf-sn-port-error', hidden: true });

		var grid = el('div', { class: 'cf-snippet-grid' },
			el('div', { class: 'cf-field' },
				el('label', { class: 'cf-field-label', for: 'cf-sn-domain', text: '域名占位' }),
				domainInput,
				el('div', { class: 'cf-field-hint', text: '仅作示例占位，不是真实域名' })
			),
			el('div', { class: 'cf-field' },
				el('label', { class: 'cf-field-label', for: 'cf-sn-port', text: '端口占位' }),
				portInput,
				portError
			),
			el('div', { class: 'cf-field' },
				el('label', { class: 'cf-field-label', for: 'cf-sn-sni', text: 'SNI 占位' }),
				sniInput,
				el('div', { class: 'cf-field-hint', text: '仅作示例占位，不是真实域名' })
			)
		);

		var formatsBox = el('div', { class: 'cf-snippet-formats', role: 'group', 'aria-label': '配置片段格式' });
		var formatBtns = {};
		formatDefs.forEach(function(def) {
			var b = el('button', { type: 'button', class: 'cf-chip', 'aria-pressed': def.key === format ? 'true' : 'false', text: def.label });
			b.addEventListener('click', function() {
				format = def.key;
				Object.keys(formatBtns).forEach(function(k) { formatBtns[k].setAttribute('aria-pressed', k === format ? 'true' : 'false'); });
				updateOutput();
			});
			formatBtns[def.key] = b;
			formatsBox.appendChild(b);
		});

		var code = el('pre', { class: 'cf-code', id: 'cf-snippet-output', tabindex: '0', 'aria-label': '生成的配置片段' });
		var outLabel = el('label', { class: 'cf-field-label', for: 'cf-snippet-output', text: '生成结果（可一键复制）', style: { display: 'block', marginBottom: '6px' } });

		function currentVals() {
			return { domain: domainInput.value, port: portInput.value, sni: sniInput.value };
		}

		function updateOutput() {
			var vals = currentVals();
			var portRaw = sanitizeSingleLine(vals.port, 8);
			var pn = parseInt(portRaw, 10);
			var validPort = /^\d{1,5}$/.test(portRaw) && isFinite(pn) && pn >= 1 && pn <= 65535;
			portError.hidden = validPort;
			portError.textContent = validPort ? '' : '端口需为 1–65535 的整数，已按 443 生成示例。';
			saveSnippetPlaceholders({ domain: sanitizeSingleLine(vals.domain, 120), port: validPort ? String(pn) : '443', sni: sanitizeSingleLine(vals.sni, 120) });
			formatDefs.forEach(function(def) {
				outputs[def.key] = buildSnippet(ip, def.key, vals);
			});
			code.textContent = outputs[format] || '';
		}

		[domainInput, portInput, sniInput].forEach(function(inp) {
			inp.addEventListener('input', updateOutput);
			inp.addEventListener('change', updateOutput);
		});

		updateOutput();

		var content = el('div', null,
			warn,
			el('p', { class: 'cf-modal-meta' }, '候选 IP：', el('span', { class: 'cf-mono cf-strong', text: ip })),
			grid,
			formatsBox,
			outLabel,
			code
		);

		openModal({
			title: '配置片段',
			subtitle: '纯前端生成，仅含占位符，不包含任何密码、UUID 或密钥',
			wide: true,
			content: content,
			actions: [
				{ label: '关闭', class: 'cf-btn', onclick: function() { closeModal(); } },
				{ label: '复制当前片段', class: 'cf-btn cf-btn--primary', onclick: function() { copyText(outputs[format] || '', '已复制配置片段'); } }
			],
			initialFocus: function() { return formatBtns.yaml || formatBtns.ip; },
			onClose: function() { if (triggerEl && document.documentElement.contains(triggerEl)) { try { triggerEl.focus(); } catch (e) { /* 忽略 */ } } }
		});
	}

	/* ---------- 参数与定时表单 ---------- */

	function makeFieldNode(opts) {
		var key = opts.key || opts.id;
		var wrap = el('div', { class: 'cf-field' + (opts.full ? ' cf-field--full' : ''), 'data-field': key });
		var label = el('label', { class: 'cf-field-label', for: opts.id });
		label.appendChild(document.createTextNode(opts.label));
		if (opts.required)
			label.appendChild(el('span', { class: 'cf-req', text: '*' }));
		wrap.appendChild(label);
		wrap.appendChild(opts.control);
		if (opts.hint)
			wrap.appendChild(el('div', { class: 'cf-field-hint', id: opts.id + '-hint', text: opts.hint }));
		var err = el('div', { class: 'cf-field-error', id: opts.id + '-error', hidden: true });
		wrap.appendChild(err);
		refs.form.errors[key] = { wrap: wrap, err: err, input: opts.input || null };
		return wrap;
	}

	function makeNumberField(key, hint, full) {
		var b = FORM_BOUNDS[key];
		var input = el('input', {
			type: 'number', id: 'cf-f-' + key, name: key,
			min: String(b.min), max: String(b.max), step: String(b.step),
			inputmode: b.int ? 'numeric' : 'decimal', autocomplete: 'off'
		});
		refs.form.inputs[key] = input;
		/* 单位统一写在标签括号里（如「延迟上限（ms）」），不再在输入框内叠加单位文字遮挡原生数字箭头 */
		return makeFieldNode({ id: 'cf-f-' + key, key: key, label: b.label + '（' + b.unit + '）', control: input, hint: hint, input: input, full: full });
	}

	function makeCheck(key, title, desc) {
		var input = el('input', { type: 'checkbox', id: 'cf-f-' + key, name: key });
		refs.form.inputs[key] = input;
		return el('label', { class: 'cf-check', for: 'cf-f-' + key },
			input,
			el('span', { class: 'cf-check-text' },
				el('span', { text: title }),
				desc ? el('span', { class: 'cf-check-desc', text: desc }) : null
			)
		);
	}

	function makeRadio(value, label) {
		var input = el('input', { type: 'radio', name: 'cf-ip-version', id: 'cf-f-ip-' + value, value: value });
		var wrap = el('label', { class: 'cf-radio', for: 'cf-f-ip-' + value }, input, el('span', { text: label }));
		refs.form.radios['ip' + value] = input;
		refs.form.radioWraps = refs.form.radioWraps || {};
		refs.form.radioWraps['ip' + value] = wrap;
		return wrap;
	}

	function makeSelect(id, key, options) {
		var sel = el('select', { id: id, name: key || id });
		options.forEach(function(o) {
			sel.appendChild(el('option', { value: o.value, text: o.label }));
		});
		var wrap = el('div', { class: 'cf-select-wrap' }, sel, svgIcon('chevron'));
		return { wrap: wrap, select: sel };
	}

	function buildConfigPanel() {
		var I = refs.form.inputs;
		var fieldset = el('fieldset', { class: 'cf-form-fs', disabled: true, 'aria-busy': 'true' });
		refs.form.fieldset = fieldset;

		/* 分组 0：手动测速总开关（与顶栏同一开关、同一状态；data-no-dirty 避免进入表单脏值判定，切换即保存） */
		refs.form.manualInput = el('input', { type: 'checkbox', id: 'cf-f-manual_enabled', name: 'manual_enabled', 'data-no-dirty': '1' });
		refs.form.manualInput.addEventListener('change', handleManualToggle);
		refs.form.manualHint = el('p', { class: 'cf-field-hint cf-manual-hint', hidden: true, text: MANUAL_LOCK_HINT });
		refs.form.manualLabel = el('label', { class: 'cf-check', for: 'cf-f-manual_enabled' },
			refs.form.manualInput,
			el('span', { class: 'cf-check-text' },
				el('span', { text: '允许手动测速' }),
				el('span', { class: 'cf-check-desc', text: '关闭时顶栏的【立即测速】【纯延迟体检】【强制全量】与快捷【立即测速】按钮锁定；定时测速、复测、出口自检、检查更新与复制/导出不受影响。切换后立即保存，不改变下方尚未保存的表单改动。' })
			)
		);
		var manualGroup = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '手动测速' })),
				el('p', { class: 'cf-group-desc', text: '总开关，与顶栏开关同源；任一处切换另一处立即同步。' })
			),
			refs.form.manualLabel,
			refs.form.manualHint
		);
		fieldset.appendChild(manualGroup);

		/* 预设快捷按钮 */
		var presetGrid = el('div', { class: 'cf-preset-grid', role: 'group', 'aria-label': '预设场景' });
		refs.form.presetBtns = {};
		PRESET_ORDER.forEach(function(key) {
			var p = PRESETS[key];
			var btn = el('button', {
				type: 'button', class: 'cf-preset', 'aria-pressed': 'false', 'data-preset': key,
				onclick: function() { applyPreset(key); }
			},
				el('span', { class: 'cf-preset-name', text: p.label }),
				el('span', { class: 'cf-preset-sub', text: p.sub + ' · 点击回填' })
			);
			refs.form.presetBtns[key] = btn;
			presetGrid.appendChild(btn);
		});
		refs.form.presetState = el('div', { class: 'cf-preset-state' });
		var presetCard = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '预设场景' })),
				el('p', { class: 'cf-group-desc', text: '点击后自动回填下方「测速目标」与「阈值与流量控制」，并把 preset 设为对应值；手动改动任意表单项后会自动切回 custom。' })
			),
			presetGrid,
			refs.form.presetState
		);
		fieldset.appendChild(presetCard);

		/* 分组 1：测速目标 */
		var coloLabel = el('div', { class: 'cf-field-label', id: 'cf-colo-label', text: '机房快捷标签（可多选）' });
		var chipsBox = el('div', { class: 'cf-chips', role: 'group', 'aria-labelledby': 'cf-colo-label' });
		refs.form.chips = { map: {}, buttons: [], extra: null };
		function addChip(code, label) {
			var btn = el('button', { type: 'button', class: 'cf-chip', 'aria-pressed': 'false', 'data-colo': code, text: label });
			btn.addEventListener('click', function() { toggleColo(code); });
			refs.form.chips.map[code] = btn;
			refs.form.chips.buttons.push(btn);
			chipsBox.appendChild(btn);
			return btn;
		}
		addChip('', '不限');
		COLO_PRESETS.forEach(function(c) { addChip(c, c); });
		refs.form.chips.extra = el('span', { style: { display: 'contents' } });
		chipsBox.appendChild(refs.form.chips.extra);
		var coloField = el('div', { class: 'cf-field cf-field--full' },
			coloLabel, chipsBox,
			el('div', { class: 'cf-field-hint', text: '选中「不限」会清空其余机房；勾选任意机房时自动取消「不限」。只填机房代码（如 HKG、NRT）可缩小测速范围。' })
		);

		var protoGroup = el('div', { class: 'cf-radio-group', role: 'radiogroup', 'aria-label': '测速协议' }, makeRadio('4', 'IPv4'), makeRadio('6', 'IPv6'));
		var protoField = el('div', { class: 'cf-field cf-field--full' },
			el('div', { class: 'cf-field-label', text: '测速协议' }),
			protoGroup,
			el('div', { class: 'cf-field-hint', text: 'IPv4 使用 ip.txt，IPv6 使用 ipv6.txt；自定义段在「IP 库」Tab 中维护。' })
		);
		var group1 = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '测速目标' })),
				el('p', { class: 'cf-group-desc', text: '选择 Cloudflare 机房范围与测速协议。' })
			),
			el('div', { class: 'cf-grid' }, coloField, protoField)
		);
		fieldset.appendChild(group1);

		/* 分组 2：阈值与流量控制 */
		var grid2 = el('div', { class: 'cf-grid cf-grid--4' },
			makeNumberField('latency_max', '超过该延迟上限的 IP 会被淘汰。'),
			makeNumberField('loss_max_pct', '0–100%；保存时换算为 UCI 小数（如 5% → 0.05，100% → 1）。'),
			makeNumberField('speed_min', '低于该下载速度下限的 IP 会被淘汰。'),
			makeNumberField('download_num', '进入下载测速的候选数量上限（1–100）。'),
			makeNumberField('download_time', '每个候选单次下载测速的最长时间（1–60）。'),
			makeNumberField('threads', '并发测速线程数（1–200）。')
		);
		refs.form.estimate = el('div', { class: 'cf-estimate', role: 'status' });
		var disableWrap = el('div', { class: 'cf-field cf-field--full' },
			makeCheck('disable_download', '仅测延迟，不下载（disable_download）', '开启后只测延迟与丢包，不进行下载测速；流量约 0 MB，也不会有 MB/s 数据。'),
			refs.form.estimate
		);
		var group2 = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '阈值与流量控制' })),
				el('p', { class: 'cf-group-desc', text: '所有数字输入框都有范围校验；保存时丢包上限会从百分数换算回 UCI 小数。' })
			),
			grid2,
			disableWrap
		);
		fieldset.appendChild(group2);

		/* 分组 3：防抖与健康检查 */
		refs.form.debounceHint = el('p', { class: 'cf-debounce-hint' });
		var group3 = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '防抖与健康检查' })),
				el('p', { class: 'cf-group-desc', text: '减少无谓的 IP 切换与重复全量测速；这些开关不影响预设回填。' })
			),
			makeCheck('health_check_first', '先检查旧 IP 是否健康，健康则跳过全量测速', '开启后，测速开始前先探测当前最优 IP；仍然健康时跳过全量测速，结果记为「旧 IP 健康 · 已跳过」。'),
			makeCheck('debounce_enabled', '启用「明显更好才替换」防抖', '只有新 IP 相对当前最优明显更好时才替换；关闭时按阈值直接选出最优 IP。'),
			el('div', { class: 'cf-grid', style: { marginTop: '10px' } },
				makeNumberField('debounce_speed_pct', '新 IP 下载速度需比当前最优高出的百分比。'),
				makeNumberField('debounce_latency_ms', '新 IP 延迟需比当前最优低的毫秒数。')
			),
			el('div', { style: { marginTop: '10px' } }, refs.form.debounceHint)
		);
		fieldset.appendChild(group3);

		/* 分组 4：定时与 Hosts */
		var cronInput = el('input', { type: 'time', id: 'cf-f-cron_time', name: 'cron_time', step: '60', autocomplete: 'off' });
		I.cron_time = cronInput;
		var cronField = makeFieldNode({ id: 'cf-f-cron_time', key: 'cron_time', label: '执行时间（HH:MM）', control: cronInput, hint: '24 小时制，例如 04:00；仅在「启用定时测速」开启时生效。', input: cronInput });
		var enabledWrap = el('div', { class: 'cf-field' },
			makeCheck('enabled', '启用定时测速', '默认关闭；关闭后只在手动点击【立即测速】时运行。')
		);
		var hostsInput = el('input', { type: 'text', id: 'cf-f-hosts_domain', name: 'hosts_domain', maxlength: '253', autocomplete: 'off', spellcheck: 'false', placeholder: 'your-domain.example' });
		I.hosts_domain = hostsInput;
		var hostsField = makeFieldNode({
			id: 'cf-f-hosts_domain', key: 'hosts_domain', label: 'Hosts 域名', control: hostsInput, full: true, input: hostsInput,
			hint: '严禁填入 argotunnel.com（会中断 Cloudflare Tunnel）。开启写入 /etc/hosts 时必填；仅允许字母、数字、连字符和点。'
		});
		var group4 = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '定时与 Hosts' })),
				el('p', { class: 'cf-group-desc', text: '定时默认关闭、写入 /etc/hosts 默认关闭；本插件只写自己的 Hosts 条目，不改 Open-Box 的任何分流规则。' })
			),
			el('div', { class: 'cf-grid' }, enabledWrap, cronField),
			makeCheck('write_hosts', '写入 /etc/hosts（默认关闭）', '开启后，把下方域名指向当前最优 IP；不会改动 Open-Box 分流。'),
			el('div', { class: 'cf-grid', style: { marginTop: '4px' } }, hostsField, makeNumberField('history_limit', '后台保留的历史记录条数（1–200）。'))
		);
		fieldset.appendChild(group4);

		/* 分组 5：测速核心版本 */
		refs.form.cfstCurrent = el('div', { class: 'cf-cfst-v', text: '—' });
		refs.form.cfstArch = el('div', { class: 'cf-cfst-v', text: '—' });
		refs.form.cfstLatest = el('div', { class: 'cf-cfst-v', text: '—' });
		refs.form.cfstStatus = el('div', { style: { marginTop: '12px' } });
		refs.form.cfstCheckBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: handleCheckCfstUpdate });
		var chSel = makeSelect('cf-f-cfst-channel', 'cfst_channel', [
			{ value: 'direct', label: '直连通道（direct）' },
			{ value: 'ghfast', label: '加速镜像（ghfast）' }
		]);
		chSel.select.setAttribute('data-no-dirty', '1');
		chSel.select.addEventListener('change', function() { state.cfstChannel = chSel.select.value === 'ghfast' ? 'ghfast' : 'direct'; });
		refs.form.cfstChannel = chSel.select;
		refs.form.cfstUpgradeBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm cf-btn--danger', onclick: handleUpgradeCfst });
		refs.form.cfstUpdateBox = el('div', { class: 'cf-channel-row', hidden: true },
			makeFieldNode({ id: 'cf-f-cfst-channel', key: 'cfst_channel', label: '更新通道', control: chSel.wrap, hint: '直连失败时可改用加速镜像通道。', input: chSel.select }),
			el('div', { class: 'cf-field', style: { flex: '0 0 auto' } }, refs.form.cfstUpgradeBtn)
		);
		refs.form.cfstMeta = el('div', { class: 'cf-field-hint', style: { marginTop: '8px' } });
		var group5 = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: '测速核心版本' })),
				el('p', { class: 'cf-group-desc', text: 'CloudflareST 测速核心；升级属于有风险操作，需要二次确认，更新过程中请勿断电或重启。' })
			),
			el('div', { class: 'cf-cfst-grid' },
				el('div', { class: 'cf-cfst-item' }, el('div', { class: 'cf-cfst-k', text: '当前版本' }), refs.form.cfstCurrent),
				el('div', { class: 'cf-cfst-item' }, el('div', { class: 'cf-cfst-k', text: '系统架构' }), refs.form.cfstArch),
				el('div', { class: 'cf-cfst-item' }, el('div', { class: 'cf-cfst-k', text: '最新版本' }), refs.form.cfstLatest)
			),
			el('div', { class: 'cf-inline-row', style: { marginTop: '12px', alignItems: 'center' } }, refs.form.cfstCheckBtn),
			refs.form.cfstStatus,
			refs.form.cfstUpdateBox,
			refs.form.cfstMeta
		);
		fieldset.appendChild(group5);

		/* 分组 6：Telegram 测速通知 */
		var tgModeSel = makeSelect('cf-f-tg_notify_mode', 'tg_notify_mode', [
			{ value: 'always', label: '总是通知（always）' },
			{ value: 'change_or_fail', label: '仅变更或失败（change_or_fail）' },
			{ value: 'fail_only', label: '仅失败（fail_only）' }
		]);
		I.tg_notify_mode = tgModeSel.select;
		var tgModeField = makeFieldNode({ id: 'cf-f-tg_notify_mode', key: 'tg_notify_mode', label: '推送时机', control: tgModeSel.wrap, hint: '选择哪些测速结果会推送到 Telegram。', input: tgModeSel.select });
		var tgChatInput = el('input', { type: 'text', id: 'cf-f-tg_chat_id', name: 'tg_chat_id', maxlength: '80', autocomplete: 'off', spellcheck: 'false', placeholder: '-1001234567890 或 @channel' });
		I.tg_chat_id = tgChatInput;
		var tgChatField = makeFieldNode({ id: 'cf-f-tg_chat_id', key: 'tg_chat_id', label: 'Chat ID', control: tgChatInput, hint: '接收通知的 Chat ID 或 @频道用户名；开启通知时必填。', input: tgChatInput });

		var tokenInput = el('input', {
			type: 'password', id: 'cf-f-tg_token', name: 'tg_token', maxlength: '256',
			autocomplete: 'new-password', spellcheck: 'false', placeholder: '留空表示保留原值'
		});
		I.tg_token = tokenInput;
		refs.form.tokenBadge = el('span', { class: 'cf-badge cf-badge--muted', text: '未配置' });
		refs.form.clearTokenBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm cf-btn--danger', onclick: handleClearTokenClick });
		refs.form.testTgBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: handleSendTestTelegram });
		refs.form.tokenHint = el('div', { class: 'cf-field-hint', id: 'cf-f-tg_token-hint' });
		refs.form.tgNotice = el('div', { class: 'cf-alert', hidden: true, role: 'status', style: { marginTop: '10px' } });
		var tokenField = el('div', { class: 'cf-field cf-field--full' },
			el('label', { class: 'cf-field-label', for: 'cf-f-tg_token', text: 'Bot Token（只写，不回显）' }),
			el('div', { class: 'cf-token-row' }, tokenInput, refs.form.tokenBadge, refs.form.clearTokenBtn, refs.form.testTgBtn),
			refs.form.tokenHint,
			refs.form.tgNotice
		);
		var group6 = el('div', { class: 'cf-form-group' },
			el('div', { class: 'cf-group-head' },
				el('h3', { class: 'cf-group-title' }, el('span', { text: 'Telegram 测速通知' })),
				el('p', { class: 'cf-group-desc', text: '通过 Telegram Bot 推送测速结果。Token 输入框为 password 类型，提交后立即清空；页面只显示「已配置 / 未配置」徽章，永不回显明文。' })
			),
			makeCheck('tg_enabled', '启用 Telegram 通知', '关闭时不会发送任何通知；开启后按「推送时机」发送。'),
			el('div', { class: 'cf-grid', style: { marginTop: '8px' } }, tgModeField, tgChatField),
			el('div', { style: { marginTop: '8px' } }, tokenField)
		);
		fieldset.appendChild(group6);

		fieldset.addEventListener('input', handleFormEdit);
		fieldset.addEventListener('change', handleFormEdit);

		/* 保存结果提示 + 底部保存栏 */
		refs.form.noticeBox = el('div', { class: 'cf-alert', hidden: true, role: 'status' });
		refs.form.saveState = el('div', { class: 'cf-save-state' });
		refs.form.resetBtn = el('button', { type: 'button', class: 'cf-btn', onclick: handleResetForm }, svgIcon('refresh'), el('span', { text: '放弃修改' }));
		refs.form.saveBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--primary', onclick: handleSaveConfig });
		var saveBar = el('div', { class: 'cf-save-bar' },
			refs.form.saveState,
			el('div', { class: 'cf-save-buttons' }, refs.form.resetBtn, refs.form.saveBtn)
		);

		return el('div', null, fieldset, refs.form.noticeBox, saveBar);
	}

	function ensureColoChip(code) {
		if (!code || refs.form.chips.map[code])
			return;
		var btn = el('button', { type: 'button', class: 'cf-chip', 'aria-pressed': 'false', 'data-colo': code, text: code });
		btn.addEventListener('click', function() { toggleColo(code); });
		refs.form.chips.map[code] = btn;
		refs.form.chips.buttons.push(btn);
		refs.form.chips.extra.appendChild(btn);
	}

	function syncColoChips() {
		var colos = state.form.colos || [];
		Object.keys(refs.form.chips.map).forEach(function(code) {
			var pressed = code === '' ? colos.length === 0 : colos.indexOf(code) !== -1;
			refs.form.chips.map[code].setAttribute('aria-pressed', pressed ? 'true' : 'false');
		});
	}

	function toggleColo(code) {
		if (!state.form.loaded)
			return;
		if (code === '') {
			state.form.colos = [];
		} else {
			var i = state.form.colos.indexOf(code);
			if (i === -1)
				state.form.colos.push(code);
			else
				state.form.colos.splice(i, 1);
		}
		syncColoChips();
		markFormDirty();
		setPresetCustom();
	}

	function syncRadioVisuals() {
		if (!refs.form.radioWraps)
			return;
		['ip4', 'ip6'].forEach(function(k) {
			var input = refs.form.radios[k];
			var wrap = refs.form.radioWraps[k];
			if (input && wrap)
				wrap.classList.toggle('is-checked', !!input.checked);
		});
	}

	function markFormDirty() {
		if (!state.form.dirty) {
			state.form.dirty = true;
			updateDirtyUi();
		}
		if (state.form.notice) {
			state.form.notice = null;
			updateFormNotice();
		}
	}

	function setPresetCustom() {
		if (state.form.preset !== 'custom') {
			state.form.preset = 'custom';
			updatePresetUi();
		}
	}

	function updatePresetUi() {
		if (!refs.form.presetBtns)
			return;
		Object.keys(refs.form.presetBtns).forEach(function(key) {
			refs.form.presetBtns[key].setAttribute('aria-pressed', state.form.preset === key ? 'true' : 'false');
		});
		clearNode(refs.form.presetState);
		if (state.form.preset === 'custom') {
			refs.form.presetState.appendChild(el('span', { class: 'cf-badge cf-badge--muted', text: '当前：自定义（custom）' }));
			refs.form.presetState.appendChild(el('span', { text: '已手动修改参数，保存时 preset 将写为 custom。' }));
		} else if (PRESETS[state.form.preset]) {
			refs.form.presetState.appendChild(el('span', { class: 'cf-badge cf-badge--info', text: '当前预设：' + PRESETS[state.form.preset].label + '（' + state.form.preset + '）' }));
			refs.form.presetState.appendChild(el('span', { text: '保存后生效；改动任意表单项会切回 custom。' }));
		} else {
			refs.form.presetState.appendChild(el('span', { class: 'cf-badge cf-badge--muted', text: '当前：自定义（custom）' }));
		}
	}

	function applyPreset(key) {
		var p = PRESETS[key];
		if (!state.form.loaded || !p)
			return;
		var f = p.fields;
		refs.form.radios.ip4.checked = f.ip_version !== '6';
		refs.form.radios.ip6.checked = f.ip_version === '6';
		state.form.colos = f.cfcolo.slice();
		['latency_max', 'loss_max_pct', 'speed_min', 'download_num', 'download_time', 'threads'].forEach(function(k) {
			refs.form.inputs[k].value = fmtNum(f[k], 2);
		});
		refs.form.inputs.disable_download.checked = !!f.disable_download;
		clearAllFieldErrors();
		syncColoChips();
		syncRadioVisuals();
		markFormDirty();
		state.form.preset = key;
		updatePresetUi();
		updateFormDynamic();
		updateTokenUi();
		updateSaveButton();
	}

	function clearFieldError(key) {
		var e = refs.form.errors[key];
		if (!e)
			return;
		e.err.hidden = true;
		e.err.textContent = '';
		e.wrap.classList.remove('cf-field--invalid');
		if (e.input) {
			e.input.removeAttribute('aria-invalid');
			e.input.removeAttribute('aria-describedby');
		}
	}

	function clearAllFieldErrors() {
		Object.keys(refs.form.errors).forEach(clearFieldError);
	}

	function showFieldErrors(errors) {
		clearAllFieldErrors();
		errors.forEach(function(item) {
			var e = refs.form.errors[item.key];
			if (!e)
				return;
			e.err.textContent = item.message;
			e.err.hidden = false;
			e.wrap.classList.add('cf-field--invalid');
			if (e.input) {
				e.input.setAttribute('aria-invalid', 'true');
				e.input.setAttribute('aria-describedby', e.err.id);
			}
		});
		if (errors.length) {
			var first = refs.form.errors[errors[0].key];
			var focusTarget = first && first.input;
			if (focusTarget && focusTarget.focus) {
				try { focusTarget.focus(); } catch (e) { /* 忽略 */ }
			}
		}
	}

	function readInputNum(key) {
		var raw = String(refs.form.inputs[key].value === null || refs.form.inputs[key].value === undefined ? '' : refs.form.inputs[key].value).trim();
		if (raw === '')
			return NaN;
		return Number(raw);
	}

	function readFormValues() {
		var I = refs.form.inputs;
		return {
			enabled: !!I.enabled.checked,
			cron_time: String(I.cron_time.value || '').trim(),
			ip_version: refs.form.radios.ip6.checked ? '6' : '4',
			cfcolo: state.form.colos.slice(),
			latency_max: readInputNum('latency_max'),
			loss_max_pct: readInputNum('loss_max_pct'),
			speed_min: readInputNum('speed_min'),
			download_num: readInputNum('download_num'),
			download_time: readInputNum('download_time'),
			threads: readInputNum('threads'),
			write_hosts: !!I.write_hosts.checked,
			hosts_domain: String(I.hosts_domain.value || '').trim(),
			history_limit: readInputNum('history_limit'),
			preset: state.form.preset,
			disable_download: !!I.disable_download.checked,
			debounce_enabled: !!I.debounce_enabled.checked,
			debounce_speed_pct: readInputNum('debounce_speed_pct'),
			debounce_latency_ms: readInputNum('debounce_latency_ms'),
			health_check_first: !!I.health_check_first.checked,
			tg_enabled: !!I.tg_enabled.checked,
			tg_notify_mode: String(I.tg_notify_mode.value || ''),
			tg_chat_id: String(I.tg_chat_id.value || '').trim()
		};
	}

	function updateFormDynamic() {
		var I = refs.form.inputs;
		if (!I.disable_download)
			return;

		/* 流量参考条 */
		var disableDl = !!I.disable_download.checked;
		clearNode(refs.form.estimate);
		refs.form.estimate.appendChild(svgIcon('info'));
		var estText = el('div', { style: { minWidth: '0' } });
		if (disableDl) {
			estText.appendChild(el('div', null, el('strong', { text: '预计流量参考：约 0 MB（纯延迟体检）' })));
			estText.appendChild(el('span', { class: 'cf-estimate-sub', text: '纯延迟体检不下载，不产生测速下载流量；速度卡也不会显示 MB/s 数据。' }));
		} else {
			var numRaw = readInputNum('download_num');
			var timeRaw = readInputNum('download_time');
			var mb = estimateTrafficMb({ disable_download: false, download_num: numRaw, download_time: timeRaw });
			if (mb === null) {
				estText.appendChild(el('div', null, el('strong', { text: '预计流量参考：—' })));
				estText.appendChild(el('span', { class: 'cf-estimate-sub', text: '请填写有效的测速数量与单次下载时长。' }));
			} else {
				estText.appendChild(el('div', null,
					el('span', { text: '预计流量参考：' }),
					el('strong', { text: '约 ' + fmtNum(mb, 1) + ' MB 上限' })
				));
				estText.appendChild(el('span', { class: 'cf-estimate-sub', text: '估算：测速数量 ' + fmtNum(numRaw, 1) + ' × 单次下载时长 ' + fmtNum(timeRaw, 1) + ' s × 1 MB/s 基准；参考估值，实际受带宽与达标率影响。' }));
			}
		}
		refs.form.estimate.appendChild(estText);

		/* 防抖说明 */
		var hint = refs.form.debounceHint;
		if (I.debounce_enabled.checked) {
			var sp = String(I.debounce_speed_pct.value || '').trim();
			var lm = String(I.debounce_latency_ms.value || '').trim();
			hint.className = 'cf-debounce-hint';
			hint.textContent = '新 IP 下载速度需高出 ' + (sp !== '' ? sp : '—') + '% 且延迟低 ' + (lm !== '' ? lm : '—') + ' ms 以上才替换当前最优（文案为前端的直观解释，以后端实际判定逻辑为准）。';
		} else {
			hint.className = 'cf-debounce-hint is-off';
			hint.textContent = '防抖未启用：测速后按阈值直接选出最优 IP（开启后可设置「明显更好才替换」，文案为前端的直观解释，以后端实际判定逻辑为准）。';
		}
	}

	function handleFormEdit(ev) {
		var t = ev.target;
		if (!t || !state.form.loaded)
			return;
		if (t.getAttribute && t.getAttribute('data-no-dirty') === '1')
			return;
		var isToken = t === refs.form.inputs.tg_token;
		if (isToken && String(t.value || '').trim() !== '' && state.form.clearToken) {
			state.form.clearToken = false;
		}
		if (t.name === 'cf-ip-version')
			syncRadioVisuals();
		/* 清除该输入框当前的错误提示 */
		Object.keys(refs.form.inputs).forEach(function(k) {
			if (refs.form.inputs[k] === t)
				clearFieldError(k);
		});
		markFormDirty();
		setPresetCustom();
		updateFormDynamic();
		updateTokenUi();
		updateSaveButton();
	}

	function validateForm(f) {
		var errors = [];
		function add(key, message) { errors.push({ key: key, message: message }); }
		Object.keys(FORM_BOUNDS).forEach(function(key) {
			var b = FORM_BOUNDS[key];
			var v = f[key];
			if (!isFinite(v)) {
				add(key, b.label + '不能为空，请输入 ' + b.min + '–' + b.max + ' ' + b.unit + ' 之间的数值。');
				return;
			}
			if (b.int && Math.floor(v) !== v) {
				add(key, b.label + '需为整数（' + b.min + '–' + b.max + ' ' + b.unit + '）。');
				return;
			}
			if (v < b.min || v > b.max)
				add(key, b.label + '需在 ' + b.min + '–' + b.max + ' ' + b.unit + ' 之间。');
		});
		if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(f.cron_time))
			add('cron_time', '执行时间格式应为 HH:MM（例如 04:00）。');
		if (isForbiddenHostsDomain(f.hosts_domain)) {
			add('hosts_domain', '严禁填写 argotunnel.com（会中断 Cloudflare Tunnel），请更换域名。');
		} else if (f.write_hosts && !f.hosts_domain) {
			add('hosts_domain', '开启写入 /etc/hosts 时必须填写域名。');
		} else if (f.hosts_domain && !isValidHostsDomain(f.hosts_domain)) {
			add('hosts_domain', '域名格式不正确：仅允许字母、数字、连字符和点（例如 cf.example.com）。');
		}
		if (f.tg_enabled && !f.tg_chat_id) {
			add('tg_chat_id', '开启 Telegram 通知时必须填写 Chat ID。');
		} else if (f.tg_chat_id && !/^(-?\d+|@[A-Za-z0-9_]{3,})$/.test(f.tg_chat_id)) {
			add('tg_chat_id', 'Chat ID 格式不正确：请填写数字 ID（群组通常以 - 开头）或 @频道用户名。');
		}
		if (!TG_MODE_LABELS[f.tg_notify_mode])
			add('tg_notify_mode', '请选择有效的推送时机。');
		return errors;
	}

	function collectConfigPayload(f) {
		var raw = state.status && isObj(state.status.configRaw) ? state.status.configRaw : {};
		var payload = {};
		Object.keys(raw).forEach(function(k) { payload[k] = raw[k]; });
		delete payload.tg_bot_token;
		payload.enabled = !!f.enabled;
		payload.cron_time = f.cron_time;
		payload.ip_version = f.ip_version;
		payload.cfcolo = state.form.cfcoloMode === 'array' ? f.cfcolo.slice() : f.cfcolo.join(',');
		payload.latency_max = f.latency_max;
		payload.loss_max = lossPctToUci(f.loss_max_pct);
		payload.speed_min = f.speed_min;
		payload.download_num = f.download_num;
		payload.download_time = f.download_time;
		payload.threads = f.threads;
		payload.write_hosts = !!f.write_hosts;
		payload.hosts_domain = f.hosts_domain;
		payload.history_limit = f.history_limit;
		payload.preset = f.preset;
		payload.disable_download = !!f.disable_download;
		payload.debounce_enabled = !!f.debounce_enabled;
		payload.debounce_speed_pct = f.debounce_speed_pct;
		payload.debounce_latency_ms = f.debounce_latency_ms;
		payload.health_check_first = !!f.health_check_first;
		payload.tg_enabled = !!f.tg_enabled;
		payload.tg_notify_mode = f.tg_notify_mode;
		payload.tg_chat_id = f.tg_chat_id;
		return payload;
	}

	function updateDirtyUi() {
		var box = refs.form.saveState;
		if (!box)
			return;
		clearNode(box);
		if (!state.form.loaded) {
			box.appendChild(el('span', { text: '正在读取当前配置…' }));
		} else if (state.form.dirty) {
			box.appendChild(el('span', { class: 'cf-badge cf-badge--warn', text: '有未保存的改动' }));
			box.appendChild(el('span', { text: '离开页面前请先保存。' }));
		} else {
			box.appendChild(el('span', { class: 'cf-badge cf-badge--ok', text: '已同步' }));
			box.appendChild(el('span', { text: '表单内容与后端配置一致。' }));
		}
		if (refs.form.resetBtn)
			refs.form.resetBtn.disabled = !state.form.loaded || !state.form.dirty || state.busy.save;
	}

	function updateFormNotice() {
		var box = refs.form.noticeBox;
		if (!box)
			return;
		if (!state.form.notice) {
			box.hidden = true;
			box.textContent = '';
			box.className = 'cf-alert';
			return;
		}
		box.hidden = false;
		box.className = 'cf-alert cf-alert--' + (state.form.notice.kind || 'info');
		box.textContent = state.form.notice.text || '';
	}

	function updateSaveButton() {
		var btn = refs.form.saveBtn;
		if (!btn)
			return;
		var saving = state.busy.save;
		btn.disabled = saving || !state.form.loaded;
		btn.classList.toggle('is-loading', saving);
		btn.setAttribute('aria-busy', saving ? 'true' : 'false');
		if (saving) {
			clearNode(btn);
			btn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			btn.appendChild(el('span', { text: '保存中…' }));
		} else {
			clearNode(btn);
			btn.appendChild(svgIcon('save'));
			btn.appendChild(el('span', { text: '保存配置' }));
		}
		if (refs.form.resetBtn)
			refs.form.resetBtn.disabled = !state.form.loaded || !state.form.dirty || saving;
	}

	function updateTokenUi() {
		if (!refs.form.tokenBadge)
			return;
		var configured = !!(state.status && state.status.tg_token_configured);
		var pending = !!state.form.clearToken;
		var hasNew = String(refs.form.inputs.tg_token.value || '').trim() !== '';
		var badge = refs.form.tokenBadge;
		if (pending) {
			badge.className = 'cf-badge cf-badge--warn';
			badge.textContent = configured ? '已配置 · 待清除（保存后生效）' : '未配置 · 待清除（保存后生效）';
		} else if (configured) {
			badge.className = 'cf-badge cf-badge--ok';
			badge.textContent = '已配置';
		} else {
			badge.className = 'cf-badge cf-badge--muted';
			badge.textContent = '未配置';
		}
		if (pending) {
			refs.form.tokenHint.textContent = '保存配置后将清除已保存的 Token（保存前不影响后端）；点击【撤销清除】可取消。';
		} else if (hasNew) {
			refs.form.tokenHint.textContent = '已输入新 Token，保存后替换原值；提交后输入框会立即清空，不会回显或写入浏览器存储。';
		} else if (configured) {
			refs.form.tokenHint.textContent = '已配置（出于安全不会回显明文）；留空表示保留原值。';
		} else {
			refs.form.tokenHint.textContent = '未配置。填写后保存即可启用通知；留空表示不设置。';
		}
		var clearBtn = refs.form.clearTokenBtn;
		if (clearBtn) {
			clearBtn.disabled = !state.form.loaded || state.busy.save || state.busy.tgTest || (!configured && !pending);
			clearNode(clearBtn);
			clearBtn.appendChild(svgIcon('trash'));
			clearBtn.appendChild(el('span', { text: pending ? '撤销清除' : '清除 Token' }));
		}
		var testBtn = refs.form.testTgBtn;
		if (testBtn) {
			testBtn.disabled = !state.form.loaded || state.busy.save || state.busy.tgTest;
			clearNode(testBtn);
			if (state.busy.tgTest) {
				testBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
				testBtn.appendChild(el('span', { text: '发送中…' }));
			} else {
				testBtn.appendChild(svgIcon('external'));
				testBtn.appendChild(el('span', { text: '发送测试' }));
			}
		}
	}

	function setTgNotice(kind, text) {
		var n = refs.form.tgNotice;
		if (!n)
			return;
		if (!text) {
			n.hidden = true;
			n.textContent = '';
			return;
		}
		n.hidden = false;
		n.className = 'cf-alert cf-alert--' + kind;
		n.textContent = text;
	}

	function handleClearTokenClick() {
		if (!state.form.loaded || state.busy.save || state.busy.tgTest)
			return;
		if (state.form.clearToken) {
			state.form.clearToken = false;
			updateTokenUi();
			return;
		}
		confirmDialog({
			title: '清除 Telegram Bot Token？',
			message: '将清除已保存的 Telegram Bot Token。\n\n该操作会随【保存配置】一起提交并生效；保存前不会影响后端。',
			confirmLabel: '确认清除',
			cancelLabel: '取消',
			danger: true
		}).then(function(ok) {
			if (!ok || state.destroyed)
				return;
			state.form.clearToken = true;
			refs.form.inputs.tg_token.value = '';
			markFormDirty();
			updateTokenUi();
			updateSaveButton();
		});
	}

	function handleSendTestTelegram() {
		if (!state.form.loaded || state.busy.tgTest || state.busy.save)
			return;
		var token = String(refs.form.inputs.tg_token.value || '').trim();
		var chatId = String(refs.form.inputs.tg_chat_id.value || '').trim();
		state.busy.tgTest = true;
		setTgNotice('', '');
		updateTokenUi();
		var p = rpcCall(callSendTestTelegram, [chatId || null, token || null]);
		if (token)
			refs.form.inputs.tg_token.value = '';
		updateTokenUi();
		p.then(function(res) {
			if (state.destroyed)
				return;
			state.busy.tgTest = false;
			updateTokenUi();
			if (res.ok) {
				setTgNotice('ok', token ? '测试消息已发送（本次使用了新输入的 Token；测试不会保存 Token，请记得点击【保存配置】）' : '测试消息已发送（使用后端已保存的 Token）。');
				toast('测试消息已发送', 'ok');
			} else {
				setTgNotice('danger', '发送测试失败：' + res.error);
				toast('发送测试失败：' + res.error, 'danger');
			}
		});
	}

	function fillForm(rawConfig) {
		var raw = isObj(rawConfig) ? rawConfig : {};
		var f = formFromConfig(raw);
		var I = refs.form.inputs;
		state.form.cfcoloMode = Array.isArray(raw.cfcolo) ? 'array' : 'string';
		state.form.colos = f.cfcolo.slice();
		f.cfcolo.forEach(ensureColoChip);

		I.enabled.checked = f.enabled;
		I.cron_time.value = f.cron_time;
		refs.form.radios.ip4.checked = f.ip_version !== '6';
		refs.form.radios.ip6.checked = f.ip_version === '6';
		['latency_max', 'loss_max_pct', 'speed_min', 'download_num', 'download_time', 'threads', 'history_limit', 'debounce_speed_pct', 'debounce_latency_ms'].forEach(function(k) {
			I[k].value = fmtNum(f[k], 2);
		});
		I.write_hosts.checked = f.write_hosts;
		I.hosts_domain.value = f.hosts_domain;
		I.disable_download.checked = f.disable_download;
		I.debounce_enabled.checked = f.debounce_enabled;
		I.health_check_first.checked = f.health_check_first;
		I.tg_enabled.checked = f.tg_enabled;
		I.tg_notify_mode.value = f.tg_notify_mode;
		I.tg_chat_id.value = f.tg_chat_id;
		I.tg_token.value = '';
		state.form.clearToken = false;
		state.form.preset = f.preset;
		state.form.baselineSig = configSig(raw);
		state.form.dirty = false;
		state.form.loaded = true;
		state.form.notice = null;

		refs.form.fieldset.disabled = false;
		refs.form.fieldset.setAttribute('aria-busy', 'false');
		clearAllFieldErrors();
		syncColoChips();
		syncRadioVisuals();
		updatePresetUi();
		updateFormDynamic();
		setTgNotice('', '');
		updateTokenUi();
		updateDirtyUi();
		updateFormNotice();
		updateSaveButton();
		renderManualControls();
	}

	function handleResetForm() {
		if (!state.form.loaded || state.busy.save)
			return;
		fillForm(state.status ? state.status.configRaw : {});
		toast('已放弃未保存的改动', 'ok');
	}

	function handleSaveConfig() {
		if (state.busy.save)
			return;
		if (!state.form.loaded) {
			toast('配置尚未读取完成，请稍后重试', 'danger');
			return;
		}
		var f = readFormValues();
		var errors = validateForm(f);
		if (errors.length) {
			showFieldErrors(errors);
			toast('保存失败：' + errors[0].message, 'danger');
			return;
		}
		clearAllFieldErrors();
		var payload = collectConfigPayload(f);
		var tokenRaw = String(refs.form.inputs.tg_token.value || '').trim();
		var clearArg = (!tokenRaw && state.form.clearToken) ? true : false;
		state.busy.save = true;
		state.form.saving = true;
		updateSaveButton();
		updateTokenUi();
		updateDirtyUi();

		var p = rpcCall(callSaveConfig, [payload, tokenRaw || null, clearArg]);
		/* 只写字段：请求一发出就清空输入框，无论成功失败都不保留明文 */
		if (tokenRaw)
			refs.form.inputs.tg_token.value = '';
		updateTokenUi();

		p.then(function(res) {
			if (state.destroyed)
				return;
			state.busy.save = false;
			state.form.saving = false;
			if (!res.ok) {
				updateSaveButton();
				updateTokenUi();
				updateDirtyUi();
				var msg = '保存失败：' + res.error + (tokenRaw ? '\n为安全已清空 Token 输入框，请重新输入后再保存。' : '');
				state.form.notice = { kind: 'danger', text: msg };
				updateFormNotice();
				toast('保存失败：' + res.error, 'danger');
				return;
			}
			var savedConfig = isObj(res.data.config) ? res.data.config : payload;
			var nextCron = strVal(res.data.next_cron);
			if (state.status) {
				state.status.configRaw = savedConfig;
				if (nextCron)
					state.status.next_cron = nextCron;
				state.status.cron_enabled = asBool(savedConfig.enabled);
				state.status.write_hosts = asBool(savedConfig.write_hosts);
				state.status.hosts_domain = strVal(savedConfig.hosts_domain);
				if (tokenRaw)
					state.status.tg_token_configured = true;
				else if (clearArg)
					state.status.tg_token_configured = false;
			}
			fillForm(savedConfig);
			state.form.notice = {
				kind: 'ok',
				text: '配置已保存' + (nextCron ? ' · 下次定时：' + nextCron : ' · 定时未开启或暂无下次执行时间')
			};
			updateFormNotice();
			toast('配置已保存' + (nextCron ? '，下次定时：' + nextCron : ''), 'ok');
			renderHeader();
			renderKpis();
			refreshStatus();
		});
	}

	/* ---------- 测速核心版本 ---------- */

	function renderCfstSection() {
		if (!refs.form.cfstCurrent)
			return;
		var s = state.status;
		var chk = state.cfstUpdate;
		var current = s ? s.cfst_version : '';
		var latestTop = s ? s.latest_cfst_version : '';
		refs.form.cfstCurrent.textContent = current || '—';
		refs.form.cfstArch.textContent = (chk && chk.arch) ? chk.arch : '—';
		refs.form.cfstLatest.textContent = (chk && chk.latest_version) ? chk.latest_version : (latestTop || '—');

		var busy = state.busy.cfstCheck || state.busy.cfstUpgrade;
		var checkBtn = refs.form.cfstCheckBtn;
		checkBtn.disabled = !state.form.loaded || busy;
		clearNode(checkBtn);
		if (state.busy.cfstCheck) {
			checkBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			checkBtn.appendChild(el('span', { text: '检查中…' }));
		} else {
			checkBtn.appendChild(svgIcon('refresh'));
			checkBtn.appendChild(el('span', { text: '检查更新' }));
		}

		clearNode(refs.form.cfstStatus);
		refs.form.cfstMeta.textContent = '';
		if (chk) {
			if (chk.error) {
				refs.form.cfstStatus.appendChild(el('div', { class: 'cf-alert cf-alert--danger', role: 'alert' }, svgIcon('alert'), el('span', { text: '检查更新失败：' + chk.error })));
			} else if (chk.has_update) {
				refs.form.cfstStatus.appendChild(el('div', { class: 'cf-alert cf-alert--warn', role: 'status' }, svgIcon('alert'),
					el('span', { text: '发现新版本：' + (chk.latest_version || '新版本') + '（当前 ' + (current || '—') + '），可选择通道后一键更新。' })));
			} else {
				refs.form.cfstStatus.appendChild(el('div', { class: 'cf-alert cf-alert--ok', role: 'status' }, svgIcon('check'),
					el('span', { text: '已是最新版本' + (chk.latest_version ? '（' + chk.latest_version + '）' : '') + '。' })));
			}
			if (chk.upgradeError)
				refs.form.cfstStatus.appendChild(el('div', { class: 'cf-alert cf-alert--danger', role: 'alert' }, svgIcon('alert'), el('span', { text: '更新失败：' + chk.upgradeError })));
			var meta = [];
			if (chk.asset_name) meta.push('资源：' + chk.asset_name);
			if (chk.published_at) meta.push('发布时间：' + chk.published_at);
			if (chk.current_version && chk.current_version !== current) meta.push('检查时当前版本：' + chk.current_version);
			refs.form.cfstMeta.textContent = meta.join(' · ');
		}

		var showUpdate = !!(chk && chk.has_update && !chk.error);
		refs.form.cfstUpdateBox.hidden = !showUpdate;
		refs.form.cfstChannel.value = state.cfstChannel === 'ghfast' ? 'ghfast' : 'direct';
		refs.form.cfstChannel.disabled = !showUpdate || busy || !state.form.loaded;
		var upBtn = refs.form.cfstUpgradeBtn;
		upBtn.disabled = !showUpdate || busy || !state.form.loaded;
		clearNode(upBtn);
		if (state.busy.cfstUpgrade) {
			upBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			upBtn.appendChild(el('span', { text: '更新中…' }));
		} else {
			upBtn.appendChild(svgIcon('download'));
			upBtn.appendChild(el('span', { text: '一键更新' }));
		}
	}

	function handleCheckCfstUpdate() {
		if (!state.form.loaded || state.busy.cfstCheck || state.busy.cfstUpgrade)
			return;
		state.busy.cfstCheck = true;
		renderCfstSection();
		rpcCall(callCheckCfstUpdate, []).then(function(res) {
			if (state.destroyed)
				return;
			state.busy.cfstCheck = false;
			if (!res.ok) {
				state.cfstUpdate = { error: res.error, has_update: false, current_version: state.status ? state.status.cfst_version : '' };
				renderCfstSection();
				toast('检查更新失败：' + res.error, 'danger');
				return;
			}
			state.cfstUpdate = {
				error: '',
				upgradeError: '',
				current_version: strVal(res.data.current_version),
				latest_version: strVal(res.data.latest_version),
				has_update: res.data.has_update === true,
				asset_name: strVal(res.data.asset_name),
				arch: strVal(res.data.arch),
				published_at: strVal(res.data.published_at)
			};
			renderCfstSection();
			if (state.cfstUpdate.has_update)
				toast('发现测速核心新版本：' + (state.cfstUpdate.latest_version || '新版本'), 'ok');
			else
				toast('测速核心已是最新版本', 'ok');
		});
	}

	function handleUpgradeCfst() {
		if (!state.form.loaded || state.busy.cfstUpgrade || state.busy.cfstCheck)
			return;
		var chk = state.cfstUpdate;
		if (!chk || !chk.has_update)
			return;
		var channel = state.cfstChannel === 'ghfast' ? 'ghfast' : 'direct';
		var cur = state.status ? state.status.cfst_version : '';
		confirmDialog({
			title: '更新 CloudflareST 测速核心？',
			message: '将从通道「' + CFST_CHANNEL_LABELS[channel] + '」下载并替换当前测速核心（' + (cur || '当前版本未知') + ' → ' + (chk.latest_version || '新版本') + '）。\n\n更新过程中请勿断电或重启。',
			confirmLabel: '确认更新',
			cancelLabel: '取消',
			danger: true
		}).then(function(ok) {
			if (!ok || state.destroyed)
				return;
			state.busy.cfstUpgrade = true;
			if (state.cfstUpdate)
				state.cfstUpdate.upgradeError = '';
			renderCfstSection();
			rpcCall(callUpgradeCfst, [channel]).then(function(res) {
				if (state.destroyed)
					return;
				state.busy.cfstUpgrade = false;
				if (!res.ok) {
					if (state.cfstUpdate)
						state.cfstUpdate.upgradeError = res.error;
					renderCfstSection();
					toast('更新测速核心失败：' + res.error, 'danger');
					return;
				}
				var ver = strVal(res.data.version);
				toast('测速核心已更新' + (ver ? '到 ' + ver : ''), 'ok');
				if (state.status && ver)
					state.status.cfst_version = ver;
				state.cfstUpdate = {
					error: '',
					upgradeError: '',
					current_version: ver || chk.current_version,
					latest_version: ver || chk.latest_version,
					has_update: false,
					asset_name: chk.asset_name,
					arch: chk.arch,
					published_at: chk.published_at
				};
				renderCfstSection();
				refreshStatus();
			});
		});
	}

	/* ---------- IP 库 ---------- */

	function ipCountFromStatus(version) {
		var s = state.status;
		if (!s)
			return null;
		if (version === '4')
			return s.ip_list_v4_count;
		if (version === '6')
			return s.ip_list_v6_count;
		return s.ip_list_custom_count;
	}

	function countLines(text) {
		var t = String(text || '').replace(/\r/g, '');
		if (!t)
			return 0;
		var arr = t.split('\n');
		if (arr.length && arr[arr.length - 1] === '')
			arr.pop();
		return arr.length;
	}

	function isIpDirty(version) {
		var item = state.iplist.items[version];
		return !!(item && item.loaded && item.content !== item.savedContent);
	}

	function buildIpListPanel() {
		refs.iplist.segBtns = {};
		var seg = el('div', { class: 'cf-seg', role: 'group', 'aria-label': 'IP 库版本' });
		['4', '6', 'custom'].forEach(function(v) {
			var meta = IP_LIST_META[v];
			var count = el('span', { class: 'cf-seg-count', text: '—' });
			var btn = el('button', {
				type: 'button', class: 'cf-seg-btn', 'aria-pressed': v === state.iplist.active ? 'true' : 'false',
				onclick: function() { handleIpVersionSwitch(v); }
			}, el('span', { text: meta.label + ' (' + meta.file + ')' }), count);
			refs.iplist.segBtns[v] = { btn: btn, count: count };
			seg.appendChild(btn);
		});

		refs.iplist.meta = el('div', { class: 'cf-iplist-meta' });
		refs.iplist.notice = el('div', { class: 'cf-alert cf-alert--ok', hidden: true, role: 'status' });
		refs.iplist.saveError = el('div', { class: 'cf-alert cf-alert--danger', hidden: true, role: 'alert' });
		refs.iplist.loadError = el('div', { class: 'cf-alert cf-alert--danger', hidden: true, role: 'alert' });

		var ta = el('textarea', {
			class: 'cf-textarea cf-textarea--mono cf-textarea--iplist', id: 'cf-iplist-editor',
			spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', wrap: 'soft',
			rows: '14', 'aria-label': 'IP 库内容编辑器', placeholder: '每行一个 IP 或 CIDR 网段，例如 104.16.0.0/13'
		});
		ta.addEventListener('input', handleIpEditorInput);
		refs.iplist.textarea = ta;

		refs.iplist.saveBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--primary cf-btn--sm', onclick: handleSaveIpList });
		refs.iplist.updateBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: handleUpdateIpList });
		refs.iplist.reloadBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: function() { ensureIpList(state.iplist.active, true); } });
		refs.iplist.dirtyBadge = el('span', { class: 'cf-badge cf-badge--warn', hidden: true, text: '有未保存的改动' });
		refs.iplist.charCount = el('span', { class: 'cf-char-count' });

		var toolbar = el('div', { class: 'cf-iplist-toolbar' },
			el('div', { class: 'cf-iplist-toolbar-group' }, refs.iplist.saveBtn, refs.iplist.updateBtn, refs.iplist.dirtyBadge),
			el('div', { class: 'cf-iplist-toolbar-group' }, refs.iplist.charCount, refs.iplist.reloadBtn)
		);

		var card = el('div', { class: 'cf-card cf-iplist-card' },
			el('div', { class: 'cf-card-head' },
				el('div', null,
					el('h3', { class: 'cf-card-title' }, el('span', { text: 'IP 库文件' })),
					el('p', { class: 'cf-card-sub', text: '每行一个 IP 或 CIDR 网段；保存由后端逐行校验并返回行号错误。IPv4 / IPv6 可从 Cloudflare 官方拉取更新，自定义段仅手动维护。' })
				)
			),
			seg,
			refs.iplist.meta,
			refs.iplist.loadError,
			refs.iplist.saveError,
			refs.iplist.notice,
			el('div', { style: { marginTop: '10px' } }, ta),
			toolbar
		);
		return el('div', { class: 'cf-iplist-editor' }, card);
	}

	function renderIplistSeg() {
		if (!refs.iplist.segBtns)
			return;
		['4', '6', 'custom'].forEach(function(v) {
			var item = state.iplist.items[v];
			var entry = refs.iplist.segBtns[v];
			if (!entry)
				return;
			entry.btn.setAttribute('aria-pressed', state.iplist.active === v ? 'true' : 'false');
			var count = null;
			if (item && item.loaded)
				count = item.line_count !== null && item.line_count !== undefined ? item.line_count : countLines(item.savedContent);
			else
				count = ipCountFromStatus(v);
			entry.count.textContent = count === null || count === undefined ? '—' : fmtInt(count);
		});
	}

	function syncIpTextarea() {
		var ta = refs.iplist.textarea;
		var item = state.iplist.items[state.iplist.active];
		if (!ta || !item)
			return;
		var val = item.loaded ? item.content : '';
		if (ta.value !== val)
			ta.value = val;
	}

	function renderIplistEditor() {
		if (!refs.iplist.meta)
			return;
		var v = state.iplist.active;
		var item = state.iplist.items[v];
		var meta = IP_LIST_META[v];
		var busy = state.busy.iplistSave || state.busy.iplistUpdate;
		var dirty = isIpDirty(v);
		var ta = refs.iplist.textarea;

		/* 元信息 */
		clearNode(refs.iplist.meta);
		refs.iplist.meta.appendChild(el('span', { text: '当前文件：' + meta.file + '（' + meta.label + '）' }));
		var lineCount = item.loaded ? (item.line_count !== null && item.line_count !== undefined ? item.line_count : countLines(item.savedContent)) : ipCountFromStatus(v);
		refs.iplist.meta.appendChild(el('span', { text: '行数：' + (lineCount === null || lineCount === undefined ? '—' : fmtInt(lineCount)) }));
		refs.iplist.meta.appendChild(el('span', { text: '更新时间：' + (item.updated_at || '—') }));
		if (item.loading)
			refs.iplist.meta.appendChild(el('span', { class: 'cf-badge cf-badge--info', text: '加载中…' }));

		/* 错误 / 提示 */
		if (item.error) {
			refs.iplist.loadError.hidden = false;
			refs.iplist.loadError.textContent = '加载失败：' + item.error;
		} else {
			refs.iplist.loadError.hidden = true;
			refs.iplist.loadError.textContent = '';
		}
		if (item.saveError) {
			refs.iplist.saveError.hidden = false;
			refs.iplist.saveError.textContent = item.saveError;
		} else {
			refs.iplist.saveError.hidden = true;
			refs.iplist.saveError.textContent = '';
		}
		if (item.notice) {
			refs.iplist.notice.hidden = false;
			refs.iplist.notice.textContent = item.notice;
		} else {
			refs.iplist.notice.hidden = true;
			refs.iplist.notice.textContent = '';
		}

		/* 编辑器 */
		ta.disabled = !item.loaded || item.loading || busy;
		ta.placeholder = item.loading ? '正在加载 IP 库…' : '每行一个 IP 或 CIDR 网段，例如 104.16.0.0/13';
		syncIpTextarea();
		refs.iplist.dirtyBadge.hidden = !dirty;
		if (item.loaded) {
			refs.iplist.charCount.textContent = '当前 ' + countLines(item.content) + ' 行 · ' + item.content.length + ' 字符';
		} else {
			refs.iplist.charCount.textContent = item.loading ? '正在加载…' : '';
		}

		/* 按钮 */
		var saveBtn = refs.iplist.saveBtn;
		saveBtn.disabled = !item.loaded || busy || item.loading;
		clearNode(saveBtn);
		if (state.busy.iplistSave) {
			saveBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			saveBtn.appendChild(el('span', { text: '保存中…' }));
		} else {
			saveBtn.appendChild(svgIcon('save'));
			saveBtn.appendChild(el('span', { text: '保存 IP 库' }));
		}

		var updateBtn = refs.iplist.updateBtn;
		updateBtn.hidden = v === 'custom';
		updateBtn.disabled = busy || item.loading;
		updateBtn.title = '从 Cloudflare 官方拉取最新列表；会覆盖当前编辑器内容';
		clearNode(updateBtn);
		if (state.busy.iplistUpdate) {
			updateBtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			updateBtn.appendChild(el('span', { text: '拉取中…' }));
		} else {
			updateBtn.appendChild(svgIcon('download'));
			updateBtn.appendChild(el('span', { text: '从 Cloudflare 官方拉取更新' }));
		}

		var reloadBtn = refs.iplist.reloadBtn;
		reloadBtn.disabled = busy || item.loading || dirty;
		reloadBtn.title = dirty ? '编辑器有未保存的改动，请先保存或放弃后再重新加载' : '重新从后端读取当前文件';
		clearNode(reloadBtn);
		reloadBtn.appendChild(svgIcon('refresh'));
		reloadBtn.appendChild(el('span', { text: '重新加载' }));

		renderIplistSeg();
	}

	function ensureIpList(version, force) {
		var item = state.iplist.items[version];
		if (!item || item.loading)
			return;
		if (item.loaded && !force)
			return;
		item.loading = true;
		item.error = '';
		renderIplistEditor();
		rpcCall(callGetIpList, [version]).then(function(res) {
			item.loading = false;
			if (state.destroyed)
				return;
			if (!res.ok) {
				item.error = res.error;
				renderIplistEditor();
				if (version === state.iplist.active)
					toast('加载 IP 库失败：' + res.error, 'danger');
				return;
			}
			var content = typeof res.data.content === 'string' ? res.data.content : '';
			item.content = content;
			item.savedContent = content;
			item.line_count = (res.data.line_count !== undefined && res.data.line_count !== null) ? toNum(res.data.line_count) : countLines(content);
			item.updated_at = strVal(res.data.updated_at);
			item.loaded = true;
			item.error = '';
			item.saveError = '';
			item.notice = '';
			if (version === state.iplist.active) {
				syncIpTextarea();
				renderIplistEditor();
			} else {
				renderIplistSeg();
			}
		});
	}

	function handleIpEditorInput() {
		var item = state.iplist.items[state.iplist.active];
		if (!item || !item.loaded)
			return;
		item.content = refs.iplist.textarea.value;
		item.saveError = '';
		item.notice = '';
		renderIplistEditor();
	}

	function handleIpVersionSwitch(v) {
		if (v === state.iplist.active || !state.iplist.items[v])
			return;
		var curV = state.iplist.active;
		var cur = state.iplist.items[curV];
		if (isIpDirty(curV)) {
			confirmDialog({
				title: '放弃未保存的 IP 库改动？',
				message: '当前 ' + IP_LIST_META[curV].label + ' 编辑器里有未保存的改动，切换后将丢弃这些改动。',
				confirmLabel: '放弃并切换',
				cancelLabel: '留在当前',
				danger: true
			}).then(function(ok) {
				if (!ok || state.destroyed)
					return;
				cur.content = cur.savedContent;
				cur.saveError = '';
				cur.notice = '';
				doSwitchIpVersion(v);
			});
			return;
		}
		doSwitchIpVersion(v);
	}

	function doSwitchIpVersion(v) {
		state.iplist.active = v;
		syncIpTextarea();
		renderIplistEditor();
		ensureIpList(v, false);
	}

	function handleSaveIpList() {
		var version = state.iplist.active;
		var item = state.iplist.items[version];
		if (!item || !item.loaded || state.busy.iplistSave || state.busy.iplistUpdate)
			return;
		state.busy.iplistSave = true;
		item.saveError = '';
		item.notice = '';
		renderIplistEditor();
		rpcCall(callSaveIpList, [version, item.content]).then(function(res) {
			state.busy.iplistSave = false;
			if (state.destroyed)
				return;
			if (!res.ok) {
				item.saveError = '保存失败：' + res.error;
				renderIplistEditor();
				toast('保存 IP 库失败：' + res.error, 'danger');
				return;
			}
			item.savedContent = item.content;
			item.line_count = (res.data.line_count !== undefined && res.data.line_count !== null) ? toNum(res.data.line_count) : countLines(item.content);
			item.updated_at = strVal(res.data.updated_at) || '刚刚保存';
			item.saveError = '';
			item.notice = '已保存 ' + IP_LIST_META[version].label + ' 列表（' + fmtInt(item.line_count) + ' 行）';
			renderIplistEditor();
			toast('IP 库已保存（' + fmtInt(item.line_count) + ' 行）', 'ok');
			refreshStatus();
		});
	}

	function handleUpdateIpList() {
		var version = state.iplist.active;
		if (version === 'custom')
			return;
		var item = state.iplist.items[version];
		if (!item || item.loading || state.busy.iplistSave || state.busy.iplistUpdate)
			return;
		var dirty = isIpDirty(version);
		confirmDialog({
			title: '从 Cloudflare 官方拉取更新？',
			message: '将重新下载 ' + IP_LIST_META[version].file + ' 并覆盖当前列表内容。' +
				(dirty ? '\n\n编辑器里还有未保存的改动，更新后会一并丢弃。' : '') +
				'\n\n是否继续？',
			confirmLabel: '确认拉取更新',
			cancelLabel: '取消',
			danger: true
		}).then(function(ok) {
			if (!ok || state.destroyed)
				return;
			state.busy.iplistUpdate = true;
			item.saveError = '';
			item.notice = '';
			item.error = '';
			renderIplistEditor();
			rpcCall(callUpdateIpList, [version]).then(function(res) {
				if (state.destroyed)
					return;
				if (!res.ok) {
					state.busy.iplistUpdate = false;
					item.saveError = '拉取更新失败：' + res.error;
					renderIplistEditor();
					toast('拉取更新失败：' + res.error, 'danger');
					return;
				}
				var lc = (res.data.line_count !== undefined && res.data.line_count !== null) ? toNum(res.data.line_count) : null;
				var ua = strVal(res.data.updated_at);
				rpcCall(callGetIpList, [version]).then(function(res2) {
					state.busy.iplistUpdate = false;
					if (state.destroyed)
						return;
					if (res2.ok) {
						var content = typeof res2.data.content === 'string' ? res2.data.content : '';
						item.content = content;
						item.savedContent = content;
						item.loaded = true;
						item.line_count = (res2.data.line_count !== undefined && res2.data.line_count !== null) ? toNum(res2.data.line_count) : (lc !== null ? lc : countLines(content));
						item.updated_at = strVal(res2.data.updated_at) || ua || '刚刚更新';
						item.saveError = '';
						item.notice = '已从 Cloudflare 官方更新 ' + IP_LIST_META[version].label + ' 列表（' + fmtInt(item.line_count) + ' 行）';
						if (version === state.iplist.active) {
							syncIpTextarea();
							renderIplistEditor();
						} else {
							renderIplistSeg();
						}
						toast('IP 库已更新（' + fmtInt(item.line_count) + ' 行）', 'ok');
					} else {
						item.line_count = lc !== null ? lc : item.line_count;
						item.updated_at = ua || item.updated_at;
						item.notice = '列表已更新，但读取新内容失败：' + res2.error + '。请点击【重新加载】。';
						renderIplistEditor();
						toast('列表已更新，但读取新内容失败', 'danger');
					}
					refreshStatus();
				});
			});
		});
	}

	/* ---------- 历史记录与内联 SVG 趋势图 ---------- */

	function niceTicks(maxVal, target) {
		var max = (typeof maxVal === 'number' && isFinite(maxVal) && maxVal > 0) ? maxVal : 1;
		var raw = max / (target || 4);
		var mag = Math.pow(10, Math.floor(Math.log10(raw)));
		var norm = raw / mag;
		var step = (norm <= 1 ? 1 : (norm <= 2 ? 2 : (norm <= 5 ? 5 : 10))) * mag;
		step = Math.max(1, Math.ceil(step - 1e-9));
		var top = Math.ceil(max / step) * step;
		if (top <= 0)
			top = step * 4;
		if (top / step > 8)
			step = Math.ceil(top / 6);
		top = Math.ceil(max / step) * step;
		var ticks = [];
		for (var v = 0; v <= top + 1e-9; v += step)
			ticks.push(Math.round(v));
		return { top: Math.round(top), step: Math.round(step), ticks: ticks };
	}

	function metricValue(entry, metric) {
		if (!isObj(entry))
			return null;
		if (metric === 'speed') {
			var sv = toNum(entry.speed_mbs);
			return (sv !== null && sv > 0) ? sv : null;
		}
		var lv = toNum(entry.latency_ms);
		return (lv !== null && lv >= 0) ? lv : null;
	}

	function timeShort(at, compact) {
		var s = strVal(at);
		if (!s)
			return '';
		var m = s.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}:\d{2})/);
		if (m)
			return compact ? m[4] : (m[2] + '-' + m[3] + ' ' + m[4]);
		return s.length > 11 ? s.slice(-11) : s;
	}

	function syncChartMetricUi() {
		if (!refs.history.metricBtns)
			return;
		var metric = state.chart.metric;
		Object.keys(refs.history.metricBtns).forEach(function(k) {
			refs.history.metricBtns[k].setAttribute('aria-pressed', k === metric ? 'true' : 'false');
		});
		clearNode(refs.history.legend);
		refs.history.legend.appendChild(el('span', { class: 'cf-legend-item' },
			el('span', { class: 'cf-legend-dot' + (metric === 'speed' ? ' cf-legend-dot--speed' : '') }),
			el('span', { text: metric === 'speed' ? '下载速度（MB/s）' : '延迟（ms）' })
		));
		refs.history.legend.appendChild(el('span', { class: 'cf-legend-item', text: '纵轴：整数刻度 · 横轴：测速时间' }));
	}

	function syncTrendMetricUi() {
		if (!refs.trend.metricBtns)
			return;
		var metric = state.trend.metric;
		Object.keys(refs.trend.metricBtns).forEach(function(k) {
			refs.trend.metricBtns[k].setAttribute('aria-pressed', k === metric ? 'true' : 'false');
		});
	}

	/*
	 * 可复用趋势绘图：历史记录 Tab 完整图（compact=false）与候选池下方紧凑图（compact=true）共用同一套绘图 / 悬停 / 点按逻辑。
	 * 只负责把 SVG 与 tooltip 画进 opts.wrap；没有任何有效数据点时返回 null（由调用方决定空态文案）。
	 */
	function renderTrendChart(opts) {
		var wrap = opts.wrap;
		var metric = opts.metric;
		var W = opts.W;
		var H = opts.H;
		var entries = opts.entries || [];
		var compact = !!opts.compact;
		var points = [];
		var maxV = 0;
		entries.forEach(function(e, i) {
			var v = metricValue(e, metric);
			if (v !== null) {
				points.push({ i: i, v: v, entry: e });
				if (v > maxV)
					maxV = v;
			}
		});
		clearNode(wrap);
		if (!points.length)
			return null;

		var pad = compact
			? { l: W < 400 ? 36 : 44, r: 14, t: 26, b: 26 }
			: { l: W < 400 ? 42 : 50, r: 16, t: 36, b: 38 };
		var plotW = W - pad.l - pad.r;
		var plotH = H - pad.t - pad.b;
		var tickInfo = niceTicks(maxV, compact ? 3 : 4);
		var top = tickInfo.top;
		var ticks = tickInfo.ticks;
		var n = entries.length;

		function xOf(i) {
			return n <= 1 ? pad.l + plotW / 2 : pad.l + (plotW * i) / (n - 1);
		}
		function yOf(v) {
			return pad.t + plotH * (1 - v / top);
		}

		var svg = svgEl('svg', {
			class: 'cf-chart-svg',
			viewBox: '0 0 ' + W + ' ' + H,
			width: String(W), height: String(H),
			role: 'img',
			'aria-label': metric === 'speed' ? '近期下载速度趋势图（单位 MB/s）' : '近期延迟趋势图（单位 ms）'
		});

		/* 纵轴网格与整数刻度 */
		ticks.forEach(function(t) {
			var y = yOf(t);
			svg.appendChild(svgEl('line', { class: t === 0 ? 'cf-chart-axis' : 'cf-chart-grid', x1: pad.l, x2: W - pad.r, y1: y.toFixed(2), y2: y.toFixed(2) }));
			svg.appendChild(svgEl('text', { class: 'cf-chart-axis-text', x: pad.l - 8, y: (y + 4).toFixed(2), 'text-anchor': 'end', text: String(t) }));
		});
		/* 纵轴单位标注 */
		svg.appendChild(svgEl('text', { class: 'cf-chart-unit-text', x: pad.l, y: compact ? '14' : '18', text: metric === 'speed' ? '下载速度 (MB/s)' : '延迟 (ms)' }));

		/* 横轴时间标签 */
		var labelIdx = [];
		if (n === 1) {
			labelIdx = [0];
		} else {
			var count = W < 420 ? 3 : (W < 640 ? 4 : 5);
			for (var k = 0; k < count; k++) {
				var idx = Math.round((n - 1) * k / (count - 1));
				if (labelIdx.indexOf(idx) === -1)
					labelIdx.push(idx);
			}
		}
		labelIdx.forEach(function(idx, j) {
			var x = xOf(idx);
			var anchor = 'middle';
			if (n > 1 && j === 0) {
				anchor = 'start';
				x = Math.max(pad.l, x);
			} else if (n > 1 && j === labelIdx.length - 1) {
				anchor = 'end';
				x = Math.min(W - pad.r, x);
			}
			svg.appendChild(svgEl('text', { class: 'cf-chart-axis-text', x: x.toFixed(2), y: compact ? H - 9 : H - 12, 'text-anchor': anchor, text: timeShort(entries[idx].at, W < 520) || ('#' + (idx + 1)) }));
		});

		/* 折线（缺失值断开）与面积 */
		points.forEach(function(p) {
			p.x = xOf(p.i);
			p.y = yOf(p.v);
		});
		var segs = [];
		var curSeg = [];
		points.forEach(function(p) {
			if (curSeg.length && p.i !== curSeg[curSeg.length - 1].i + 1) {
				segs.push(curSeg);
				curSeg = [];
			}
			curSeg.push(p);
		});
		if (curSeg.length)
			segs.push(curSeg);
		var baseY = (pad.t + plotH).toFixed(2);
		segs.forEach(function(seg) {
			if (seg.length < 2)
				return;
			var dLine = seg.map(function(p, idx) { return (idx === 0 ? 'M' : 'L') + p.x.toFixed(2) + ' ' + p.y.toFixed(2); }).join(' ');
			var dArea = dLine + ' L' + seg[seg.length - 1].x.toFixed(2) + ' ' + baseY + ' L' + seg[0].x.toFixed(2) + ' ' + baseY + ' Z';
			svg.appendChild(svgEl('path', { class: 'cf-chart-area' + (metric === 'speed' ? ' cf-chart-area--speed' : ''), d: dArea }));
			svg.appendChild(svgEl('path', { class: 'cf-chart-line' + (metric === 'speed' ? ' cf-chart-line--speed' : ''), d: dLine }));
		});
		points.forEach(function(p) {
			svg.appendChild(svgEl('circle', { class: 'cf-chart-dot' + (metric === 'speed' ? ' cf-chart-dot--speed' : ''), cx: p.x.toFixed(2), cy: p.y.toFixed(2), r: '3.5' }));
		});

		var guide = svgEl('line', { class: 'cf-chart-guide', x1: '0', x2: '0', y1: pad.t.toFixed(2), y2: (pad.t + plotH).toFixed(2), visibility: 'hidden' });
		var focusDot = svgEl('circle', { class: 'cf-chart-focus' + (metric === 'speed' ? ' cf-chart-focus--speed' : ''), cx: '0', cy: '0', r: '6', visibility: 'hidden' });
		svg.appendChild(guide);
		svg.appendChild(focusDot);

		var tip = el('div', { class: 'cf-chart-tip', hidden: true, role: 'status' });
		wrap.appendChild(svg);
		wrap.appendChild(tip);

		function hideTip() {
			guide.setAttribute('visibility', 'hidden');
			focusDot.setAttribute('visibility', 'hidden');
			tip.hidden = true;
		}

		function showAt(idx) {
			idx = clampNum(idx, 0, n - 1);
			var e = entries[idx] || {};
			var x = xOf(idx);
			var val = metricValue(e, metric);
			guide.setAttribute('x1', x.toFixed(2));
			guide.setAttribute('x2', x.toFixed(2));
			guide.setAttribute('visibility', 'visible');
			if (val !== null) {
				focusDot.setAttribute('cx', x.toFixed(2));
				focusDot.setAttribute('cy', yOf(val).toFixed(2));
				focusDot.setAttribute('visibility', 'visible');
			} else {
				focusDot.setAttribute('visibility', 'hidden');
			}
			clearNode(tip);
			tip.appendChild(el('div', { class: 'cf-tip-title', text: strVal(e.at) || ('第 ' + (idx + 1) + ' 次') }));
			tip.appendChild(el('div', { class: 'cf-tip-row' },
				el('span', { class: 'cf-tip-k', text: '延迟' }),
				el('span', { class: 'cf-tip-v', text: fmtLatency(e.latency_ms) || '—' })
			));
			tip.appendChild(el('div', { class: 'cf-tip-row' },
				el('span', { class: 'cf-tip-k', text: '速度' }),
				el('span', { class: 'cf-tip-v', text: fmtSpeed(e.speed_mbs) || '—' })
			));
			if (strVal(e.status))
				tip.appendChild(el('div', { class: 'cf-tip-row' },
					el('span', { class: 'cf-tip-k', text: '状态' }),
					el('span', { class: 'cf-tip-v', text: statusLabel(e.status) })
				));
			tip.hidden = false;
			var tipW = tip.offsetWidth || 170;
			var wrapW = wrap.clientWidth || W;
			var left = x + 14;
			if (left + tipW > wrapW - 4)
				left = x - tipW - 14;
			left = Math.max(4, Math.min(left, Math.max(4, wrapW - tipW - 4)));
			tip.style.left = left + 'px';
			tip.style.top = '6px';
		}

		function nearestIndex(px) {
			if (n <= 1)
				return 0;
			var t = clampNum((px - pad.l) / plotW, 0, 1);
			return Math.round(t * (n - 1));
		}

		function onPointer(ev) {
			var rect = svg.getBoundingClientRect();
			if (!rect.width)
				return;
			var px = (ev.clientX - rect.left) * (W / rect.width);
			showAt(nearestIndex(px));
		}

		svg.addEventListener('pointermove', onPointer);
		svg.addEventListener('pointerdown', onPointer);
		svg.addEventListener('pointerleave', function(ev) {
			if (ev.pointerType === 'mouse')
				hideTip();
		});
		svg.addEventListener('pointercancel', hideTip);
		return { tip: tip, points: points };
	}

	/* 历史记录 Tab 完整趋势图：高度 252/284、标题+描述空态、图例与说明保持不变；绘图复用 renderTrendChart */
	function renderHistoryChart() {
		var box = refs.history.chartBox;
		var wrap = refs.history.chartWrap;
		var emptyBox = refs.history.chartEmpty;
		if (!box || !wrap || !emptyBox)
			return;
		syncChartMetricUi();
		var rectW = Math.round(box.clientWidth || 0);
		var visible = rectW > 0;
		var W = visible ? Math.max(280, rectW) : 720;
		state.chart.lastWidth = visible ? rectW : 0;
		var H = W < 480 ? 252 : 284;
		var metric = state.chart.metric;
		var rec = getRecentHistory(state.status ? state.status.history : [], 20);
		var entries = rec.chronological;

		refs.history.tooltip = null;
		var drawn = renderTrendChart({ wrap: wrap, metric: metric, W: W, H: H, entries: entries, compact: false });
		if (!drawn) {
			wrap.hidden = true;
			emptyBox.hidden = false;
			clearNode(emptyBox);
			emptyBox.appendChild(el('div', { class: 'cf-empty-title', text: metric === 'speed' ? '暂无下载速度趋势数据' : '暂无延迟趋势数据' }));
			emptyBox.appendChild(el('div', { class: 'cf-empty-desc', text: entries.length ? '当前历史记录中没有该指标的有效数据（纯延迟体检没有 MB/s 数据）。' : '完成一次测速后，这里会绘制近期趋势。' }));
			return;
		}
		wrap.hidden = false;
		emptyBox.hidden = true;
		refs.history.tooltip = drawn.tip;
	}

	/* 候选池下方紧凑版「近期趋势」：高度固定 170px（160–180 区间），少于 2 条历史显示一行克制空态；指标状态独立于历史 Tab，两图互不干扰 */
	function renderTrendChartCompact() {
		var box = refs.trend.chartBox;
		var wrap = refs.trend.wrap;
		var empty = refs.trend.empty;
		if (!box || !wrap || !empty)
			return;
		syncTrendMetricUi();
		var rectW = Math.round(box.clientWidth || 0);
		var visible = rectW > 0;
		var W = visible ? Math.max(260, rectW) : 720;
		state.trend.lastWidth = visible ? rectW : 0;
		var H = 170;
		var metric = state.trend.metric;
		var rec = getRecentHistory(state.status ? state.status.history : [], 20);
		var entries = rec.chronological;
		var drawn = entries.length >= 2
			? renderTrendChart({ wrap: wrap, metric: metric, W: W, H: H, entries: entries, compact: true })
			: null;
		if (!drawn) {
			clearNode(wrap);
			wrap.hidden = true;
			empty.hidden = false;
			var msg;
			if (entries.length < 2)
				msg = '历史记录不足 2 条，完成至少 2 次测速后显示近期趋势。';
			else
				msg = metric === 'speed' ? '近期记录中没有下载速度数据（纯延迟体检没有 MB/s 数据）。' : '近期记录中没有延迟数据。';
			setText(empty, msg);
			return;
		}
		wrap.hidden = false;
		empty.hidden = true;
		setText(empty, '');
	}

	/* 紧凑趋势卡片：独立 .cf-card，放在候选池卡片下方（不在带 contain: inline-size 的 .cf-candidates-card 内） */
	function buildTrendCard() {
		refs.trend.metricBtns = {};
		var toggle = el('div', { class: 'cf-chart-toggle', role: 'group', 'aria-label': '紧凑趋势指标切换' });
		[{ key: 'latency', label: '延迟 (ms)' }, { key: 'speed', label: '速度 (MB/s)' }].forEach(function(def) {
			var b = el('button', {
				type: 'button', class: 'cf-chip', 'aria-pressed': def.key === state.trend.metric ? 'true' : 'false', text: def.label,
				onclick: function() {
					state.trend.metric = def.key;
					renderTrendChartCompact();
				}
			});
			refs.trend.metricBtns[def.key] = b;
			toggle.appendChild(b);
		});
		refs.trend.wrap = el('div', { class: 'cf-chart-wrap cf-trend-wrap' });
		refs.trend.empty = el('p', { class: 'cf-trend-empty', hidden: true });
		refs.trend.chartBox = el('div', { class: 'cf-chart-box cf-trend-box' }, refs.trend.wrap, refs.trend.empty);
		refs.trend.card = el('div', { class: 'cf-card cf-trend-card' },
			el('div', { class: 'cf-card-head', style: { marginBottom: '4px' } },
				el('div', null,
					el('h3', { class: 'cf-card-title' }, el('span', { text: '近期趋势' })),
					el('p', { class: 'cf-card-sub', text: '最近 20 次测速的延迟 / 速度走势；悬停或点按查看当次数值，完整图表与明细见「历史记录」。' })
				),
				toggle
			),
			refs.trend.chartBox
		);
		return refs.trend.card;
	}

	/* 最优 IP 展示：IPv6 按冒号分段（段内不断行、段间允许换行，折行时每段完整可读）；IPv4 整体不断行；非 IP 异常文本允许任意换行避免撑破 */
	function buildHistoryIp(ip) {
		var raw = strVal(ip);
		if (!raw)
			return '—';
		var ipLike = /^[0-9a-fA-F:.]+(%[\w.:-]+)?$/.test(raw);
		if (ipLike && raw.indexOf(':') !== -1) {
			var segs = raw.match(/[^:]+:+|:+|[^:]+/g) || [raw];
			if (segs.length > 1) {
				var nodes = [];
				segs.forEach(function(seg, idx) {
					if (idx > 0)
						nodes.push(el('wbr'));
					nodes.push(el('span', { class: 'cf-ip-seg', text: seg }));
				});
				return nodes;
			}
		}
		if (ipLike)
			return el('span', { class: 'cf-ip-seg', text: raw });
		return el('span', { class: 'cf-ip-raw', text: raw });
	}

	function renderHistory() {
		if (!refs.history.tableBody)
			return;
		var s = state.status;
		var rec = getRecentHistory(s ? s.history : [], 20);
		var rows = rec.display;
		renderHistoryChart();
		renderTrendChartCompact();
		clearNode(refs.history.tableBody);
		if (!rows.length) {
			setTableVisible(refs.history, false);
			refs.history.empty.hidden = false;
			clearNode(refs.history.empty);
			refs.history.empty.appendChild(el('div', { class: 'cf-empty-title', text: '暂无历史记录' }));
			refs.history.empty.appendChild(el('div', { class: 'cf-empty-desc', text: '完成一次测速后，这里会显示近 20 次记录与趋势。' }));
			syncTableScroll(refs.history);
			return;
		}
		setTableVisible(refs.history, true);
		refs.history.empty.hidden = true;
		rows.forEach(function(h) {
			var tr = el('tr');
			function addCell(label, content, cls, tdCls) {
				var main = el('div', { class: 'cf-td-main' + (cls ? ' ' + cls : '') });
				appendChild(main, content);
				tr.appendChild(el('td', { 'data-label': label, class: tdCls || null }, main));
			}
			/* 时间拆成「日期 + 空格 + 时刻」两个不断行片段：桌面窄宽度下只允许在空格处断行，不会从数字中间断开 */
			var atRaw = strVal(h.at);
			var atContent;
			if (!atRaw) {
				atContent = '—';
			} else {
				var atParts = atRaw.split(/\s+/);
				atContent = atParts.length === 2
					? [el('span', { class: 'cf-nowrap', text: atParts[0] }), ' ', el('span', { class: 'cf-nowrap', text: atParts[1] })]
					: el('span', { class: 'cf-nowrap', text: atRaw });
			}
			addCell('时间', atContent, 'cf-mono', 'cf-h-time');
			addCell('状态', el('span', { class: 'cf-badge cf-badge--' + statusTone(h.status), text: statusLabel(h.status) }));
			addCell('触发方式', triggerLabel(h.trigger));
			addCell('最优 IP', buildHistoryIp(h.ip), 'cf-mono', 'cf-h-ip');
			addCell('机房', strVal(h.colo) || '—');
			addCell('延迟', fmtLatency(h.latency_ms) || '—', 'cf-mono');
			addCell('丢包', fmtLoss(h.loss_pct) || '—', 'cf-mono');
			addCell('速度（MB/s）', fmtSpeed(h.speed_mbs) || '—', 'cf-mono');
			addCell('耗时', formatDuration(h.duration_sec) || '—', 'cf-mono');
			addCell('候选数', fmtInt(h.candidate_count) || '—', 'cf-mono');
			addCell('错误信息', strVal(h.error) || '—', 'cf-wrap-any', 'cf-h-err');
			refs.history.tableBody.appendChild(tr);
		});
		syncTableScroll(refs.history);
	}

	function buildHistoryPanel() {
		refs.history.metricBtns = {};
		var toggle = el('div', { class: 'cf-chart-toggle', role: 'group', 'aria-label': '趋势指标切换' });
		[{ key: 'latency', label: '延迟 (ms)' }, { key: 'speed', label: '速度 (MB/s)' }].forEach(function(def) {
			var b = el('button', {
				type: 'button', class: 'cf-chip', 'aria-pressed': def.key === state.chart.metric ? 'true' : 'false', text: def.label,
				onclick: function() {
					state.chart.metric = def.key;
					renderHistoryChart();
				}
			});
			refs.history.metricBtns[def.key] = b;
			toggle.appendChild(b);
		});
		refs.history.legend = el('div', { class: 'cf-chart-legend' });
		refs.history.chartWrap = el('div', { class: 'cf-chart-wrap' });
		refs.history.chartEmpty = el('div', { class: 'cf-empty cf-chart-empty', hidden: true });
		refs.history.chartBox = el('div', { class: 'cf-chart-box' }, refs.history.chartWrap, refs.history.chartEmpty);

		refs.history.chartCard = el('div', { class: 'cf-card cf-chart-card' },
			el('div', { class: 'cf-card-head', style: { marginBottom: '4px' } },
				el('div', null,
					el('h3', { class: 'cf-card-title' }, el('span', { text: '近期趋势' })),
					el('p', { class: 'cf-card-sub', text: '取最近 20 次测速记录；悬停或点按曲线查看当次延迟与速度。' })
				),
				toggle
			),
			refs.history.legend,
			refs.history.chartBox
		);

		refs.history.tableBody = el('tbody');
		refs.history.table = el('table', { class: 'cf-table cf-history-table' },
			el('thead', null, el('tr', null,
				['时间', '状态', '触发方式', '最优 IP', '机房', '延迟', '丢包', '速度（MB/s）', '耗时', '候选数', '错误信息'].map(function(t) {
					return el('th', { text: t });
				})
			)),
			refs.history.tableBody
		);
		refs.history.empty = el('div', { class: 'cf-empty', hidden: true });
		refs.history.tableScroll = el('div', { class: 'cf-table-scroll' }, refs.history.table);
		refs.history.tableWrap = el('div', { class: 'cf-table-scroll-wrap' },
			refs.history.tableScroll,
			el('span', { class: 'cf-table-fade cf-table-fade--left', 'aria-hidden': 'true' }),
			el('span', { class: 'cf-table-fade cf-table-fade--right', 'aria-hidden': 'true' })
		);
		refs.history.scrollHint = el('div', { class: 'cf-scroll-hint', hidden: true, text: '左右滑动查看更多' });
		bindTableScroll(refs.history);
		refs.history.tableCard = el('div', { class: 'cf-card cf-history-card' },
			el('div', { class: 'cf-card-head' },
				el('div', null,
					el('h3', { class: 'cf-card-title' }, el('span', { text: '近 20 次记录' })),
					el('p', { class: 'cf-card-sub', text: '包含成功、失败、已停止、「旧 IP 健康 · 已跳过」与「无达标 IP」。' })
				)
			),
			refs.history.tableWrap,
			refs.history.scrollHint,
			refs.history.empty
		);

		return el('div', { class: 'cf-history-panel' }, refs.history.chartCard, refs.history.tableCard);
	}

	/* ---------- 运行日志 ---------- */

	function buildLogPanel() {
		refs.log.meta = el('div', { class: 'cf-log-meta' });
		refs.log.error = el('div', { class: 'cf-alert cf-alert--danger', hidden: true, role: 'alert' });
		refs.log.pre = el('pre', { class: 'cf-log-pre cf-log-pre--empty', tabindex: '0', 'aria-label': '运行日志（只读）', text: '暂无日志' });
		refs.log.refreshBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: function() { loadLog(true, true); } });
		refs.log.clearBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm cf-btn--danger', onclick: handleClearLog });
		return el('div', { class: 'cf-card cf-log-card' },
			el('div', { class: 'cf-card-head' },
				el('div', null,
					el('h3', { class: 'cf-card-title' }, el('span', { text: '运行日志' })),
					el('p', { class: 'cf-card-sub', text: '等宽终端风格只读日志；日志内容按纯文本渲染，不会当作 HTML 解析。' })
				),
				el('div', { class: 'cf-log-actions' }, refs.log.refreshBtn, refs.log.clearBtn)
			),
			refs.log.meta,
			refs.log.error,
			refs.log.pre
		);
	}

	function renderLog() {
		if (!refs.log.meta)
			return;
		var L = state.log;
		clearNode(refs.log.meta);
		if (L.size_bytes !== null && L.size_bytes !== undefined) {
			var bytes = formatBytes(L.size_bytes) || (fmtInt(L.size_bytes) + ' B');
			refs.log.meta.appendChild(el('span', { text: '大小：' + bytes + '（' + fmtInt(L.size_bytes) + ' 字节）' }));
		}
		refs.log.meta.appendChild(el('span', { text: '更新时间：' + (L.updated_at || '—') }));
		refs.log.meta.appendChild(el('span', { text: L.loaded ? '显示最近 ' + LOG_LINES + ' 行' : '尚未加载' }));
		if (L.error) {
			refs.log.error.hidden = false;
			refs.log.error.textContent = '日志读取失败：' + L.error;
		} else {
			refs.log.error.hidden = true;
			refs.log.error.textContent = '';
		}
		var text = L.text || '';
		refs.log.pre.textContent = text || (L.loading ? '正在读取日志…' : '暂无日志');
		refs.log.pre.className = 'cf-log-pre' + (text ? '' : ' cf-log-pre--empty');

		var rbtn = refs.log.refreshBtn;
		rbtn.disabled = state.busy.logRefresh;
		clearNode(rbtn);
		if (state.busy.logRefresh) {
			rbtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			rbtn.appendChild(el('span', { text: '刷新中…' }));
		} else {
			rbtn.appendChild(svgIcon('refresh'));
			rbtn.appendChild(el('span', { text: '刷新' }));
		}
		var cbtn = refs.log.clearBtn;
		cbtn.disabled = state.busy.clearLog || state.busy.logRefresh;
		clearNode(cbtn);
		if (state.busy.clearLog) {
			cbtn.appendChild(el('span', { class: 'cf-spinner', 'aria-hidden': 'true' }));
			cbtn.appendChild(el('span', { text: '清空中…' }));
		} else {
			cbtn.appendChild(svgIcon('trash'));
			cbtn.appendChild(el('span', { text: '清空日志' }));
		}
	}

	function loadLog(manual, toastOnSuccess) {
		if (state.destroyed || state.logInFlight)
			return Promise.resolve(null);
		state.logInFlight = true;
		var seq = ++state.logSeq;
		if (manual)
			state.busy.logRefresh = true;
		else
			state.log.loading = !state.log.loaded;
		renderLog();
		return rpcCall(callGetLog, [LOG_LINES]).then(function(res) {
			/* 清空日志后，旧的在途响应作废，不得把清空前的日志写回来 */
			if (seq !== state.logSeq)
				return res;
			state.logInFlight = false;
			if (manual)
				state.busy.logRefresh = false;
			state.log.loading = false;
			if (state.destroyed)
				return res;
			if (res.ok) {
				var newText = typeof res.data.log === 'string' ? res.data.log : '';
				var changed = newText !== state.log.text;
				state.log.text = newText;
				state.log.size_bytes = toNum(res.data.size_bytes);
				state.log.updated_at = strVal(res.data.updated_at);
				state.log.loaded = true;
				state.log.error = '';
				state.nextLogDue = Date.now() + ((state.status && state.status.running) ? 2000 : 5000);
				renderLog();
				if (changed) {
					if (state.activeTab === 'log') {
						try { refs.log.pre.scrollTop = refs.log.pre.scrollHeight; } catch (e) { /* 忽略 */ }
					}
					renderProgress();
				}
				if (manual && toastOnSuccess)
					toast('日志已刷新', 'ok');
			} else {
				state.log.error = res.error;
				state.nextLogDue = Date.now() + 8000;
				renderLog();
				if (manual)
					toast('刷新日志失败：' + res.error, 'danger');
			}
			return res;
		});
	}

	function handleClearLog() {
		if (state.busy.clearLog || state.busy.logRefresh)
			return;
		confirmDialog({
			title: '清空运行日志？',
			message: '确认清空全部运行日志？此操作不可撤销。',
			confirmLabel: '确认清空',
			cancelLabel: '取消',
			danger: true
		}).then(function(ok) {
			if (!ok || state.destroyed)
				return;
			state.busy.clearLog = true;
			renderLog();
			rpcCall(callClearLog, []).then(function(res) {
				state.busy.clearLog = false;
				if (state.destroyed)
					return;
				if (!res.ok) {
					renderLog();
					toast('清空日志失败：' + res.error, 'danger');
					return;
				}
				/* 作废清空前发出的 getLog 在途请求，避免旧日志被写回 */
				state.logSeq++;
				state.logInFlight = false;
				state.log.text = '';
				state.log.size_bytes = 0;
				state.log.updated_at = '刚刚清空';
				state.log.loaded = true;
				state.log.error = '';
				state.nextLogDue = Date.now() + 5000;
				renderLog();
				renderProgress();
				toast('运行日志已清空', 'ok');
				refreshStatus();
			});
		});
	}

	/* ---------- 候选池面板外壳 / Tab 栏 ---------- */

	function buildCandidatesPanel() {
		refs.candidates.title = el('span', { text: 'Top 候选池' });
		refs.candidates.count = el('p', { class: 'cf-card-sub', style: { margin: '3px 0 0' } });
		refs.candidates.exportBtn = el('button', { type: 'button', class: 'cf-btn cf-btn--sm', onclick: handleExportCsv });
		refs.candidates.hint = el('div', { class: 'cf-candidates-hint', hidden: true, style: { marginBottom: '10px' } });
		refs.candidates.tbody = el('tbody');
		refs.candidates.table = el('table', { class: 'cf-table cf-cand-table' },
			el('thead', null, el('tr', null,
				el('th', { class: 'cf-col-rank', text: '#' }),
				['IP', '机房', '已收 / 丢包', '延迟', '下载速度', '操作'].map(function(t) { return el('th', { text: t }); })
			)),
			refs.candidates.tbody
		);
		refs.candidates.empty = el('div', { class: 'cf-empty', hidden: true });
		refs.candidates.tableScroll = el('div', { class: 'cf-table-scroll' }, refs.candidates.table);
		refs.candidates.tableWrap = el('div', { class: 'cf-table-scroll-wrap' },
			refs.candidates.tableScroll,
			el('span', { class: 'cf-table-fade cf-table-fade--left', 'aria-hidden': 'true' }),
			el('span', { class: 'cf-table-fade cf-table-fade--right', 'aria-hidden': 'true' })
		);
		refs.candidates.scrollHint = el('div', { class: 'cf-scroll-hint', hidden: true, text: '左右滑动查看更多' });
		bindTableScroll(refs.candidates);
		refs.candidates.card = el('div', { class: 'cf-card cf-candidates-card' },
			el('div', { class: 'cf-card-head' },
				el('div', null,
					el('h3', { class: 'cf-card-title' }, refs.candidates.title),
					refs.candidates.count
				),
				el('div', { class: 'cf-toolbar-right' }, refs.candidates.exportBtn)
			),
			refs.candidates.hint,
			refs.candidates.tableWrap,
			refs.candidates.scrollHint,
			refs.candidates.empty
		);
		/* 候选池卡片下方新增独立卡片「近期趋势」（紧凑版）：不塞进带 contain: inline-size 的候选池卡片，保持 D2 尺寸隔离 */
		return el('div', { class: 'cf-candidates-panel' }, refs.candidates.card, buildTrendCard());
	}

	var TAB_DEFS = [
		{ key: 'candidates', label: '候选池', icon: 'list', count: 'candidates' },
		{ key: 'config', label: '参数与定时', icon: 'sliders' },
		{ key: 'iplist', label: 'IP 库', icon: 'layers' },
		{ key: 'history', label: '历史记录', icon: 'clock', count: 'history' },
		{ key: 'log', label: '运行日志', icon: 'terminal' }
	];
	var TAB_KEYS = ['candidates', 'config', 'iplist', 'history', 'log'];

	function buildTabs() {
		refs.tabs.bar = el('div', { class: 'cf-tabs', role: 'tablist', 'aria-label': '功能分区' });
		refs.tabs.buttons = {};
		refs.tabs.counts = {};
		TAB_DEFS.forEach(function(d) {
			var btn = el('button', {
				type: 'button', class: 'cf-tab', role: 'tab', id: 'cf-tab-' + d.key,
				'aria-selected': d.key === state.activeTab ? 'true' : 'false',
				'aria-controls': 'cf-panel-' + d.key,
				tabindex: d.key === state.activeTab ? '0' : '-1'
			});
			btn.appendChild(el('span', { text: d.label }));
			if (d.count) {
				var cnt = el('span', { class: 'cf-tab-count', text: '(0)' });
				refs.tabs.counts[d.count] = cnt;
				btn.appendChild(cnt);
			}
			btn.addEventListener('click', function() { activateTab(d.key, true); });
			btn.addEventListener('keydown', function(ev) { handleTabKey(ev, d.key); });
			refs.tabs.buttons[d.key] = btn;
			refs.tabs.bar.appendChild(btn);
		});
		return refs.tabs.bar;
	}

	function handleTabKey(ev, key) {
		var idx = TAB_KEYS.indexOf(key);
		var nextKey = null;
		if (ev.key === 'ArrowRight')
			nextKey = TAB_KEYS[(idx + 1) % TAB_KEYS.length];
		else if (ev.key === 'ArrowLeft')
			nextKey = TAB_KEYS[(idx - 1 + TAB_KEYS.length) % TAB_KEYS.length];
		else if (ev.key === 'Home')
			nextKey = TAB_KEYS[0];
		else if (ev.key === 'End')
			nextKey = TAB_KEYS[TAB_KEYS.length - 1];
		if (nextKey) {
			ev.preventDefault();
			activateTab(nextKey, true);
		}
	}

	function activateTab(key, focusTab) {
		if (!refs.tabs.buttons[key])
			return;
		state.activeTab = key;
		Object.keys(refs.tabs.buttons).forEach(function(k) {
			var b = refs.tabs.buttons[k];
			b.setAttribute('aria-selected', k === key ? 'true' : 'false');
			b.tabIndex = k === key ? 0 : -1;
		});
		Object.keys(refs.panels).forEach(function(k) {
			refs.panels[k].hidden = k !== key;
		});
		var btn = refs.tabs.buttons[key];
		var bar = refs.tabs.bar;
		if (bar && btn && bar.scrollWidth > bar.clientWidth) {
			var left = btn.offsetLeft - (bar.clientWidth - btn.offsetWidth) / 2;
			try {
				bar.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
			} catch (e) {
				bar.scrollLeft = Math.max(0, left);
			}
		}
		if (key === 'log') {
			loadLog(true, false);
		} else if (key === 'iplist') {
			ensureIpList(state.iplist.active, false);
			renderIplistEditor();
		} else if (key === 'history') {
			renderHistoryChart();
		} else if (key === 'candidates') {
			renderTrendChartCompact();
		}
		applyRootWidthClasses();
		updateTableScrollHints();
		if (focusTab && btn) {
			try { btn.focus({ preventScroll: true }); } catch (e) { try { btn.focus(); } catch (e2) { /* 忽略 */ } }
		}
	}

	function updateTabCounts() {
		if (!refs.tabs.counts)
			return;
		var s = state.status;
		if (refs.tabs.counts.candidates)
			setText(refs.tabs.counts.candidates, '(' + (s ? String(candidateRows(s).length) : '0') + ')');
		if (refs.tabs.counts.history)
			setText(refs.tabs.counts.history, '(' + (s ? String(getRecentHistory(s.history, 20).display.length) : '0') + ')');
	}

	/* ---------- 状态应用与轮询 ---------- */

	function applyStatus(raw) {
		var next = normalizeStatus(raw);
		var prev = state.status;

		/* 启动窗口：startRun 已返回 running=true，但后端状态尚未切换（仍是旧的 last_run_at / last_status） */
		if (!next.running && state.sawRunning && state.awaitingRunStart) {
			var aw = state.awaitingRunStart;
			if (next.last_run_at === aw.prevRunAt && next.last_status === aw.prevStatus && aw.attempts < 8) {
				aw.attempts += 1;
				state.nextStatusDue = Date.now() + 450;
				scheduleFastPoll(500);
				return;
			}
			state.awaitingRunStart = null;
		}

		var wasRunning = !!(prev && prev.running) || state.sawRunning;
		var finishedNow = false;
		if (next.running) {
			state.sawRunning = true;
			state.awaitingRunStart = null;
			if (state.recentResult) {
				if (state.recentFadeTimer)
					removeTimer(state.recentFadeTimer);
				if (state.recentHideTimer)
					removeTimer(state.recentHideTimer);
				state.recentFadeTimer = null;
				state.recentHideTimer = null;
				state.recentResult = null;
			}
		} else if (state.sawRunning && wasRunning) {
			state.sawRunning = false;
			state.awaitingRunStart = null;
			finishedNow = true;
		}

		state.status = next;
		state.statusLoaded = true;
		state.statusError = '';

		/* 表单同步：只在首次加载 / 后端配置变化且表单无未保存改动时回填 */
		if (!state.form.loaded) {
			fillForm(next.configRaw);
		} else if (!state.form.dirty) {
			var sig = configSig(next.configRaw);
			if (sig !== state.form.baselineSig)
				fillForm(next.configRaw);
		}

		renderHeader();
		if (finishedNow)
			showRecentResult(next);
		else
			renderProgress();
		renderKpis();
		renderCandidates();
		updateTabCounts();
		renderCfstSection();
		renderIplistSeg();
		if (state.activeTab === 'iplist')
			renderIplistEditor();

		var histKey = JSON.stringify(getRecentHistory(next.history, 20));
		if (histKey !== state.historyRenderedKey) {
			state.historyRenderedKey = histKey;
			renderHistory();
		}
		if (next.running && !state.log.loaded && !state.logInFlight)
			loadLog(false);
	}

	function handleStatusSuccess(raw) {
		state.statusFails = 0;
		state.statusError = '';
		applyStatus(raw);
		var running = !!(state.status && state.status.running);
		state.nextStatusDue = Date.now() + (running ? 2000 : 15000);
		if ((running || state.activeTab === 'log') && (!state.nextLogDue || state.nextLogDue < Date.now()))
			state.nextLogDue = Date.now() + 300;
	}

	function handleStatusFailure(err) {
		state.statusFails += 1;
		state.statusError = err;
		var running = !!(state.status && state.status.running);
		var base = running ? 2000 : 15000;
		var exp = Math.min(state.statusFails - 1, 4);
		state.nextStatusDue = Date.now() + Math.min(base * Math.pow(2, exp), 60000);
		renderHeader();
		if (!state.statusLoaded) {
			renderKpis();
			renderCandidates();
		}
	}

	function refreshStatus() {
		if (state.destroyed)
			return Promise.resolve(null);
		if (state.statusInFlight)
			return Promise.resolve(null);
		state.statusInFlight = true;
		return rpcCall(callGetStatus, []).then(function(res) {
			state.statusInFlight = false;
			if (state.destroyed)
				return res;
			if (res.ok)
				handleStatusSuccess(res.data);
			else
				handleStatusFailure(res.error);
			return res;
		});
	}

	function pollTick() {
		if (state.destroyed || document.hidden)
			return;
		var now = Date.now();
		if (now >= state.nextStatusDue && !state.statusInFlight)
			refreshStatus();
		var running = !!(state.status && state.status.running);
		var wantLog = running || state.activeTab === 'log';
		if (wantLog && !state.logInFlight && !state.statusInFlight && now >= state.nextLogDue)
			loadLog(false);
	}

	function onVisibilityChange() {
		if (state.destroyed || document.hidden)
			return;
		syncThemeMode();
		if (Date.now() >= state.nextStatusDue)
			refreshStatus();
	}

	function onWindowResize() {
		if (state.destroyed)
			return;
		syncThemeMode();
		applyRootWidthClasses();
		updateTableScrollHints();
		if (state.activeTab === 'history') {
			var w = Math.round(refs.history.chartBox ? (refs.history.chartBox.clientWidth || 0) : 0);
			if (w > 0 && w !== state.chart.lastWidth)
				renderHistoryChart();
		} else if (state.activeTab === 'candidates') {
			var tw = Math.round(refs.trend.chartBox ? (refs.trend.chartBox.clientWidth || 0) : 0);
			if (tw > 0 && tw !== state.trend.lastWidth)
				renderTrendChartCompact();
		}
	}

	function onBeforeUnload(ev) {
		if (state.destroyed)
			return;
		if (state.form.dirty || isIpDirty(state.iplist.active)) {
			ev.preventDefault();
			ev.returnValue = '';
			return '';
		}
	}

	function startPolling() {
		pollTickFn = pollTick;
		if (typeof poll.add === 'function')
			poll.add(pollTickFn, 1);
		if (typeof poll.start === 'function')
			poll.start();
	}

	/* ---------- 渲染入口与销毁 ---------- */

	function render() {
		var root = el('div', { class: 'cf-opt', 'data-cf-optimize': '1' });
		refs.root = root;
		syncThemeMode();
		refs.style = el('style', { type: 'text/css', text: STYLE_TEXT });
		root.appendChild(refs.style);

		root.appendChild(buildHeader());

		refs.progress.card = el('section', { class: 'cf-progress-card', hidden: true, 'aria-live': 'polite', 'aria-label': '测速进度与结果' });
		refs.progress.body = el('div');
		refs.progress.card.appendChild(refs.progress.body);
		root.appendChild(refs.progress.card);

		root.appendChild(buildKpis());
		root.appendChild(buildTabs());

		refs.panels.candidates = el('section', { class: 'cf-panel', id: 'cf-panel-candidates', role: 'tabpanel', 'aria-labelledby': 'cf-tab-candidates', tabindex: '0' }, buildCandidatesPanel());
		refs.panels.config = el('section', { class: 'cf-panel', id: 'cf-panel-config', role: 'tabpanel', 'aria-labelledby': 'cf-tab-config', tabindex: '0', hidden: true }, buildConfigPanel());
		refs.panels.iplist = el('section', { class: 'cf-panel', id: 'cf-panel-iplist', role: 'tabpanel', 'aria-labelledby': 'cf-tab-iplist', tabindex: '0', hidden: true }, buildIpListPanel());
		refs.panels.history = el('section', { class: 'cf-panel', id: 'cf-panel-history', role: 'tabpanel', 'aria-labelledby': 'cf-tab-history', tabindex: '0', hidden: true }, buildHistoryPanel());
		refs.panels.log = el('section', { class: 'cf-panel', id: 'cf-panel-log', role: 'tabpanel', 'aria-labelledby': 'cf-tab-log', tabindex: '0', hidden: true }, buildLogPanel());
		TAB_KEYS.forEach(function(k) { root.appendChild(refs.panels[k]); });

		refs.toastStack = el('div', { class: 'cf-toast-stack', 'aria-live': 'polite' });
		root.appendChild(refs.toastStack);

		/* 首次渲染静态骨架 */
		renderHeader();
		renderProgress();
		renderKpis();
		renderCandidates();
		renderIplistSeg();
		renderIplistEditor();
		renderHistory();
		renderLog();
		renderCfstSection();
		updateTokenUi();
		updateDirtyUi();
		updateFormNotice();
		updateSaveButton();
		updateTabCounts();

		/* 应用 load() 阶段拿到的首次状态；失败时进入退避重试 */
		var initialRes = initial && initial.statusRes ? initial.statusRes : null;
		if (initialRes) {
			if (initialRes.ok) {
				state.nextLogDue = 0;
				handleStatusSuccess(initialRes.data);
			} else {
				handleStatusFailure(initialRes.error);
			}
		} else {
			state.nextStatusDue = Date.now();
			refreshStatus();
		}

		document.addEventListener('visibilitychange', onVisibilityChange);
		window.addEventListener('beforeunload', onBeforeUnload);
		window.addEventListener('resize', onWindowResize);
		if (typeof ResizeObserver === 'function') {
			resizeObserver = new ResizeObserver(function() {
				if (state.destroyed)
					return;
				applyRootWidthClasses();
				updateTableScrollHints();
				if (state.activeTab === 'history') {
					if (!refs.history.chartBox)
						return;
					var w = Math.round(refs.history.chartBox.clientWidth || 0);
					if (w > 0 && w !== state.chart.lastWidth)
						renderHistoryChart();
				} else if (state.activeTab === 'candidates') {
					if (!refs.trend.chartBox)
						return;
					var tw = Math.round(refs.trend.chartBox.clientWidth || 0);
					if (tw > 0 && tw !== state.trend.lastWidth)
						renderTrendChartCompact();
				}
			});
			if (refs.history.chartBox)
				resizeObserver.observe(refs.history.chartBox);
			if (refs.trend.chartBox)
				resizeObserver.observe(refs.trend.chartBox);
			if (refs.root)
				resizeObserver.observe(refs.root);
		}
		/* 根节点由 LuCI 在 render 返回后挂载：挂载后立即按实际宽度切断点类（ResizeObserver 首帧也会触发，这里兜底无 ResizeObserver 的旧浏览器） */
		if (typeof window.requestAnimationFrame === 'function') {
			window.requestAnimationFrame(function() {
				if (!state.destroyed) {
					applyRootWidthClasses();
					syncThemeMode();
				}
			});
		}
		addTimer(applyRootWidthClasses, 0);
		applyRootWidthClasses();
		syncThemeMode();
		bindThemeWatchers();
		updateTableScrollHints();
		startPolling();
		return root;
	}

	function destroy() {
		if (state.destroyed)
			return;
		state.destroyed = true;
		closeModal(true);
		if (pollTickFn && typeof poll.remove === 'function') {
			try { poll.remove(pollTickFn); } catch (e) { /* 忽略 */ }
		}
		if (typeof poll.stop === 'function') {
			try { poll.stop(); } catch (e) { /* 忽略 */ }
		}
		pollTickFn = null;
		clearTimers();
		if (resizeObserver) {
			try { resizeObserver.disconnect(); } catch (e) { /* 忽略 */ }
			resizeObserver = null;
		}
		unbindThemeWatchers();
		document.removeEventListener('visibilitychange', onVisibilityChange);
		window.removeEventListener('beforeunload', onBeforeUnload);
		window.removeEventListener('resize', onWindowResize);
		if (state.objectUrls) {
			state.objectUrls.forEach(function(u) {
				try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ }
			});
			state.objectUrls.clear();
		}
	}

	return { render: render, destroy: destroy };
}

var currentApp = null;

return view.extend({
	load: function() {
		return loadInitial();
	},
	render: function(data) {
		if (currentApp) {
			currentApp.destroy();
			currentApp = null;
		}
		currentApp = createApp(data || {});
		return currentApp.render();
	},
	unload: function() {
		if (currentApp) {
			currentApp.destroy();
			currentApp = null;
		}
	},
	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});




