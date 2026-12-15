/**
 * Browser MCP Bridge — Cloudflare Worker (single file, no build step, no wrangler.toml)
 *
 *   AI model  ──MCP (Streamable HTTP, JSON)──▶  Worker  ──WebSocket──▶  Firefox extension
 *
 * Setup (Cloudflare dashboard):
 *   1. Paste this file as the Worker code and deploy.
 *   2. Settings ▸ Variables and Secrets: add  MCP_SECRET = <10-digit number>   (e.g. 1234567890)
 *   3. Settings ▸ Bindings ▸ Add ▸ Durable Object:
 *        Variable name: HUB      Class: BrowserHub   (SQLite-backed)
 *   4. MCP URL for the model:   https://<your-worker>.workers.dev/mcp/<MCP_SECRET>
 *      Put the very same URL in the Firefox extension's popup.
 *
 * The Durable Object is what lets the MCP request (arriving anywhere) meet the
 * extension's WebSocket (connected somewhere else). It hibernates when idle.
 */

const SERVER_INFO = { name: "firefox-browser-bridge", version: "1.0.0" };
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
  "Controls the user's real Firefox browser through an extension. Typical loop: " +
  "browser_snapshot (lists interactive elements with refs like e12 + visible text) → act with browser_click / " +
  "browser_type / browser_select_option / browser_scroll using those refs → snapshot again (refs are invalidated by " +
  "navigation). Use browser_screenshot to look at the page or a region/element, browser_get_html / browser_get_text " +
  "to extract content, browser_evaluate for anything else. This is the user's logged-in browser: be careful with " +
  "irreversible actions (purchases, deletions, sending messages) and confirm with the user first.";

/* ───────────────────────────── tool definitions ───────────────────────────── */

const TAB = {
  type: "integer",
  description: "Tab id from browser_list_tabs. Default: the tab used last by the assistant, otherwise the active tab.",
};
const TARGET = {
  ref: { type: "string", description: 'Element ref from browser_snapshot, e.g. "e12" (preferred).' },
  selector: { type: "string", description: "CSS selector (alternative to ref). Open shadow DOM is searched too." },
  text: { type: "string", description: "Visible text / label of the element (alternative to ref and selector)." },
  index: { type: "integer", minimum: 0, description: "Which match to use if a selector matches several elements (default 0)." },
};

function tool(name, description, props = {}, required = [], hints = {}) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: props, required },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true, ...hints },
  };
}
const RO = { readOnlyHint: true, idempotentHint: true };

