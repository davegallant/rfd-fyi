import {
  DEFAULT_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
  dispatchPayload,
  isBearerAuthorized,
  parseErrorResponse,
  visibleTools,
} from "./_shared/mcp/protocol";
import { ALL_TOOLS } from "./_shared/mcp/tools";
import { withSecurityHeaders } from "./_shared/responses";
import type { Env } from "./_shared/topics";

/** Requests larger than this are refused before parsing; real MCP messages are a few KB. */
const MAX_BODY_BYTES = 256 * 1024;

export const MCP_CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Content-Type, Authorization, Accept, Mcp-Session-Id",
  "access-control-max-age": "86400",
};

type Context = { request: Request; env: Env };

export function isMcpEnabled(env: Env): boolean {
  const flag = env.MCP_ENABLED?.trim().toLowerCase();
  return flag !== "false" && flag !== "0";
}

function headers(extra: Record<string, string> = {}): Headers {
  return withSecurityHeaders({ ...MCP_CORS_HEADERS, "cache-control": "no-store", ...extra });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: headers({ "content-type": "application/json; charset=utf-8" }),
  });
}

export function onRequestOptions(): Response {
  return new Response(null, { status: 204, headers: headers() });
}

/** Discovery metadata, so the settings UI can show status without speaking JSON-RPC. */
export async function onRequestGet({ request, env }: Context): Promise<Response> {
  const accept = request.headers.get("accept") ?? "";
  if (accept.includes("text/event-stream")) {
    return new Response(null, {
      status: 405,
      headers: headers({ allow: "POST, OPTIONS" }),
    });
  }
  if (!isMcpEnabled(env)) return json({ enabled: false, server: SERVER_NAME });
  const authenticated = await isBearerAuthorized(request, env.MCP_AUTH_TOKEN);
  return json({
    enabled: true,
    server: SERVER_NAME,
    version: SERVER_VERSION,
    protocolVersion: DEFAULT_PROTOCOL_VERSION,
    endpoint: "/mcp",
    authenticated,
    personalToolsConfigured: Boolean(env.MCP_AUTH_TOKEN),
    tools: visibleTools(ALL_TOOLS, authenticated).map((tool) => tool.name),
  });
}

export async function onRequestPost({ request, env }: Context): Promise<Response> {
  if (!isMcpEnabled(env)) return json({ error: "MCP endpoint is disabled" }, 404);

  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return json({ error: "Request body too large" }, 413);
  }

  let payload: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ error: "Request body too large" }, 413);
    payload = JSON.parse(text);
  } catch {
    return json(parseErrorResponse(), 400);
  }

  const authenticated = await isBearerAuthorized(request, env.MCP_AUTH_TOKEN);
  const response = await dispatchPayload(payload, {
    tools: ALL_TOOLS,
    authenticated,
    toolContext: { env, now: new Date(), authenticated },
  });

  // Only notifications (e.g. notifications/initialized): accepted, no body.
  if (response === null) return new Response(null, { status: 202, headers: headers() });
  return json(response);
}
