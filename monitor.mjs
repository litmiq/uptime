// Litmiq uptime monitor. Cron every 5 minutes. No retries. State is written only on changes.
const BASE = "https://litmiq.com";
const REPO = "modelcontextprotocol/servers";
const UA = "LitmiqUptime/1.0"; // User agents starting with Litmiq are classified as internal.
const FAIL_LIMIT = 2;

const ROUTES = [
  [BASE + "/", "page"],
  [BASE + "/security", "page"],
  [BASE + "/guides/", "page"],
  [BASE + "/sitemap.xml", "sitemap"],
  [BASE + "/robots.txt", "robots"],
  [BASE + "/card/" + REPO + ".png", "image"],
  [BASE + "/badge/" + REPO + ".svg", "image"],
  [BASE + "/api/v1/grade/" + REPO + ".json", "json"],
  ["https://app.litmiq.com/", "app"],
  ["POST https://app.litmiq.com/mcp", "mcp"],
];

if (process.env.ADMIN_CHECK_URL) ROUTES.splice(9, 0, [process.env.ADMIN_CHECK_URL, "admin"]);

function robotsAllowsGoogle(txt) {
  const groups = [];
  let agents = [], rules = [];
  for (const raw of txt.split("\n")) {
    const line = raw.split("#", 1)[0].trim();
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === "user-agent") {
      if (rules.length) { groups.push({ agents, rules }); agents = []; rules = []; }
      agents.push(v.toLowerCase());
    } else if (k === "allow" || k === "disallow") rules.push([k, v]);
  }
  if (agents.length) groups.push({ agents, rules });
  let g = groups.find(x => x.agents.includes("googlebot"));
  if (!g) g = groups.find(x => x.agents.includes("*"));
  if (!g) return true;
  return !(g.rules.some(r => r[0] === "disallow" && r[1] === "/") && !g.rules.some(r => r[0] === "allow" && r[1] === "/"));
}

async function discard(r) {
  try { if (r.body) await r.body.cancel(); } catch (_) {}
}

// Read only the HTML head; the pages themselves are up to 150 KB.
async function readHead(r) {
  if (!r.body) return "";
  const reader = r.body.getReader(), dec = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      const i = text.indexOf("</head>");
      if (i >= 0) { text = text.slice(0, i); break; }
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
  }
  return text;
}

