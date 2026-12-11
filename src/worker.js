const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function error(message, status = 400) {
  return json({ error: message }, status);
}

function randomToken(bytes = 24) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function timingSafeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

function cleanText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function getRoom(env, roomId) {
  return env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
}

async function getCurrentRound(env, roomId) {
  return env.DB.prepare(
    "SELECT * FROM rounds WHERE room_id = ? ORDER BY round_no DESC LIMIT 1",
  )
    .bind(roomId)
    .first();
}

async function deleteRoom(env, roomId) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM submissions WHERE room_id = ?").bind(roomId),
    env.DB.prepare("DELETE FROM rounds WHERE room_id = ?").bind(roomId),
    env.DB.prepare("DELETE FROM rooms WHERE id = ?").bind(roomId),
  ]);
}

async function requireLiveRoom(env, roomId) {
  const room = await getRoom(env, roomId);
  if (!room) return { response: error("部屋が見つかりません", 404) };
  if (room.expires_at <= Date.now()) {
    await deleteRoom(env, roomId);
    return { response: error("この部屋は期限切れで削除されました", 410) };
  }
  const round = await getCurrentRound(env, roomId);
  if (!round) return { response: error("部屋のデータが見つかりません", 500) };
  return { room, round };
}

async function isHost(request, room) {
  const token = request.headers.get("x-host-token") || "";
  if (!token) return false;
  return timingSafeEqual(await sha256(token), room.host_token_hash);
}

async function participantHash(request) {
  const token = request.headers.get("x-participant-token") || "";
  if (token.length < 20 || token.length > 200) return null;
  return sha256(token);
}

async function submittedCount(env, roomId, roundNo) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM submissions WHERE room_id = ? AND round_no = ?",
  )
    .bind(roomId, roundNo)
    .first();
  return row?.n ?? 0;
}

async function checkAdminRateLimit(request, env) {
  const ip = request.headers.get("cf-connecting-ip") || "local";
  const bucket = Math.floor(Date.now() / 3600000);
  const key = await sha256(`${ip}:${bucket}`);
  const row = await env.DB.prepare(
    "SELECT attempts FROM admin_attempts WHERE key = ?",
  )
    .bind(key)
    .first();
  if ((row?.attempts ?? 0) >= 20) return false;
  await env.DB.prepare(
    `INSERT INTO admin_attempts (key, attempts, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(key) DO UPDATE SET attempts = attempts + 1`,
  )
    .bind(key, Date.now() + 2 * 3600000)
    .run();
  return true;
}

async function createRoom(request, env) {
  if (!env.ADMIN_PASSWORD) return error("管理パスワードが未設定です", 500);
  if (!(await checkAdminRateLimit(request, env))) {
    return error("試行回数が多すぎます。しばらく待ってください", 429);
  }
  const body = await readJson(request);
  if (!body) return error("入力が不正です");
  if (!(await timingSafeEqual(body.adminPassword || "", env.ADMIN_PASSWORD))) {
    return error("管理パスワードが違います", 401);
  }
  const prompt = cleanText(body.prompt, 200);
  if (!prompt) return error("お題を入力してください");
  const expected = clampInt(body.expected, 2, 100, 8);
  const maxChars = clampInt(body.maxChars, 10, 2000, 500);
  const autoReveal = body.autoReveal ? 1 : 0;
  const roomId = randomToken(18);
  const hostToken = randomToken(32);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO rooms (id, host_token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)",
    ).bind(roomId, await sha256(hostToken), now, now + 24 * 3600000),
    env.DB.prepare(
      `INSERT INTO rounds (room_id, round_no, prompt, expected, max_chars, auto_reveal, status, created_at)
       VALUES (?, 1, ?, ?, ?, ?, 'collecting', ?)`,
    ).bind(roomId, prompt, expected, maxChars, autoReveal, now),
  ]);
  return json({ roomId, hostToken, expiresAt: now + 24 * 3600000 }, 201);
}

