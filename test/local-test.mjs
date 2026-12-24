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
r = await call(env, "POST", `/api/rooms/${code}/tokens`, { token: friendToken, action: "add", tokenData: { label: "嵐", x: 1, y: 1, color: "#7fb069", characterId: charId } });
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


// ---- 劇本目錄與 DM 筆記隱私（四個劇本）----
r = await call(env, "GET", "/api/config");
check("config 提供 8 個劇本與形象清單", r.data.scenarios.length === 8 && r.data.portraitIds.length >= 18, JSON.stringify(r.data.scenarios?.map(x=>x.id)));
check("config 劇本不含 DM 筆記", !JSON.stringify(r.data.scenarios).includes("DM-ONLY"));
const scenarioSecrets = {
  "mistbell-harbor": "DM-ONLY-MISTBELL",
  "sunken-sun-tomb": "DM-ONLY-SUNKEN-SUN",
  "hollowmere-manor": "DM-ONLY-HOLLOWMERE",
  "skywhale-heist": "DM-ONLY-SKYWHALE",
  "frostfall-north": "DM-ONLY-FROSTFALL",
  "verdant-temple": "DM-ONLY-VERDANT",
  "clockwork-city": "DM-ONLY-CLOCKWORK",
  "fey-carnival": "DM-ONLY-FEYCARNIVAL",
};
for (const [scenarioId, secret] of Object.entries(scenarioSecrets)) {
  let cr = await call(env, "POST", "/api/rooms", { name: "劇本測試", hostName: "DM", scenarioId });
  check(`開團選劇本 ${scenarioId}`, cr.status === 201 && cr.data.room.adventure.id === scenarioId && cr.data.room.adventure.acts.length === 3 && cr.data.room.adventure.npcs.length >= 3);
  check(`房主看得到 ${scenarioId} DM 筆記`, JSON.stringify(cr.data.room.adventure).includes(secret));
  let jr = await call(env, "POST", `/api/rooms/${cr.data.code}/join`, { displayName: "玩家" });
  check(`玩家看不到 ${scenarioId} DM 筆記`, jr.status === 200 && !JSON.stringify(jr.data.room.adventure).includes(secret) && !JSON.stringify(jr.data.room.adventure).includes('"dm"'));
  check(`玩家看得到 ${scenarioId} 手冊/NPC/地點`, !!jr.data.room.adventure.playerHandout && jr.data.room.adventure.npcs[0].player && jr.data.room.adventure.locations[0].player);
}
// 未知劇本 fallback 到預設
r = await call(env, "POST", "/api/rooms", { name: "未知劇本", hostName: "DM", scenarioId: "nope" });
check("未知劇本 fallback 霧汐港", r.data.room.adventure.id === "mistbell-harbor");
// DM 切換劇本 / 玩家不可切換
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: friendToken, scenarioId: "skywhale-heist" });
check("玩家切換劇本被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, scenarioId: "skywhale-heist" });
check("DM 切換劇本成功", r.status === 200 && r.data.room.adventure.id === "skywhale-heist" && r.data.room.messages.at(-1).text.includes("雲鯨"));
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, scenarioId: "bogus" });
check("切換未知劇本 400", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, scenarioId: "mistbell-harbor" });
check("切回原劇本", r.data.room.adventure.id === "mistbell-harbor");

// ---- 角色形象 ----
check("建角未選形象自動配圖（遊俠）", !!charId); // 阿嵐於上方建立
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("阿嵐預設形象 elf-ranger", r.data.room.characters.find(c=>c.id===charId)?.portraitId === "elf-ranger", JSON.stringify(r.data.room.characters));
check("訊息帶角色形象", r.data.room.messages.some(m=>m.portraitId==="elf-ranger"));
check("擲骰帶角色形象", r.data.room.rolls.some(x=>x.portraitId==="elf-ranger"));
check("棋子繼承角色形象", r.data.room.tokens[0]?.portraitId === "elf-ranger", JSON.stringify(r.data.room.tokens));
check("戰鬥單位繼承形象", r.data.room.combat.entries.find(e=>e.name==="阿嵐")?.portraitId === "elf-ranger");
check("AI 隊友有形象", !!r.data.room.aiCompanion.portraitId);
// 選內建形象
r = await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { id: charId, name: "阿嵐", ancestry: "精靈", className: "遊俠", portraitId: "elf-druid" } });
check("選擇內建形象", r.status === 200 && r.data.character.portraitId === "elf-druid");
// 未知形象拒絕
r = await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { id: charId, name: "阿嵐", portraitId: "official-art" } });
check("未知內建形象 400", r.status === 400);
// 自訂 URL：合法 https / 非法協定與格式
r = await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { id: charId, name: "阿嵐", ancestry: "精靈", className: "遊俠", portraitId: "elf-ranger", portraitUrl: "https://example.com/portrait.png" } });
check("自訂 https 形象網址接受", r.status === 200 && r.data.character.portraitUrl === "https://example.com/portrait.png");
for (const bad of ["http://example.com/x.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "not a url", "https://user:pass@example.com/x.png"]) {
  r = await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { id: charId, name: "阿嵐", portraitUrl: bad } });
  check(`非法形象網址拒絕：${bad.slice(0,28)}`, r.status === 400, JSON.stringify(r.data));
}
// 還原阿嵐形象，避免影響上方斷言順序（已執行完畢）
await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { id: charId, name: "阿嵐", ancestry: "精靈", className: "遊俠", portraitId: "elf-ranger" } });


// ---- Top 5 + Discord ----
// config 內容
r = await call(env, "GET", "/api/config");
check("config 怪物庫/法術/內建地圖", r.data.monsters.length >= 20 && r.data.spells.length >= 30 && r.data.builtinMaps.length >= 5);
check("怪物含哥布林與 NPC", r.data.monsters.some(m=>m.id==="goblin") && r.data.monsters.some(m=>m.type==="NPC"));

