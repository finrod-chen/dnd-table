// DND 線上跑團 — 公網版 Worker
// 房間狀態存 Durable Object（每房一個 DO，SQLite-backed storage）。
// 本地測試 / 無 DO binding 時退回 in-memory（僅供開發，正式部署必須綁 DO）。
// 環境變數（Cloudflare Worker > Settings > Variables and Secrets / Bindings）：
//   Secrets: AI_API_KEY, SESSION_SECRET
//   Plain vars: AI_PROVIDER (openai-compatible | n8n-webhook), AI_BASE_URL, AI_MODEL,
//     N8N_AI_WEBHOOK_URL, PUBLIC_BASE_URL, ALLOWED_ORIGINS, MAX_PLAYERS_PER_ROOM,
//     ROOM_TTL_DAYS, AI_MAX_TOKENS, AI_TEMPERATURE
//   Binding: ROOMS (Durable Object)
// AI 未設定時 /api/.../ai 回 501 + 設定狀態，不假裝 AI 已接通。金鑰絕不進前端。

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_AI_PER_HOUR = 30;

function uid() {
  return crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
}
function roomCode() {
  let s = "";
  const buf = new Uint8Array(6);
  crypto.getRandomValues(buf);
  for (const b of buf) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s;
}
async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
function now() { return new Date().toISOString(); }
function clampStr(v, max) { return String(v ?? "").slice(0, max); }
function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}

export function seedAdventure() {
  return {
    title: "霧汐港與沉鐘",
    playerHandout:
      "霧汐港是座靠潮汐吃飯的小港。三年前港外沉了一口鑄鐘，之後每逢大霧，港裡就有人聽見鐘聲，聽見的人會忘記自己剛才要去哪。昨夜，守燈人老陶失蹤了，燈塔的燈卻還亮著——只是光是往海裡照的。鎮長請你們在今晚漲潮前查清楚。",
    acts: [
      { name: "第一幕・霧裡的港", player: "在港邊打聽老陶的去向，檢查燈塔與碼頭的異常。", dm: "線索：碼頭木樁有新鮮的濕腳印往海裡走；酒館老闆娘記得老陶買了三份晚餐；燈塔樓梯有海草，但門是從裡面閂上的。遭遇（可選）：2 隻霧鰻（原創生物，AC 12、HP 11、咬擊 +4，1d6+2）從排水溝竄出。" },
      { name: "第二幕・退潮的石階", player: "退潮時港外露出一道石階，通往沉鐘所在的礁洞。", dm: "石階濕滑（敏捷豁免 DC 12，失敗滑倒受 1d6 傷害）。礁洞壁上有潮汐刻痕，記錄著『鐘響三次，霧就記住一個名字』。老陶被困在洞內結界後，神智清醒但說不出自己的名字。" },
      { name: "第三幕・沉鐘", player: "沉鐘半埋在礁洞深處，霧正從鐘口往外湧。", dm: "抉擇：敲鐘（全員感知豁免 DC 13，成功者想起被霧偷走的記憶，霧退散）、封鐘（需完成智力（奧秘）DC 14 的儀式檢定連續成功 2 次，期間霧鰻增援）、或帶老陶逃離（鐘聲追隨，留下續集鉤子）。獎勵建議：每人 300 XP、港務局謝禮 150 gp、老陶的手繪潮汐圖（劇情道具）。" },
    ],
  };
}

function newRoom({ name, hostName, passwordHash, aiDm, _forceCode }) {
  const hostId = uid();
  return {
    code: _forceCode || roomCode(),
    name: clampStr(name || "未命名冒險", 60),
    createdAt: now(),
    updatedAt: now(),
    passwordHash: passwordHash || null,
    aiDm: !!aiDm,
    aiCompanion: null,
    hostId,
    players: [{ id: hostId, displayName: clampStr(hostName || "DM", 30), isHost: true, joinedAt: now(), tokenHash: null }],
    characters: [],
    messages: [{ id: uid(), at: now(), author: "系統", kind: "system", text: "房間建立完成。把連結貼給朋友，他們輸入顯示名稱就能加入，不需要帳號。" }],
    rolls: [],
    combat: { active: false, round: 0, turnIndex: 0, entries: [] },
    tokens: [],
    adventure: seedAdventure(),
    aiCalls: [],
  };
}

