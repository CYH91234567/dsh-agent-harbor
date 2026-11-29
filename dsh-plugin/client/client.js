/**
 * dsh-agent-harbor 客户端（DSH-01）：侧栏面板 + 「Agent Harbor」入口行。
 *
 * 宿主经 window.__ModuleLoader__.load 装载本模块（dshmarket 同款形态，V7/V8）：
 * 导出 {name, inject, apply}；apply(ctx) 用 ctx.locale 注册双语字典、
 * ctx.slots 注册 main 面板（内嵌 Harbor 控制台 iframe）与 sidebar.panellist
 * 行。面板内容按 /agent-harbor/status 决定：侧车运行中 → iframe 内嵌控制台
 * （harbor 侧 --frame-ancestors 已放行回环来源）；未运行 → 状态卡与指引。
 * 手写无打包器：仅依赖宿主提供的 react，不使用 ui-primitives（减少版本耦合）。
 */
window.__ModuleLoader__.load({ id: "dsh-agent-harbor", factory: (require) => {

	var module = { exports: {} };
	var exports = module.exports;
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

	var react = require("react");
	var createElement = react.createElement;
	var useState = react.useState;
	var useEffect = react.useEffect;

	var NS = "agent-harbor";
	var PANEL_ID = "agent-harbor";
	var name = NS;
	var inject = ["slots", "locale"];

	var dicts = {
		zh: {
			nav: "Agent Harbor",
			title: "Agent Harbor 控制台",
			loading: "正在连接 Harbor 侧车…",
			running: "Harbor 侧车运行中",
			notRunning: "Harbor 侧车未运行",
			retry: "重试",
			openExternal: "在新标签页打开控制台",
			openFailed: "iframe 被浏览器拦截（常见于 HTTPS 部署下嵌入 HTTP 页面）；可用「在新标签页打开控制台」直达。",
			mode: "模式",
			runtime: "DSH Runtime（模型调用全部经 DSH）",
			fleet: "Fleet（编排其他 agent）",
			detail: "说明",
			restarts: "已自动重启次数",
			hint: "侧车由本插件自动拉起；首次启动需要本机可用 harbor 命令（pipx install agent-harbor）。"
		},
		en: {
			nav: "Agent Harbor",
			title: "Agent Harbor console",
			loading: "Connecting to the Harbor sidecar…",
			running: "Harbor sidecar is running",
			notRunning: "Harbor sidecar is not running",
			retry: "Retry",
			openExternal: "Open console in a new tab",
			openFailed: "The iframe was blocked by the browser (typical when an HTTPS page embeds HTTP); use \"Open console in a new tab\" instead.",
			mode: "Mode",
			runtime: "DSH Runtime (all model calls via DSH)",
			fleet: "Fleet (orchestrate other agents)",
			detail: "Detail",
			restarts: "Automatic restarts",
			hint: "The sidecar is started by this plugin; the first start needs a usable harbor command (pipx install agent-harbor)."
		}
	};

	function StatusCard(props) {
		var status = props.status;
		var lang = props.lang;
		var detail = (status.sidecar && (status.sidecar.note || status.sidecar.detail)) || "";
		var rows = [];
		rows.push(createElement("div", { key: "mode", className: "ah-status-row" },
			createElement("span", { className: "ah-status-label" }, props.t("mode") + "："),
			createElement("span", null, props.t(status.mode))));
		rows.push(createElement("div", { key: "state", className: "ah-status-row" },
			createElement("span", { className: "ah-status-label" }, (status.sidecar && status.sidecar.state === "running" ? props.t("running") : props.t("notRunning")) +
				(status.sidecar && status.sidecar.restarts > 0 ? " · " + props.t("restarts") + " " + status.sidecar.restarts : ""))));
		if (detail) rows.push(createElement("div", { key: "detail", className: "ah-status-row ah-status-detail" },
			createElement("span", { className: "ah-status-label" }, props.t("detail") + "："),
			createElement("span", null, detail)));
		rows.push(createElement("div", { key: "hint", className: "ah-status-hint" }, props.t("hint")));
		var actions = [];
		if (status.sidecar && status.sidecar.url) {
			actions.push(createElement("a", {
				key: "open", href: status.sidecar.url, target: "_blank", rel: "noreferrer",
				className: "ah-open-link"
			}, props.t("openExternal")));
		}
		actions.push(createElement("button", {
			key: "retry", type: "button", className: "ah-retry", onClick: props.onRetry
		}, props.t("retry")));
		return createElement("div", { className: "ah-status-card " + lang }, rows.concat([
			createElement("div", { key: "actions", className: "ah-status-actions" }, actions)
		]));
	}

	function HarborPanel(props) {
		var t = props.t;
		var lang = props.lang;
		var statePair = useState(null);
		var status = statePair[0];
		var setStatus = statePair[1];
		var loadPair = useState(0);
		var attempt = loadPair[0];
		var setAttempt = loadPair[1];
		var framePair = useState(null);
		var frameState = framePair[0];
		var setFrameState = framePair[1];
		useEffect(function () {
			var alive = true;
			var timer = null;
			var poll = function () {
				fetch("/agent-harbor/status", { cache: "no-store" })
					.then(function (r) { return r.ok ? r.json() : null; })
					.then(function (data) {
						if (!alive) return;
						if (data) setStatus(data);
						timer = setTimeout(poll, 5000);
					})
					.catch(function () {
						if (!alive) return;
						timer = setTimeout(poll, 5000);
					});
			};
			poll();
			return function () {
				alive = false;
				if (timer) clearTimeout(timer);
			};
		}, [attempt]);

		if (!status) {
			return createElement("div", { className: "ah-panel " + lang },
				createElement("div", { className: "ah-status-card" }, createElement("div", { className: "ah-status-row" }, t("loading"))));
		}
		var sidecar = status.sidecar || {};
		if (sidecar.state === "running" && sidecar.url && frameState === null) {
			return createElement("div", { className: "ah-panel ah-panel-embed " + lang },
				createElement("iframe", {
					src: sidecar.url,
					title: t("title"),
					className: "ah-frame",
					onLoad: function () { setFrameState("loaded"); },
					onError: function () { setFrameState("blocked"); }
				}));
		}
		if (sidecar.state === "running" && sidecar.url && frameState === "blocked") {
			return createElement("div", { className: "ah-panel " + lang },
				createElement(StatusCard, { status: status, t: t, lang: lang, onRetry: function () { setAttempt(attempt + 1); } }),
				createElement("div", { className: "ah-status-warn" }, t("openFailed")));
		}
		return createElement("div", { className: "ah-panel " + lang },
			createElement("div", { className: "ah-status-head" }, t("title")),
			createElement(StatusCard, { status: status, t: t, lang: lang, onRetry: function () { setAttempt(attempt + 1); } }));
	}

	var PANEL_STYLE = [
		".ah-panel{padding:16px;height:100%;box-sizing:border-box;overflow:auto;font-size:14px}",
		".ah-panel-embed{padding:0;overflow:hidden}",
		".ah-frame{width:100%;height:100%;border:0;display:block;background:#fff}",
		".ah-status-head{font-weight:600;font-size:16px;margin-bottom:12px}",
		".ah-status-card{border:1px solid rgba(128,128,128,.35);border-radius:10px;padding:14px;max-width:560px}",
		".ah-status-row{margin:4px 0;line-height:1.5}",
		".ah-status-label{color:rgba(128,128,128,.9)}",
		".ah-status-detail{word-break:break-all}",
		".ah-status-warn{color:#b45309;margin-top:10px;max-width:560px;line-height:1.5}",
		".ah-status-hint{color:rgba(128,128,128,.9);margin-top:8px;font-size:12px;line-height:1.5}",
		".ah-status-actions{margin-top:12px;display:flex;gap:10px;align-items:center}",
		".ah-open-link{text-decoration:none}",
		".ah-retry{cursor:pointer}",
		".ah-sidebar-mark{display:inline-flex;align-items:center;justify-content:center}"
	].join("");

	function ensureStyle() {
		if (typeof document === "undefined") return;
		if (document.getElementById("dsh-agent-harbor-style")) return;
		var style = document.createElement("style");
		style.id = "dsh-agent-harbor-style";
		style.textContent = PANEL_STYLE;
		document.head.appendChild(style);
	}

	function apply(ctx) {
		try {
			ensureStyle();
			ctx.effect(function () {
				return ctx.locale.register(NS, dicts);
			}, "dsh-agent-harbor: dictionaries");
			var t = ctx.locale.bind(NS);
			var lang = function () {
				try {
					var active = ctx.locale.getSnapshot ? ctx.locale.getSnapshot().active : null;
					return active === "zh-CN" || active === "zh" ? "zh" : "en";
				} catch (error) { return "zh"; }
			};
			ctx.effect(function () {
				var offPanel = ctx.slots.register({
					name: "main",
					key: PANEL_ID,
					locale: NS,
					inject: function () { return { t: t }; }
				}, function () {
					return createElement(HarborPanel, { t: t, lang: lang() });
				});
				var offRow = ctx.slots.register({
					name: "sidebar.panellist",
					id: PANEL_ID,
					order: 2,
					label: function () { return t("nav"); },
					locale: NS
				}, function (owner) {
					return createElement("span", {
						className: "ah-sidebar-mark",
						style: { fontSize: (owner && owner.size) || 16, lineHeight: "1" }
					}, "⚓");
				});
				return function () {
					if (typeof offPanel === "function") offPanel();
					if (typeof offRow === "function") offRow();
				};
			}, "dsh-agent-harbor: panel and sidebar row");
		} catch (error) {
			console.error("[dsh-agent-harbor] 客户端挂载失败（其余应用不受影响）：", error);
		}
	}

	exports.name = name;
	exports.inject = inject;
	exports.apply = apply;
	return module.exports;
}});