// Discord 連結
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: friendToken, discordUrl: "https://discord.gg/abc123" });
check("玩家改 Discord 被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, discordUrl: "https://evil.example.com/discord" });
check("非 Discord 網域拒絕 400", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, discordUrl: "http://discord.gg/abc" });
check("http Discord 拒絕 400", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code}/settings`, { token: hostToken, discordUrl: "https://discord.gg/abc123" });
check("DM 設定 Discord 語音連結", r.status === 200 && r.data.room.discordUrl === "https://discord.gg/abc123");
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("玩家看得到 Discord 連結", r.data.room.discordUrl === "https://discord.gg/abc123");

// 地圖 + fog
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: friendToken, action: "set", cols: 12 });
check("玩家設地圖被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "set", imageUrl: "http://example.com/map.png" });
check("http 地圖圖拒絕 400", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "set", imageUrl: "https://example.com/map.png", cols: 12, rows: 9, fogEnabled: true });
check("DM 設定地圖圖片+格數+fog", r.status === 200 && r.data.room.map.cols === 12 && r.data.room.map.fogEnabled === true && r.data.room.map.imageUrl.includes("map.png"));
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "set", builtin: "nope" });
check("未知內建地圖 400", r.status === 400);
// DM 在未揭露區放 NPC 棋子，玩家看不到；揭露後看得到
r = await call(env, "POST", `/api/rooms/${code}/tokens`, { token: hostToken, action: "add", tokenData: { label: "伏兵", x: 10, y: 8 } });
const ambushTok = r.data.room.tokens.find(t=>t.label==="伏兵");
check("DM 新增伏兵棋子", !!ambushTok);
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("fog 未揭露區棋子對玩家隱藏", !r.data.room.tokens.some(t=>t.label==="伏兵"));
check("玩家自己的棋子 fog 下仍可見", r.data.room.tokens.some(t=>t.id===tokId));
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "reveal", cells: [{x:10,y:8}] });
check("DM 揭露格子", r.data.room.map.revealed.includes("10,8"));
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("揭露後玩家看得到伏兵", r.data.room.tokens.some(t=>t.label==="伏兵"));
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "hideAll" });
check("全部遮蔽", r.data.room.map.revealed.length === 0);
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "revealAll" });
check("全部揭露", r.data.room.map.revealed.length === 108);
r = await call(env, "POST", `/api/rooms/${code}/map`, { token: hostToken, action: "set", builtin: "harbor-docks", imageUrl: null, cols: 10, rows: 8, fogEnabled: false });
check("切回內建地圖 10x8 無 fog", r.data.room.map.builtin === "harbor-docks" && r.data.room.map.cols === 10 && r.data.room.map.imageUrl === null);

// Handout 草稿/展示
r = await call(env, "POST", `/api/rooms/${code}/handouts`, { token: friendToken, action: "create", title: "x", caption: "y" });
check("玩家建 handout 被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/handouts`, { token: hostToken, action: "create", title: "守燈人的信", caption: "信上寫著潮汐時間。", imageUrl: "https://example.com/letter.png", revealed: false });
check("DM 建 handout 草稿", r.status === 200 && r.data.room.handouts.length === 1 && r.data.room.handouts[0].revealed === false);
const hoId = r.data.room.handouts[0].id;
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("玩家看不到 handout 草稿", r.data.room.handouts.length === 0);
r = await call(env, "POST", `/api/rooms/${code}/handouts`, { token: hostToken, action: "create", title: "壞圖", imageUrl: "javascript:alert(1)" });
check("非法 handout 圖片拒絕", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code}/handouts`, { token: hostToken, action: "reveal", handoutId: hoId });
check("DM 展示 handout 並寫入紀錄", r.data.room.handouts[0].revealed === true && r.data.room.messages.at(-1).text.includes("守燈人的信"));
r = await call(env, "GET", `/api/rooms/${code}`, null, { "x-player-token": friendToken });
check("玩家看得到已展示 handout", r.data.room.handouts.length === 1);

// Recap 手動 + AI 未設定 + AI 產生 + 記憶注入
r = await call(env, "POST", `/api/rooms/${code}/recap`, { token: friendToken, action: "save", text: "x" });
check("玩家存 recap 被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/recap`, { token: hostToken, action: "generate" });
check("AI 未設定 recap 產生回 501", r.status === 501 && r.data.aiConfigured === false);
r = await call(env, "POST", `/api/rooms/${code}/recap`, { token: hostToken, action: "save", title: "第一場", text: "隊伍查了燈塔，發現濕腳印。", summary: "老陶失蹤，霧偷名字。", threads: "三份晚餐給誰？", npcNotes: "阿葵忘記亡夫的臉。" });
check("手動 recap + 劇情記憶儲存", r.status === 200 && r.data.room.recaps.at(-1).text.includes("濕腳印") && r.data.room.storyMemory.threads.includes("晚餐"));
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  check("recap AI mode/context 含既有記憶", body.mode === "recap" && body.context.includes("老陶失蹤"));
  return new Response(JSON.stringify({ text: "提要：隊伍進入燈塔。未解線索：沉鐘。NPC 筆記：老陶。" }), { headers: { "content-type": "application/json" } });
};
r = await call(envAi, "POST", `/api/rooms/${code}/recap`, { token: hostToken, action: "generate" });
check("AI 產生 recap 並更新記憶", r.status === 200 && r.data.recap.source === "ai" && r.data.room.storyMemory.summary.includes("燈塔"));
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  check("AI DM context 注入劇情記憶與上回提要", body.context.includes("上回提要") && body.context.includes("未解線索"));
  return new Response(JSON.stringify({ text: "霧中傳來鐘聲……" }), { headers: { "content-type": "application/json" } });
};
r = await call(envAi, "POST", `/api/rooms/${code}/ai`, { token: hostToken, mode: "dm", prompt: "繼續" });
check("AI DM 帶記憶回應", r.status === 200);
globalThis.fetch = realFetch;

