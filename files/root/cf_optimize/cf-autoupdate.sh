#!/bin/sh
# CF 节点优选：测速主脚本（加固版）
#
# 作用：在独立网络命名空间里直连运行 CloudflareST，测速结束后调用 render_status.uc
#       生成 state.json、history.json 和 /www/cf-status.html。
#
# 安全红线：
#   1. 绝不写入 argotunnel.com（域名校验与写入前各拒绝一次）。
#   2. 绝不修改 Open-Box 的任何文件，只读取它的内核配置用于统计引用次数。
#   3. 默认 write_hosts='0'，不改动 /etc/hosts。
#   4. 令牌只从 /etc/cf_optimize.secret 读入，经标准输入传给 curl，不进命令行参数和日志。
#
# 用法：cf-autoupdate.sh --trigger manual|cron [--mode normal|ping_only|full]
#   normal    按 UCI 配置执行
#   ping_only 只测延迟与丢包，不产生下载流量
#   full      跳过"先检旧 IP"，强制全量测速

export LC_ALL=C
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022

WORKDIR="/root/cf_optimize"
CFST="${WORKDIR}/CloudflareST"
RENDER="/usr/share/cf_optimize/render_status.uc"
UCI_CFG="cf_optimize"
LOCK="/tmp/cf-optimize.lock"
RUNTIME="/tmp/cf-optimize-runtime.json"
STOP_FLAG="/tmp/cf-optimize.stop"
LOG="/var/log/cf-optimize.log"
LOG_MAX=262144
LOG_KEEP=131072
SECRET_FILE="/etc/cf_optimize.secret"
STATUS_HTML="/www/cf-status.html"
RESULT="${WORKDIR}/result.csv"

# 直连通道：独立的网络命名空间（虚拟网线接入局域网网桥），不经过 Open-Box 的透明代理。
# 说明：旧方案用 GID 65534 绕过代理，2026-12-22 在本机实测无效（出口仍是代理出口），所以改用命名空间。
# 出口为家宽直连；状态里的 bypass_mode 记为 netns。
NS="cf-optimize"
VETH_HOST="cfo-h"
VETH_NS="cfo-n"
NS_ADDR="192.168.99.250/24"
NS_DNS="223.5.5.5"
NS_EXEC=""
BYPASS_MODE="none"

TRIGGER="manual"
MODE="normal"
CFST_PID=""
START_TS=$(date +%s)
STAGE="idle"
RUN_STATUS=""

# ---------- 参数 ----------
while [ $# -gt 0 ]; do
	case "$1" in
		--trigger) TRIGGER="${2:-manual}"; shift 2 ;;
		--mode) MODE="${2:-normal}"; shift 2 ;;
		*) shift ;;
	esac
done
case "$TRIGGER" in cron) TRIGGER="cron" ;; *) TRIGGER="manual" ;; esac
case "$MODE" in ping_only|full) ;; *) MODE="normal" ;; esac

# ---------- 基础函数 ----------
log() {
	# $1=级别 $2=内容
	local line size
	line="$(date '+%Y-%m-%d %H:%M:%S') [$1] $2"
	echo "$line" >> "$LOG" 2>/dev/null
	logger -t CF-Optimize "$2" 2>/dev/null
	[ -f "$LOG" ] || return 0
	size=$(wc -c < "$LOG" 2>/dev/null)
	case "$size" in ''|*[!0-9]*) return 0 ;; esac
	if [ "$size" -gt "$LOG_MAX" ]; then
		tail -c "$LOG_KEEP" "$LOG" > "${LOG}.tmp" 2>/dev/null && mv -f "${LOG}.tmp" "$LOG"
	fi
}

stage_label() {
	case "$1" in
		idle) echo "空闲" ;;
		starting) echo "准备中" ;;
		testing_latency) echo "延迟测速中" ;;
		testing_speed) echo "下载测速中" ;;
		updating_hosts) echo "更新 Hosts" ;;
		rendering) echo "生成状态" ;;
		done) echo "已完成" ;;
		stopped) echo "已停止" ;;
		failed) echo "失败" ;;
		*) echo "$1" ;;
	esac
}

