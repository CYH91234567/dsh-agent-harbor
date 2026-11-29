/**
 * dsh-agent-harbor 客户端（DSH-01）：Harbor 控制台的一级分区直接作为 DSH
 * 侧栏入口（项目推进/运行总览/待处理/聊天/Agent 与模型/Skill 与 MCP/导入与
 * 同步/系统设置），每行带品牌标识；面板内嵌对应分区页面。
 *
 * 宿主经 window.__ModuleLoader__.load 装载本模块（dshmarket 同款形态）：
 * 导出 {name, inject, apply}；apply(ctx) 注册双语字典、8 个 main 面板与
 * sidebar.panellist 行。iframe 优先走同源代理 /harbor/<hash>（桌面外壳
 * dsh-app://app 与 web 外壳都同源，不依赖 frame-ancestors）；代理不可用时
 * 回退直连侧车（frame-ancestors 已放行回环与 dsh-app://app）。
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
	var PANEL_PREFIX = "agent-harbor-";
	var name = NS;
	var inject = ["slots", "locale"];

	var dicts = {
		zh: {
			sec_projects: "项目推进",
			runs: "运行总览",
			attention: "待处理",
			chat: "聊天",
			sec_models: "Agent 与模型",
			skillsmcp: "Skill 与 MCP",
			imports: "导入与同步",
			settings: "系统设置",
			title: "Agent Harbor 控制台",
			loading: "正在连接 Harbor 侧车…",
			notRunning: "Harbor 侧车未运行",
			retry: "重试",
			mode: "模式",
			runtime: "DSH Runtime（模型调用全部经 DSH）",
			fleet: "Fleet（编排其他 agent）",
			detail: "说明",
			restarts: "已自动重启次数",
			hint: "侧车由本插件自动拉起；首次启动需要本机可用 harbor 命令（pipx install agent-harbor）。"
		},
		en: {
			sec_projects: "Projects",
			runs: "Runs",
			attention: "Attention",
			chat: "Chat",
			sec_models: "Agents & Models",
			skillsmcp: "Skills & MCP",
			imports: "Imports & Sync",
			settings: "Settings",
			title: "Agent Harbor console",
			loading: "Connecting to the Harbor sidecar…",
			notRunning: "Harbor sidecar is not running",
			retry: "Retry",
			mode: "Mode",
			runtime: "DSH Runtime (all model calls via DSH)",
			fleet: "Fleet (orchestrate other agents)",
			detail: "Detail",
			restarts: "Automatic restarts",
			hint: "The sidecar is started by this plugin; the first start needs a usable harbor command (pipx install agent-harbor)."
		}
	};

	var BRAND_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 96 96\" role=\"img\" aria-label=\"Agent Harbor 标志\"> <g fill=\"none\" stroke=\"#2c4a9e\" stroke-linecap=\"round\"> <path d=\"M25.4 25.4V70.4\" stroke-width=\"8.1\"/> <path d=\"M70.4 25.4V70.4\" stroke-width=\"8.1\"/> <path d=\"M25.4 47.9H70.4\" stroke-width=\"6.3\"/> </g> <circle cx=\"70.4\" cy=\"25.4\" r=\"6.8\" fill=\"#2c4a9e\"/> <circle cx=\"25.4\" cy=\"70.4\" r=\"6.8\" fill=\"#2c4a9e\"/> <circle cx=\"70.4\" cy=\"70.4\" r=\"6.8\" fill=\"#2c4a9e\"/> <circle cx=\"25.4\" cy=\"25.4\" r=\"6.8\" fill=\"#7a5fc7\"/> </svg>";

	// Harbor 控制台的一级分区（与 shell.js 的 hash 路由一致）。
	var SECTIONS = [
		{ id: "projects", hash: "#/projects", label: "sec_projects" },
		{ id: "runs", hash: "#/runs", label: "runs" },
		{ id: "attention", hash: "#/attention", label: "attention" },
		{ id: "chat", hash: "#/chat", label: "chat" },
		{ id: "models", hash: "#/manage/agents", label: "sec_models" },
		{ id: "skillsmcp", hash: "#/manage/capabilities", label: "skillsmcp" },
		{ id: "imports", hash: "#/manage/imports", label: "imports" },
		{ id: "settings", hash: "#/manage/settings", label: "settings" }
	];

	function StatusCard(props) {
		var status = props.status;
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
		var actions = [createElement("button", {
			key: "retry", type: "button", className: "ah-retry", onClick: props.onRetry
		}, props.t("retry"))];
		return createElement("div", { className: "ah-status-card " + props.lang }, rows.concat([
			createElement("div", { key: "actions", className: "ah-status-actions" }, actions)
		]));
	}

	function HarborPanel(props) {
		var t = props.t;
		var lang = props.lang;
		var section = props.section;           // 分区 hash（如 "#/chat"）
		var statePair = useState(null);
		var status = statePair[0];
		var setStatus = statePair[1];
		var loadPair = useState(0);
		var attempt = loadPair[0];
		var setAttempt = loadPair[1];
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
		// iframe 地址优先同源代理（/harbor/…，桌面 dsh-app://app 与 web 外壳都同
		// 源）；代理不可用时回退直连侧车（frame-ancestors 已放行）。key=完整地址
		// ——侧车换端口重启或分区切换时重挂。
		if (sidecar.state === "running") {
			var base = status.proxy ? "/harbor" : (sidecar.url || "").replace(/\/$/, "");
			if (base) {
				var frameSrc = base + "/" + section;
				return createElement("div", { className: "ah-panel ah-panel-embed " + lang },
					createElement("iframe", {
						key: frameSrc,
						src: frameSrc,
						title: t(section),
						className: "ah-frame"
					}));
			}
		}
		return createElement("div", { className: "ah-panel " + lang },
			createElement("div", { className: "ah-status-head" }, t("title")),
			createElement(StatusCard, { status: status, t: t, lang: lang, onRetry: function () { setAttempt(attempt + 1); } }));
	}

	var PANEL_STYLE = [
		".ah-panel{padding:16px;height:100%;box-sizing:border-box;overflow:auto;font-size:14px}",
		".ah-panel-embed{padding:0;overflow:hidden;display:flex;flex-direction:column}",
		".ah-frame{flex:1;min-height:0;width:100%;border:0;display:block;background:#fff}",
		".ah-status-head{font-weight:600;font-size:16px;margin-bottom:12px}",
		".ah-status-card{border:1px solid rgba(128,128,128,.35);border-radius:10px;padding:14px;max-width:560px}",
		".ah-status-row{margin:4px 0;line-height:1.5}",
		".ah-status-label{color:rgba(128,128,128,.9)}",
		".ah-status-detail{word-break:break-all}",
		".ah-status-hint{color:rgba(128,128,128,.9);margin-top:8px;font-size:12px;line-height:1.5}",
		".ah-status-actions{margin-top:12px;display:flex;gap:10px;align-items:center}",
		".ah-retry{cursor:pointer}",
		".ah-brand{display:inline-flex;align-items:center;justify-content:center}",
		".ah-brand svg{width:100%;height:100%;display:block}"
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
			// 面板与侧栏行的注册时序："main" 由宿主 AppFrame 工厂声明，
			// "sidebar.panellist" 由 ui-sidebar 的 'sidebar.panel.icon' 工厂声明，
			// 都晚于本模块装载。宿主声明槽位时会通知 slots.inject 订阅者
			// （dshmarket 同款做法），因此订阅 sidebar.panellist 的首次声明，
			// 在回调内一次性注册全部分区面板与侧栏行。
			var panelsWired = false;
			ctx.slots.inject("sidebar.panellist", function () {
				if (panelsWired) return;
				panelsWired = true;
				ctx.effect(function () {
					var disposers = [];
					for (var index = 0; index < SECTIONS.length; index++) {
						var section = SECTIONS[index];
						var panelId = PANEL_PREFIX + section.id;
						disposers.push(ctx.slots.register({
							name: "main",
							key: panelId,
							locale: NS,
							inject: function () { return { t: t }; }
						}, function (sectionRef) {
							return function () {
								return createElement(HarborPanel, { t: t, lang: lang(), section: sectionRef.hash });
							};
						}(section)));
						disposers.push(ctx.slots.register({
							name: "sidebar.panellist",
							id: panelId,
							order: 2 + index,
							label: function (labelKey) {
								return function () { return t(labelKey); };
							}(section.label),
							locale: NS
						}, function () {
							return createElement("span", {
								className: "ah-brand",
								style: { width: 16, height: 16 },
								dangerouslySetInnerHTML: { __html: BRAND_SVG }
							});
						}));
					}
					return function () {
						for (var i = 0; i < disposers.length; i++) {
							if (typeof disposers[i] === "function") disposers[i]();
						}
					};
				}, "dsh-agent-harbor: section panels and sidebar rows");
			});
		} catch (error) {
			console.error("[dsh-agent-harbor] 客户端挂载失败（其余应用不受影响）：", error);
		}
	}

	exports.name = name;
	exports.inject = inject;
	exports.apply = apply;
	return module.exports;
}});