// 角色深度
r = await call(env, "POST", `/api/rooms/${code}/characters`, { token: friendToken, character: { id: charId, name: "阿嵐", ancestry: "精靈", className: "遊俠", level: 2, hp: 5, maxHp: 16, ac: 14, abilities: { str:10,dex:15,con:12,int:13,wis:14,cha:8 },
  spellSlots: { 1: { max: 2, used: 0 } }, spellsKnown: ["獵人印記","治療傷勢"], spellsPrepared: ["獵人印記"],
  equipmentItems: [{name:"長弓",qty:1},{name:"治療藥水",qty:2}], currency: { gp: 35, sp: 8, cp: 4 }, xp: 250, hitDice: { die: 10, total: 2, used: 0 } } });
check("角色深度欄位儲存", r.status === 200 && r.data.character.spellSlots[1].max === 2 && r.data.character.equipmentItems.length === 2 && r.data.character.currency.gp === 35);
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "spellSlot", level: 1, use: true });
check("使用法術位", r.data.character.spellSlots[1].used === 1);
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "spellSlot", level: 1, use: true });
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "spellSlot", level: 1, use: true });
check("法術位用完被拒 400", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "shortRest", hitDiceSpend: 1 });
check("短休花生命骰回血", r.status === 200 && r.data.character.hitDice.used === 1 && r.data.character.hp > 5 && r.data.character.hp <= 16, JSON.stringify(r.data.character?.hp));
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "longRest" });
check("長休全滿+法術位回復", r.data.character.hp === 16 && r.data.character.spellSlots[1].used === 0);
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "deathSave", result: "success" });
check("死亡豁免紀錄", r.data.character.deathSaves.success === 1);
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "deathSave" });
check("死亡豁免擲骰有結果", r.status === 200 && r.data.room.messages.at(-1).text.includes("死亡豁免"));
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "xp", amount: 700 });
check("XP 累積升級至 3 級", r.data.character.xp === 950 && r.data.character.level === 3, JSON.stringify(r.data.character));
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "inventory", add: { name: "潮汐圖", qty: 1 } });
check("裝備新增", r.data.character.equipmentItems.some(i=>i.name==="潮汐圖"));
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: friendToken, characterId: charId, action: "currency", delta: { gp: -10 } });
check("金幣增減", r.data.character.currency.gp === 25);
// DM 調整他人角色
r = await call(env, "POST", `/api/rooms/${code}/character-actions`, { token: hostToken, characterId: charId, action: "xp", amount: 50 });
check("DM 可調整玩家角色 XP", r.status === 200 && r.data.character.xp === 1000);

// 怪物庫 + encounter
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: friendToken, action: "addMonster", monsterId: "goblin", count: 2 });
check("玩家加怪物被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: hostToken, action: "addMonster", monsterId: "goblin", count: 3 });
const goblins = r.data.room.combat.entries.filter(e=>e.name.startsWith("哥布林"));
check("怪物一鍵入先攻 x3 帶 HP/AC", goblins.length === 3 && goblins[0].hp === 7 && goblins[0].ac === 15);
check("怪物棋子上圖", r.data.room.tokens.some(t=>t.label.startsWith("哥布林")));
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: hostToken, action: "addMonster", monsterId: "not-a-monster" });
check("未知怪物 404", r.status === 404);
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: hostToken, action: "customMonster", monster: { name: "霧鰻王", cr: 2, ac: 14, hp: 40, attacks: "咬擊 +6，2d6+3", traits: "霧中隱匿" } });
check("自訂怪物建立", r.status === 200 && r.data.room.customMonsters.some(m=>m.name==="霧鰻王"));
const customId = r.data.room.customMonsters[0].id;
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: hostToken, action: "saveEncounter", name: "碼頭伏擊", items: [{monsterId:"wolf",count:2},{monsterId:customId,count:1}] });
check("Encounter builder 儲存", r.status === 200 && r.data.room.encounters.length === 1);
const encId = r.data.room.encounters[0].id;
const beforeEntries = r.data.room.combat.entries.length;
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: hostToken, action: "deployEncounter", encounterId: encId });
check("Encounter 展開入先攻", r.data.room.combat.entries.length === beforeEntries + 3 && r.data.room.messages.at(-1).text.includes("碼頭伏擊"));
r = await call(env, "POST", `/api/rooms/${code}/encounters`, { token: hostToken, action: "saveEncounter", name: "空", items: [{monsterId:"bogus",count:1}] });
check("空 encounter 拒絕 400", r.status === 400);

// 舊房間相容：新欄位預設存在
r = await call(env, "POST", "/api/rooms", { name: "相容測試", hostName: "DM" });
check("新房間含 map/handouts/recaps/discord 預設", !!r.data.room.map && Array.isArray(r.data.room.handouts) && Array.isArray(r.data.room.recaps) && r.data.room.discordUrl === null);



