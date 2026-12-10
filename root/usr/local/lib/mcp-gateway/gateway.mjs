// Secret-path gateway in front of Playwright MCP.
//
// Playwright MCP has no authentication of its own and always serves /mcp, so
// it listens only on container loopback. This gateway is the only thing that
// reaches it from outside: it listens on MCP_PORT (default 3002) and forwards
//
//   /<MCP_SECRET_PATH>/<rest>  ->  http://127.0.0.1:<MCP_INTERNAL_PORT>/<rest>
//
// Every other request gets a plain 404. Responses are streamed unbuffered so
// Streamable HTTP (SSE) works, and there is no idle timeout on open streams.
// No dependencies beyond Node's standard library.

import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const TAG = "[mcp-gateway]";

const secret = (process.env.MCP_SECRET_PATH || "").replace(/^\/+|\/+$/g, "");
const listenPort = Number(process.env.MCP_PORT || 3002);
const listenHost = process.env.MCP_BIND || "0.0.0.0";
const upstreamPort = Number(process.env.MCP_INTERNAL_PORT || 8931);
const maxBodyBytes = Number(process.env.MCP_MAX_BODY_BYTES || 10 * 1024 * 1024);

if (!/^[A-Za-z0-9_-]{24,128}$/.test(secret)) {
  console.error(`${TAG} MCP_SECRET_PATH must be 24-128 chars of [A-Za-z0-9_-]; refusing to start.`);
  process.exit(1);
}
for (const [name, port] of [["MCP_PORT", listenPort], ["MCP_INTERNAL_PORT", upstreamPort]]) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`${TAG} ${name} is not a valid port; refusing to start.`);
    process.exit(1);
  }
}

const secretBuf = Buffer.from(secret);

function secretMatches(segment) {
  const candidate = Buffer.from(segment);
  return candidate.length === secretBuf.length && timingSafeEqual(candidate, secretBuf);
}

// Hop-by-hop headers are connection-specific and must not be forwarded.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function forwardableHeaders(raw) {
  const extra = String(raw.connection || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!HOP_BY_HOP.has(key) && !extra.includes(key)) out[key] = value;
  }
  return out;
}

function reply(res, status, text) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(`${text}\n`);
}

const upstreamAgent = new http.Agent({ keepAlive: true });

const server = http.createServer((req, res) => {
  // req.url is the raw request target, e.g. "/<secret>/mcp?x=1".
  const target = req.url || "";
  const slash = target.startsWith("/") ? target.indexOf("/", 1) : -1;
  if (slash < 0 || !secretMatches(target.slice(1, slash))) {
    reply(res, 404, "Not Found");
    return;
  }

  const declaredLength = Number(req.headers["content-length"] || 0);
  if (declaredLength > maxBodyBytes) {
    reply(res, 413, "Payload Too Large");
    req.resume();
    return;
  }

  const headers = forwardableHeaders(req.headers);
  // Playwright MCP only answers requests whose Host is loopback.
  headers.host = `localhost:${upstreamPort}`;
  const peer = req.socket.remoteAddress || "";
  headers["x-forwarded-for"] = req.headers["x-forwarded-for"]
    ? `${req.headers["x-forwarded-for"]}, ${peer}`
    : peer;

  const upstream = http.request(
    {
      host: "127.0.0.1",
      port: upstreamPort,
      method: req.method,
      path: target.slice(slash),
      headers,
      agent: upstreamAgent,
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, forwardableHeaders(upRes.headers));
      res.flushHeaders();
      upRes.pipe(res);
      upRes.on("aborted", () => res.destroy());
      upRes.on("error", () => res.destroy());
    },
  );

  upstream.on("error", (err) => {
    console.error(`${TAG} upstream error: ${err.code || err.message}`);
    reply(res, 502, "Bad Gateway");
  });

  let received = 0;
  req.on("data", (chunk) => {
    received += chunk.length;
    if (received > maxBodyBytes) {
      upstream.destroy();
      reply(res, 413, "Payload Too Large");
      req.destroy();
    }
  });
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);

  // Client went away mid-stream: drop the upstream request too.
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
});

// Streamable HTTP keeps GET/SSE streams open indefinitely.
server.requestTimeout = 0;
server.timeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.on("clientError", (_err, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  else socket.destroy();
});

server.listen(listenPort, listenHost, () => {
  // Never log the secret.
  console.log(`${TAG} listening on ${listenHost}:${listenPort}, forwarding /<MCP_SECRET_PATH>/ to 127.0.0.1:${upstreamPort}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
