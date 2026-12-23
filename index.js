/**
 * read-receipt-tracker · Node 单文件实现（Velixir / Node 18+ 可跑）
 * 接口与上游 Python 版 v2.1.0 对齐：
 *   GET  /health
 *   POST /register            {wxId, content, createTime} -> {success,id,wxId,pixel_url}
 *   GET  /pixel?wxId=&id=     1x1 透明 GIF，落一条已读
 *   GET  /pixel.gif           同上（无 id，固定记为 unknown）
 *   GET  /count?wxId=&id=     {count, reads:[...]}
 *   GET  /api/messages        消息列表
 *   GET  /api/reads/:id       单条已读明细
 *   POST /api/delete/:id      删除（需 API_KEY）
 *   POST /api/delete-all      清空（需 API_KEY）
 *   GET  /batch-status?ids=   （需 API_KEY）
 *   GET  /                    管理面板（需 API_KEY 登录）
 */
"use strict";

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = parseInt(process.env.PORT || "5000", 10);
const API_KEY = process.env.API_KEY || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = process.env.DATA_FILE || path.join(DATA_DIR, "receipts.json");
const DATA_PATH_OVERRIDE = process.env.DATABASE_PATH || ""; // 兼容 Python 版变量名
const RATE_LIMIT = parseInt(process.env.RATE_LIMIT_PER_MINUTE || "60", 10);
const ENABLE_GEO = process.env.ENABLE_GEO !== "0";

// Velixir 若挂载了持久盘，优先用它
const STORE_FILE = DATA_PATH_OVERRIDE
  ? (DATA_PATH_OVERRIDE.endsWith(".json") ? DATA_PATH_OVERRIDE
      : path.join(path.dirname(DATA_PATH_OVERRIDE), "receipts.json"))
  : DB_FILE;

// 1x1 透明 GIF（43 字节，与 Python 版一致）
const TRANSPARENT_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==",
  "base64"
);

/* ---------------------------- 存储层 ---------------------------- */
const store = { messages: {}, reads: [], seq: 0 };

function loadStore() {
  try {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, "utf8");
      Object.assign(store, JSON.parse(raw));
      if (!Array.isArray(store.reads)) store.reads = [];
      if (!store.messages) store.messages = {};
    }
  } catch (e) {
    console.error("[store] load failed silently:", e.message);
  }
}

let saveTimer = null;
function saveStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = STORE_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(store));
      fs.renameSync(tmp, STORE_FILE);
    } catch (e) {
      console.error("[store] save failed:", e.message);
    }
  }, 120);
}

loadStore();

/* ---------------------------- 工具函数 ---------------------------- */
function sha256(...parts) {
  const h = crypto.createHash("sha256");
  h.update(parts.map(String).join("\u0000"));
  return h.digest("hex");
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  let ip = fwd ? String(fwd).split(",")[0].trim() : (req.socket.remoteAddress || "");
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") ip = "127.0.0.1";
  return ip;
}

function fmt(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function locText(r) {
  return [r.country, r.region, r.city].filter(Boolean).join(" ") || "-";
}

/* ---------------------------- 限流 ---------------------------- */
const rl = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const w = rl.get(ip);
  if (!w || now - w[0] > 60000) {
    rl.set(ip, [now, 1]);
    if (rl.size > 10000) for (const [k, v] of rl) if (now - v[0] > 120000) rl.delete(k);
    return false;
  }
  w[1] += 1;
  return w[1] > RATE_LIMIT;
}