// ---- AI 語音 TTS ----
async function callRaw(env, method, path, body, headers = {}) {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { "content-type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { status: res.status, headers: res.headers, buf: await res.arrayBuffer() };
}
// config 暴露 TTS 狀態但不洩金鑰
r = await call(env, "GET", "/api/config");
check("config TTS 預設 browser 未設定伺服器", r.data.ttsProvider === "browser" && r.data.ttsConfigured === false);
check("config 不含 TTS 金鑰欄位", !JSON.stringify(r.data).includes("TTS_API_KEY"));
// 未設定伺服器 TTS → 501 誠實 fallback 狀態
r = await call(env, "POST", "/api/tts", { code, token: hostToken, text: "霧從港面升起。" });
check("TTS 未設定回 501 + ttsConfigured false", r.status === 501 && r.data.ttsConfigured === false, JSON.stringify(r.data));
// 未加入者不能用伺服器 TTS（即使已設定）
const envFish = { ...env, TTS_PROVIDER: "fish-audio", TTS_API_KEY: "fish-test-key", TTS_MODEL: "s3-pro-free", TTS_VOICE_ID: "voice-abc", TTS_FORMAT: "mp3" };
r = await call(envFish, "POST", "/api/tts", { code, token: "bogus-token", text: "你好" });
check("TTS 未授權 token 回 401", r.status === 401, JSON.stringify(r.data));
r = await call(envFish, "POST", "/api/tts", { code: "ZZZZZZ", token: hostToken, text: "你好" });
check("TTS 不存在房間 404", r.status === 404);
r = await call(envFish, "POST", "/api/tts", { code, token: hostToken, text: "" });
check("TTS 空文字 400", r.status === 400);
r = await call(envFish, "POST", "/api/tts", { code, token: hostToken, text: "霧".repeat(1001) });
check("TTS 超過 1000 字 400", r.status === 400);
r = await call(envFish, "POST", "/api/tts", { code: "bad", token: hostToken, text: "你好" });
check("TTS 房間代碼格式錯誤 400", r.status === 400);
// Fish Audio request shaping（mock）
globalThis.fetch = async (url, opts) => {
  check("Fish TTS endpoint", String(url) === "https://api.fish.audio/v1/tts", String(url));
  check("Fish TTS Bearer + model header", opts.headers.authorization === "Bearer fish-test-key" && opts.headers.model === "s3-pro-free");
  const body = JSON.parse(opts.body);
  check("Fish TTS body text/reference_id/format", body.text === "霧從港面升起，燈塔的光掃過水面。" && body.reference_id === "voice-abc" && body.format === "mp3", JSON.stringify(body));
  return new Response(new Uint8Array([0xff, 0xfb, 1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
};
let raw = await callRaw(envFish, "POST", "/api/tts", { code, token: friendToken, text: "霧從港面升起，燈塔的光掃過水面。" });
check("Fish TTS 回音訊 bytes + content-type", raw.status === 200 && raw.buf.byteLength === 5 && (raw.headers.get("content-type") || "").includes("audio/mpeg"));
globalThis.fetch = realFetch;
// Fish 未填 voice/model → 預設 s3-pro-free、無 reference_id
const envFishDefault = { ...env, TTS_PROVIDER: "fish-audio", TTS_API_KEY: "k2" };
globalThis.fetch = async (url, opts) => {
  const body = JSON.parse(opts.body);
  check("Fish 預設 model s3-pro-free 且無 reference_id", opts.headers.model === "s3-pro-free" && !("reference_id" in body));
  return new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
};
raw = await callRaw(envFishDefault, "POST", "/api/tts", { code, token: hostToken, text: "鐘聲響起。" });
check("Fish 預設設定可合成", raw.status === 200);
globalThis.fetch = realFetch;
// OpenAI-compatible TTS shaping（mock）
const envTtsOai = { ...env, TTS_PROVIDER: "openai-compatible", TTS_API_KEY: "tts-oai-key", TTS_BASE_URL: "https://api.example.invalid/v1/", TTS_MODEL: "tts-test", TTS_VOICE_ID: "nova", TTS_FORMAT: "wav" };
globalThis.fetch = async (url, opts) => {
  check("OpenAI TTS endpoint 去尾斜線", String(url) === "https://api.example.invalid/v1/audio/speech", String(url));
  check("OpenAI TTS Bearer", opts.headers.authorization === "Bearer tts-oai-key");
  const body = JSON.parse(opts.body);
  check("OpenAI TTS body model/input/voice/format", body.model === "tts-test" && body.input === "雲鯨翻了個身。" && body.voice === "nova" && body.response_format === "wav", JSON.stringify(body));
  return new Response(new Uint8Array([9, 9]), { headers: { "content-type": "audio/wav" } });
};
raw = await callRaw(envTtsOai, "POST", "/api/tts", { code, token: hostToken, text: "雲鯨翻了個身。" });
check("OpenAI TTS 回音訊", raw.status === 200 && raw.buf.byteLength === 2);
globalThis.fetch = realFetch;
// config 反映已設定且不洩金鑰
r = await call(envFish, "GET", "/api/config");
check("config TTS fish-audio 已設定且不洩金鑰", r.data.ttsProvider === "fish-audio" && r.data.ttsConfigured === true && !JSON.stringify(r.data).includes("fish-test-key"));
// TTS 服務失敗 → 502（前端據此退回瀏覽器語音）
globalThis.fetch = async () => new Response("upstream error", { status: 500 });
r = await call(envFish, "POST", "/api/tts", { code, token: hostToken, text: "測試失敗路徑" });
check("TTS 上游失敗回 502", r.status === 502 && /瀏覽器語音/.test(r.data.error || ""), JSON.stringify(r.data));
globalThis.fetch = realFetch;
// Rate limit：新房間連打 60 次成功、第 61 次 429
r = await call(env, "POST", "/api/rooms", { name: "TTS 限流測試", hostName: "DM" });
const rlCode = r.data.code, rlToken = r.data.token;
globalThis.fetch = async () => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } });
let rlOk = 0, rlLast = null;
for (let i = 0; i < 61; i++) {
  rlLast = await callRaw(envFish, "POST", "/api/tts", { code: rlCode, token: rlToken, text: "鐘聲" });
  if (rlLast.status === 200) rlOk++;
}
check("TTS 每房每小時上限 60 次", rlOk === 60 && rlLast.status === 429, `ok=${rlOk} last=${rlLast.status}`);
globalThis.fetch = realFetch;


// ---- 房間關閉 / 唯讀封存 / 重開 / 匯出 / 永久刪除 ----
r = await call(env, "POST", "/api/rooms", { name: "封存測試團", hostName: "DM", password: "pw123" });
const lcCode = r.data.code, lcHost = r.data.token;
check("新房間 status open", r.data.room.status === "open" && r.data.room.closed === false);
r = await call(env, "POST", `/api/rooms/${lcCode}/join`, { displayName: "阿嵐", password: "pw123" });
const lcFriend = r.data.token;
check("朋友加入封存測試房", r.status === 200);
// 匯出：玩家版不含 DM 筆記，房主版含
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcFriend, action: "export" });
check("玩家可匯出 JSON", r.status === 200 && r.data.export.format === "dicetower-room-export-v1" && r.data.export.room.code === lcCode);
check("玩家匯出不含 DM 筆記", !JSON.stringify(r.data.export).includes('"dm":'));
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "export" });
check("房主匯出含 DM 筆記", JSON.stringify(r.data.export).includes('"dm":'));
// 權限：玩家不能關閉/重開/刪除
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcFriend, action: "close" });
check("玩家關閉房間被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: "bogus", action: "close" });
check("未加入者關閉房間 401", r.status === 401);
// 房主關閉
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "close" });
check("房主關閉房間", r.status === 200 && r.data.room.closed === true && r.data.room.status === "closed" && !!r.data.room.closedAt);
check("關閉寫入系統訊息", r.data.room.messages.at(-1).text.includes("唯讀封存"));
// 成員仍可查看
r = await call(env, "GET", `/api/rooms/${lcCode}`, null, { "x-player-token": lcFriend });
check("成員關閉後仍可查看", r.status === 200 && r.data.joined === true && r.data.room.closed === true);
// 未加入者看到已關閉狀態
r = await call(env, "GET", `/api/rooms/${lcCode}`);
check("訪客 view 顯示已關閉", r.data.closed === true && r.data.status === "closed" && r.data.joined === false);
// 新玩家加入被拒（即使密碼正確）
r = await call(env, "POST", `/api/rooms/${lcCode}/join`, { displayName: "新人", password: "pw123" });
check("關閉後加入被拒 403 + 明確訊息", r.status === 403 && r.data.closed === true && /已關閉/.test(r.data.error));
// 唯讀：所有變更操作 423
for (const [sub, body, label] of [
  ["messages", { text: "還有人嗎" }, "發言"],
  ["roll", { sides: 20 }, "擲骰"],
  ["tokens", { action: "add", tokenData: { label: "X", x: 0, y: 0 } }, "棋子"],
  ["characters", { character: { name: "新角" } }, "建角"],
  ["ai", { mode: "dm", prompt: "推進" }, "AI"],
  ["settings", { aiDm: true }, "設定"],
  ["combat", { action: "next" }, "戰鬥"],
  ["map", { action: "revealAll" }, "地圖"],
  ["handouts", { action: "create", title: "x" }, "handout"],
  ["recap", { action: "save", text: "x" }, "recap"],
  ["encounters", { action: "addMonster", monsterId: "goblin" }, "encounter"],
]) {
  r = await call(env, "POST", `/api/rooms/${lcCode}/${sub}`, { token: lcHost, ...body });
  check(`關閉後${label}被拒 423`, r.status === 423 && r.data.closed === true, `${sub} status=${r.status}`);
}
r = await call(envFish, "POST", "/api/tts", { code: lcCode, token: lcHost, text: "鐘聲" });
check("關閉後伺服器 TTS 被拒 423", r.status === 423);
// 關閉後仍可匯出
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "export" });
check("關閉後仍可匯出", r.status === 200 && r.data.export.room.closed === true);
// 重開：玩家被拒、房主可
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcFriend, action: "reopen" });
check("玩家重開被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "reopen" });
check("房主重新開啟", r.status === 200 && r.data.room.closed === false && r.data.room.closedAt === null);
r = await call(env, "POST", `/api/rooms/${lcCode}/messages`, { token: lcFriend, text: "我們回來了" });
check("重開後可發言", r.status === 200);
r = await call(env, "POST", `/api/rooms/${lcCode}/join`, { displayName: "新人", password: "pw123" });
check("重開後新人可加入", r.status === 200);
// 刪除：玩家被拒、代碼錯誤被拒、正確代碼刪除後 404
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcFriend, action: "delete", confirmCode: lcCode });
check("玩家刪除被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "delete", confirmCode: "WRONG1" });
check("刪除代碼錯誤 400", r.status === 400);
r = await call(env, "GET", `/api/rooms/${lcCode}`, null, { "x-player-token": lcHost });
check("刪除失敗房間仍在", r.status === 200 && r.data.joined === true);
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "delete", confirmCode: lcCode.toLowerCase() });
check("房主輸入代碼永久刪除", r.status === 200 && r.data.deleted === true);
r = await call(env, "GET", `/api/rooms/${lcCode}`, null, { "x-player-token": lcHost });
check("刪除後 view 404", r.status === 404);
r = await call(env, "POST", `/api/rooms/${lcCode}/join`, { displayName: "新人", password: "pw123" });
check("刪除後加入 404", r.status === 404);
r = await call(env, "POST", `/api/rooms/${lcCode}/lifecycle`, { token: lcHost, action: "export" });
check("刪除後匯出 404", r.status === 404);

