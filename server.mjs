import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const MAX_API = "https://platform-api2.max.ru";
const plans = new Map([
  ["site", ["Сайт-визитка", 10000]],
  ["leads", ["Сайт с заявками", 20000]],
  ["crm", ["CRM-система", 25000]]
]);
const allowedExtras = new Map([
  [
    "Дополнительные страницы",
    5000
  ],
  [
    "Управление контентом или товарами",
    35000
  ],
  [
    "Анимация или 3D",
    1000
  ],
  [
    "Интеграции с внешними сервисами",
    30000
  ]
]);
const rubles = amount => amount.toLocaleString("ru-RU") + " ₽";

function getRecipient(env) {
  const chatId = env.MAX_CHAT_ID?.trim();
  const userId = env.MAX_USER_ID?.trim();
  if (chatId && userId) throw new Error("Set either MAX_CHAT_ID or MAX_USER_ID.");
  if (chatId && !/^-?[1-9]\d{0,18}$/.test(chatId)) throw new Error("Invalid MAX_CHAT_ID.");
  if (userId && !/^[1-9]\d{0,18}$/.test(userId)) throw new Error("Invalid MAX_USER_ID.");
  if (chatId) return { chat_id: chatId };
  if (userId) return { user_id: userId };
  return null;
}

function profileLink(input) {
  if (!input) return "";
  const url = new URL(input);
  if (url.origin !== "https://max.ru" || !/^\/(?:u\/|join\/)[A-Za-z0-9_-]+$/.test(url.pathname)) {
    throw new Error("MAX_PROFILE_URL must be a MAX profile or invitation link.");
  }
  return url.origin + url.pathname;
}

function field(value, limit, optional = false) {
  if (typeof value !== "string") throw new Error();
  const text = value.trim();
  if (text.length > limit || (!text && !optional) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) throw new Error();
  return text;
}

function formatBrief(payload) {
  if (!payload || typeof payload !== "object" || !plans.has(payload.plan)) throw new Error();
  if (!Array.isArray(payload.extras) || payload.extras.length > allowedExtras.size ||
      payload.extras.some((extra) => !allowedExtras.has(extra))) throw new Error();
  const extras = [...new Set(payload.extras)];
  const [service, base] = plans.get(payload.plan);
  const total = extras.reduce((sum, extra) => sum + allowedExtras.get(extra), base);
  const name = field(payload.name, 100).replace(/[\r\n]+/g, " ");
  const contact = field(payload.contact, 150).replace(/[\r\n]+/g, " ");
  const message = field(payload.message, 1500, true);
  return [
    "Новый бриф с сайта SDELAEM TEAM",
    "",
    service + " · от " + rubles(base),
    ...extras.map(extra => {
      const price = rubles(allowedExtras.get(extra));
      return extra === "Анимация или 3D"
        ? extra + " · + от " + price + " (зависит от сложности)"
        : extra + " · + " + price;
    }),
    "Итого от " + rubles(total),
    "",
    "Имя: " + name,
    "Контакт: " + contact,
    "Задача: " + (message || "—")
  ].join("\n");
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16384) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function respond(response, status, payload) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(payload));
}

export function makeServer({ html, env, requestMax = fetch }) {
  const recipient = getRecipient(env);
  const token = env.MAX_BOT_TOKEN?.trim();
  if (token && /\s/.test(token)) throw new Error("Invalid MAX_BOT_TOKEN.");
  if (Boolean(recipient) !== Boolean(token)) throw new Error("Set MAX_BOT_TOKEN and the MAX recipient ID together.");
  const profile = profileLink(env.MAX_PROFILE_URL);
  const page = html.replace(
    'data-delivery="manual" data-max-profile=""',
    'data-delivery="' + (token ? "max" : "manual") + '" data-max-profile="' + profile + '"'
  );
  const active = new Map();
  const sent = new Map();
  let windowStarted = Date.now();
  let requestCount = 0;

  async function send(text) {
    const url = new URL("/messages", MAX_API);
    url.search = new URLSearchParams({ ...recipient, disable_link_preview: "true" });
    const response = await requestMax(url, {
      method: "POST",
      headers: { Authorization: token, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("MAX returned " + response.status);
    const result = await response.json();
    if (result?.success === false || typeof result?.message?.body?.mid !== "string" || !result.message.body.mid) {
      throw new Error("MAX response did not confirm a message ID.");
    }
  }

  return createServer(async (request, response) => {
    const path = request.url?.split("?")[0];
    if ((request.method === "GET" || request.method === "HEAD") && (path === "/" || path === "/index.html")) {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      response.end(request.method === "HEAD" ? undefined : page);
      return;
    }
    if (path !== "/api/brief") return respond(response, 404, { error: "not_found" });
    const fromPortfolio = request.headers.origin === "https://esqnight.github.io";
    if (fromPortfolio) {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
      response.setHeader("Vary", "Origin");
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "600"
        });
        return response.end();
      }
    } else if (request.headers["sec-fetch-site"] && request.headers["sec-fetch-site"] !== "same-origin") {
      return respond(response, 403, { error: "cross_origin" });
    }
    if (request.method !== "POST") return respond(response, 404, { error: "not_found" });
    if (!token) return respond(response, 503, { error: "max_not_configured" });
    if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
      return respond(response, 415, { error: "content_type" });
    }

    let text;
    try {
      text = formatBrief(await readJson(request));
    } catch {
      return respond(response, 400, { error: "invalid_brief" });
    }

    const now = Date.now();
    if (now - windowStarted >= 60000) {
      requestCount = 0;
      windowStarted = now;
      for (const [key, expires] of sent) if (expires <= now) sent.delete(key);
    }
    const key = createHash("sha256").update(text).digest("base64url");
    if (sent.get(key) > now) return respond(response, 200, { delivered: true });
    if (++requestCount > 40) return respond(response, 429, { error: "rate_limit" });

    let delivery = active.get(key);
    if (!delivery) {
      delivery = send(text).then(() => sent.set(key, Date.now() + 10 * 60000));
      active.set(key, delivery);
    }
    try {
      await delivery;
      return respond(response, 200, { delivered: true });
    } catch (error) {
      console.error("MAX delivery failed:", error.message);
      return respond(response, 502, { error: "max_delivery_failed" });
    } finally {
      if (active.get(key) === delivery) active.delete(key);
    }
  });
}

if (typeof process !== "undefined" && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const server = makeServer({ html, env: process.env });
  server.listen(Number(process.env.PORT || 8080), process.env.HOST || "0.0.0.0", () => {
    console.log("SDELAEM TEAM listening on port " + server.address().port);
  });
}