set_stage() {
	# $1=阶段 $2=百分比；只负责运行状态文件
	local running=false
	case "$1" in idle|done|stopped|failed) running=false ;; *) running=true ;; esac
	STAGE="$1"
	printf '{"running":%s,"pid":%s,"stage":"%s","stage_label":"%s","percent":%s,"started_at":"%s","bypass_mode":"%s"}\n' \
		"$running" "$$" "$1" "$(stage_label "$1")" "${2:-0}" \
		"$(date -d @"$START_TS" '+%Y-%m-%d %H:%M:%S' 2>/dev/null)" "$BYPASS_MODE" > "${RUNTIME}.tmp" 2>/dev/null \
		&& mv -f "${RUNTIME}.tmp" "$RUNTIME" 2>/dev/null
}

uci_get() { uci -q get "${UCI_CFG}.main.$1" 2>/dev/null; }

uci_num() {
	# $1=名称 $2=默认值 $3=最小 $4=最大；非法或越界时返回默认值
	local v
	v="$(uci_get "$1")"
	case "$v" in ''|*[!0-9.]*|*.*.*) echo "$2"; return ;; esac
	awk -v v="$v" -v lo="$3" -v hi="$4" -v def="$2" \
		'BEGIN { if (v == "" || v+0 < lo || v+0 > hi) print def; else print v }'
}

ip_ok() {
	# IPv4 或 IPv6 字面量校验
	case "$1" in
		*[!0-9a-fA-F:.]*|'') return 1 ;;
	esac
	case "$1" in
		*:*:[a-fA-F]:*|*:[a-fA-F]:*:) ;;
		*[!0-9.]*|*.*.*.*.*|*..*|.*|*.) return 1 ;;
		*)
			case "$1" in *.*.*.*) ;; *) return 1 ;; esac
			local o rest
			rest="$1"
			for o in 1 2 3; do
				v="${rest%%.*}"
				case "$v" in ''|*[!0-9]*) return 1 ;; esac
				[ "$v" -le 255 ] 2>/dev/null || return 1
				rest="${rest#*.}"
			done
			case "$rest" in ''|*[!0-9]*) return 1 ;; esac
			[ "$rest" -le 255 ] 2>/dev/null
			;;
	esac
}

domain_ok() {
	# 只允许合法主机名；硬性拒绝 argotunnel.com、trycloudflare.com
	local d="$1" rest seg
	case "$d" in
		''|*[!a-zA-Z0-9.-]*|*argotunnel*|*trycloudflare*|.*|*.|*..*|-*|*-|localhost|localhost.localdomain) return 1 ;;
	esac
	case "$d" in *.localhost|*.localdomain) return 1 ;; esac
	[ ${#d} -le 253 ] || return 1
	case "$d" in *.*) ;; *) return 1 ;; esac
	rest="$d"
	while :; do
		seg="${rest%%.*}"
		case "$seg" in ''|-*|*-|*[!a-zA-Z0-9-]*) return 1 ;; esac
		[ ${#seg} -le 63 ] || return 1
		[ "$seg" = "$rest" ] && break
		rest="${rest#*.}"
	done
	return 0
}

lock_pid() {
	local p
	p="$(cat "$LOCK" 2>/dev/null)"
	case "$p" in ''|*[!0-9]*) return 1 ;; esac
	kill -0 "$p" 2>/dev/null || return 1
	echo "$p"
}

acquire_lock() {
	local old
	old="$(lock_pid)"
	if [ -n "$old" ]; then
		log ERROR "已有测速任务在运行 (pid $old)，本次忽略"
		return 1
	fi
	echo "$$" > "$LOCK"
	return 0
}

cleanup_ns() {
	# 只删除本脚本自己命名的命名空间与虚拟网线
	[ -n "$NS_EXEC" ] && ip netns del "$NS" 2>/dev/null
	ip link del "$VETH_HOST" 2>/dev/null
	rm -f "/etc/netns/${NS}/resolv.conf" 2>/dev/null
	rmdir "/etc/netns/$NS" 2>/dev/null
	NS_EXEC=""
}

on_exit() {
	local rc=$?
	trap - EXIT INT TERM HUP
	[ -n "$CFST_PID" ] && kill "$CFST_PID" 2>/dev/null
	[ -n "$CFST_PID" ] && kill -0 "$CFST_PID" 2>/dev/null && sleep 1
	[ -n "$CFST_PID" ] && kill -9 "$CFST_PID" 2>/dev/null
	cleanup_ns
	rm -f "${RUNTIME}.tmp" "$LOCK" "$STOP_FLAG" /tmp/cf-optimize-targets.txt
	[ -n "$RUN_STATUS" ] || set_stage failed 100
	exit "$rc"
}