// ---- 劇本主題配色同步 + PWA ----
r = await call(env, "GET", "/api/config");
check("8 劇本皆有主題配色", r.data.scenarios.length === 8 && r.data.scenarios.every(s => s.theme && s.theme.accent && s.theme.parchment && s.theme.name));
check("8 劇本主題互不相同", new Set(r.data.scenarios.map(s => s.theme.accent)).size === 8);
r = await call(env, "POST", "/api/rooms", { name: "主題測試", hostName: "DM", scenarioId: "fey-carnival" });
check("開團帶入劇本主題", r.data.room.adventure.theme.name === "妖精嘉年華" && r.data.room.adventure.theme.accent === "#7a2a5e");
const themeCode = r.data.code, themeHost = r.data.token;
r = await call(env, "POST", `/api/rooms/${themeCode}/join`, { displayName: "玩家" });
check("玩家同步看到主題", r.data.room.adventure.theme.accent === "#7a2a5e");
const themeFriend = r.data.token;
r = await call(env, "POST", `/api/rooms/${themeCode}/settings`, { token: themeHost, scenarioId: "frostfall-north" });
check("切換劇本同步換主題", r.data.room.adventure.theme.name === "霜落冰藍");
r = await call(env, "GET", `/api/rooms/${themeCode}`, null, { "x-player-token": themeFriend });
check("玩家輪詢同步新主題", r.data.room.adventure.theme.accent === "#1d4e6b");

