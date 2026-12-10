/**
 * Minimal MCP (Model Context Protocol) server over Streamable HTTP, written
 * against Web-standard Request/Response so it runs unchanged on Cloudflare
 * Pages and under `wrangler pages dev`. Stateless: no session IDs are issued
 * and every POST is answered with a single JSON body (never an SSE stream),
 * which the Streamable HTTP transport allows.
 */

export const SERVER_NAME = "rfd-fyi";
export const SERVER_VERSION = "1.0.0";
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
/** Versions whose wire format this server speaks; a client asking for one of these gets it echoed back. */
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export const PERSONAL_AUTH_MESSAGE =
  "Authentication required: configure MCP_AUTH_TOKEN and pass Authorization: Bearer <token>";

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: { code: number; message: string; data?: unknown };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

// --- Tool argument schemas -------------------------------------------------

type PrimitiveType = "string" | "number" | "integer" | "boolean" | "array";

export interface PropertySchema {
  type: PrimitiveType | PrimitiveType[];
  description: string;
  enum?: readonly string[];
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  default?: unknown;
  items?: { type: "string" };
}

export interface ObjectSchema {
  type: "object";
  properties: Record<string, PropertySchema>;
  required?: string[];
  additionalProperties?: false;
}

export interface TextContent {
  type: "text";
  text: string;
}

export interface ToolResult {
  content: TextContent[];
  isError?: boolean;
}

export interface ToolDefinition<Ctx = unknown> {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
  /** Personal tools need a configured MCP_AUTH_TOKEN and a matching bearer token. */
  personal: boolean;
  handler(args: Record<string, unknown>, context: Ctx): Promise<ToolResult>;
}

/** Thrown by handlers for bad arguments the schema cannot express; surfaced as -32602. */
export class InvalidParamsError extends Error {}

export function textResult(text: string, isError = false): ToolResult {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

type ArgsOutcome = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

function matchesType(value: unknown, type: PrimitiveType, schema: PropertySchema): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value) && (!schema.items || value.every((item) => typeof item === schema.items?.type));
  }
}

/**
 * Validates tool arguments against the advertised schema and applies defaults.
 * `null` is treated as "not supplied", because model-driven clients often send
 * it for optional arguments they mean to leave out.
 */
export function validateArguments(schema: ObjectSchema, input: unknown): ArgsOutcome {
  if (input !== undefined && input !== null && (typeof input !== "object" || Array.isArray(input))) {
    return { ok: false, error: "arguments must be an object" };
  }
  const args = (input ?? {}) as Record<string, unknown>;
  const value: Record<string, unknown> = {};

  for (const key of Object.keys(args)) {
    if (!(key in schema.properties)) return { ok: false, error: `unknown argument: ${key}` };
  }

  for (const [key, property] of Object.entries(schema.properties)) {
    const raw = args[key];
    if (raw === undefined || raw === null) {
      if (schema.required?.includes(key)) return { ok: false, error: `missing required argument: ${key}` };
      if (property.default !== undefined) value[key] = structuredClone(property.default);
      continue;
    }

    const types = Array.isArray(property.type) ? property.type : [property.type];
    if (!types.some((type) => matchesType(raw, type, property))) {
      const expected = types.map((type) => type === "array" && property.items ? `array of ${property.items.type}` : type);
      return { ok: false, error: `${key} must be ${expected.join(" or ")}` };
    }
    if (property.enum && !property.enum.includes(raw as string)) {
      return { ok: false, error: `${key} must be one of: ${property.enum.join(", ")}` };
    }
    if (typeof raw === "number") {
      if (property.minimum !== undefined && raw < property.minimum) return { ok: false, error: `${key} must be >= ${property.minimum}` };
      if (property.maximum !== undefined && raw > property.maximum) return { ok: false, error: `${key} must be <= ${property.maximum}` };
    }
    if (typeof raw === "string" && property.maxLength !== undefined && raw.length > property.maxLength) {
      return { ok: false, error: `${key} must be at most ${property.maxLength} characters` };
    }
    value[key] = raw;
  }

  return { ok: true, value };
}

// --- Auth ------------------------------------------------------------------

/**
 * Compares two secrets without leaking where they differ or how long the
 * expected one is: both sides are hashed to a fixed length first.
 */
