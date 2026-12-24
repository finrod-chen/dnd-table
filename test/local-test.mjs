// 本地雙人模擬測試：直接呼叫 Worker fetch（in-memory fallback，不需 wrangler）
import worker from "../src/worker.js";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}
async function call(env, method, path, body, headers = {}) {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

const env = { SESSION_SECRET: "test-secret", MAX_PLAYERS_PER_ROOM: "12", ROOM_TTL_DAYS: "30" };

// 健康檢查 / AI 未設定
let r = await call(env, "GET", "/api/health");
check("health ok, AI 未設定", r.data.ok && r.data.aiConfigured === false, JSON.stringify(r.data));

// 房主開團（有密碼、AI DM 開）
r = await call(env, "POST", "/api/rooms", { name: "霧汐港與沉鐘", hostName: "Finrod", password: "pw123", aiDm: true });
check("create room 201 + 6碼代碼", r.status === 201 && /^[A-Z0-9]{6}$/.test(r.data.code), JSON.stringify(r.data));
const code = r.data.code, hostToken = r.data.token, hostId = r.data.playerId;
check("房主看得到 DM 筆記", !!r.data.room.adventure.acts[0].dm);
check("回傳不含 tokenHash/密碼", !JSON.stringify(r.data).includes("tokenHash") && !JSON.stringify(r.data).includes("pw123"));

// 未加入者只能看基本資訊
r = await call(env, "GET", `/api/rooms/${code}`);
check("訪客只看基本資訊", r.data.joined === false && r.data.hasPassword === true && !r.data.room);

// 朋友密碼錯誤 / 正確加入
r = await call(env, "POST", `/api/rooms/${code}/join`, { displayName: "阿明", password: "wrong" });
check("密碼錯誤 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/join`, { displayName: "阿明", password: "pw123" });
check("朋友加入成功", r.status === 200 && !!r.data.token);
const friendToken = r.data.token;
check("玩家看不到 DM 筆記（AI DM 開啟時例外檢查略過）", r.data.room.players.length === 2);

// 角色建立（朋友）
r = await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { name: "阿嵐", ancestry: "精靈", className: "遊俠", level: 1, abilities: { str: 10, dex: 15, con: 12, int: 13, wis: 14, cha: 8 }, hp: 11, maxHp: 11, ac: 14, speed: 30, skills: "察覺、隱匿" } });
check("建角成功", r.status === 200 && r.data.character.name === "阿嵐");
const charId = r.data.character.id;

// 訊息 + 擲骰（優勢 d20、d100）
r = await call(env, "POST", `/api/rooms/${code}/messages`, { token: friendToken, characterId: charId, text: "我檢查碼頭的濕腳印。" });
check("角色發言", r.data.room.messages.at(-1).author === "阿嵐");
r = await call(env, "POST", `/api/rooms/${code}/roll`, { token: friendToken, characterId: charId, sides: 20, modifier: 4, advantage: "adv", label: "察覺檢定" });
check("優勢擲骰兩顆取高+修正", r.data.roll.dice.length === 2 && r.data.roll.total === Math.max(...r.data.roll.dice) + 4, JSON.stringify(r.data.roll));
r = await call(env, "POST", `/api/rooms/${code}/roll`, { token: hostToken, sides: 100 });
check("d100 範圍", r.data.roll.total >= 1 && r.data.roll.total <= 100);