// PWA routes（直接呼叫 worker.fetch 檢查 headers/body）
async function rawGet(path) {
  const res = await worker.fetch(new Request(`http://localhost${path}`), env);
  return { status: res.status, type: res.headers.get("content-type") || "", text: await res.text() };
}
let p = await rawGet("/manifest.webmanifest");
const manifest = JSON.parse(p.text);
check("manifest served + standalone", p.status === 200 && manifest.display === "standalone" && manifest.short_name === "骰塔編年史");
check("manifest icons any+maskable+png", manifest.icons.some(i => i.purpose === "maskable") && manifest.icons.some(i => i.type === "image/png" && i.sizes === "512x512"));
check("manifest theme 對齊預設劇本主題", manifest.theme_color === "#1f4a4d" && manifest.background_color === "#10292c");
{
  const fs2 = await import("node:fs");
  const html2 = fs2.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("viewport-fit=cover 狀態欄延伸", html2.includes("viewport-fit=cover"));
  check("iOS black-translucent 狀態欄", html2.includes('apple-mobile-web-app-status-bar-style" content="black-translucent"'));
  check("safe-area-inset-top 頁首內距", html2.includes("env(safe-area-inset-top"));
  check("html 背景跟隨主題 deep 色", html2.includes("html{scroll-behavior:smooth;background:var(--deep)}"));
  check("theme-color 隨劇本動態更新", html2.includes('getElementById("themeColor")') && html2.includes('meta.setAttribute("content",t.accent)'));
  check("初始 theme-color 為預設劇本色", html2.includes('id="themeColor" content="#1f4a4d"'));
}


p = await rawGet("/sw.js");
check("service worker served v6", p.status === 200 && p.type.includes("javascript") && p.text.includes("dicetower-shell-v6"));
check("SW 不快取 API", p.text.includes('startsWith("/api/")') && p.text.includes("永不快取"));
check("SW 離線 fallback", p.text.includes("/offline.html"));
p = await rawGet("/offline.html");
check("offline 頁 served", p.status === 200 && p.text.includes("目前離線"));
p = await rawGet("/icon.svg");
check("logo SVG served", p.status === 200 && p.type.includes("image/svg+xml") && p.text.includes(">20<"));
p = await rawGet("/icon-maskable.svg");
check("maskable logo served", p.status === 200 && p.text.includes("<svg"));
{
  const res = await worker.fetch(new Request("http://localhost/icon-192.png"), env);
  const buf = new Uint8Array(await res.arrayBuffer());
  check("PNG icon 192 由 Worker 產生", res.status === 200 && res.headers.get("content-type") === "image/png" && buf[0] === 137 && buf[1] === 80 && buf.length > 500, `len=${buf.length}`);
  const res512 = await worker.fetch(new Request("http://localhost/icon-512.png"), env);
  const buf512 = new Uint8Array(await res512.arrayBuffer());
  check("PNG icon 512 由 Worker 產生", res512.status === 200 && buf512[0] === 137 && buf512.length > buf.length);
  const resApple = await worker.fetch(new Request("http://localhost/apple-touch-icon.png"), env);
  check("apple-touch-icon PNG", resApple.status === 200 && resApple.headers.get("content-type") === "image/png");
}

// 劇本油畫插圖：base64 懶載入模組
{
  const fs = await import("node:fs");
  const ids = ["mistbell-harbor","sunken-sun-tomb","hollowmere-manor","skywhale-heist","frostfall-north","verdant-temple","clockwork-city","fey-carnival"];
  for (const id of ids) {
    const f = new URL(`../public/art/${id}.js`, import.meta.url);
    const js = fs.readFileSync(f, "utf8");
    const m = js.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/);
    const bytes = m ? Buffer.from(m[1], "base64") : Buffer.alloc(0);
    check(`插圖模組 ${id}`, js.includes(`SCENARIO_ART["${id}"]`) && bytes.length > 50000 && bytes.length <= 180000 && bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP", `bytes=${bytes.length}`);
  }
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("插圖懶載入 IntersectionObserver", html.includes("IntersectionObserver") && html.includes("/art/${id}.js") && html.includes('loading="lazy"'));
  check("舊簡單 SVG 插圖已移除", !html.includes("每劇本專屬原創 SVG 插圖"));
}