function publicView(room, viewerId) {
  const isHost = viewerId === room.hostId;
  return {
    code: room.code,
    name: room.name,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    hasPassword: !!room.passwordHash,
    aiDm: room.aiDm,
    aiCompanion: room.aiCompanion,
    isHost,
    players: room.players.map((p) => ({ id: p.id, displayName: p.displayName, isHost: p.isHost, joinedAt: p.joinedAt })),
    characters: room.characters,
    messages: room.messages.slice(-200),
    rolls: room.rolls.slice(-100),
    combat: room.combat,
    tokens: room.tokens,
    adventure: {
      title: room.adventure.title,
      playerHandout: room.adventure.playerHandout,
      acts: room.adventure.acts.map((a) => ({ name: a.name, player: a.player, dm: isHost ? a.dm : undefined })),
    },
  };
}

async function tokenHash(env, token) {
  return sha256(`${env.SESSION_SECRET || "dev-only-change-me"}:${token}`);
}
async function findPlayer(room, env, token) {
  if (!token) return null;
  const h = await tokenHash(env, token);
  return room.players.find((p) => p.tokenHash === h) || null;
}

function rollDice({ sides, count, modifier, advantage }) {
  sides = [4, 6, 8, 10, 12, 20, 100].includes(sides) ? sides : 20;
  count = clampInt(count, 1, 20, 1);
  modifier = clampInt(modifier, -20, 20, 0);
  const one = () => 1 + Math.floor(Math.random() * sides);
  let dice = Array.from({ length: count }, one);
  let kept = dice;
  let note = "";
  if (advantage && sides === 20 && count === 1) {
    const second = one();
    dice = [dice[0], second];
    kept = [advantage === "adv" ? Math.max(...dice) : Math.min(...dice)];
    note = advantage === "adv" ? "優勢" : "劣勢";
  }
  const total = kept.reduce((a, b) => a + b, 0) + modifier;
  return { sides, count, modifier, advantage: note || null, dice, kept, total };
}

async function callAI(env, { mode, prompt, context }) {
  if (env.AI_PROVIDER === "n8n-webhook" && env.N8N_AI_WEBHOOK_URL) {
    const headers = { "content-type": "application/json" };
    if (env.SESSION_SECRET) headers["x-ai-secret"] = env.SESSION_SECRET;
    const res = await fetch(env.N8N_AI_WEBHOOK_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode, prompt, context }),
    });
    if (!res.ok) throw new Error(`AI webhook 回應 ${res.status}`);
    const data = await res.json();
    const text = data.text || data.output || data.reply;
    if (!text) throw new Error("AI webhook 沒有回傳 text");
    return String(text).slice(0, 4000);
  }
  if (env.AI_API_KEY && env.AI_BASE_URL && env.AI_MODEL) {
    const res = await fetch(`${String(env.AI_BASE_URL).replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.AI_API_KEY}` },
      body: JSON.stringify({
        model: env.AI_MODEL,
        messages: [
          { role: "system", content: context },
          { role: "user", content: prompt },
        ],
        temperature: Math.min(2, Math.max(0, parseFloat(env.AI_TEMPERATURE) || 0.8)),
        max_tokens: clampInt(env.AI_MAX_TOKENS, 64, 8000, 800),
      }),
    });
    if (!res.ok) throw new Error(`AI API 回應 ${res.status}`);
    const data = await res.json();
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error("AI API 沒有回傳內容");
    return String(text).slice(0, 4000);
  }
  return null;
}
export function aiConfigured(env) {
  if (env.AI_PROVIDER === "n8n-webhook") return !!env.N8N_AI_WEBHOOK_URL;
  return !!(env.AI_API_KEY && env.AI_BASE_URL && env.AI_MODEL);
}