export async function check([label, kind]) {
  const mcp = kind === "mcp";
  let url = mcp ? label.slice(5) : label;
  try {
    const signal = AbortSignal.timeout(15000);
    let r;
    for (let hop = 0; ; hop++) {
      const init = { method: mcp ? "POST" : "GET", headers: { "User-Agent": UA }, redirect: "manual", signal };
      if (mcp) {
        init.headers["Content-Type"] = "application/json";
        init.headers["Accept"] = "application/json, text/event-stream";
        init.body = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
      }
      r = await fetch(url, init);
      if (kind === "admin" || mcp || ![301, 302, 303, 307, 308].includes(r.status)) break;
      const next = new URL(r.headers.get("Location") || "", url);
      const host = new URL(url).hostname;
      await discard(r);
      if (hop >= 1 || next.protocol !== "https:" || next.hostname !== host) return "redirect to " + next.origin + next.pathname;
      url = next.href;
    }
    if (kind === "admin") {
      await discard(r);
      const loc = r.headers.get("Location") || "";
      if ([301, 302, 303, 307, 308].includes(r.status)) {
        const h = new URL(loc, url).hostname;
        return h === "cloudflareaccess.com" || h.endsWith(".cloudflareaccess.com") ? "" : "admin redirected to " + h;
      }
      return "expected redirect to Cloudflare Access, got " + r.status;
    }
    if (mcp) {
      await discard(r);
      if (r.status !== 401) return "expected 401, got " + r.status;
      return r.headers.get("WWW-Authenticate") ? "" : "401 without WWW-Authenticate";
    }
    if (r.status !== 200) { await discard(r); return "status " + r.status; }
    const ct = (r.headers.get("Content-Type") || "").toLowerCase();
    if (kind === "image") {
      await discard(r);
      return ct.includes("image/") ? "" : "content-type " + ct;
    }
    if (kind === "page") {
      const head = await readHead(r);
      const tags = head.match(/<meta\b[^>]*>/gi) || [];
      const meta = tags.filter(t => /name\s*=\s*["']?(robots|googlebot)\b/i.test(t)).join(" ");
      if (/noindex|\bnone\b/i.test((r.headers.get("X-Robots-Tag") || "") + " " + meta)) return "noindex on an indexable page";
      const canon = (head.match(/<link\b[^>]*>/gi) || []).find(t => /rel\s*=\s*["']canonical["']/i.test(t));
      if (!canon) return "canonical link missing";
      const href = (canon.match(/href\s*=\s*["']([^"']+)/i) || [])[1];
      if (!href) return "canonical href missing";
      const c = new URL(href, url);
      if (c.protocol !== "https:" || c.hostname !== "litmiq.com") return "canonical " + c.origin;
      return "";
    }
    if (kind === "app") {
      const body = await r.text();
      return /<title>Litmiq<\/title>/i.test(body) && body.includes("/signin.js") ? "" : "sign-in page content missing";
    }
    if (kind === "json") {
      const d = await r.json();
      return d && typeof d === "object" && !Array.isArray(d) && !d.error ? "" : "unexpected JSON";
    }
    const body = await r.text();
    if (kind === "robots") return robotsAllowsGoogle(body) ? "" : "robots.txt blocks Googlebot from /";
    if (kind === "sitemap") return /<(urlset|sitemapindex)\b/.test(body) && body.includes("<loc>") ? "" : "sitemap has no URLs";
    return "";
  } catch (e) {
    return "error " + (e && e.name ? e.name : "unknown");
  }
}


import fs from "node:fs";
import { pathToFileURL } from "node:url";

const API = "https://api.github.com/repos/" + (process.env.GITHUB_REPOSITORY || "litmiq/uptime");

async function gh(path, method = "GET", body) {
  const headers = {
    Authorization: "Bearer " + process.env.GITHUB_TOKEN,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": UA,
  };
  if (body) headers["Content-Type"] = "application/json";
  const r = await fetch(API + path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error("GitHub " + method + " " + path + " failed: " + r.status);
  if (r.status === 204) return null;
  return await r.json().catch(() => null);
}

async function readFile(name) {
  const d = await gh("/contents/" + name + "?ref=state");
  return { data: JSON.parse(Buffer.from(d.content, "base64").toString("utf8")), sha: d.sha };
}

async function writeFile(name, data, sha, message) {
  await gh("/contents/" + name, "PUT", {
    message, branch: "state", sha,
    content: Buffer.from(JSON.stringify(data, null, 2) + "\n").toString("base64"),
  });
}

export async function run({ db, routes, send }) {
  const [state, results] = await Promise.all([db.get(), Promise.all(routes.map(check))]);
  const next = {}, down = [], up = [];
  const now = new Date().toISOString();

  routes.forEach(([label], i) => {
    const err = results[i], prev = state[label];
    if (!err) {
      if (prev?.notified) { up.push([label, ""]); next[label] = prev; }
      return;
    }
    if (!prev) next[label] = { fails: 1, notified: false, since: now };
    else if (prev.fails < FAIL_LIMIT || !prev.notified) {
      next[label] = { fails: FAIL_LIMIT, notified: false, since: prev.since };
      down.push([label, err]);
    } else next[label] = prev;
  });

  let sent = null;
  if (down.length || up.length) sent = await send(down, up);
  if (sent) {
    for (const [label] of down) next[label].notified = true;
    for (const [label] of up) delete next[label];
  }
  const changed = JSON.stringify(state) !== JSON.stringify(next);
  if (changed) await db.put(next);

  const failed = routes.map((r, i) => results[i] ? r[0] + ": " + results[i] : null).filter(Boolean);
  console.log(JSON.stringify({ checked: routes.length, failed, changed, email: sent }));
  return { checked: routes.length, failed, changed, email: sent };
}

async function notify(down, up) {
  let subject;
  if (down.length && up.length) subject = "Litmiq uptime: DOWN " + down.length + ", RECOVERED " + up.length;
  else if (down.length) subject = "Litmiq uptime: DOWN " + (down.length === 1 ? down[0][0] : down.length + " routes");
  else subject = "Litmiq uptime: RECOVERED " + (up.length === 1 ? up[0][0] : up.length + " routes");
  const time = new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles", timeZoneName: "short" });
  const text = [...down.map(x => "DOWN " + x[0] + ": " + x[1]), ...up.map(x => "RECOVERED " + x[0]), "", time].join("\n");
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.RESEND_API_KEY, "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({ from: "Litmiq <hello@litmiq.com>", to: [process.env.ALERT_EMAIL], subject: subject.slice(0, 180), text }),
      signal: AbortSignal.timeout(15000),
    });
    await discard(r);
    console.log("email status", r.status);
    return r.ok;
  } catch (e) {
    console.log("email error", e?.name || "unknown");
    return false;
  }
}

async function keepalive() {
  const k = await readFile("keepalive.json");
  if (Date.now() - Date.parse(k.data.updated) < 30 * 86400000) return;
  // Re-enable the scheduled workflow and record activity before the 60-day inactivity limit.
  await gh("/actions/workflows/uptime.yml/enable", "PUT");
  await writeFile("keepalive.json", { updated: new Date().toISOString() }, k.sha, "Keep scheduled monitoring active");
  console.log("keepalive recorded");
}

async function main() {
  if (process.env.DRY_RUN === "1") {
    const results = await Promise.all(ROUTES.map(check));
    ROUTES.forEach(([u], i) => console.log(results[i] ? "FAIL " + u + ": " + results[i] : "OK " + u));
    if (results.some(Boolean)) process.exitCode = 1;
    return;
  }
  for (const k of ["RESEND_API_KEY", "ALERT_EMAIL", "ADMIN_CHECK_URL", "GITHUB_TOKEN"]) {
    if (!process.env[k]) throw new Error("Missing " + k);
  }
  const current = await readFile("state.json");
  const result = await run({
    routes: ROUTES,
    send: notify,
    db: {
      get: async () => current.data,
      put: async data => writeFile("state.json", data, current.sha, "Update monitoring state"),
    },
  });
  await keepalive();
  if (result.email === false) process.exitCode = 1;
  if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && result.failed.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
}
