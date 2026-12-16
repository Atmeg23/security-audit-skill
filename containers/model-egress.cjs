"use strict";

const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { spawn } = require("node:child_process");

const providers = {
  openai: { hostname: "api.openai.com", variable: "OPENAI_BASE_URL", suffix: "/v1",
    inference: new Set(["/v1/responses", "/v1/chat/completions"]) },
  anthropic: { hostname: "api.anthropic.com", variable: "ANTHROPIC_BASE_URL", suffix: "",
    inference: new Set(["/v1/messages", "/v1/messages/count_tokens"]) },
};

function allowsRequest(provider, method, target) {
  const [pathname] = target.split("?", 1);
  if (method === "POST") return provider.inference.has(pathname);
  return method === "GET" && /^\/v1\/models(?:\/[A-Za-z0-9._:-]+)?$/.test(pathname)
    && !pathname.endsWith("/.") && !pathname.endsWith("/..");
}

function startHost(socketPath, provider) {
  const hopHeaders = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
    "te", "trailer", "transfer-encoding", "upgrade", "host"];
  const filterHeaders = (headers) => {
    const drop = new Set([...hopHeaders, ...(headers.connection || "").toLowerCase().split(",").map((name) => name.trim())]);
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !drop.has(name)));
  };
  const server = http.createServer((request, response) => {
    if (!allowsRequest(provider, request.method, request.url)) {
      response.writeHead(403).end();
      return;
    }
    const upstream = https.request({
      hostname: provider.hostname,
      port: 443,
      method: request.method,
      path: request.url,
      headers: filterHeaders(request.headers),
      rejectUnauthorized: true,
    }, (reply) => {
      response.writeHead(reply.statusCode, filterHeaders(reply.headers));
      reply.on("error", () => response.destroy());
      reply.pipe(response);
    });
    upstream.setTimeout(300000, () => upstream.destroy());
    upstream.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    request.on("error", () => upstream.destroy());
    response.on("close", () => { if (!response.writableEnded) upstream.destroy(); });
    request.pipe(upstream);
  });
  server.on("connect", (_, socket) => socket.destroy());
  server.on("upgrade", (_, socket) => socket.destroy());
  server.listen(socketPath);
}

function startContainer(socketPath, provider, command) {
  if (!command.length) throw new Error("missing container command");
  const server = net.createServer((client) => {
    const upstream = net.createConnection(socketPath);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.end());
    client.pipe(upstream).pipe(client);
  });
  server.listen(0, "127.0.0.1", () => {
    const env = { ...process.env, [provider.variable]: `http://127.0.0.1:${server.address().port}${provider.suffix}` };
    const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
    child.on("error", (error) => {
      process.stderr.write(`model relay: ${error.message}\n`);
      process.exit(1);
    });
    for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
    child.on("exit", (code, signal) => process.exit(code ?? (signal === "SIGINT" ? 130 : 143)));
  });
}

if (require.main === module) {
  const [mode, socketPath, providerName, ...command] = process.argv.slice(2);
  if (!["host", "container"].includes(mode) || !socketPath || !Object.hasOwn(providers, providerName)) {
    throw new Error("expected host or container mode, socket path, and a supported model provider");
  }
  const provider = providers[providerName];
  if (mode === "host") startHost(socketPath, provider);
  else startContainer(socketPath, provider, command);
}

module.exports = { allowsRequest, providers };