// ---- 房間操作（純邏輯，DO 與本地 in-memory 共用）----
export async function handleRoomOp(room, op, body, env) {
  // room 為 null 表示房間不存在（create 除外）
  if (op === "create") {
    const r = newRoom(body);
    const ttlDays = clampInt(env.ROOM_TTL_DAYS, 1, 365, 30);
    r.expiresAt = new Date(Date.now() + ttlDays * 86400_000).toISOString();
    const rawToken = uid();
    r.players[0].tokenHash = await tokenHash(env, rawToken);
    return { room: r, status: 201, data: { code: r.code, playerId: r.hostId, token: rawToken, room: publicView(r, r.hostId) } };
  }
  if (!room) return { room: null, status: 404, data: { error: "找不到這個房間代碼" } };
  if (room.expiresAt && Date.parse(room.expiresAt) < Date.now()) {
    return { room, status: 410, data: { error: "這個房間已過期（ROOM_TTL_DAYS），請開新團" } };
  }

  if (op === "join") {
    if (room.passwordHash) {
      const hash = await sha256(clampStr(body.password, 100));
      if (hash !== room.passwordHash) return { room, status: 403, data: { error: "房間密碼不正確" } };
    }
    const maxPlayers = clampInt(env.MAX_PLAYERS_PER_ROOM, 2, 50, 12);
    if (room.players.length >= maxPlayers) return { room, status: 403, data: { error: `房間已滿（上限 ${maxPlayers} 人）` } };
    const rawToken = uid();
    const player = { id: uid(), displayName: clampStr(body.displayName || "冒險者", 30), isHost: false, joinedAt: now(), tokenHash: await tokenHash(env, rawToken) };
    room.players.push(player);
    room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `${player.displayName} 加入了房間。` });
    room.updatedAt = now();
    return { room, status: 200, data: { code: room.code, playerId: player.id, token: rawToken, room: publicView(room, player.id) } };
  }

  const player = await findPlayer(room, env, body.token);
  if (op === "view") {
    // 未加入者只能看到基本資訊（房名、是否需要密碼），看不到內容
    if (!player) {
      return { room, status: 200, data: { code: room.code, name: room.name, hasPassword: !!room.passwordHash, joined: false, playerCount: room.players.length } };
    }
    return { room, status: 200, data: { joined: true, room: publicView(room, player.id) } };
  }
  if (!player) return { room, status: 401, data: { error: "尚未加入房間或身分已失效，請重新加入" } };
  const isHost = player.isHost;
  const touch = () => { room.updatedAt = now(); };

  switch (op) {
    case "character": {
      const c = body.character || {};
      const existing = room.characters.find((x) => x.ownerId === player.id && x.id === c.id);
      const rec = {
        id: existing ? existing.id : uid(),
        ownerId: player.id,
        ownerName: player.displayName,
        name: clampStr(c.name || "未命名角色", 40),
        ancestry: clampStr(c.ancestry, 30),
        className: clampStr(c.className, 30),
        level: clampInt(c.level, 1, 20, 1),
        abilities: Object.fromEntries(["str", "dex", "con", "int", "wis", "cha"].map((k) => [k, clampInt(c.abilities?.[k], 1, 30, 10)])),
        hp: clampInt(c.hp, 0, 999, 10),
        maxHp: clampInt(c.maxHp, 1, 999, 10),
        ac: clampInt(c.ac, 0, 30, 10),
        speed: clampInt(c.speed, 0, 120, 30),
        skills: clampStr(c.skills, 300),
        inventory: clampStr(c.inventory, 500),
        notes: clampStr(c.notes, 1000),
        updatedAt: now(),
      };
      if (existing) Object.assign(existing, rec); else room.characters.push(rec);
      touch();
      return { room, status: 200, data: { character: rec, room: publicView(room, player.id) } };
    }
    case "message": {
      const text = clampStr(body.text, 1000).trim();
      if (!text) return { room, status: 400, data: { error: "訊息不能是空的" } };
      const ch = room.characters.find((x) => x.id === body.characterId && x.ownerId === player.id);
      room.messages.push({ id: uid(), at: now(), author: ch ? ch.name : player.displayName, kind: "chat", text });
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "roll": {
      const r = rollDice(body);
      const ch = room.characters.find((x) => x.id === body.characterId && x.ownerId === player.id);
      const rec = { id: uid(), at: now(), author: ch ? ch.name : player.displayName, label: clampStr(body.label, 60), ...r };
      room.rolls.push(rec);
      room.messages.push({
        id: uid(), at: now(), author: rec.author, kind: "roll",
        text: `🎲 ${rec.label ? rec.label + "：" : ""}d${r.sides}${r.advantage ? "（" + r.advantage + "）" : ""} 擲出 [${r.dice.join(", ")}]${r.modifier ? (r.modifier > 0 ? " +" : " ") + r.modifier : ""} = ${r.total}`,
      });
      touch();
      return { room, status: 200, data: { roll: rec, room: publicView(room, player.id) } };
    }
    case "combat": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能操作戰鬥追蹤" } };
      const action = body.action;
      if (action === "start") {
        const entries = (Array.isArray(body.entries) ? body.entries : []).slice(0, 30).map((e) => ({
          id: uid(), name: clampStr(e.name, 40), initiative: clampInt(e.initiative, -10, 50, 10),
          hp: clampInt(e.hp, 0, 999, 10), maxHp: clampInt(e.maxHp, 1, 999, 10),
          ac: clampInt(e.ac, 0, 30, 10), conditions: clampStr(e.conditions, 120), isNpc: !!e.isNpc,
        })).sort((a, b) => b.initiative - a.initiative);
        room.combat = { active: true, round: 1, turnIndex: 0, entries };
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `⚔️ 戰鬥開始！先攻順序：${entries.map((e) => e.name).join(" → ")}` });
      } else if (action === "next") {
        if (!room.combat.active || !room.combat.entries.length) return { room, status: 400, data: { error: "尚未開始戰鬥" } };
        room.combat.turnIndex += 1;
        if (room.combat.turnIndex >= room.combat.entries.length) { room.combat.turnIndex = 0; room.combat.round += 1; }
        const cur = room.combat.entries[room.combat.turnIndex];
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `第 ${room.combat.round} 輪，輪到 ${cur.name}。` });
      } else if (action === "update") {
        const e = room.combat.entries.find((x) => x.id === body.entryId);
        if (!e) return { room, status: 404, data: { error: "找不到戰鬥單位" } };
        if (body.hp !== undefined) e.hp = clampInt(body.hp, 0, 999, e.hp);
        if (body.conditions !== undefined) e.conditions = clampStr(body.conditions, 120);
      } else if (action === "end") {
        room.combat = { active: false, round: 0, turnIndex: 0, entries: [] };
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: "戰鬥結束。" });
      } else {
        return { room, status: 400, data: { error: "未知的戰鬥操作" } };
      }
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "token": {
      const t = body.tokenData || {};
      if (body.action === "add") {
        if (room.tokens.length >= 40) return { room, status: 400, data: { error: "棋子數量已達上限" } };
        room.tokens.push({ id: uid(), label: clampStr(t.label || "棋子", 20), x: clampInt(t.x, 0, 9, 0), y: clampInt(t.y, 0, 7, 0), color: clampStr(t.color || "#b8860b", 20), ownerId: player.id });
      } else if (body.action === "move") {
        const tok = room.tokens.find((x) => x.id === t.id);
        if (!tok) return { room, status: 404, data: { error: "找不到棋子" } };
        if (!isHost && tok.ownerId !== player.id) return { room, status: 403, data: { error: "只能移動自己的棋子" } };
        tok.x = clampInt(t.x, 0, 9, tok.x); tok.y = clampInt(t.y, 0, 7, tok.y);
      } else if (body.action === "remove") {
        const tok = room.tokens.find((x) => x.id === t.id);
        if (tok && !isHost && tok.ownerId !== player.id) return { room, status: 403, data: { error: "只能移除自己的棋子" } };
        room.tokens = room.tokens.filter((x) => x.id !== t.id);
      }
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "settings": {
      if (!isHost) return { room, status: 403, data: { error: "只有房主能改房間設定" } };
      if (body.aiDm !== undefined) room.aiDm = !!body.aiDm;
      if (body.aiCompanion !== undefined) {
        room.aiCompanion = body.aiCompanion
          ? { name: clampStr(body.aiCompanion.name || "霧子", 30), className: clampStr(body.aiCompanion.className || "遊俠", 30), personality: clampStr(body.aiCompanion.personality || "沉穩、好奇心強", 200) }
          : null;
      }
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "ai": {
      const mode = body.mode === "dm" ? "dm" : "companion";
      if (mode === "dm" && !room.aiDm) return { room, status: 400, data: { error: "AI DM 模式尚未開啟（房主可在桌面開啟）" } };
      if (mode === "companion" && !room.aiCompanion) return { room, status: 400, data: { error: "尚未加入 AI 隊友（房主可在桌面加入）" } };
      if (!aiConfigured(env)) {
        return { room, status: 501, data: { error: "AI 尚未設定：站長需在 Worker 設定 AI_PROVIDER 與 AI_API_KEY（或 N8N_AI_WEBHOOK_URL）後才能使用。", aiConfigured: false } };
      }
      const hourAgo = Date.now() - 3600_000;
      room.aiCalls = room.aiCalls.filter((t) => t > hourAgo);
      if (room.aiCalls.length >= MAX_AI_PER_HOUR) return { room, status: 429, data: { error: "本房間 AI 呼叫已達每小時上限，請稍後再試" } };
      const recent = room.messages.slice(-20).map((m) => `${m.author}：${m.text}`).join("\n");
      const party = room.characters.map((c) => `${c.name}（${c.ancestry} ${c.className} Lv${c.level}，HP ${c.hp}/${c.maxHp}）`).join("、") || "（尚無角色）";
      const context = mode === "dm"
        ? `你是桌上角色扮演遊戲的主持人（DM），用繁體中文敘事與裁定。劇本《${room.adventure.title}》：${room.adventure.playerHandout}\n幕次與 DM 筆記：\n${room.adventure.acts.map((a) => `${a.name}\n玩家面：${a.player}\nDM筆記：${a.dm}`).join("\n")}\n隊伍：${party}\n規則：需要檢定時明確說出檢定種類與 DC，請玩家用站內擲骰，不要自己編造擲骰結果；不要替玩家決定行動。`
        : `你是桌上角色扮演遊戲的 AI 隊友「${room.aiCompanion.name}」（${room.aiCompanion.className}，個性：${room.aiCompanion.personality}），用繁體中文以角色身分說話與行動。隊伍：${party}。不要替其他玩家或 DM 做決定；需要檢定時說出你想做的檢定。`;
      const prompt = `最近的冒險紀錄：\n${recent}\n\n玩家請求：${clampStr(body.prompt || "請推進劇情", 500)}`;
      let text;
      try {
        text = await callAI(env, { mode, prompt, context });
      } catch (e) {
        return { room, status: 502, data: { error: `AI 呼叫失敗：${e.message}` } };
      }
      room.aiCalls.push(Date.now());
      const author = mode === "dm" ? "🎭 AI DM" : `🤖 ${room.aiCompanion.name}`;
      room.messages.push({ id: uid(), at: now(), author, kind: "ai", text });
      touch();
      return { room, status: 200, data: { text, room: publicView(room, player.id) } };
    }
    default:
      return { room, status: 400, data: { error: "未知操作" } };
  }
}