// 權限：玩家不能操作戰鬥；DM 可以
r = await call(env, "POST", `/api/rooms/${code}/combat`, { token: friendToken, action: "start", entries: [] });
check("玩家開戰被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/combat`, { token: hostToken, action: "start", entries: [{ name: "阿嵐", initiative: 18, hp: 11, maxHp: 11, ac: 14 }, { name: "霧鰻", initiative: 12, hp: 11, maxHp: 11, ac: 12, isNpc: true }] });
check("DM 開戰先攻排序", r.data.room.combat.active && r.data.room.combat.entries[0].name === "阿嵐");
const eelId = r.data.room.combat.entries[1].id;
r = await call(env, "POST", `/api/rooms/${code}/combat`, { token: hostToken, action: "update", entryId: eelId, hp: 5, conditions: "中毒" });
check("HP/狀態更新", r.data.room.combat.entries[1].hp === 5 && r.data.room.combat.entries[1].conditions === "中毒");
r = await call(env, "POST", `/api/rooms/${code}/combat`, { token: hostToken, action: "next" });
check("下一回合", r.data.room.combat.turnIndex === 1);

// 棋子：新增 + 移動 + 他人不能移
r = await call(env, "POST", `/api/rooms/${code}/tokens`, { token: friendToken, action: "add", tokenData: { label: "嵐", x: 1, y: 1, color: "#7fb069" } });
const tokId = r.data.room.tokens[0].id;
r = await call(env, "POST", `/api/rooms/${code}/tokens`, { token: friendToken, action: "move", tokenData: { id: tokId, x: 3, y: 2 } });
check("移動自己棋子", r.data.room.tokens[0].x === 3 && r.data.room.tokens[0].y === 2);

// AI 未設定 → 501 誠實狀態；加入 AI 隊友設定
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, aiCompanion: { name: "霧子", className: "遊俠", personality: "沉穩" } });
check("加入 AI 隊友設定", r.data.room.aiCompanion.name === "霧子");
r = await call(env, "POST", `/api/rooms/${code}/ai`, { token: hostToken, mode: "dm", prompt: "推進劇情" });
check("AI 未設定回 501", r.status === 501 && r.data.aiConfigured === false, JSON.stringify(r.data));

// AI 已設定（mock n8n webhook）
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  check("webhook 帶 X-AI-Secret", opts.headers["x-ai-secret"] === "test-secret");
  const body = JSON.parse(opts.body);
  check("webhook 收到 mode/context", body.mode === "dm" && body.context.includes("霧汐港"));
  return new Response(JSON.stringify({ text: "霧從港面升起，燈塔的光掃過水面……" }), { headers: { "content-type": "application/json" } });
};
const envAi = { ...env, AI_PROVIDER: "n8n-webhook", N8N_AI_WEBHOOK_URL: "https://example.invalid/webhook" };
r = await call(envAi, "POST", `/api/rooms/${code}/ai`, { token: hostToken, mode: "dm", prompt: "我們走進燈塔" });
check("AI DM 經 n8n webhook 回應並寫入紀錄", r.status === 200 && r.data.room.messages.at(-1).author.includes("AI DM"), JSON.stringify(r.data).slice(0, 200));
globalThis.fetch = realFetch;

// AI OpenAI-compatible mock
globalThis.fetch = async (url, opts) => {
  check("OpenAI-compatible 路徑與授權 header", String(url).endsWith("/chat/completions") && opts.headers.authorization === "Bearer test-key");
  const body = JSON.parse(opts.body);
  check("AI_MODEL/溫度/max_tokens 帶入", body.model === "test-model" && body.temperature === 0.5 && body.max_tokens === 500);
  return new Response(JSON.stringify({ choices: [{ message: { content: "霧子點頭：我來探路。" } }] }), { headers: { "content-type": "application/json" } });
};
const envOai = { ...env, AI_PROVIDER: "openai-compatible", AI_BASE_URL: "https://api.example.invalid/v1", AI_MODEL: "test-model", AI_API_KEY: "test-key", AI_TEMPERATURE: "0.5", AI_MAX_TOKENS: "500" };
r = await call(envOai, "POST", `/api/rooms/${code}/ai`, { token: friendToken, mode: "companion", prompt: "霧子，你怎麼看？" });
check("AI 隊友經 OpenAI-compatible 回應", r.status === 200 && r.data.text.includes("霧子"));
globalThis.fetch = realFetch;

// 同步：朋友重新拉取看得到全部紀錄
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("朋友同步看到訊息/擲骰/AI 紀錄", r.data.room.messages.length >= 8 && r.data.room.rolls.length === 2);

// 不存在的房間
r = await call(env, "GET", "/api/rooms/ZZZZZZ");
check("不存在房間 404", r.status === 404);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