/* ---------------------------- 地理定位（降级链） ---------------------------- */
const geoCache = new Map();
async function lookupGeo(ip) {
  if (!EGO_GUARD()) return null;
  if (!ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1)/.test(ip)) return null;
  if (geoCache.has(ip)) return geoCache.get(ip);
  const ua = { "User-Agent": "read-receipt-tracker/2.1.0" };
  const sources = [
    { url: `http://ip-api.com/json/${ip}?lang=zh-CN&fields=status,country,regionName,city,isp,lat,lon`,
      map: (j) => j.status === "success" && {
        country: j.country || "", region: j.regionName || "", city: j.city || "",
        isp: j.isp || "", loc: j.lat && j.lon ? `${j.lat},${j.lon}` : "" } },
    { url: `https://ipwho.is/${ip}?lang=zh-CN`,
      map: (j) => j.success && {
        country: j.country || "", region: j.region || "", city: j.city || "",
        isp: j.connection && j.connection.isp || "",
        loc: j.latitude && j.longitude ? `${j.latitude},${j.longitude}` : "" } },
    { url: `https://ipinfo.io/${ip}/json`,
      map: (j) => j && !j.bogon && {
        country: j.country || "", region: j.region || "", city: j.city || "",
        isp: j.org || "", loc: j.loc || "" } },
  ];
  for (const s of sources) {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      const res = await fetch(s.url, { headers: ua, signal: ctl.signal });
      clearTimeout(t);
      if (!res.ok) continue;
      const j = await res.json();
      const mapped = s.map(j);
      if (mapped) {
        const out = { country: "", region: "", city: "", isp: "", loc: "", ...mapped };
        geoCache.set(ip, out);
        return out;
      }
    } catch { /* 静默降级 */ }
  }
  geoCache.set(ip, null);
  return null;
}
function EGO_GUARD() { return ENABLE_GEO; }

/* ---------------------------- 已读记录 ---------------------------- */
function addRead(msgId, wxId, ip, ua, geo, reader) {
  const exists = store.reads.some((r) => r.msg_id === msgId && r.ip_address === ip);
  if (exists) return false;
  store.reads.push({
    id: ++store.seq,
    msg_id: msgId,
    wx_id: wxId,
    ip_address: ip,
    user_agent: ua,
    country: geo ? geo.country : "",
    region: geo ? geo.region : "",
    city: geo ? geo.city : "",
    isp: geo ? geo.isp : "",
    loc: geo ? geo.loc : "",
    reader_wx_id: reader || "未知访客",
    read_at: Math.floor(Date.now() / 1000),
  });
  saveStore();
  return true;
}