# ---------- 直连命名空间 ----------
lan_bridge() {
	local b
	b="$(uci -q get network.lan.device 2>/dev/null)"
	[ -n "$b" ] || b="$(uci -q get network.lan.ifname 2>/dev/null)"
	case "$b" in *' '*|'') b="br-lan" ;; esac
	[ -d "/sys/class/net/$b/bridge" ] || b="br-lan"
	echo "$b"
}

	addr_in_use() {
		# $1=网桥 $2=临时地址；有设备应答返回 0（表示被占用）
		# 路由器上没有 arping，所以先删掉本机残留的邻居条目（上次使用这个地址会留下一条），再主动 ping 两次。
		# 已知限制：关机或不回应 ping 的设备检测不到。
		local br="$1" a="$2" neigh
		ip neigh del "$a" dev "$br" 2>/dev/null
		sleep 1
		ping -c 2 -W 1 "$a" >/dev/null 2>&1 && return 0
		neigh="$(ip neigh show to "$a" dev "$br" 2>/dev/null | grep -v -E 'INCOMPLETE|FAILED')"
		[ -n "$neigh" ] && return 0
		return 1
	}

setup_ns() {
	local gw br
	br="$(lan_bridge)"
	cleanup_ns
	command -v ip >/dev/null 2>&1 || { log ERROR "系统缺少 ip 命令，无法建立直连通道"; return 1; }
	if addr_in_use "$br" "${NS_ADDR%/*}"; then
		log ERROR "临时地址 ${NS_ADDR%/*} 已被局域网其他设备占用，无法建立直连通道"
		return 1
	fi
	ip netns add "$NS" 2>/dev/null || { log ERROR "无法建立直连通道（命名空间）"; return 1; }
	ip link add "$VETH_HOST" type veth peer name "$VETH_NS" 2>/dev/null || { log ERROR "无法建立直连通道（虚拟网线）"; return 1; }
	ip link set "$VETH_NS" netns "$NS" 2>/dev/null || { log ERROR "无法建立直连通道（虚拟网线）"; return 1; }
	ip link set "$VETH_HOST" master "$br" 2>/dev/null || { log ERROR "无法建立直连通道（网桥）"; return 1; }
	ip link set "$VETH_HOST" up 2>/dev/null
	ip netns exec "$NS" ip link set lo up 2>/dev/null
	ip netns exec "$NS" ip link set "$VETH_NS" up 2>/dev/null
	ip netns exec "$NS" ip addr add "$NS_ADDR" dev "$VETH_NS" 2>/dev/null || { log ERROR "无法为直连通道配置地址"; return 1; }
	gw="$(ip -4 route show default 2>/dev/null | awk '/dev /{print $3; exit}')"
	case "$gw" in ''|*[!0-9.]*) gw="192.168.99.1" ;; esac
	ip netns exec "$NS" ip route add default via "$gw" 2>/dev/null || { log ERROR "无法建立直连通道（默认路由）"; return 1; }
	mkdir -p "/etc/netns/$NS" 2>/dev/null
	echo "nameserver $NS_DNS" > "/etc/netns/${NS}/resolv.conf" 2>/dev/null
	NS_EXEC="ip netns exec $NS"
	BYPASS_MODE="netns"
	return 0
}

# ---------- IP 段 ----------
build_targets() {
	# $1=4|6；把官方段与自定义段去重合并到临时文件，不改动原始文件
	local base custom tmp="/tmp/cf-optimize-targets.txt"
	base="${WORKDIR}/ip.txt"
	custom="${WORKDIR}/ip_custom.txt"
	[ "$1" = "6" ] && base="${WORKDIR}/ipv6.txt"
	[ -s "$base" ] || { log ERROR "IP 段文件不存在或为空: $base"; return 1; }
	awk 'NF && $1 !~ /^#/ { k = $1; if (!(k in seen)) { seen[k] = 1; print k } }' "$base" "$custom" > "$tmp" 2>/dev/null
	[ -s "$tmp" ]
}