export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const leftBytes = new Uint8Array(left);
  const rightBytes = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  const match = header?.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

/** True only when a token is configured and the request carries it. */
export async function isBearerAuthorized(request: Request, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const provided = bearerToken(request);
  if (provided === null) return false;
  return constantTimeEqual(provided, expected);
}

// --- JSON-RPC dispatch ------------------------------------------------------

export interface DispatchContext<Ctx> {
  tools: ToolDefinition<Ctx>[];
  /** Whether this request may call personal tools. */
  authenticated: boolean;
  toolContext: Ctx;
}

function failure(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } };
}

function success(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/** Tools this caller can see and call. */
export function visibleTools<Ctx>(tools: ToolDefinition<Ctx>[], authenticated: boolean): ToolDefinition<Ctx>[] {
  return tools.filter((tool) => !tool.personal || authenticated);
}

/**
 * Handles one JSON-RPC message. Returns `null` for notifications (no `id`),
 * which get no response body.
 */
export async function dispatchMessage<Ctx>(message: unknown, context: DispatchContext<Ctx>): Promise<JsonRpcResponse | null> {
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return failure(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
  }
  const request = message as Record<string, unknown>;
  const hasId = "id" in request;
  const id = hasId && isValidId(request.id) ? request.id : null;

  if (request.jsonrpc !== "2.0" || typeof request.method !== "string" || (hasId && !isValidId(request.id))) {
    return failure(id, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request");
  }
  // A message without an id is a notification: act on it, never answer it.
  if (!hasId) return null;

  const params = request.params;
  if (params !== undefined && (typeof params !== "object" || params === null)) {
    return failure(id, JSON_RPC_ERRORS.INVALID_PARAMS, "params must be an object");
  }

  switch (request.method) {
    case "initialize": {
      const requested = (params as Record<string, unknown> | undefined)?.protocolVersion;
      const protocolVersion = typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      return success(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: "RedFlagDeals hot deals cached by rfd-fyi. Personal monitor tools appear only with a valid bearer token.",
      });
    }
    case "ping":
      return success(id, {});
    case "tools/list":
      return success(id, {
        tools: visibleTools(context.tools, context.authenticated).map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
    case "tools/call":
      return callTool(id, params as Record<string, unknown> | undefined, context);
    default:
      return failure(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${request.method}`);
  }
}

async function callTool<Ctx>(
  id: JsonRpcId,
  params: Record<string, unknown> | undefined,
  context: DispatchContext<Ctx>,
): Promise<JsonRpcResponse> {
  const name = params?.name;
  if (typeof name !== "string" || !name) {
    return failure(id, JSON_RPC_ERRORS.INVALID_PARAMS, "tools/call requires a tool name");
  }
  const tool = context.tools.find((candidate) => candidate.name === name);
  if (!tool) return failure(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${name}`);

  // Reported as a tool error rather than a protocol error so the model sees
  // the message and can tell the user what to configure.
  if (tool.personal && !context.authenticated) return success(id, textResult(PERSONAL_AUTH_MESSAGE, true));

  const args = validateArguments(tool.inputSchema, params?.arguments);
  if (!args.ok) return failure(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid arguments for ${name}: ${args.error}`);

  try {
    return success(id, await tool.handler(args.value, context.toolContext));
  } catch (error) {
    if (error instanceof InvalidParamsError) {
      return failure(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Invalid arguments for ${name}: ${error.message}`);
    }
    const message = error instanceof Error ? error.message : String(error);
    return success(id, textResult(`Error running ${name}: ${message}`, true));
  }
}

/**
 * Handles a parsed POST body: a single message or a batch. Returns `null` when
 * nothing needs answering (only notifications), which maps to HTTP 202.
 */
export async function dispatchPayload<Ctx>(
  payload: unknown,
  context: DispatchContext<Ctx>,
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return failure(null, JSON_RPC_ERRORS.INVALID_REQUEST, "Invalid Request: empty batch");
    const responses: JsonRpcResponse[] = [];
    for (const message of payload) {
      const response = await dispatchMessage(message, context);
      if (response) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return dispatchMessage(payload, context);
}

export function parseErrorResponse(): JsonRpcFailure {
  return failure(null, JSON_RPC_ERRORS.PARSE_ERROR, "Parse error");
}