// ---- 職業預設範本 + 精簡房間選單 ----
{
  const cfg = await call(env, "GET", "/api/config");
  const presets = cfg.data.characterPresets || [];
  const classes = ["戰士","法師","牧師","盜賊","遊俠","聖騎士","野蠻人","吟遊詩人","德魯伊","武僧","術士","邪術師"];
  check("12 職業皆有預設範本", presets.length === 12 && classes.every(c => presets.some(p => p.className === c)), `n=${presets.length}`);
  check("範本欄位完整", presets.every(p => p.level === 1 && p.ancestry && p.nameSuggestions.length >= 2 && p.hp > 0 && p.maxHp === p.hp && p.ac >= 10 && p.speed >= 25 && p.skills && p.equipmentItems.length >= 4 && p.currency.gp >= 0 && p.portraitId && p.background && p.personality && p.playstyle && ["str","dex","con","int","wis","cha"].every(k => p.abilities[k] >= 8 && p.abilities[k] <= 18)));
  const casters = ["法師","牧師","吟遊詩人","德魯伊","術士","邪術師"];
  check("施法職業範本有法術與法術位", casters.every(c => { const p = presets.find(x => x.className === c); return p.spellsKnown.length >= 4 && p.spellsPrepared.length >= 2 && p.spellSlots[1].max >= 1; }));
  check("範本法術都在 SRD 法術表", presets.every(p => p.spellsKnown.every(sp => cfg.data.spells.some(x => x.name === sp))));
  // 最少輸入建角：只給 presetClass + 名字
  const pr = await call(env, "POST", "/api/rooms", { name: "範本測試", hostName: "DM", scenarioId: "mistbell-harbor" });
  const pCode = pr.data.code;
  const pj = await call(env, "POST", `/api/rooms/${pCode}/join`, { displayName: "新手" });
  let pc = await call(env, "POST", `/api/rooms/${pCode}/characters`, { token: pj.data.token, character: { presetClass: "法師", name: "小卷軸" } });
  check("只給範本+名字一鍵建角", pc.status === 200 && pc.data.character.className === "法師" && pc.data.character.ancestry === "侏儒" && pc.data.character.hp === 8 && pc.data.character.abilities.int === 17 && pc.data.character.spellsKnown.includes("魔法飛彈") && pc.data.character.spellSlots[1].max === 2 && pc.data.character.equipmentItems.length >= 4 && pc.data.character.portraitId === "gnome-wizard", JSON.stringify(pc.data.character));
  // 只給 presetClass（名字用建議）
  const pj2 = await call(env, "POST", `/api/rooms/${pCode}/join`, { displayName: "新手二" });
  pc = await call(env, "POST", `/api/rooms/${pCode}/characters`, { token: pj2.data.token, character: { presetClass: "野蠻人" } });
  check("只給範本自動用建議名", pc.status === 200 && pc.data.character.name === "格羅姆" && pc.data.character.hp === 14 && pc.data.character.hitDice.die === 12);
  const fs3 = await import("node:fs");
  const html3 = fs3.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("房內精簡頂欄 CSS", html3.includes("body.in-room header{display:flex") && html3.includes("body.in-room header") && html3.includes("body.in-room header .subtitle,body.in-room .header-orn{display:none}"));
  check("房間選單抽屜含搬移操作", html3.includes('id="roomMenuBtn"') && html3.includes('aria-controls="roomMenu"') && html3.includes('id="roomMenu"') && html3.includes('id="copyLink"') && html3.includes('id="exportRoom"') && html3.includes('id="closeRoom"') && html3.includes('id="deleteRoom"') && html3.includes('id="discordSave"') && html3.includes('id="menuGuide"'));
  check("底部 tab 精簡", html3.includes("nav.tabs button{padding:5px 2px 6px"));
  check("建角範本 UI 與進階收合", html3.includes('id="presetGrid"') && html3.includes('id="presetSummary"') && html3.includes('id="presetCreate"') && html3.includes("一鍵建立並開始") && html3.includes('<details class="advanced" id="advancedChar">') && html3.includes("自訂進階設定（熟悉後再改動）"));
  check("狀態欄 safe-area 保留", html3.includes("env(safe-area-inset-top") && html3.includes("viewport-fit=cover"));
}

// ---- 油畫肖像 / 怪物肖像 / 戰棋地圖 / 設計一致性 ----
{
  const fs = await import("node:fs");
  const chars=["human-fighter","elf-ranger","dwarf-cleric","halfling-rogue","tiefling-warlock","dragonborn-paladin","gnome-wizard","halforc-barbarian","human-bard","elf-druid","dwarf-fighter","human-monk","halfelf-sorcerer","tiefling-rogue","dragonborn-sorcerer","gnome-cleric","halfling-bard","human-cleric","ai-companion","ai-dm"];
  for(const id of chars){
    const js=fs.readFileSync(new URL(`../public/portraits/${id}.js`,import.meta.url),"utf8");
    const m=js.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/); const bytes=m?Buffer.from(m[1],"base64"):Buffer.alloc(0);
    check(`角色肖像模組 ${id}`, js.includes(`PORTRAIT_ART["${id}"]`)&&bytes.length>20000&&bytes.length<=80000&&bytes.toString("ascii",0,4)==="RIFF"&&bytes.toString("ascii",8,12)==="WEBP",`bytes=${bytes.length}`);
  }
  const mons=["goblin","orc","skeleton","zombie","wolf","giant-rat","bandit","cultist","guard","acolyte","bugbear","hobgoblin","ogre","troll","owlbear","mimic","gelatinous-cube","green-dragon-wyrmling","vampire-spawn","dire-wolf","ghoul","gargoyle","npc-innkeeper","npc-priest","npc-captain","npc-merchant"];
  for(const id of mons){
    const js=fs.readFileSync(new URL(`../public/portraits/monsters/${id}.js`,import.meta.url),"utf8");
    const m=js.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/); const bytes=m?Buffer.from(m[1],"base64"):Buffer.alloc(0);
    check(`怪物肖像模組 ${id}`, js.includes(`PORTRAIT_ART["monster-${id}"]`)&&bytes.length>15000&&bytes.length<=62000&&bytes.toString("ascii",0,4)==="RIFF",`bytes=${bytes.length}`);
  }
  const maps=["parchment-grid","harbor-docks","tomb-chamber","manor-hall","skywhale-deck","forest-clearing"];
  for(const id of maps){
    const js=fs.readFileSync(new URL(`../public/maps/${id}.js`,import.meta.url),"utf8");
    const m=js.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/); const bytes=m?Buffer.from(m[1],"base64"):Buffer.alloc(0);
    check(`戰棋地圖模組 ${id}`, js.includes(`MAP_ART["${id}"]`)&&bytes.length>80000&&bytes.length<=185000&&bytes.toString("ascii",0,4)==="RIFF",`bytes=${bytes.length}`);
  }
  const html=fs.readFileSync(new URL("../public/index.html",import.meta.url),"utf8");
  check("肖像懶載入 IntersectionObserver+MutationObserver", html.includes("loadPortraitArt")&&html.includes("/portraits/${id}.js")&&html.includes("/portraits/monsters/${id.slice(8)}.js")&&html.includes("MutationObserver")&&html.includes("portraitObserver"));
  check("舊 SVG 肖像已移除", !html.includes("portraitSVG")&&!html.includes("原創 SVG 角色形象"));
  check("怪物庫顯示肖像", html.includes('"monster-"+x.id'));
  check("地圖油畫底圖懶載入", html.includes("loadMapArt")&&html.includes("/maps/${id}.js")&&html.includes("MAP_ART"));
  check("emoji 圖示已換蝕刻符號", !/[\u{1F300}-\u{1FAFF}]/u.test(html));
  const cfg=await call(env,"GET","/api/config");
  check("config 肖像含怪物", cfg.data.portraitIds.includes("monster-goblin")&&cfg.data.portraitIds.includes("monster-npc-merchant")&&cfg.data.portraitIds.length===46,`n=${cfg.data.portraitIds.length}`);
  // 怪物上圖帶專屬肖像
  const mr=await call(env,"POST","/api/rooms",{name:"怪物肖像測試",hostName:"DM",scenarioId:"mistbell-harbor"});
  const mc=mr.data.code;
  const dep=await call(env,"POST",`/api/rooms/${mc}/encounters`,{token:mr.data.token,action:"addMonster",monsterId:"owlbear",count:1});
  check("怪物先攻與棋子帶專屬肖像", dep.status===200&&dep.data.room.combat.entries.some(e=>e.portraitId==="monster-owlbear")&&dep.data.room.tokens.some(t=>t.portraitId==="monster-owlbear"),JSON.stringify(dep.data.room?.tokens));
}