sanitize_colo() {
	# 只保留 3~4 位大写字母代码，逗号分隔；为空则不传该参数
	local out="" c
	for c in $(echo "$1" | tr ',; ' '\n\n\n'); do
		c="$(echo "$c" | tr 'a-z' 'A-Z' | tr -cd 'A-Z')"
		case "$c" in ???|????) out="${out:+$out,}$c" ;; esac
	done
	echo "$out"
}

# ---------- Hosts ----------
hosts_line_for() {
	# 输出 hosts 中该域名对应的 IP（没有则输出空）
	awk -v d="$2" '!/^[[:space:]]*#/ { for (i = 2; i <= NF; i++) if ($i == d) { print $1; exit } }' "$1" 2>/dev/null
}

update_hosts() {
	# 仅当 write_hosts=1 时调用；只替换本插件管理的那一行
	local ip="$1" dom="$2" tmp
	[ "$(uci_get write_hosts)" = "1" ] || return 0
	ip_ok "$ip" || { log ERROR "IP 格式无效，拒绝写入 hosts"; return 1; }
	domain_ok "$dom" || { log ERROR "hosts_domain 未通过安全校验，拒绝写入 hosts"; return 1; }
	tmp="/etc/hosts.cf-optimize.tmp"
	awk -v d="$dom" -v l="$ip $dom" '
		/^[[:space:]]*#/ { print; next }
		{ hit = 0; for (i = 2; i <= NF; i++) if ($i == d) hit = 1
		  if (hit) { if (!done) { print l; done = 1 }; next }
		  print }
		END { if (!done) print l }' /etc/hosts > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 1; }
	grep -q 'argotunnel' "$tmp" && ! grep -q 'argotunnel' /etc/hosts && { rm -f "$tmp"; log ERROR "安全校验：拒绝写入"; return 1; }
	cp -p /etc/hosts "/etc/hosts.cf-optimize.bak" 2>/dev/null
	mv -f "$tmp" /etc/hosts || { rm -f "$tmp"; return 1; }
	mkdir -p /tmp/hosts 2>/dev/null
	echo "$ip $dom" > "/tmp/hosts/cf-proxy.tmp" 2>/dev/null && mv -f "/tmp/hosts/cf-proxy.tmp" /tmp/hosts/cf-proxy 2>/dev/null
	/etc/init.d/dnsmasq reload >/dev/null 2>&1
	log INFO "已更新 hosts: $dom -> $ip"
	return 0
}

# ---------- Telegram ----------
tg_send() {
	# 令牌经标准输入传给 curl，不出现在进程参数和日志里
	local text="$1" chat token
	[ "$(uci_get tg_enabled)" = "1" ] || return 0
	[ -s "$SECRET_FILE" ] || { log WARN "Telegram 推送已开启，但尚未配置令牌"; return 0; }
	chat="$(uci_get tg_chat_id)"
	case "$chat" in ''|*[!0-9-]*) log WARN "Telegram 推送已开启，但 chat_id 无效"; return 0 ;; esac
	token="$(sed -n 's/^[[:space:]]*TG_BOT_TOKEN[[:space:]]*=[[:space:]]*//p' "$SECRET_FILE" 2>/dev/null | head -1 | tr -d '\r"'"'"' \t')"
	case "$token" in ''|*[!A-Za-z0-9_:-]*) log WARN "Telegram 令牌文件格式不正确"; return 0 ;; esac
	{
		printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token"
		printf 'connect-timeout = 5\nmax-time = 8\nsilent\n'
		printf 'data-urlencode = "chat_id=%s"\n' "$chat"
		printf 'data-urlencode = "text=%s"\n' "$text"
	} | curl -K - -o /dev/null 2>/dev/null
	if [ $? -eq 0 ]; then log INFO "Telegram 推送已发送"; else log WARN "Telegram 推送失败（不影响测速结果）"; fi
	return 0
}

# ---------- 收尾 ----------
notify() {
	# $1=类别 done|kept|skipped|failed|stopped|no_result  $2=正文
	local mode
	[ "$(uci_get tg_enabled)" = "1" ] || return 0
	mode="$(uci_get tg_notify_mode)"
	case "$mode" in
		always) ;;
		fail_only) case "$1" in failed|no_result) ;; *) return 0 ;; esac ;;
		*) case "$1" in done|kept|failed|no_result) ;; *) return 0 ;; esac ;;
	esac
	tg_send "$2"
}