const TOOLS = [
  tool("browser_list_tabs", "List all open tabs (id, title, URL, which is active/current).", {}, [], RO),
  tool(
    "browser_new_tab",
    "Open a new tab (optionally at a URL). It becomes the current tab for later calls.",
    { url: { type: "string" }, active: { type: "boolean", description: "Bring it to the foreground (default true)." } }
  ),
  tool("browser_close_tab", "Close a tab.", { tabId: TAB }, [], { destructiveHint: true }),
  tool("browser_switch_tab", "Activate a tab and make it the current tab.", { tabId: { ...TAB, description: "Tab id to activate." } }, ["tabId"]),
  tool("browser_navigate", "Load a URL in a tab and wait until the page has loaded.", { url: { type: "string" }, tabId: TAB }, ["url"]),
  tool("browser_go_back", "Go back in history.", { tabId: TAB }),
  tool("browser_go_forward", "Go forward in history.", { tabId: TAB }),
  tool("browser_reload", "Reload the page.", { tabId: TAB, bypassCache: { type: "boolean" } }),
  tool(
    "browser_snapshot",
    "Best first step. Returns URL, title, scroll position, a numbered list of interactive elements (links, buttons, inputs, …) with refs you can pass to other tools, and the visible page text.",
    {
      tabId: TAB,
      viewportOnly: { type: "boolean", description: "Only elements currently visible in the viewport (default false)." },
      maxElements: { type: "integer", minimum: 1, maximum: 1000, description: "Default 250." },
      includeText: { type: "boolean", description: "Append visible page text (default true)." },
      maxTextLength: { type: "integer", description: "Max characters of page text (default 3000)." },
    },
    [],
    RO
  ),
  tool(
    "browser_get_text",
    "Get the visible text of the page or of one element (paged with offset/maxLength).",
    { tabId: TAB, ...TARGET, maxLength: { type: "integer", description: "Default 20000, max 200000." }, offset: { type: "integer" } },
    [],
    RO
  ),
  tool(
    "browser_get_html",
    "Extract HTML of the whole page or of one element. clean=true (default) strips scripts/styles/svg/comments and long data: URIs. Paged with offset/maxLength.",
    {
      tabId: TAB,
      ...TARGET,
      outer: { type: "boolean", description: "outerHTML (default) vs innerHTML." },
      clean: { type: "boolean" },
      maxLength: { type: "integer", description: "Default 50000, max 200000." },
      offset: { type: "integer" },
    },
    [],
    RO
  ),
  tool(
    "browser_screenshot",
    "Screenshot of the visible viewport, of one element (ref/selector/text — it is scrolled into view first), or of a viewport region {x,y,width,height} in CSS pixels. Returned as an image.",
    {
      tabId: TAB,
      ...TARGET,
      region: {
        type: "object",
        description: "Viewport region in CSS pixels.",
        properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } },
        required: ["x", "y", "width", "height"],
      },
      format: { type: "string", enum: ["jpeg", "png"], description: "Default jpeg." },
      quality: { type: "integer", minimum: 10, maximum: 100, description: "JPEG quality, default 80." },
      maxWidth: { type: "integer", description: "Downscale to at most this width in px (default 1280)." },
    },
    [],
    RO
  ),
  tool(
    "browser_click",
    "Click an element (ref/selector/text) or viewport coordinates (x,y). Scrolls it into view first.",
    {
      tabId: TAB,
      ...TARGET,
      x: { type: "number", description: "Viewport X in CSS px (use with y instead of a target)." },
      y: { type: "number" },
      button: { type: "string", enum: ["left", "middle", "right"] },
      doubleClick: { type: "boolean" },
    }
  ),
  tool("browser_hover", "Move the mouse over an element or coordinates (opens hover menus/tooltips).", { tabId: TAB, ...TARGET, x: { type: "number" }, y: { type: "number" } }),
  tool(
    "browser_type",
    "Type text into an input, textarea or contenteditable (target by ref/selector/text, or the focused element if none given).",
    {
      tabId: TAB,
      ...TARGET,
      text: { type: "string", description: "Text to type. (If you use text as a target, use ref or selector instead.)" },
      clear: { type: "boolean", description: "Replace existing content (default true)." },
      submit: { type: "boolean", description: "Press Enter afterwards / submit the form." },
    },
    ["text"]
  ),
  tool(
    "browser_press_key",
    'Press a key, e.g. "Enter", "Escape", "Tab", "ArrowDown", "Backspace", "a". Optionally on a target element.',
    {
      tabId: TAB,
      ref: TARGET.ref,
      selector: TARGET.selector,
      key: { type: "string" },
      ctrl: { type: "boolean" },
      shift: { type: "boolean" },
      alt: { type: "boolean" },
      meta: { type: "boolean" },
    },
    ["key"]
  ),
  tool(
    "browser_select_option",
    "Choose an option in a <select> by value or by visible label.",
    { tabId: TAB, ref: TARGET.ref, selector: TARGET.selector, value: { type: "string" }, label: { type: "string" } }
  ),
  tool(
    "browser_scroll",
    "Scroll the page. Options: direction+amount (px, or 'page'), to=top|bottom, or give a target without direction to scroll it into view. With a target AND a direction, that element's own scroll area is scrolled.",
    {
      tabId: TAB,
      ...TARGET,
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { description: "Pixels, or the string 'page' (default: one viewport)." , type: ["integer", "string"] },
      to: { type: "string", enum: ["top", "bottom"] },
    }
  ),
  tool(
    "browser_wait",
    "Wait for a fixed time (ms) or until text/selector appears (or disappears with gone=true).",
    {
      tabId: TAB,
      ms: { type: "integer", description: "Fixed delay, max 30000." },
      selector: { type: "string" },
      text: { type: "string" },
      gone: { type: "boolean" },
      timeout: { type: "integer", description: "Max wait in ms (default 10000, max 60000)." },
    },
    [],
    RO
  ),
  tool(
    "browser_evaluate",
    "Run JavaScript in the page. Provide a function BODY and use `return` for the result (async/await allowed), e.g. `return document.title`. Default runs in the extension's isolated world (full DOM access, not page variables). pageContext=true runs in the page's own world (page variables; synchronous only; may be blocked by page CSP).",
    { tabId: TAB, code: { type: "string" }, pageContext: { type: "boolean" } },
    ["code"],
    { destructiveHint: true }
  ),
];
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

/* ─────────────────────────────── helpers ─────────────────────────────── */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};
const jsonResponse = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const errResult = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const getHub = (env) => (env.HUB ? env.HUB.get(env.HUB.idFromName("main")) : null);

/* ───────────────────────────── MCP handling ───────────────────────────── */