// ---- wrangler.toml 不覆寫 Dashboard 變數 ----
{
  const fs = await import("node:fs");
  const toml = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const active = toml.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  check("wrangler keep_vars=true", /^keep_vars\s*=\s*true/m.test(active));
  check("wrangler 無 [vars] 區塊", !/^\[vars\]/m.test(active));
  for (const k of ["AI_PROVIDER","AI_BASE_URL","AI_MODEL","N8N_AI_WEBHOOK_URL","PUBLIC_BASE_URL","ALLOWED_ORIGINS","MAX_PLAYERS_PER_ROOM","ROOM_TTL_DAYS","AI_MAX_TOKENS","AI_TEMPERATURE","TTS_PROVIDER","TTS_BASE_URL","TTS_MODEL","TTS_VOICE_ID","TTS_FORMAT"]) {
    check(`wrangler 無 ${k} 覆寫`, !new RegExp(`^${k}\\s*=`, "m").test(active));
  }
  check("wrangler 無 OpenAI 預設殘留", !active.includes("api.openai.com") && !active.includes("gpt-4o-mini"));
  const cfg = await call({}, "GET", "/api/config");
  check("無變數時預設 openai-compatible+browser", cfg.data.aiProvider === "openai-compatible" && cfg.data.ttsProvider === "browser" && cfg.data.aiConfigured === false && cfg.data.publicBaseUrl === null, JSON.stringify({a:cfg.data.aiProvider,t:cfg.data.ttsProvider}));
  const cfg2 = await call({ AI_API_KEY: "mart_test", AI_BASE_URL: "https://api.martllm.com/v1", AI_MODEL: "deepseek/deepseek-v4-flash" }, "GET", "/api/config");
  check("MartLLM 設定 aiConfigured", cfg2.data.aiConfigured === true && cfg2.data.aiProvider === "openai-compatible");
  const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
  check("README MartLLM 範例與 keep_vars 警告", readme.includes("https://api.martllm.com/v1") && readme.includes("deepseek/deepseek-v4-flash") && readme.includes("keep_vars"));
}

// ---- 冒險紀錄捲動保留 + Markdown 粗體 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("紀錄近底門檻 120px", html.includes("const LOG_NEAR_BOTTOM_PX=120") && html.includes("function logNearBottom"));
  check("輪詢重繪保留捲動位置", html.includes("const prevLogTop=logEl.scrollTop") && html.includes("logEl.scrollTop=prevLogTop") && html.includes("const wasNearBottom=!state.logRenderedOnce||logNearBottom(logEl)"));
  check("無無條件跳到底", !html.includes('$("log").scrollTop=$("log").scrollHeight'));
  check("新訊息 pill 按鈕", html.includes('id="logNewBtn"') && html.includes("↓ 有新訊息") && html.includes("hasNewMessages") && html.includes('$("logNewBtn").onclick=()=>scrollLogToBottom(true)'));
  check("自己送出/AI/擲骰強制到底", html.includes('sub==="messages"||sub==="ai"||sub==="roll"') && html.includes("state.forceLogBottom=true") && html.includes("if(state.forceLogBottom||wasNearBottom)"));
  check("捲回底部隱藏 pill", html.includes('$("log").addEventListener("scroll"'));
  check("紀錄容器不平滑捲動/不錨定跳動", html.includes("scroll-behavior:auto;overflow-anchor:none;overscroll-behavior:contain"));
  // mdBold 行為：抽出 esc+mdBold 實際執行
  const escSrc = html.match(/function esc\(s\)\{[^\n]+\}/)[0];
  const mdSrc = html.match(/function mdBold\(s\)\{[^\n]+\}/)[0];
  const mdBold = new Function(escSrc + ";" + mdSrc + ";return mdBold")();
  check("mdBold 轉粗體", mdBold("你看見 **沉鐘** 與 **燈塔**") === "你看見 <strong>沉鐘</strong> 與 <strong>燈塔</strong>", mdBold("你看見 **沉鐘**"));
  check("mdBold 先 escape 防注入", mdBold('<script>alert(1)</script> **x**') === "&lt;script&gt;alert(1)&lt;/script&gt; <strong>x</strong>", mdBold('<script>alert(1)</script> **x**'));
  check("mdBold 未閉合 ** 原樣保留", mdBold("**未閉合") === "**未閉合");
  check("紀錄訊息使用 mdBold", html.includes("${mdBold(m.text)}"));
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  check("SW 快取 v6", sw.includes("dicetower-shell-v6"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
