/**
 * dsh-agent-harbor 客户端：Harbor 控制台以分区形式集成进 DSH 侧栏。
 * - 顶部品牌行「Agent Harbor」带品牌 H 标识（内联 SVG），指向项目推进；
 * - 其下 8 个分区行（项目推进/运行总览/待处理/聊天/Agent 与模型/Skill 与
 *   MCP/导入与同步/系统设置）为纯文字，无重复图标；
 * - 面板 iframe 走同源代理 /harbor/#<分区>，桌面 dsh-app://app 与 dsh web
 *   http 外壳都同源；代理不可用时回退直连侧车（frame-ancestors 已放行）。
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
	var BRAND_PANEL_ID = "agent-harbor";
	var PANEL_PREFIX = "agent-harbor-";
	var name = NS;
	var inject = ["slots", "locale"];

	var dicts = {
		zh: {
			sec_projects: "项目推进", runs: "运行总览", attention: "待处理", chat: "聊天",
			sec_models: "Agent 与模型", skillsmcp: "Skill 与 MCP",
			imports: "导入与同步", settings: "系统设置",
			title: "Agent Harbor 控制台", loading: "正在连接 Harbor 侧车…",
			notRunning: "Harbor 侧车未运行", retry: "重试", mode: "模式",
			runtime: "DSH Runtime（模型调用全部经 DSH）", fleet: "Fleet（编排其他 agent）",
			detail: "说明", restarts: "已自动重启次数",
			hint: "侧车由本插件自动拉起；首次启动需要本机可用 harbor 命令（pipx install agent-harbor）。"
		},
		en: {
			sec_projects: "Projects", runs: "Runs", attention: "Attention", chat: "Chat",
			sec_models: "Agents & Models", skillsmcp: "Skills & MCP",
			imports: "Imports & Sync", settings: "Settings",
			title: "Agent Harbor console", loading: "Connecting to the Harbor sidecar…",
			notRunning: "Harbor sidecar is not running", retry: "Retry", mode: "Mode",
			runtime: "DSH Runtime (all model calls via DSH)", fleet: "Fleet (orchestrate other agents)",
			detail: "Detail", restarts: "Automatic restarts",
			hint: "The sidecar is started by this plugin; the first start needs a usable harbor command (pipx install agent-harbor)."
		}
	};

	// 品牌标识（泊位 H）内联 SVG；侧栏品牌行使用。
	var BRAND_SVG = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 96 96\" aria-hidden=\"true\"><g fill=\"none\" stroke=\"#2c4a9e\" stroke-linecap=\"round\"><path d=\"M25.4 25.4V70.4\" stroke-width=\"8.1\"/><path d=\"M70.4 25.4V70.4\" stroke-width=\"8.1\"/><path d=\"M25.4 47.9H70.4\" stroke-width=\"6.3\"/></g><circle cx=\"70.4\" cy=\"25.4\" r=\"6.8\" fill=\"#2c4a9e\"/><circle cx=\"25.4\" cy=\"70.4\" r=\"6.8\" fill=\"#2c4a9e\"/><circle cx=\"70.4\" cy=\"70.4\" r=\"6.8\" fill=\"#2c4a9e\"/><circle cx=\"25.4\" cy=\"25.4\" r=\"6.8\" fill=\"#7a5fc7\"/></svg>";

	// Harbor 的一级分区（与 shell.js hash 路由一致）。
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
		var detail = (props.status.sidecar && (props.status.sidecar.note || props.status.sidecar.detail)) || "";
		var rows = [
			createElement("div", { key: "mode", className: "ah-status-row" },
				createElement("span", { className: "ah-status-label" }, props.t("mode") + "："),
				createElement("span", null, props.t(props.status.mode))),
			createElement("div", { key: "state", className: "ah-status-row" },
				createElement("span", { className: "ah-status-label" },
					(props.status.sidecar && props.status.sidecar.state === "running"
						? props.t("running") : props.t("notRunning")) +
					(props.status.sidecar && props.status.sidecar.restarts > 0
						? " · " + props.t("restarts") + " " + props.status.sidecar.restarts : "")))
		];
		if (detail) rows.push(createElement("div", { key: "detail", className: "ah-status-row ah-status-detail" },
			createElement("span", { className: "ah-status-label" }, props.t("detail") + "："),
			createElement("span", null, detail)));
		rows.push(createElement("div", { key: "hint", className: "ah-status-hint" }, props.t("hint")));
		rows.push(createElement("div", { key: "actions", className: "ah-status-actions" },
			createElement("button", { type: "button", className: "ah-retry", onClick: props.onRetry }, props.t("retry"))));
		return createElement("div", { className: "ah-status-card " + props.lang }, rows);
	}

	function HarborPanel(props) {
		var t = props.t;
		var lang = props.lang;
		var section = props.section;
		var pair = useState(null);
		var status = pair[0];
		var setStatus = pair[1];
		var load = useState(0);
		var attempt = load[0];
		var setAttempt = load[1];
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
					.catch(function () { if (alive) timer = setTimeout(poll, 5000); });
			};
			poll();
			return function () { alive = false; if (timer) clearTimeout(timer); };
		}, [attempt]);

		if (!status) {
			return createElement("div", { className: "ah-panel " + lang },
				createElement("div", { className: "ah-status-card" },
					createElement("div", { className: "ah-status-row" }, t("loading"))));
		}
		var sidecar = status.sidecar || {};
		if (sidecar.state === "running") {
			var base = status.proxy ? "/harbor" : (sidecar.url || "").replace(/\/$/, "");
			if (base) {
				var frameSrc = base + "/" + section;
				return createElement("div", { className: "ah-panel ah-panel-embed " + lang },
					createElement("iframe", {
						key: frameSrc, src: frameSrc, title: t("title"), className: "ah-frame"
					}));
			}
		}
		return createElement("div", { className: "ah-panel " + lang },
			createElement("div", { className: "ah-status-head" }, t("title")),
			createElement(StatusCard, { status: status, t: t, lang: lang,
				onRetry: function () { setAttempt(attempt + 1); } }));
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
		".ah-status-actions{margin-top:12px}",
		".ah-retry{cursor:pointer}",
		// 品牌行用 H 标识；分区行只有透明 16px 占位（与官方面板行的图标槽
		// 同宽，文字才能对齐），不加任何颜色或底纹，外观交给宿主原生样式。
		".ah-brand,.ah-spacer{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}",
		".ah-brand svg{width:100%;height:100%;display:block}",
		"button:has(.ah-brand){color:#7a5fc7!important}",
		// 折叠：箭头视觉上落在文字之后（宿主把我们的 glyph 放在文字前，
		// 故绝对定位到按钮右端），点击切换 body class 显隐 8 个分区行。
		"button:has(.ah-brand){color:#7a5fc7!important}",
		".ah-fold{border:0;background:none;cursor:pointer;color:#7a5fc7;font-size:12px;line-height:1;padding:0 2px;margin-left:auto;transform:rotate(90deg);transition:transform .15s;flex:none}",
		"body.ah-sections-collapsed .ah-fold{transform:rotate(0deg)}",
		"body.ah-sections-collapsed button:has([data-ah-section]){display:none!important}",
		".ah-brand-head{display:inline-flex;align-items:center}"
	].join("");

	var FOLD_KEY = "dsh-agent-harbor-folded";

	function folded() {
		try { return localStorage.getItem(FOLD_KEY) === "1"; }
		catch (error) { return false; }
	}

	function setFolded(value) {
		document.body.classList.toggle("ah-sections-collapsed", value);
		try { localStorage.setItem(FOLD_KEY, value ? "1" : "0"); }
		catch (error) { /* 无存储权限时仅本次生效 */ }
	}

	// 折叠箭头挂在宿主品牌行的文字之后（宿主自渲染文字，我们只能事后插入）。
	// 用事件委托，箭头可随宿主重渲染反复插入而不丢事件。
	function installFoldControl() {
		var row = document.querySelector('button[aria-label="Agent Harbor"]');
		if (!row || row.querySelector(".ah-fold")) return false;
		var title = row.querySelector('[class*="panelTitle"]');
		if (!title) return false;   // 文字还没渲染，等下一次观察
		var button = document.createElement("button");
		button.type = "button";
		button.className = "ah-fold";
		button.textContent = "›";
		button.title = "展开/收起 Harbor 分区";
		button.setAttribute("aria-label", "展开或收起 Harbor 分区");
		button.addEventListener("click", function (event) {
			event.stopPropagation();
			setFolded(!folded());
		});
		title.insertAdjacentElement("afterend", button);
		return true;
	}

	// 宿主异步渲染品牌行文字，用 MutationObserver 等待其出现后插入箭头。
	function watchFoldControl() {
		if (installFoldControl()) return;
		var observer = new MutationObserver(function () {
			if (installFoldControl()) observer.disconnect();
		});
		observer.observe(document.body, { childList: true, subtree: true });
	}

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
			setFolded(folded());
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
			// 槽位时序："main" 由宿主 AppFrame 声明、"sidebar.panellist" 由
			// ui-sidebar 工厂声明，都晚于本模块装载；订阅声明通知后再注册。
			var wired = false;
			ctx.slots.inject("sidebar.panellist", function () {
				if (wired) return;
				wired = true;
				ctx.effect(function () {
					var disposers = [];
					var rows = [{ id: BRAND_PANEL_ID, hash: "#/projects", label: null, order: 1 }]
						.concat(SECTIONS.map(function (section, index) {
							return { id: PANEL_PREFIX + section.id, hash: section.hash,
								label: section.label, order: 2 + index };
						}));
						// 品牌行由宿主渲染文字，插入折叠箭头需等 DOM 就位。
						watchFoldControl();
						rows.forEach(function (item) {
							disposers.push(ctx.slots.register({
								name: "main", key: item.id, locale: NS,
								inject: function () { return { t: t }; }
							}, function (hash) {
								return function () {
									return createElement(HarborPanel, { t: t, lang: lang(), section: hash });
								};
							}(item.hash)));
							disposers.push(ctx.slots.register({
								name: "sidebar.panellist", id: item.id, order: item.order,
								label: item.label ? function (key) {
									return function () { return t(key); };
								}(item.label) : "Agent Harbor",
								locale: NS
							}, function (isBrand) {
								return function (owner) {
								if (isBrand) {
									// glyph 槽只放 16px 品牌 H ——与官方行的图标完全同槽，
									// 文字自然对齐；折叠箭头绝对定位到按钮右端（文字之后）。
									return createElement("span", { className: "ah-brand",
										style: { width: (owner && owner.size) || 16, height: (owner && owner.size) || 16 },
										dangerouslySetInnerHTML: { __html: BRAND_SVG } });
								}
									// data-ah-section 给折叠 CSS 用；图标槽保持透明 16px 对齐。
									return createElement("span", { className: "ah-spacer",
										"data-ah-section": "true", "aria-hidden": "true" });
								};
							}(item.label === null)));
						});
					return function () {
						disposers.forEach(function (dispose) {
							if (typeof dispose === "function") dispose();
						});
					};
				}, "dsh-agent-harbor: brand + section panels and rows");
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
