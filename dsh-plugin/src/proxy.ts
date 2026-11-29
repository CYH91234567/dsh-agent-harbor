/**
 * /harbor/ 同源代理：把 Harbor 控制台挂进 DSH 外壳自身来源。
 *
 * 桌面外壳窗口 origin 是 dsh-app://app，其 app 协议处理器把未认领路径转发到
 * 宿主 webServer；web 外壳本来就同源。因此 iframe 指向 /harbor/… 在两种外壳
 * 下都与外壳同源——不依赖 frame-ancestors 与混合内容豁免（桌面端直接嵌回环
 * iframe 会因来源不被 harbor 的 CSP 覆盖而白屏，这正是本代理存在的原因）。
 *
 * 响应体改写：Harbor 前端引用有限的根绝对路径清单（/api/*、既列静态资源、
 * /fonts/*），统一改写到 /harbor/ 前缀。改写按精确清单匹配，不做盲改——
 * hash 深链（#/p/…/evidence/…）与路径比较逻辑不动。frame-ancestors 段从
 * 响应头移除（同源嵌帧无需该段，也避免外壳来源差异再出拦截）。
 *
 * 会话自举：harbor 的写端点要求会话 Cookie（本机回环同样要过 browser_auth）。
 * 代理首次转发前先向侧车要一次 Set-Cookie 并缓存，之后逐请求注入——前端不必
 * 自行处理 400 会话引导。
 */
import { request as httpRequest } from 'node:http';

export interface ProxyDeps {
  gate: (request: any) => number | undefined;
  /** 侧车基址（http://127.0.0.1:<port>）；null = 侧车未运行。 */
  sidecarBase: () => string | null;
}

const PREFIX = '/harbor/';
// 注册路径不带尾斜杠：宿主 match() 用 `pathname.startsWith(prefix + '/')`，
// 带尾斜杠会被拼成 '/harbor//' 而永不命中；只有裸 '/harbor/' 恰好相等才匹配。
const ROUTE_PATH = '/harbor';

// Harbor 前端引用的根绝对路径清单（web/ 目录全量枚举，见 PLUGIN_PLAN §代理）。
// api/ 之外全部是静态资源文件名；fonts/ 是目录。
const REWRITE_ROOTS = 'api/|i18n\\.js|favicon\\.ico|style\\.css|splash\\.js|splash\\.css|'
  + 'skillsmcp\\.css|shell\\.js|shell\\.css|settings\\.js|settings\\.css|portal\\.js|'
  + 'portal\\.css|mobile\\.js|mobile\\.css|imports\\.css|harbor-mark\\.svg|fonts/|'
  + 'chat\\.js|chat\\.css';
const REWRITE = new RegExp('([\\(\\"\'])\\/(' + REWRITE_ROOTS + ')', 'g');

/** text 类响应体需要改写；JSON 数据载荷不改（其中可能出现非 URL 的 "/api/" 串）。 */
function isRewritable(contentType: string): boolean {
  return /^(text\/html|text\/css|application\/javascript|text\/javascript|text\/plain)\b/i
    .test(contentType);
}

function rewriteBody(body: string, contentType: string): string {
  let rewritten = body.replace(REWRITE, (match, quote: string, rest: string) => quote + '/harbor/' + rest);
  // 只在 HTML 文档里做面板集成：DSH 侧栏的 8 个分区行已是导航，iframe 内
  // 隐藏 Harbor 自带的 .sidebar，内容区占满面板。
  if (/text\/html/i.test(contentType)) {
    // 直接给 aside 加 hidden —— Harbor CSS 的 [hidden]{display:none!important}
    // 比 .sidebar{display:flex} 优先，稳定隐藏。
    rewritten = rewritten.replace('<aside class="sidebar">', '<aside class="sidebar" hidden>');
    // DSH 自己管理账户：Harbor 独立部署时的「我」头像占位在内嵌面板里无意义，
    // 通过 hidden 隐藏（保留 DOM，不破坏任何点击事件绑定）。
    rewritten = rewritten.replace('<span class="avatar">我</span>',
      '<span class="avatar" hidden title="账户由 DSH 管理">我</span>');
    // 内嵌面板里也不需要「完全关闭服务」——DSH 退出时由插件回收侧车。
    rewritten = rewritten.replace(/<button class="desk-shutdown" id="shutdown-service"/g,
      '<button class="desk-shutdown" id="shutdown-service" hidden');
  }
  // shell.css 的 .shell{margin-left:242px} 会让内容区在面板中留出被隐藏侧栏的空白。
  // 改写 CSS 响应体（比注入 style 更可靠）：归零 margin 和 box-shadow。
  if (/text\/css/i.test(contentType)) {
    rewritten = rewritten
      .replace(/margin-left:\s*(?:242|205|64)px/gi, 'margin-left:0');
    // 头像/关机键已加 hidden 属性，补 !important 规则兜底任意 display 覆盖。
    rewritten += '\n.avatar[hidden],.desk-shutdown[hidden]{display:none!important}';
  }
  return rewritten;
}