async function roomState(request, env, roomId) {
  const found = await requireLiveRoom(env, roomId);
  if (found.response) return found.response;
  const { room, round } = found;
  const count = await submittedCount(env, roomId, round.round_no);
  const pHash = await participantHash(request);
  let ownBody = null;
  if (pHash) {
    const own = await env.DB.prepare(
      "SELECT body FROM submissions WHERE room_id = ? AND round_no = ? AND participant_hash = ?",
    )
      .bind(roomId, round.round_no, pHash)
      .first();
    ownBody = own?.body ?? null;
  }
  let bodies = null;
  if (round.status === "revealed") {
    const rows = await env.DB.prepare(
      "SELECT body FROM submissions WHERE room_id = ? AND round_no = ?",
    )
      .bind(roomId, round.round_no)
      .all();
    // Sort by a room-scoped hash so submission order is not exposed and
    // every viewer sees the same shuffled order.
    const seed = `${roomId}:${round.round_no}:${round.revealed_at}`;
    bodies = await Promise.all(
      rows.results.map(async (r) => ({ body: r.body, key: await sha256(seed + r.body) })),
    );
    bodies.sort((a, b) => a.key.localeCompare(b.key));
    bodies = bodies.map((r) => r.body);
  }
  return json({
    roomId,
    roundNo: round.round_no,
    prompt: round.prompt,
    status: round.status,
    expected: round.expected,
    maxChars: round.max_chars,
    autoReveal: Boolean(round.auto_reveal),
    submitted: count,
    ownBody,
    bodies,
    isHost: await isHost(request, room),
    expiresAt: room.expires_at,
  });
}