speed_text() {
	# 纯延迟模式下没有测下载，如实说明
	[ -n "$DD" ] && echo "速度：未测（纯延迟模式）" || echo "速度：${2} MB/s"
}

finish() {
	# $1=记录状态 $2=说明文字 $3=阶段
	local dur note
	dur=$(( $(date +%s) - START_TS ))
	note="$(echo "${2:-}" | tr -d '"\n\r' | cut -c1-200)"
	RUN_STATUS="$1"
	ucode "$RENDER" --finish "$1" "$TRIGGER" "$MODE" "$dur" "$note" "$BYPASS_MODE" >>"$LOG" 2>&1 || log ERROR "生成状态文件失败"
	set_stage "${3:-done}" 100
	[ "$1" = "failed" ] && exit 1
	[ "$1" = "stopped" ] && exit 2
	exit 0
}

# ---------- 主流程 ----------
trap on_exit EXIT
trap 'log WARN "收到中断信号"; RUN_STATUS="stopped"; kill "$CFST_PID" 2>/dev/null; exit 130' INT TERM HUP

mkdir -p "$WORKDIR" /var/log /www 2>/dev/null
acquire_lock || exit 0
set_stage starting 1
log INFO "开始测速 (触发: $TRIGGER, 模式: $MODE)"

[ -x "$CFST" ] || { log ERROR "缺少测速程序 $CFST"; notify failed "【CF 节点优选】状态：失败（缺少测速程序）"; finish failed "缺少测速程序 CloudflareST" failed; }

# 记录测速程序版本，供状态页显示。-h 只打印用法和版本号，不联网；不能用 -v（会联网检查更新）
cfst_cache_version() {
	[ -s "${WORKDIR}/cfst.version" ] && return 0
	v="$(timeout 5 "$CFST" -h 2>/dev/null | grep -o -m 1 -E 'v[0-9]+\.[0-9]+\.[0-9]+')"
	case "$v" in
		v[0-9]*) echo "$v" > "${WORKDIR}/cfst.version" 2>/dev/null ;;
	esac
}
cfst_cache_version

IPV="$(uci_get ip_version)"; [ "$IPV" = "6" ] || IPV="4"
DD=""
[ "$MODE" = "ping_only" ] && DD="-dd"
[ "$MODE" = "normal" ] && [ "$(uci_get disable_download)" = "1" ] && DD="-dd"
COLO="$(sanitize_colo "$(uci_get cfcolo)")"
LAT_MAX="$(uci_num latency_max 250 1 5000)"
LOSS_MAX="$(uci_num loss_max 0.05 0 1)"
SPEED_MIN="$(uci_num speed_min 3 0 1000)"
DL_NUM="$(uci_num download_num 5 0 50)"
DL_TIME="$(uci_num download_time 5 1 60)"
THREADS="$(uci_num threads 50 1 1000)"
OLD_IP="$(uci_get active_ip)"
OLD_SOURCE="$(uci_get active_ip_source)"
DEBOUNCE=0
[ "$MODE" = "normal" ] && [ "$(uci_get debounce_enabled)" = "1" ] && [ -n "$OLD_IP" ] && ip_ok "$OLD_IP" && DEBOUNCE=1

build_targets "$IPV" || finish failed "IP 段文件不存在或为空" failed

setup_ns || { log ERROR "未建立直连通道，本次不测速，避免测到经过代理的失真结果"; notify failed "【CF 节点优选】状态：失败（无法建立直连通道）"; finish failed "无法建立直连通道，未执行测速" failed; }
log INFO "直连方式: $BYPASS_MODE"

# 先检旧 IP：健康则跳过全量测速
HEALTHY=0
HEALTH_LAT=""
if [ "$MODE" = "normal" ] && [ "$(uci_get health_check_first)" = "1" ] && [ -n "$OLD_IP" ] && ip_ok "$OLD_IP"; then
	set_stage testing_latency 3
	ok=0; best=99999
	i=1
	while [ $i -le 3 ]; do
		r="$($NS_EXEC curl -4 -s -o /dev/null -w '%{http_code} %{time_connect}' --connect-timeout 3 --max-time 5 --resolve "cloudflare.com:443:$OLD_IP" https://cloudflare.com/cdn-cgi/trace 2>/dev/null)"
		case "$r" in
			200\ *)
				ok=$((ok + 1))
				ms="$(echo "$r" | awk '{ printf "%d", $2 * 1000 }')"
				[ "$ms" -lt "$best" ] && best="$ms"
				;;
		esac
		i=$((i + 1))
	done
	if [ "$ok" -ge 2 ] && [ "$best" -le "$LAT_MAX" ]; then HEALTHY=1; HEALTH_LAT="$best"; fi