/** 移除 CSP 的 frame-ancestors 段：同源嵌帧不需要它。 */
function stripFrameAncestors(value: string): string {
  return value.replace(/frame-ancestors[^;]*;?/i, '').replace(/;;+/g, ';');
}

export function registerProxyRoute(ctx: any, webServer: any, deps: ProxyDeps): boolean {
  let cookie: string | null = null;

  /** 向侧车要一次会话 Cookie（任一受 browser_auth 保护的端点都会 400+Set-Cookie）。 */
  const bootstrapCookie = (base: string): Promise<string | null> => new Promise((resolve) => {
    const req = httpRequest(base + 'api/models', { method: 'GET' }, (res) => {
      const raw = res.headers['set-cookie'] ?? [];
      for (const entry of raw) {
        if (entry.startsWith('harbor=')) { resolve(entry.split(';')[0]); return; }
      }
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });

  const forward = (request: any, response: any) => {
    const base = deps.sidecarBase();
    if (!base) {
      response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'Harbor 侧车未运行；请稍后重试或查看插件面板' }));
      return;
    }
    const innerPath = request.url.slice(PREFIX.length - 1) || '/';
    const send = async () => {
      let cookieValue = cookie;
      if (cookieValue === null && request.method === 'GET') {
        cookieValue = await bootstrapCookie(base);
        if (cookieValue) cookie = cookieValue;
      }
      const headers: Record<string, string | number> = {};
      for (const [name, value] of Object.entries(request.headers ?? {})) {
        const lower = name.toLowerCase();
        if (['host', 'connection', 'content-length', 'origin', 'cookie'].includes(lower)) continue;
        if (value === undefined) continue;
        headers[name] = Array.isArray(value) ? value.join(', ') : String(value);
      }
      if (request.method === 'POST') {
        // harbor 写端点的来源契约：Origin 必须是侧车自身 + X-Harbor 标记。
        headers['Origin'] = base.replace(/\/$/, '');
        headers['X-Harbor'] = '1';
      }
      if (cookieValue) headers['Cookie'] = cookieValue;
      const proxied = httpRequest(base + innerPath, {
        method: request.method,
        headers,
      }, (upstream) => {
        const contentType = String(upstream.headers['content-type'] ?? '');
        const rewrite = isRewritable(contentType);
        const outHeaders: Record<string, string | number> = {};
        for (const [name, value] of Object.entries(upstream.headers)) {
          const lower = name.toLowerCase();
          if (['content-length', 'transfer-encoding', 'connection'].includes(lower)) continue;
          if (lower === 'content-security-policy' && typeof value === 'string') {
            outHeaders[name] = stripFrameAncestors(value);
            continue;
          }
          outHeaders[name] = Array.isArray(value) ? value.join(', ') : String(value);
        }
        if (!rewrite) {
          response.writeHead(upstream.statusCode ?? 502, outHeaders);
          upstream.pipe(response);
          return;
        }
        const chunks: Buffer[] = [];
        upstream.on('data', (piece: Buffer) => chunks.push(piece));
        upstream.on('end', () => {
          const body = rewriteBody(Buffer.concat(chunks).toString('utf-8'), contentType);
          outHeaders['Content-Length'] = Buffer.byteLength(body);
          response.writeHead(upstream.statusCode ?? 502, outHeaders);
          response.end(body);
        });
        upstream.on('error', () => response.end());
      });
      proxied.on('error', () => {
        if (!response.headersSent) {
          response.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: 'Harbor 侧车连接失败' }));
        } else {
          response.end();
        }
      });
      request.pipe(proxied);
    };
    void send().catch(() => {
      if (!response.headersSent) {
        response.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: 'Harbor 代理转发失败' }));
      }
    });
  };

  try {
    webServer.register({
      kind: 'prefix',
      path: ROUTE_PATH,
      handler: (request: any, response: any) => {
        const rejected = deps.gate(request);
        if (rejected !== undefined) {
          response.writeHead(rejected, { 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: rejected === 401 ? '需要先登录 DSH' : '请求被拒绝' }));
          return;
        }
        if (request.url === ROUTE_PATH) {
          // 裸 /harbor 重定向到带斜杠形式（相对引用与 hash 路由保持一致）。
          response.writeHead(302, { Location: PREFIX });
          response.end();
          return;
        }
        forward(request, response);
      },
    });
    return true;
  } catch (error) {
    console.warn('[dsh-agent-harbor] 代理路由注册失败（回退为直连内嵌）：',
      error instanceof Error ? error.message : String(error));
    return false;
  }
}
