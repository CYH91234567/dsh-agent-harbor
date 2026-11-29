/**
 * 宿主准入门：插件路由不被宿主自动认证，逐请求先过 connection 的
 * requestRejection（旧宿主）或 admit（0.2.3+）检查；门缺失或异常一律拒绝
 * （fail-closed）。状态响应统一形状由 sendJson 提供。
 */

export function sendJson(response: any, status: number, payload: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

export function admitGate(ctx: any, request: any): number | undefined {
  let connection: any;
  try {
    connection = ctx.get?.('connection');
  } catch {
    return 403;
  }
  if (!connection) return undefined;   // 无 connection 服务的宿主：与 dshmarket 同语义放行
  try {
    if (typeof connection.requestRejection === 'function') {
      const status = connection.requestRejection(request);
      return typeof status === 'number' ? status : undefined;
    }
    if (typeof connection.admit === 'function') {
      const host = request.headers.host ?? 'localhost';
      const answer = connection.admit({
        method: request.method ?? 'GET',
        headers: request.headers,
        socket: request.socket,
        url: new URL(request.url ?? '/', `http://${host}`).href,
      });
      if (answer && typeof answer.rejection === 'number') return answer.rejection;
      return answer === undefined ? 403 : undefined;
    }
  } catch {
    return 403;
  }
  return undefined;
}