fi
if [ "$HEALTHY" = "1" ]; then
	cleanup_ns
	log INFO "当前 IP $OLD_IP 仍健康（延迟 ${HEALTH_LAT} ms），跳过全量测速"
	notify skipped "【CF 节点优选】状态：当前 IP 仍健康，跳过全量测速
当前 IP：$OLD_IP
延迟：${HEALTH_LAT} ms"
	finish skipped_healthy "当前 IP 仍健康（${HEALTH_LAT} ms），跳过全量测速" done
fi

# 全量测速
set_stage testing_latency 5
rm -f "$RESULT"
$NS_EXEC "$CFST" -f /tmp/cf-optimize-targets.txt \
	-httping -tp 443 \
	-n "$THREADS" -t 4 -tl "$LAT_MAX" -tlr "$LOSS_MAX" -sl "$SPEED_MIN" \
	-dn "$DL_NUM" -dt "$DL_TIME" -p 10 \
	${COLO:+-cfcolo "$COLO"} $DD -o "$RESULT" > "${WORKDIR}/cfst-output.txt" 2>&1 &
CFST_PID=$!
log INFO "测速进程已启动 (pid $CFST_PID, IPv$IPV, 目标 $(wc -l < /tmp/cf-optimize-targets.txt) 段)"
while kill -0 "$CFST_PID" 2>/dev/null; do
	[ -f "$STOP_FLAG" ] && break
	if [ -z "$DD" ] && grep -q '开始下载测速' "${WORKDIR}/cfst-output.txt" 2>/dev/null; then
		[ "$STAGE" != "testing_speed" ] && set_stage testing_speed 45
	fi
	sleep 1
done
if [ -f "$STOP_FLAG" ]; then
	kill "$CFST_PID" 2>/dev/null
	i=0
	while kill -0 "$CFST_PID" 2>/dev/null && [ $i -lt 5 ]; do sleep 1; i=$((i + 1)); done
	kill -9 "$CFST_PID" 2>/dev/null
	CFST_PID=""
	cleanup_ns
	log WARN "收到停止指令，测速已停止"
	finish stopped "用户手动停止" stopped
fi
wait "$CFST_PID" 2>/dev/null
CFST_RC=$?
CFST_PID=""
cleanup_ns
[ "$CFST_RC" -eq 0 ] || {
	log ERROR "测速程序异常退出 (返回码 $CFST_RC)，详见 ${WORKDIR}/cfst-output.txt"
	notify failed "【CF 节点优选】状态：失败（测速程序返回码 $CFST_RC）"
	finish failed "测速程序异常退出 (返回码 $CFST_RC)" failed
}

set_stage rendering 85
# 无达标 IP 的识别（2026-12-22 在本机实测 CloudflareST v2.3.5）：
#   没有任何 IP 满足条件时，程序输出"完整测速结果 IP 数量为 0，跳过输出结果"，不生成结果文件。
#   更早的版本在"延迟达标但速度都不达标"时会把延迟达标的 IP 全部输出，这里逐行复核阈值一并覆盖。
no_result() {
	# $1=原因
	log WARN "没有找到满足条件的 IP：$1"
	notify no_result "【CF 节点优选】状态：没有找到满足条件的 IP
原因：$1"
	finish no_result "没有找到满足条件的 IP（$1）" done
}
[ -s "$RESULT" ] || no_result "测速程序没有输出任何结果"
grep -q 'IP 数量为 0' "${WORKDIR}/cfst-output.txt" 2>/dev/null && no_result "没有 IP 通过延迟与丢包要求"
BEST_N="$(awk -F, 'NR > 1 && NF >= 6 && $1 != "" { n++ } END { print n + 0 }' "$RESULT")"
[ "$BEST_N" -gt 0 ] || no_result "结果文件里没有数据行"
# 第一行（速度最快的达标 IP）必须真的满足延迟、丢包阈值；开了下载时还要满足速度下限
BEST_OK="$(awk -F, -v tl="$LAT_MAX" -v lr="$LOSS_MAX" -v sl="$SPEED_MIN" -v dd="$([ -n "$DD" ] && echo 1 || echo 0)" 'NR == 2 {
	if ($4 + 0 > lr || $5 + 0 > tl) { print "latency"; exit }
	if (!dd && $6 + 0 < sl) { print "speed"; exit }
	print "ok" }' "$RESULT")"