// ---- Durable Object ----
export class RoomDO {
  constructor(state, env) { this.state = state; this.env = env; }
  async fetch(request) {
    const { op, body } = await request.json();
    let room = (await this.state.storage.get("room")) || null;
    if (op === "create" && room) return json({ error: "代碼碰撞，請重試" }, 409);
    const result = await handleRoomOp(room, op, body || {}, this.env);
    if (result.room) await this.state.storage.put("room", result.room);
    return json(result.data, result.status);
  }
}

// ---- 本地 in-memory fallback（開發/測試）----
const memoryRooms = new Map();
async function memoryOp(code, op, body, env) {
  const room = code ? memoryRooms.get(code) || null : null;
  if (op === "create" && code && memoryRooms.has(code)) return json({ error: "代碼碰撞，請重試" }, 409);
  const result = await handleRoomOp(room, op, body || {}, env);
  if (result.room) memoryRooms.set(result.room.code, result.room);
  return json(result.data, result.status);
}

async function dispatch(env, code, op, body) {
  if (env.ROOMS) {
    const id = env.ROOMS.idFromName(code);
    const stub = env.ROOMS.get(id);
    return stub.fetch("https://room.internal/", { method: "POST", body: JSON.stringify({ op, body }) });
  }
  return memoryOp(code, op, body, env);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    // CORS：預設同源（前端與 API 同一個 Worker，不需要 CORS）。
    // ALLOWED_ORIGINS 填逗號分隔來源時才放行跨源；不建議填 *。
    const origin = request.headers.get("origin");
    const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean);
    const corsOrigin = origin && (allowed.includes(origin) || allowed.includes("*")) ? origin : null;
    if (request.method === "OPTIONS" && corsOrigin) {
      return new Response(null, { headers: { "access-control-allow-origin": corsOrigin, "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-player-token" } });
    }
    const withCors = (res) => {
      if (!corsOrigin) return res;
      const h = new Headers(res.headers); h.set("access-control-allow-origin", corsOrigin);
      return new Response(res.body, { status: res.status, headers: h });
    };
    const res = await route(request, env, url, path);
    return withCors(res);
  },
};