async function submit(request, env, roomId) {
  const found = await requireLiveRoom(env, roomId);
  if (found.response) return found.response;
  const { round } = found;
  if (round.status !== "collecting") return error("すでに公開済みです", 409);
  const pHash = await participantHash(request);
  if (!pHash) return error("参加者情報が不正です。再読み込みしてください", 400);
  const body = await readJson(request);
  const text = cleanText(body?.body, round.max_chars + 1);
  if (!text) return error("文章を入力してください");
  if ([...text].length > round.max_chars) {
    return error(`${round.max_chars}文字以内で入力してください`);
  }
  const existing = await env.DB.prepare(
    "SELECT participant_hash FROM submissions WHERE room_id = ? AND round_no = ? AND participant_hash = ?",
  )
    .bind(roomId, round.round_no, pHash)
    .first();
  const count = await submittedCount(env, roomId, round.round_no);
  if (!existing && count >= round.expected) {
    return error("この部屋は定員に達しています", 409);
  }
  await env.DB.prepare(
    `INSERT INTO submissions (room_id, round_no, participant_hash, body, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(room_id, round_no, participant_hash)
     DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
  )
    .bind(roomId, round.round_no, pHash, text, Date.now())
    .run();
  const nextCount = await submittedCount(env, roomId, round.round_no);
  let revealed = false;
  if (round.auto_reveal && nextCount >= round.expected) {
    await env.DB.prepare(
      "UPDATE rounds SET status = 'revealed', revealed_at = ? WHERE room_id = ? AND round_no = ? AND status = 'collecting'",
    )
      .bind(Date.now(), roomId, round.round_no)
      .run();
    revealed = true;
  }
  return json({ ok: true, submitted: nextCount, revealed });
}

async function reveal(request, env, roomId) {
  const found = await requireLiveRoom(env, roomId);
  if (found.response) return found.response;
  if (!(await isHost(request, found.room))) return error("主催者だけが公開できます", 403);
  const count = await submittedCount(env, roomId, found.round.round_no);
  if (count === 0) return error("まだ文章が送信されていません", 409);
  await env.DB.prepare(
    "UPDATE rounds SET status = 'revealed', revealed_at = ? WHERE room_id = ? AND round_no = ?",
  )
    .bind(Date.now(), roomId, found.round.round_no)
    .run();
  return json({ ok: true });
}

async function nextRound(request, env, roomId) {
  const found = await requireLiveRoom(env, roomId);
  if (found.response) return found.response;
  if (!(await isHost(request, found.room))) return error("主催者だけが操作できます", 403);
  if (found.round.status !== "revealed") return error("公開後に次のお題へ進めます", 409);
  const body = await readJson(request);
  const prompt = cleanText(body?.prompt, 200);
  if (!prompt) return error("次のお題を入力してください");
  const expected = clampInt(body.expected, 2, 100, found.round.expected);
  const maxChars = clampInt(body.maxChars, 10, 2000, found.round.max_chars);
  const autoReveal = body.autoReveal ? 1 : 0;
  const roundNo = found.round.round_no + 1;
  await env.DB.prepare(
    `INSERT INTO rounds (room_id, round_no, prompt, expected, max_chars, auto_reveal, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'collecting', ?)`,
  )
    .bind(roomId, roundNo, prompt, expected, maxChars, autoReveal, Date.now())
    .run();
  return json({ ok: true, roundNo });
}

async function removeRoom(request, env, roomId) {
  const found = await requireLiveRoom(env, roomId);
  if (found.response) return found.response;
  if (!(await isHost(request, found.room))) return error("主催者だけが削除できます", 403);
  await deleteRoom(env, roomId);
  return json({ ok: true });
}

// Create tables on first use so a fresh deploy (e.g. Workers Builds from
// Git) works without anyone running schema.sql against production D1.
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY, host_token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS rounds (
        room_id TEXT NOT NULL, round_no INTEGER NOT NULL, prompt TEXT NOT NULL,
        expected INTEGER NOT NULL, max_chars INTEGER NOT NULL,
        auto_reveal INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'collecting', created_at INTEGER NOT NULL,
        revealed_at INTEGER, PRIMARY KEY (room_id, round_no))`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS submissions (
        room_id TEXT NOT NULL, round_no INTEGER NOT NULL,
        participant_hash TEXT NOT NULL, body TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, round_no, participant_hash))`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_attempts (
        key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at INTEGER NOT NULL)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_rooms_expires ON rooms(expires_at)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_submissions_room_round ON submissions(room_id, round_no)"),
    ]).catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/")) await ensureSchema(env);
      if (url.pathname === "/api/rooms" && request.method === "POST") {
        return createRoom(request, env);
      }
      const match = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)(?:\/(state|submit|reveal|next))?$/);
      if (match) {
        const [, roomId, action] = match;
        if (!action && request.method === "DELETE") return removeRoom(request, env, roomId);
        if (action === "state" && request.method === "GET") return roomState(request, env, roomId);
        if (action === "submit" && request.method === "POST") return submit(request, env, roomId);
        if (action === "reveal" && request.method === "POST") return reveal(request, env, roomId);
        if (action === "next" && request.method === "POST") return nextRound(request, env, roomId);
        return error("見つかりません", 404);
      }
      if (url.pathname.startsWith("/api/")) return error("見つかりません", 404);
      return new Response(HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-robots-tag": "noindex, nofollow",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'",
        },
      });
    } catch (e) {
      console.error(e);
      return error("サーバーエラーが発生しました", 500);
    }
  },

  async scheduled(_event, env) {
    await ensureSchema(env);
    const now = Date.now();
    const expired = await env.DB.prepare("SELECT id FROM rooms WHERE expires_at <= ?")
      .bind(now)
      .all();
    for (const room of expired.results) await deleteRoom(env, room.id);
    await env.DB.prepare("DELETE FROM admin_attempts WHERE expires_at <= ?").bind(now).run();
  },
};

const HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>匿名一斉公開</title>
<script src="https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js"></script>
<style>
  :root { color-scheme: light; --ink:#2b2620; --muted:#756a5e; --paper:#fffaf0; --card:#fff; --line:#e7dcc8; --accent:#b4552d; --accent2:#2f6f5e; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif; background:radial-gradient(circle at top,#fff3d6,var(--paper) 55%); color:var(--ink); }
  main { max-width:760px; margin:0 auto; padding:28px 18px 64px; }
  h1 { font-size:34px; letter-spacing:.04em; margin:8px 0; }
  h2 { font-size:21px; margin:0 0 14px; }
  .lead { color:var(--muted); line-height:1.8; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:20px; padding:22px; margin:18px 0; box-shadow:0 10px 30px rgba(90,60,20,.07); }
  label { display:block; font-weight:700; margin:16px 0 7px; }
  input, textarea, select { width:100%; border:1px solid #cfc0a8; border-radius:12px; padding:12px; font:inherit; background:#fffdf8; }
  textarea { min-height:150px; line-height:1.7; resize:vertical; }
  .row { display:grid; grid-template-columns:1fr 1fr; gap:14px; }
  .check { display:flex; gap:10px; align-items:flex-start; font-weight:500; }
  .check input { width:auto; margin-top:4px; }
  button { border:0; border-radius:999px; padding:13px 22px; font:inherit; font-weight:800; cursor:pointer; background:var(--accent); color:white; }
  button.secondary { background:#efe5d2; color:var(--ink); }
  button.green { background:var(--accent2); }
  button.danger { background:#fff; color:#a33; border:1px solid #e3b3b3; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  .actions { display:flex; flex-wrap:wrap; gap:10px; margin-top:18px; }
  .prompt { font-size:25px; line-height:1.55; font-weight:800; }
  .progress { height:12px; background:#eee2cc; border-radius:999px; overflow:hidden; margin:14px 0 8px; }
  .bar { height:100%; background:linear-gradient(90deg,var(--accent2),#62a58d); transition:width .4s; }
  .muted { color:var(--muted); line-height:1.7; }
  .error { color:#a33; font-weight:700; }
  .ok { color:var(--accent2); font-weight:700; }
  .share { word-break:break-all; background:#fff8ea; border:1px dashed #cbb98f; padding:12px; border-radius:12px; }
  #qr { width:190px; height:190px; margin:16px auto; }
  #qr img, #qr canvas, #qr table { width:100% !important; height:100% !important; }
  .bodies { display:grid; gap:14px; }
  .body-card { background:#fffdf7; border:1px solid var(--line); border-radius:16px; padding:20px; line-height:1.85; white-space:pre-wrap; overflow-wrap:anywhere; }
  .hidden { display:none !important; }
  .small { font-size:13px; }
  @media (max-width:560px){ .row{grid-template-columns:1fr} h1{font-size:29px} .card{padding:18px} }
</style>
</head>
<body>
<main>
  <p class="muted">名前は出ません。みんなの文章が、最後に一斉に開きます。</p>
  <h1>匿名一斉公開</h1>

  <section id="home">
    <div class="card">
      <h2>部屋を作る（主催者）</h2>
      <p class="lead">部屋のリンクを知っている人だけが参加できます。文章は公開されるまで、主催者にも表示されません。部屋は作成から24時間後に自動削除されます。</p>
      <form id="createForm">
        <label>管理パスワード<input id="adminPassword" type="password" autocomplete="current-password" required></label>
        <label>お題<input id="prompt" maxlength="200" placeholder="例：最近うれしかったことは？" required></label>
        <div class="row">
          <label>参加人数（上限）<input id="expected" type="number" min="2" max="100" value="8" required></label>
          <label>文字数上限
            <select id="maxChars"><option>100</option><option>300</option><option selected>500</option><option>1000</option><option>2000</option></select>
          </label>
        </div>
        <label class="check"><input id="autoReveal" type="checkbox">定員がそろったら自動で一斉公開する</label>
        <div class="actions"><button type="submit">部屋を作る</button></div>
        <p id="createError" class="error"></p>
      </form>
    </div>
    <p class="muted small">参加する人は、主催者から受け取った部屋のリンクを開いてください。このトップページから部屋の一覧は見られません。</p>
  </section>

  <section id="room" class="hidden">
    <div class="card">
      <p id="roundLabel" class="muted"></p>
      <div id="roomPrompt" class="prompt"></div>
      <div class="progress"><div id="bar" class="bar" style="width:0%"></div></div>
      <p id="progressText" class="muted"></p>
      <p id="roomError" class="error"></p>
    </div>

    <div id="writeCard" class="card hidden">
      <h2>匿名で書く</h2>
      <textarea id="bodyText" placeholder="ここに文章を書いてください"></textarea>
      <p class="muted small"><span id="charCount">0</span> / <span id="charLimit"></span>文字。公開前なら修正できます。</p>
      <div class="actions"><button id="submitBtn" type="button">送信する</button></div>
      <p id="submitMsg" class="ok"></p>
    </div>

    <div id="revealedCard" class="card hidden">
      <h2>一斉公開</h2>
      <p class="muted">順番はシャッフルされています。誰の文章かは表示されません。</p>
      <div id="bodies" class="bodies"></div>
    </div>

    <div id="hostCard" class="card hidden">
      <h2>主催者メニュー</h2>
      <p class="muted">参加者には下のリンクかQRコードを渡してください。主催者用リンクは共有しないでください。</p>
      <div id="shareLink" class="share"></div>
      <div id="qr"></div>
      <div class="actions">
        <button id="copyBtn" class="secondary" type="button">参加者リンクをコピー</button>
        <button id="revealBtn" class="green" type="button">一斉公開する</button>
      </div>
      <div id="nextBox" class="hidden">
        <label>次のお題<input id="nextPrompt" maxlength="200" placeholder="次のお題"></label>
        <div class="row">
          <label>参加人数（上限）<input id="nextExpected" type="number" min="2" max="100"></label>
          <label>文字数上限<select id="nextMaxChars"><option>100</option><option>300</option><option>500</option><option>1000</option><option>2000</option></select></label>
        </div>
        <label class="check"><input id="nextAuto" type="checkbox">定員がそろったら自動で一斉公開する</label>
        <div class="actions"><button id="nextBtn" type="button">次のお題を始める</button></div>
      </div>
      <div class="actions"><button id="deleteBtn" class="danger" type="button">部屋を今すぐ削除</button></div>
      <p id="hostMsg" class="ok"></p>
    </div>
    <p class="muted small">この部屋は作成から24時間後に自動削除されます。</p>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const roomMatch = location.pathname.match(/^\\/r\\/([A-Za-z0-9_-]+)$/);
let state = null;
let pollTimer = null;

function randomToken() {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return [...buf].map(b => b.toString(16).padStart(2, "0")).join("");
}
function participantToken(roomId) {
  const key = "participant:" + roomId;
  let token = localStorage.getItem(key);
  if (!token) { token = randomToken(); localStorage.setItem(key, token); }
  return token;
}
function hostToken(roomId) {
  const hash = new URLSearchParams(location.hash.slice(1));
  const fromHash = hash.get("host");
  const key = "host:" + roomId;
  if (fromHash) localStorage.setItem(key, fromHash);
  return localStorage.getItem(key) || "";
}
async function api(path, options = {}, roomId = null) {
  const headers = { "content-type": "application/json", ...(options.headers || {}) };
  if (roomId) {
    headers["x-participant-token"] = participantToken(roomId);
    const ht = hostToken(roomId);
    if (ht) headers["x-host-token"] = ht;
  }
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "エラーが発生しました");
  return data;
}

if (!roomMatch) {
  $("home").classList.remove("hidden");
  $("createForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("createError").textContent = "";
    try {
      const data = await api("/api/rooms", {
        method: "POST",
        body: JSON.stringify({
          adminPassword: $("adminPassword").value,
          prompt: $("prompt").value,
          expected: Number($("expected").value),
          maxChars: Number($("maxChars").value),
          autoReveal: $("autoReveal").checked,
        }),
      });
      location.href = "/r/" + data.roomId + "#host=" + encodeURIComponent(data.hostToken);
    } catch (err) { $("createError").textContent = err.message; }
  });
} else {
  const roomId = roomMatch[1];
  $("home").classList.add("hidden");
  $("room").classList.remove("hidden");
  const shareUrl = location.origin + "/r/" + roomId;
  $("shareLink").textContent = shareUrl;
  try {
    const qr = qrcode(0, "M");
    qr.addData(shareUrl); qr.make();
    $("qr").innerHTML = qr.createSvgTag({ scalable: true });
  } catch {}

  async function load() {
    try {
      const next = await api("/api/rooms/" + roomId + "/state", {}, roomId);
      const changedRound = !state || state.roundNo !== next.roundNo;
      state = next;
      $("roomError").textContent = "";
      $("roundLabel").textContent = "ラウンド " + state.roundNo;
      $("roomPrompt").textContent = state.prompt;
      $("bar").style.width = Math.min(100, state.submitted / state.expected * 100) + "%";
      $("progressText").textContent = state.status === "revealed"
        ? state.submitted + "件の文章が公開されました"
        : "送信済み " + state.submitted + " / " + state.expected + "人。文章はまだ誰にも見えていません。";
      $("charLimit").textContent = state.maxChars;
      $("bodyText").maxLength = state.maxChars;
      if (changedRound) {
        $("bodyText").value = state.ownBody || "";
        $("submitMsg").textContent = state.ownBody ? "送信済みです。公開前なら修正できます。" : "";
        updateCount();
      }
      $("writeCard").classList.toggle("hidden", state.status !== "collecting");
      $("revealedCard").classList.toggle("hidden", state.status !== "revealed");
      if (state.status === "revealed") {
        $("bodies").replaceChildren(...(state.bodies || []).map((text) => {
          const div = document.createElement("div");
          div.className = "body-card"; div.textContent = text; return div;
        }));
      }
      $("hostCard").classList.toggle("hidden", !state.isHost);
      $("revealBtn").disabled = state.status !== "collecting" || state.submitted === 0;
      $("nextBox").classList.toggle("hidden", state.status !== "revealed");
      if (changedRound) {
        $("nextExpected").value = state.expected;
        $("nextMaxChars").value = String(state.maxChars);
        $("nextAuto").checked = state.autoReveal;
      }
    } catch (err) {
      $("roomError").textContent = err.message;
      clearInterval(pollTimer);
    }
  }
  function updateCount() { $("charCount").textContent = [...$("bodyText").value].length; }
  $("bodyText").addEventListener("input", updateCount);
  $("submitBtn").addEventListener("click", async () => {
    $("submitMsg").textContent = "";
    try {
      await api("/api/rooms/" + roomId + "/submit", {
        method: "POST", body: JSON.stringify({ body: $("bodyText").value }),
      }, roomId);
      $("submitMsg").textContent = "送信しました。公開までお待ちください。";
      await load();
    } catch (err) { $("submitMsg").textContent = err.message; }
  });
  $("copyBtn").addEventListener("click", async () => {
    await navigator.clipboard.writeText(shareUrl);
    $("hostMsg").textContent = "参加者リンクをコピーしました。";
  });
  $("revealBtn").addEventListener("click", async () => {
    if (!confirm("今送信されている文章を一斉公開しますか？")) return;
    try {
      await api("/api/rooms/" + roomId + "/reveal", { method: "POST", body: "{}" }, roomId);
      await load();
    } catch (err) { $("hostMsg").textContent = err.message; }
  });
  $("nextBtn").addEventListener("click", async () => {
    try {
      await api("/api/rooms/" + roomId + "/next", {
        method: "POST",
        body: JSON.stringify({
          prompt: $("nextPrompt").value,
          expected: Number($("nextExpected").value),
          maxChars: Number($("nextMaxChars").value),
          autoReveal: $("nextAuto").checked,
        }),
      }, roomId);
      $("nextPrompt").value = "";
      state = null;
      await load();
    } catch (err) { $("hostMsg").textContent = err.message; }
  });
  $("deleteBtn").addEventListener("click", async () => {
    if (!confirm("部屋と文章をすべて削除しますか？")) return;
    try {
      await api("/api/rooms/" + roomId, { method: "DELETE" }, roomId);
      localStorage.removeItem("host:" + roomId);
      location.href = "/";
    } catch (err) { $("hostMsg").textContent = err.message; }
  });
  load();
  pollTimer = setInterval(load, 2000);
}
</script>
</body>
</html>`;