case "$BEST_OK" in
	ok) ;;
	latency) no_result "结果里的 IP 都没达到延迟或丢包要求" ;;
	*) no_result "没有 IP 的下载速度达到下限 ${SPEED_MIN} MB/s" ;;
esac

BEST_IP="$(awk -F, 'NR == 2 { print $1 }' "$RESULT")"
ip_ok "$BEST_IP" || no_result "测速结果中没有可用 IP"
BEST_LAT="$(awk -F, 'NR == 2 { print $5 }' "$RESULT")"
BEST_SPEED="$(awk -F, 'NR == 2 { print $6 }' "$RESULT")"
BEST_COLO="$(awk -F, 'NR == 2 { print $7 }' "$RESULT")"
log INFO "测速完成，第一名: $BEST_IP ($BEST_COLO, ${BEST_LAT} ms, ${BEST_SPEED} MB/s)"

# 防抖替换：提升不明显时保留旧 IP
FINAL_IP="$BEST_IP"
KEEP_NOTE=""
if [ "$DEBOUNCE" = "1" ] && [ "$BEST_IP" != "$OLD_IP" ]; then
	old_lat="$(awk -F, -v ip="$OLD_IP" '$1 == ip { print $5; exit }' "$RESULT")"
	old_speed="$(awk -F, -v ip="$OLD_IP" '$1 == ip { print $6; exit }' "$RESULT")"
	if [ -n "$old_lat" ]; then
		need_pct="$(uci_num debounce_speed_pct 15 0 10000)"
		need_lat="$(uci_num debounce_latency_ms 20 0 5000)"
		keep="$(awk -v ol="$old_lat" -v nl="$BEST_LAT" -v os="$old_speed" -v ns="$BEST_SPEED" \
			-v dd="$([ -n "$DD" ] && echo 1 || echo 0)" -v np="$need_pct" -v nt="$need_lat" 'BEGIN {
				lat_gain = ol - nl
				if (dd) { if (lat_gain >= nt) print 0; else print 1; exit }
				if (os + 0 <= 0) { if (ns + 0 > 0) print 0; else print 1; exit }
				if ((ns - os) * 100 / os >= np || lat_gain >= nt) print 0; else print 1
			}')"
		if [ "$keep" = "1" ]; then
			FINAL_IP="$OLD_IP"
			KEEP_NOTE="防抖：新 IP ${BEST_IP} 提升不明显，保留当前 IP ${OLD_IP}"
			log INFO "$KEEP_NOTE"
		else
			log INFO "防抖：新 IP 提升明显，执行替换"
		fi
	fi
fi

if [ "$FINAL_IP" != "$OLD_IP" ] || [ "$OLD_SOURCE" != "auto" ]; then
	uci -q set "${UCI_CFG}.main.active_ip=$FINAL_IP"
	uci -q set "${UCI_CFG}.main.active_ip_source=auto"
	uci -q commit "$UCI_CFG"
fi

set_stage updating_hosts 90
[ "$(uci_get write_hosts)" = "1" ] && { update_hosts "$FINAL_IP" "$(uci_get hosts_domain)" || log WARN "hosts 未更新"; }

set_stage rendering 95
if [ -n "$KEEP_NOTE" ]; then
	notify kept "【CF 节点优选】状态：保留当前 IP（新 IP 提升不明显）
当前 IP：$FINAL_IP
本次第一名：$BEST_IP ($BEST_COLO, ${BEST_LAT} ms)
$(speed_text "$BEST_SPEED")"
	finish kept "$KEEP_NOTE" done
fi
CHANGED="否"
[ -n "$OLD_IP" ] && [ "$OLD_IP" != "$FINAL_IP" ] && CHANGED="是（旧 IP $OLD_IP）"
log INFO "完成，当前 IP: $FINAL_IP"
notify done "【CF 节点优选】状态：完成
当前 IP：$FINAL_IP ($BEST_COLO)
延迟：${BEST_LAT} ms
$(speed_text "$BEST_SPEED")
是否变更：$CHANGED"
finish done "" done