async function route(request, env, url, path) {

    if (path === "/api/health") return json({ ok: true, aiConfigured: aiConfigured(env), storage: env.ROOMS ? "durable-object" : "memory-dev-only" });
    if (path === "/api/config") return json({ aiConfigured: aiConfigured(env), aiProvider: env.AI_PROVIDER || "openai-compatible", publicBaseUrl: env.PUBLIC_BASE_URL || null });

    if (path === "/api/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (body.password) body.passwordHash = await sha256(clampStr(body.password, 100));
      delete body.password;
      // 先產生代碼決定 DO，再建立；碰撞時重試
      for (let i = 0; i < 5; i++) {
        const code = roomCode();
        // handleRoomOp create 會自己產代碼；這裡改走預先指定：暫存到 body
        const res = await dispatch(env, code, "create", { ...body, _forceCode: code });
        if (res.status !== 409) {
          const data = await res.json();
          // 若代碼與 DO 名稱不一致（in-memory 路徑），以回傳代碼為準即可
          return json(data, res.status);
        }
      }
      return json({ error: "建立房間失敗，請重試" }, 500);
    }

    const m = path.match(/^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|characters|messages|roll|combat|tokens|settings|ai))?$/);
    if (m) {
      const code = m[1];
      const sub = m[2];
      if (!sub && request.method === "GET") {
        const token = request.headers.get("x-player-token") || url.searchParams.get("token") || "";
        return dispatch(env, code, "view", { token });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const opMap = { join: "join", characters: "character", messages: "message", roll: "roll", combat: "combat", tokens: "token", settings: "settings", ai: "ai" };
        return dispatch(env, code, opMap[sub], body);
      }
    }

    if (path.startsWith("/api/")) return json({ error: "not found" }, 404);
    // 靜態資產（Workers Static Assets）；本地測試無 ASSETS 時回說明
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("DND 線上跑團 API 運作中。前端請由 Workers Static Assets 提供（public/index.html）。", { headers: { "content-type": "text/plain; charset=utf-8" } });
}