/* ---------------------------- HTTP 工具 ---------------------------- */
function sendJson(res, obj, code = 200) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendGif(res) {
  res.writeHead(200, {
    "Content-Type": "image/gif",
    "Content-Length": TRANSPARENT_GIF.length,
    "Cache-Control": "no-cache, no-store, must-revalidate",
    Pragma: "no-cache",
    Expires: "0",
  });
  res.end(TRANSPARENT_GIF);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    let len = 0; const chunks = [];
    req.on("data", (c) => {
      len += c.length;
      if (len > limit) { req.destroy(); resolve(""); }
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------------------------- 管理面板 ---------------------------- */
function renderPanel() {
  const msgs = Object.values(store.messages).sort((a, b) => b.registered_at - a.registered_at).slice(0, 100);
  const totalReads = new Set(store.reads.map((r) => r.ip_address)).size;
  const rows = msgs.map((m) => {
    const cnt = new Set(store.reads.filter((r) => r.msg_id === m.id).map((r) => r.ip_address)).size;
    return `<tr><td><a href="/message/${m.id}">${escapeHtml(m.wx_id)}</a></td>` +
           `<td>${escapeHtml((m.content || "").slice(0, 60))}</td>` +
           `<td>${cnt}</td><td>${fmt(m.registered_at)}</td></tr>`;
  }).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>已读追踪 · 管理面板</title>
<style>body{font:15px/1.6 system-ui,sans-serif;margin:0;padding:18px;background:#0f1117;color:#e6e8ef}
h1{font-size:20px;margin:0 0 14px}table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:8px;border-bottom:1px solid #242736;text-align:left}th{color:#8b93a7;font-weight:500}
a{color:#7aa2ff;text-decoration:none}.k{display:inline-block;margin:0 14px 8px 0;color:#8b93a7}
.v{color:#fff;font-weight:600}</style></head><body>
<h1>已读追踪 · 管理面板</h1>
<div><span class="k">消息数 <span class="v">${msgs.length}</span></span>
<span class="k">独立已读 IP <span class="v">${totalReads}</span></span></div>
<table><thead><tr><th>wxId</th><th>内容</th><th>已读</th><th>注册时间</th></tr></thead>
<tbody>${rows || '<tr><td colspan="4">暂无数据</td></tr>'}</tbody></table></body></html>`;
}

/* ---------------------------- 路由 ---------------------------- */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = u.pathname;
  const ip = clientIp(req);
  const ua = (req.headers["user-agent"] || "").slice(0, 500);

  if (rateLimited(ip)) return sendJson(res, { error: "Too many requests" }, 429);

  // 健康检查
  if (p === "/health") {
    return sendJson(res, { service: "read-receipt-tracker", status: "ok", runtime: "node" });
  }

  // 注册消息
  if (p === "/register" && req.method === "POST") {
    const raw = await readBody(req);
    let data;
    try { data = JSON.parse(raw || "{}"); } catch { return sendJson(res, { error: "Invalid JSON" }, 400); }
    const wx = String(data.wxId || "").trim();
    const content = String(data.content || "");
    const ct = Number(data.createTime || Date.now());
    if (!wx) return sendJson(res, { error: "wxId required" }, 400);
    if (content.length > 50000) return sendJson(res, { error: "content too long" }, 400);
    const id = sha256(wx, content, ct);
    if (!store.messages[id]) {
      store.messages[id] = {
        id, wx_id: wx, content, create_time: ct,
        registered_at: Math.floor(Date.now() / 1000),
      };
      saveStore();
    }
    const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
    const host = req.headers["x-forwarded-host"] || req.headers.host;
    const base = `${proto}://${host}`;
    return sendJson(res, {
      success: true, id, wxId: wx,
      pixel_url: `${base}/pixel?wxId=${encodeURIComponent(wx)}&id=${id}`,
    });
  }

  // 像素（带 id）
  if (p === "/pixel" || p === "/pixel.gif" || p === "/pixel.png") {
    const wx = u.searchParams.get("wxId") || "";
    const mid = u.searchParams.get("id") || "";
    if (!wx || !mid) return sendGif(res);
    const geo = await lookupGeo(ip);
    addRead(mid, wx, ip, ua, geo, "未知访客");
    return sendGif(res);
  }

  // 已读统计
  if (p === "/count") {
    const wx = u.searchParams.get("wxId") || "";
    const mid = u.searchParams.get("id") || "";
    if (!wx || !mid) return sendJson(res, { count: 0, error: "wxId and id required" });
    const rows = store.reads.filter((r) => r.msg_id === mid && r.wx_id === wx)
      .sort((a, b) => b.read_at - a.read_at || b.id - a.id);
    return sendJson(res, {
      count: new Set(rows.map((r) => r.ip_address)).size,
      msg_id: mid,
      reads: rows.map((r) => ({
        ip_address: r.ip_address, reader_wx_id: r.reader_wx_id,
        location: locText(r), province: r.region, city: r.city,
        country: r.country, isp: r.isp, loc: r.loc || "-",
        user_agent: r.user_agent, read_at: fmt(r.read_at),
      })),
    });
  }

  // 消息列表
  if (p === "/api/messages") {
    const list = Object.values(store.messages).sort((a, b) => b.registered_at - a.registered_at).slice(0, 100);
    return sendJson(res, { messages: list.map((m) => ({
      id: m.id, wxId: m.wx_id, content: m.content,
      read_count: new Set(store.reads.filter((r) => r.msg_id === m.id).map((r) => r.ip_address)).size,
      registered_at: fmt(m.registered_at),
    })) });
  }

  // 单条已读明细
  if (p.startsWith("/api/reads/")) {
    const mid = decodeURIComponent(p.slice("/api/reads/".length));
    const m = store.messages[mid];
    if (!m) return sendJson(res, { error: "not found" }, 404);
    const rows = store.reads.filter((r) => r.msg_id === mid).sort((a, b) => b.read_at - a.read_at);
    return sendJson(res, {
      msg_id: mid, wxId: m.wx_id, content: m.content, read_count: rows.length,
      reads: rows.map((r) => ({
        ip_address: r.ip_address, location: locText(r), country: r.country,
        region: r.region, city: r.city, isp: r.isp, loc: r.loc || "-",
        user_agent: r.user_agent, read_at: fmt(r.read_at),
      })),
    });
  }

  // 需要鉴权的
  const needKey = p.startsWith("/api/delete") || p === "/batch-status" || p === "/";
  if (needKey) {
    const provided = req.headers["x-api-key"] || u.searchParams.get("key") || "";
    if (API_KEY && provided !== API_KEY) {
      if (p === "/") {
        const html = `<!doctype html><meta charset="utf-8"><title>登录</title>
<style>body{font:15px system-ui;background:#0f1117;color:#e6e8ef;display:grid;place-items:center;height:100vh;margin:0}
form{background:#171a24;padding:22px;border-radius:10px;border:1px solid #242736}input{width:240px;padding:8px;
background:#0f1117;border:1px solid #2c3145;color:#fff;border-radius:6px}button{margin-top:12px;width:100%;padding:9px;
background:#4f6bed;color:#fff;border:0;border-radius:6px}</style>
<form method="post" action="/login"><div>API Key</div><input name="password" type="password"><button>登录</button></form>`;
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
        return res.end(html);
      }
      return sendJson(res, { error: "Unauthorized" }, 401);
    }
  }

  if (p === "/batch-status") {
    const ids = (u.searchParams.get("ids") || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!ids.length) return sendJson(res, { error: "ids required" }, 400);
    const statuses = {};
    for (const id of ids) {
      statuses[id] = new Set(store.reads.filter((r) => r.msg_id === id).map((r) => r.ip_address)).size;
    }
    return sendJson(res, { statuses });
  }

  if (p.startsWith("/api/delete/") && req.method === "POST") {
    const mid = decodeURIComponent(p.slice("/api/delete/".length));
    delete store.messages[mid];
    store.reads = store.reads.filter((r) => r.msg_id !== mid);
    saveStore();
    return sendJson(res, { success: true });
  }

  if (p === "/api/delete-all" && req.method === "POST") {
    store.messages = {}; store.reads = []; saveStore();
    return sendJson(res, { success: true });
  }

  // 详情页
  if (p.startsWith("/message/")) {
    const mid = decodeURIComponent(p.slice("/message/".length));
    const m = store.messages[mid];
    if (!m) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end("<h1>404</h1>");
    }
    if (u.searchParams.get("json") === "1") {
      const rows = store.reads.filter((r) => r.msg_id === mid);
      return sendJson(res, { message: { id: m.id, wxId: m.wx_id, content: m.content },
        reads: rows.map((r) => ({ ip_address: r.ip_address, location: locText(r),
          user_agent: r.user_agent, read_at: fmt(r.read_at) })) });
    }
    const rows = store.reads.filter((r) => r.msg_id === mid).sort((a, b) => b.read_at - a.read_at);
    const html = `<!doctype html><meta charset="utf-8"><title>详情</title>
<style>body{font:15px system-ui;background:#0f1117;color:#e6e8ef;padding:18px}
td,th{padding:7px;border-bottom:1px solid #242736;text-align:left}a{color:#7aa2ff}</style>
<h2>${escapeHtml(m.wx_id)}</h2><p>${escapeHtml(m.content)}</p>
<table><tr><th>IP</th><th>位置</th><th>UA</th><th>时间</th></tr>
${rows.map((r) => `<tr><td>${escapeHtml(r.ip_address)}</td><td>${escapeHtml(locText(r))}</td>
<td>${escapeHtml((r.user_agent || "").slice(0, 40))}</td><td>${fmt(r.read_at)}</td></tr>`).join("")}
</table>`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(html);
  }

  // 管理面板
  if (p === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(renderPanel());
  }

  // 登录
  if (p === "/login" && req.method === "POST") {
    const raw = await readBody(req);
    const params = new URLSearchParams(raw);
    if (params.get("password") === API_KEY) {
      res.writeHead(302, { Location: "/", "Set-Cookie": `authed=1; Path=/; HttpOnly; SameSite=Lax` });
      return res.end();
    }
    return sendJson(res, { error: "密码错误" }, 401);
  }

  res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<h1>404 Not Found</h1>");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`read-receipt-tracker (node) listening on 0.0.0.0:${PORT}`);
  console.log(`store=${STORE_FILE} api_key=${API_KEY ? "SET" : "NOT SET"} geo=${ENABLE_GEO}`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
