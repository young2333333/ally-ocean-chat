// Ally chat relay. Holds the GitHub token + passphrase as secrets.
// Messages live in messages.json in the repo (GitHub Contents API).

const MAX_TEXT = 1000;
const MAX_KEEP = 3000;
const NAMES = ["Ocean", "Ally"];

let cache = { etag: null, list: null, sha: null, at: 0 };
const fails = new Map(); // ip -> [timestamps]
const lastSend = new Map(); // name -> timestamp

function cors(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN,
    "Access-Control-Allow-Headers": "content-type, x-passphrase",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
function json(env, obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...cors(env) },
  });
}
async function sha(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}
async function passOk(env, given) {
  const a = await sha(given || "");
  const b = await sha(env.PASSPHRASE || "\u0000unset");
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0 && !!env.PASSPHRASE;
}
function tooManyFails(ip) {
  const now = Date.now();
  const arr = (fails.get(ip) || []).filter((t) => now - t < 60000);
  fails.set(ip, arr);
  return arr.length >= 8;
}
function b64decode(s) {
  const bin = atob(s.replace(/\n/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function b64encode(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "ally-ocean-chat-worker",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}
function url(env) {
  return `https://api.github.com/repos/${env.GH_OWNER}/${env.GH_REPO}/contents/${env.GH_PATH}`;
}

async function load(env, force) {
  if (!force && cache.list && Date.now() - cache.at < 2000) return cache;
  const h = ghHeaders(env);
  if (!force && cache.etag) h["If-None-Match"] = cache.etag;
  const r = await fetch(url(env), { headers: h });
  if (r.status === 304) {
    cache.at = Date.now();
    return cache;
  }
  if (r.status === 404) {
    cache = { etag: null, list: [], sha: null, at: Date.now() };
    return cache;
  }
  if (!r.ok) throw new Error("github read " + r.status);
  const j = await r.json();
  let list = [];
  try {
    list = JSON.parse(b64decode(j.content));
    if (!Array.isArray(list)) list = [];
  } catch (e) {
    list = [];
  }
  list = list.map((m) => (m && m.n === "Steven" ? { ...m, n: "Ocean" } : m));
  cache = { etag: r.headers.get("etag"), list, sha: j.sha, at: Date.now() };
  return cache;
}

async function append(env, msg) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await load(env, attempt > 0);
    const list = cur.list.concat([msg]).slice(-MAX_KEEP);
    const body = {
      message: `chat ${msg.t}`,
      content: b64encode(JSON.stringify(list, null, 1) + "\n"),
    };
    if (cur.sha) body.sha = cur.sha;
    const r = await fetch(url(env), {
      method: "PUT",
      headers: { ...ghHeaders(env), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.ok) {
      const j = await r.json();
      cache = { etag: null, list, sha: j.content.sha, at: 0 };
      return list;
    }
    if (r.status === 409 || r.status === 422) continue; // sha conflict, retry
    throw new Error("github write " + r.status);
  }
  throw new Error("conflict");
}

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env) });
    const origin = request.headers.get("Origin");
    if (origin && origin !== env.ALLOWED_ORIGIN) return json(env, { error: "forbidden" }, 403);

    const ip = request.headers.get("cf-connecting-ip") || "?";
    if (tooManyFails(ip)) return json(env, { error: "slow down" }, 429);
    if (!(await passOk(env, request.headers.get("x-passphrase")))) {
      fails.get(ip)?.push(Date.now()) ?? fails.set(ip, [Date.now()]);
      return json(env, { error: "bad passphrase" }, 401);
    }

    try {
      if (u.pathname === "/messages" && request.method === "GET") {
        const cur = await load(env, false);
        return json(env, { messages: cur.list.slice(-300) });
      }
      if (u.pathname === "/send" && request.method === "POST") {
        let b;
        try {
          b = await request.json();
        } catch (e) {
          return json(env, { error: "bad json" }, 400);
        }
        let name = b && b.name;
        if (name === "Steven") name = "Ocean";
        const text = typeof (b && b.text) === "string" ? b.text.trim() : "";
        if (!NAMES.includes(name)) return json(env, { error: "bad name" }, 400);
        if (!text) return json(env, { error: "empty" }, 400);
        if (text.length > MAX_TEXT) return json(env, { error: "too long" }, 413);
        const now = Date.now();
        if (now - (lastSend.get(name) || 0) < 800) return json(env, { error: "slow down" }, 429);
        lastSend.set(name, now);
        const msg = { id: crypto.randomUUID().slice(0, 8), n: name, x: text, t: new Date().toISOString() };
        const list = await append(env, msg);
        return json(env, { ok: true, messages: list.slice(-300) });
      }
      return json(env, { error: "not found" }, 404);
    } catch (e) {
      return json(env, { error: "upstream" }, 502);
    }
  },
};