async function handleRpc(msg, env) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return rpcError(null, -32600, "Invalid Request");
  // A response coming from the client (no method): nothing to do.
  if (msg.method === undefined && ("result" in msg || "error" in msg)) return null;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg.id, -32600, "Invalid Request");
  const isNotification = !("id" in msg);
  const id = msg.id;
  const params = msg.params || {};

  switch (msg.method) {
    case "initialize": {
      const wanted = params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(wanted) ? wanted : SUPPORTED_PROTOCOLS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      const name = params.name;
      if (!TOOL_NAMES.has(name)) return rpcError(id, -32602, `Unknown tool: ${name}`);
      return rpcResult(id, await callTool(env, name, params.arguments || {}));
    }
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "resources/templates/list":
      return rpcResult(id, { resourceTemplates: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      if (isNotification || msg.method.startsWith("notifications/")) return null;
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

async function callTool(env, name, args) {
  const hub = getHub(env);
  if (!hub) {
    return errResult(
      'Durable Object binding "HUB" is missing. In the Cloudflare dashboard: Worker ▸ Settings ▸ Bindings ▸ Add ▸ Durable Object ▸ variable name HUB, class BrowserHub.'
    );
  }
  try {
    const res = await hub.fetch("https://hub/call", { method: "POST", body: JSON.stringify({ tool: name, args }) });
    return await res.json();
  } catch (e) {
    return errResult("Bridge error: " + (e && e.message ? e.message : e));
  }
}

async function handleMcp(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method === "GET") {
    return new Response("This MCP endpoint accepts POST only.", { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });
  }
  if (request.method === "DELETE") return new Response(null, { status: 200, headers: CORS });
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: CORS });

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, -32700, "Parse error"), 400);
  }
  const batch = Array.isArray(body);
  const out = [];
  for (const msg of batch ? body : [body]) {
    const r = await handleRpc(msg, env);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202, headers: CORS });
  return jsonResponse(batch ? out : out[0]);
}

/* ───────────────────────────── Worker entry ───────────────────────────── */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/(mcp|bridge)\/([^/]+)(\/.*)?$/);
    if (!m) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      return new Response(url.pathname === "/" ? "Browser MCP Bridge is running." : "Not found", { status: url.pathname === "/" ? 200 : 404 });
    }

    const secret = String(env.MCP_SECRET || "");
    if (!/^\d{10}$/.test(secret)) {
      return jsonResponse({ error: "Server misconfigured: set the MCP_SECRET variable to a 10-digit number." }, 500);
    }
    if (!safeEqual(m[2], secret)) return new Response("Not found", { status: 404 });

    if (m[1] === "mcp") return handleMcp(request, env);

    // /bridge/<secret>/ws  (extension WebSocket)   /bridge/<secret>/status
    const hub = getHub(env);
    if (!hub) return jsonResponse({ error: 'Durable Object binding "HUB" is missing.' }, 500);
    const rest = m[3] || "";
    if (rest === "/ws" || rest === "/status") {
      const u = new URL(request.url);
      u.pathname = rest;
      return hub.fetch(new Request(u.toString(), request));
    }
    return new Response("Not found", { status: 404 });
  },
};

/* ─────────────────────────── Durable Object: hub ───────────────────────────
 * Holds the extension's WebSocket (hibernation API) and the table of MCP calls
 * waiting for an answer. While a call is waiting the object stays awake; when
 * idle it hibernates and costs (almost) nothing.
 */
export class BrowserHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.pending = new Map(); // id -> { resolve, timer }
    // The extension sends "ping" every ~20s; answered without waking the object.
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  sockets() {
    return this.state.getWebSockets();
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;

    if (path === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      for (const old of this.sockets()) {
        try {
          old.close(1000, "replaced by a newer connection");
        } catch {}
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    if (path === "/status") {
      return jsonResponse({ extensionConnected: this.sockets().length > 0, pendingCalls: this.pending.size });
    }

    if (path === "/call") {
      const { tool, args } = await request.json();
      let sock = this.sockets()[0];
      for (let i = 0; i < 24 && !sock; i++) {
        // short grace period: the extension may be reconnecting
        await new Promise((r) => setTimeout(r, 250));
        sock = this.sockets()[0];
      }
      if (!sock) {
        return jsonResponse(
          errResult("The Firefox extension is not connected. Open Firefox, make sure the Browser MCP Bridge extension is enabled and its popup shows 'متصل' (connected).")
        );
      }
      const id = crypto.randomUUID();
      const a = args || {};
      const timeoutMs = Math.min(120000, 45000 + (Number(a.timeout) || 0) + (Number(a.ms) || 0));
      const result = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          resolve(errResult(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the browser.`));
        }, timeoutMs);
        this.pending.set(id, { resolve, timer });
        try {
          sock.send(JSON.stringify({ id, tool, args: a }));
        } catch (e) {
          clearTimeout(timer);
          this.pending.delete(id);
          resolve(errResult("Could not reach the extension: " + (e && e.message ? e.message : e)));
        }
      });
      return jsonResponse(result);
    }

    return new Response("Not found", { status: 404 });
  }

  webSocketMessage(ws, message) {
    let msg;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    p.resolve(msg.ok ? msg.result : errResult(String(msg.error || "Unknown extension error")));
  }

  failAll(reason) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(errResult(reason));
      this.pending.delete(id);
    }
  }

  webSocketClose(ws) {
    try {
      ws.close();
    } catch {}
    if (this.sockets().length === 0) this.failAll("The browser extension disconnected while the command was running.");
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}
