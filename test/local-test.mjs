// 本地雙人模擬測試：直接呼叫 Worker fetch（in-memory fallback，不需 wrangler）
import worker, { handleRoomOp, generateRecap, maybeAutoRecap, edgeSecMsGec, buildEdgeSsml, edgeVoice, EDGE_TTS_VOICES, proceduralSceneSvg, rollLootItems, imageConfigured, imageApiKey, isMartImageBase, sanitizeMp3Stream } from "../src/worker.js";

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
  return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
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
  return new Response(JSON.stringify({ text: JSON.stringify({ recap: "隊伍進入燈塔。", summary: "老陶失蹤，霧偷名字；隊伍進入燈塔查沉鐘。", threads: ["沉鐘何時響？"], npcNotes: [{ name: "老陶", note: "躲在燈塔" }] }) }), { headers: { "content-type": "application/json" } });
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
check("service worker served v21", p.status === 200 && p.type.includes("javascript") && p.text.includes("dicetower-shell-v21"));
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
  check("設定集中設定分頁（房間選單已移除）", !html3.includes('id="roomMenu"') && html3.includes('id="tab-settings"') && html3.includes('data-tab="settings"') && html3.includes('id="copyLink"') && html3.includes('id="settingsActions"') && html3.includes('id="discordArea"') && html3.includes('id="menuGuide"'));
  check("底部 tab 精簡八分頁", html3.includes("nav.tabs button{padding:6px 1px 7px") && (html3.match(/data-tab=/g) || []).length === 8);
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
  check("SW 快取 v21", sw.includes("dicetower-shell-v21"));
}

// ---- 自動回合流程 turnFlow 狀態機 ----
{
  const envTurn = { ...envAi, TURN_AUTO_MIN_INTERVAL_MS: "0" };
  let aiModes = [];
  const mockAiOk = () => {
    aiModes = [];
    globalThis.fetch = async (url, opts) => {
      const b = JSON.parse(opts.body);
      aiModes.push(b.mode);
      return new Response(JSON.stringify({ text: b.mode === "dm" ? "AI DM 推進：霧退了，退潮石階出現。" : "霧子行動：我先探路。" }), { headers: { "content-type": "application/json" } });
    };
  };
  const cfgTurn = await call(env, "GET", "/api/config");
  check("config 自動推進最小間隔預設 5 秒", cfgTurn.data.turnAutoMinIntervalMs === 5000);
  const cfgTurn0 = await call(envTurn, "GET", "/api/config");
  check("config 自動推進最小間隔可覆寫 0", cfgTurn0.data.turnAutoMinIntervalMs === 0);

  // AI DM + AI 隊友：全員行動自動推進
  mockAiOk();
  let tr = await call(env, "POST", "/api/rooms", { name: "自動回合團", hostName: "房主", aiDm: true });
  const tCode = tr.data.code, tHost = tr.data.token, tHostId = tr.data.playerId;
  check("turnFlow 預設 round1/waiting/autoAdvance 開", tr.data.room.turnFlow.round === 1 && tr.data.room.turnFlow.phase === "waiting" && tr.data.room.turnFlow.autoAdvance === true && tr.data.room.turnFlow.settings.autoCompanion === true && tr.data.room.turnFlow.allActed === false);
  check("AI DM 房等待名單含房主", tr.data.room.turnFlow.waitingNames.includes("房主"));
  tr = await call(env, "POST", `/api/rooms/${tCode}/join`, { displayName: "阿明" });
  const tFriend = tr.data.token, tFriendId = tr.data.playerId;
  await call(env, "POST", `/api/rooms/${tCode}/characters`, { token: tFriend, character: { name: "阿嵐", ancestry: "精靈", className: "遊俠" } });
  await call(env, "POST", `/api/rooms/${tCode}/settings`, { token: tHost, aiCompanion: { name: "霧子", className: "遊俠", personality: "沉穩" } });
  tr = await call(env, "GET", `/api/rooms/${tCode}`, null, { "x-player-token": tFriend });
  check("等待名單顯示角色名", tr.data.room.turnFlow.waitingNames.includes("阿嵐") && tr.data.room.turnFlow.waiting.find(w => w.id === tFriendId)?.displayName === "阿明", JSON.stringify(tr.data.room.turnFlow.waiting));
  // 權限
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/settings`, { token: tFriend, autoAdvance: false });
  check("非房主改 turn 設定 403", tr.status === 403);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/advance`, { token: tFriend });
  check("非房主推進回合 403", tr.status === 403);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: "bogus", playerId: tFriendId, action: "end" });
  check("未加入者結束回合 401", tr.status === 401);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tHostId, action: "end" });
  check("替別人結束回合 403", tr.status === 403);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end", round: 99 });
  check("過期 round 結束回合 409", tr.status === 409 && tr.data.turnFlow.round === 1);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "dance" });
  check("未知 turn action 400", tr.status === 400);
  // OOC 訊息不標記；結束回合標記且不重複
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/messages`, { token: tFriend, kind: "ooc", text: "場外：我去倒水" });
  check("OOC 訊息不標記已行動", tr.data.acted === false && tr.data.turnFlow.waitingNames.includes("阿嵐"));
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end" });
  check("結束回合標記 acted/等待房主", tr.status === 200 && tr.data.acted === true && tr.data.turnFlow.actedNames.includes("阿嵐") && tr.data.turnFlow.waitingNames.join() === "房主" && tr.data.allActed === false && aiModes.length === 0, JSON.stringify(tr.data.turnFlow));
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end" });
  check("重複結束回合冪等", tr.data.alreadyActed === true && tr.data.turnFlow.actedPlayerIds.length === 1 && aiModes.length === 0);
  // 房主行動訊息標記 -> 全員行動 -> 隊友先行動、AI DM 推進、換回合
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/messages`, { token: tHost, text: "我推開燈塔的門。" });
  check("行動訊息標記並觸發自動推進", tr.data.acted === true && tr.data.advanced === true && tr.data.autoAdvance.reason === "advanced" && tr.data.autoAdvance.companionActed === true, JSON.stringify(tr.data.autoAdvance));
  check("AI 隊友先於 AI DM 各呼叫一次", aiModes.join() === "companion,dm", aiModes.join());
  check("推進後 round2/acted 清空/phase waiting", tr.data.turnFlow.round === 2 && tr.data.turnFlow.actedPlayerIds.length === 0 && tr.data.turnFlow.phase === "waiting" && tr.data.turnFlow.allActed === false);
  check("lastAutoAdvanceAt/advanceSeq/advanceToken 更新", !!tr.data.turnFlow.lastAutoAdvanceAt && tr.data.turnFlow.advanceSeq >= 1 && tr.data.turnFlow.advanceToken.startsWith("2-"));
  check("紀錄含隊友/DM/新回合訊息", tr.data.room.messages.some(m => m.text.includes("霧子行動")) && tr.data.room.messages.some(m => m.text.includes("AI DM 推進")) && tr.data.room.messages.at(-1).text.includes("第 2 回合開始"));
  check("行動訊息 kind=action", tr.data.room.messages.some(m => m.kind === "action" && m.text.includes("推開燈塔")));
  // 第二回合：skip + 重複 end 不重複觸發，房主 end 後隊友每回合只行動一次
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end", advanceToken: "1-0" });
  check("過期 advanceToken 結束回合 409 不誤標新回合", tr.status === 409 && tr.data.turnFlow.actedPlayerIds.length === 0);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "skip" });
  check("skip 標記並寫入紀錄", tr.data.acted === true && tr.data.room.messages.some(m => m.text.includes("阿嵐 跳過本回合")));
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end" });
  check("skip 後重複 end 不觸發 AI", aiModes.length === 2);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tHost, playerId: tHostId, action: "end" });
  check("第二回合再次自動推進 round3", tr.data.turnFlow.round === 3 && aiModes.length === 4 && aiModes.slice(2).join() === "companion,dm");
  // 關閉 autoAdvance：隊友仍行動、DM 不推進、停在 dm；重新開啟立即推進
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/settings`, { token: tHost, autoAdvance: false });
  check("房主關閉 autoAdvance", tr.data.turnFlow.autoAdvance === false && tr.data.turnFlow.settings.autoAdvance === false);
  await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end" });
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tHost, playerId: tHostId, action: "end" });
  check("autoAdvance 關：隊友行動但 DM 不推進 phase=dm", tr.data.turnFlow.phase === "dm" && tr.data.allActed === true && tr.data.autoAdvance.reason === "auto-advance-off" && aiModes.length === 5 && aiModes.at(-1) === "companion", `${aiModes.join()} ${JSON.stringify(tr.data.autoAdvance)}`);
  const notifyCount = tr.data.room.messages.filter(m => m.text.includes("自動推進已關閉")).length;
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tHost, playerId: tHostId, action: "end" });
  check("phase=dm 重複 end 不重複通知/呼叫", tr.data.room.messages.filter(m => m.text.includes("自動推進已關閉")).length === notifyCount && aiModes.length === 5);
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/settings`, { token: tHost, settings: { autoAdvance: true } });
  check("重新開啟 autoAdvance 立即推進（隊友不重複）", tr.data.advanced === true && tr.data.turnFlow.round === 4 && aiModes.length === 6 && aiModes.at(-1) === "dm", aiModes.join());
  // 關閉 autoCompanion：只呼叫 DM
  await call(envTurn, "POST", `/api/rooms/${tCode}/turn/settings`, { token: tHost, autoCompanion: false });
  await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tFriend, playerId: tFriendId, action: "end" });
  tr = await call(envTurn, "POST", `/api/rooms/${tCode}/turn/end`, { token: tHost, playerId: tHostId, action: "end" });
  check("autoCompanion 關：只 AI DM 推進", tr.data.turnFlow.round === 5 && aiModes.length === 7 && aiModes.at(-1) === "dm" && tr.data.turnFlow.companionEnabled === true);
  globalThis.fetch = realFetch;

  // 真人 DM：全員行動隊友自動行動、停 dm 通知、房主推進換回合；中途加入回到 waiting
  mockAiOk();
  tr = await call(env, "POST", "/api/rooms", { name: "真人 DM 團", hostName: "DM", aiDm: false });
  const hCode = tr.data.code, hHost = tr.data.token, hHostId = tr.data.playerId;
  check("真人 DM 房等待名單不含房主", tr.data.room.turnFlow.waitingNames.length === 0);
  const hj1 = await call(env, "POST", `/api/rooms/${hCode}/join`, { displayName: "玩家一" });
  const hj2 = await call(env, "POST", `/api/rooms/${hCode}/join`, { displayName: "玩家二" });
  await call(env, "POST", `/api/rooms/${hCode}/settings`, { token: hHost, aiCompanion: { name: "霧子", className: "遊俠" } });
  tr = await call(envTurn, "POST", `/api/rooms/${hCode}/turn/end`, { token: hHost, playerId: hHostId, action: "end" });
  check("真人 DM 本人 end 被拒並提示 advance", tr.status === 400 && /turn\/advance/.test(tr.data.error));
  await call(envTurn, "POST", `/api/rooms/${hCode}/turn/end`, { token: hj1.data.token, playerId: hj1.data.playerId, action: "end" });
  tr = await call(envTurn, "POST", `/api/rooms/${hCode}/turn/end`, { token: hj2.data.token, playerId: hj2.data.playerId, action: "end" });
  check("真人 DM 全員行動：隊友自動行動+phase dm+allActed", tr.data.turnFlow.phase === "dm" && tr.data.allActed === true && tr.data.autoAdvance.reason === "waiting-dm" && aiModes.join() === "companion", `${aiModes.join()} ${JSON.stringify(tr.data.turnFlow)}`);
  check("真人 DM 等待/已行動名單", tr.data.turnFlow.waitingNames.length === 0 && tr.data.turnFlow.actedNames.join() === "玩家一,玩家二");
  check("全員行動通知 DM 訊息", tr.data.room.messages.some(m => m.text.includes("全員已行動") && m.text.includes("等待 DM 推進")));
  tr = await call(envTurn, "POST", `/api/rooms/${hCode}/turn/end`, { token: hj2.data.token, playerId: hj2.data.playerId, action: "end" });
  check("真人 DM 重複 end 隊友不重複行動", aiModes.length === 1);
  const hj3 = await call(env, "POST", `/api/rooms/${hCode}/join`, { displayName: "玩家三" });
  check("中途加入回到 waiting 並列入等待", hj3.data.room.turnFlow.phase === "waiting" && hj3.data.room.turnFlow.waitingNames.join() === "玩家三" && hj3.data.room.turnFlow.allActed === false);
  tr = await call(envTurn, "POST", `/api/rooms/${hCode}/turn/end`, { token: hj3.data.token, playerId: hj3.data.playerId, action: "end" });
  check("新人行動後回 dm 且隊友本回合不重複", tr.data.turnFlow.phase === "dm" && aiModes.length === 1);
  tr = await call(envTurn, "POST", `/api/rooms/${hCode}/turn/advance`, { token: hHost });
  check("房主推進換回合 round2/acted 清空", tr.data.advanced === true && tr.data.autoAdvance.reason === "dm-advance" && tr.data.turnFlow.round === 2 && tr.data.turnFlow.actedPlayerIds.length === 0 && tr.data.turnFlow.phase === "waiting" && tr.data.turnFlow.waitingNames.length === 3);
  for (const hj of [hj1, hj2, hj3]) await call(envTurn, "POST", `/api/rooms/${hCode}/turn/end`, { token: hj.data.token, playerId: hj.data.playerId, action: "end" });
  check("隊友下一回合再次自動行動一次", aiModes.length === 2);
  globalThis.fetch = realFetch;

  // AI 未設定：停 dm、不重試迴圈、手動推進誠實回報、force 換回合、設定後手動可推進
  tr = await call(env, "POST", "/api/rooms", { name: "AI 未設定團", hostName: "房主", aiDm: true, autoAdvance: false });
  check("建房可預設 autoAdvance=false", tr.data.room.turnFlow.autoAdvance === false);
  const nCode = tr.data.code, nHost = tr.data.token, nHostId = tr.data.playerId;
  const nj = await call(env, "POST", `/api/rooms/${nCode}/join`, { displayName: "朋友" });
  await call(env, "POST", `/api/rooms/${nCode}/turn/settings`, { token: nHost, autoAdvance: true });
  await call(env, "POST", `/api/rooms/${nCode}/turn/end`, { token: nj.data.token, playerId: nj.data.playerId, action: "end" });
  tr = await call(env, "POST", `/api/rooms/${nCode}/turn/end`, { token: nHost, playerId: nHostId, action: "end" });
  check("AI 未設定全員行動停 dm", tr.data.turnFlow.phase === "dm" && tr.data.autoAdvance.reason === "ai-not-configured" && tr.data.advanced === false);
  const failMsgCount = tr.data.room.messages.filter(m => m.text.includes("AI 尚未設定，無法自動推進")).length;
  tr = await call(env, "POST", `/api/rooms/${nCode}/turn/end`, { token: nHost, playerId: nHostId, action: "end" });
  check("AI 未設定重複 end 不重試迴圈", tr.data.autoAdvance.reason === "already-attempted" && tr.data.room.messages.filter(m => m.text.includes("AI 尚未設定，無法自動推進")).length === failMsgCount);
  tr = await call(env, "POST", `/api/rooms/${nCode}/turn/advance`, { token: nHost });
  check("AI 未設定手動推進誠實失敗不換回合", tr.status === 200 && tr.data.advanced === false && tr.data.autoAdvance.reason === "ai-not-configured" && tr.data.turnFlow.round === 1);
  tr = await call(env, "POST", `/api/rooms/${nCode}/turn/advance`, { token: nHost, force: true });
  check("force 推進不呼叫 AI 換回合", tr.data.advanced === true && tr.data.autoAdvance.reason === "forced" && tr.data.turnFlow.round === 2 && tr.data.turnFlow.phase === "waiting");
  await call(env, "POST", `/api/rooms/${nCode}/turn/end`, { token: nj.data.token, playerId: nj.data.playerId, action: "end" });
  await call(env, "POST", `/api/rooms/${nCode}/turn/end`, { token: nHost, playerId: nHostId, action: "end" });
  mockAiOk();
  tr = await call(envTurn, "POST", `/api/rooms/${nCode}/turn/advance`, { token: nHost });
  check("AI 設定後房主手動推進成功", tr.data.advanced === true && tr.data.turnFlow.round === 3 && aiModes.join() === "dm");
  globalThis.fetch = realFetch;

  // AI 失敗：停 dm、不自動重試、房主手動重試成功
  let failCalls = 0;
  globalThis.fetch = async () => { failCalls++; return new Response("upstream error", { status: 500 }); };
  tr = await call(env, "POST", "/api/rooms", { name: "AI 失敗團", hostName: "房主", aiDm: true });
  const fCode = tr.data.code, fHost = tr.data.token, fHostId = tr.data.playerId;
  const fj = await call(env, "POST", `/api/rooms/${fCode}/join`, { displayName: "朋友" });
  await call(envTurn, "POST", `/api/rooms/${fCode}/turn/end`, { token: fj.data.token, playerId: fj.data.playerId, action: "end" });
  tr = await call(envTurn, "POST", `/api/rooms/${fCode}/turn/end`, { token: fHost, playerId: fHostId, action: "end" });
  check("AI 失敗停 dm reason=ai-failed", tr.data.turnFlow.phase === "dm" && tr.data.autoAdvance.reason === "ai-failed" && failCalls === 1);
  tr = await call(envTurn, "POST", `/api/rooms/${fCode}/turn/end`, { token: fHost, playerId: fHostId, action: "end" });
  check("AI 失敗重複 end 不重試", failCalls === 1 && tr.data.autoAdvance.reason === "already-attempted");
  mockAiOk();
  tr = await call(envTurn, "POST", `/api/rooms/${fCode}/turn/advance`, { token: fHost });
  check("AI 恢復後房主手動重試推進", tr.data.advanced === true && tr.data.turnFlow.round === 2);
  globalThis.fetch = realFetch;

  // 最小間隔 rate limit：第二回合太快被擋，房主手動略過
  mockAiOk();
  tr = await call(env, "POST", "/api/rooms", { name: "限流團", hostName: "房主", aiDm: true });
  const rCode = tr.data.code, rHost = tr.data.token, rHostId = tr.data.playerId;
  const rj = await call(env, "POST", `/api/rooms/${rCode}/join`, { displayName: "朋友" });
  await call(env, "POST", `/api/rooms/${rCode}/settings`, { token: rHost, aiCompanion: { name: "霧子", className: "遊俠" } });
  await call(envAi, "POST", `/api/rooms/${rCode}/turn/end`, { token: rj.data.token, playerId: rj.data.playerId, action: "end" });
  tr = await call(envAi, "POST", `/api/rooms/${rCode}/turn/end`, { token: rHost, playerId: rHostId, action: "end" });
  check("限流團第一回合推進", tr.data.turnFlow.round === 2 && aiModes.join() === "companion,dm");
  await call(envAi, "POST", `/api/rooms/${rCode}/turn/end`, { token: rj.data.token, playerId: rj.data.playerId, action: "end" });
  tr = await call(envAi, "POST", `/api/rooms/${rCode}/turn/end`, { token: rHost, playerId: rHostId, action: "end" });
  check("5 秒內再次自動推進被 rate limit 擋下（隊友也不先行動）", tr.data.turnFlow.phase === "dm" && tr.data.autoAdvance.reason === "rate-limited" && aiModes.length === 2, JSON.stringify(tr.data.autoAdvance));
  tr = await call(envAi, "POST", `/api/rooms/${rCode}/turn/advance`, { token: rHost });
  check("房主手動推進略過最小間隔（隊友+DM）", tr.data.advanced === true && tr.data.turnFlow.round === 3 && aiModes.length === 4 && aiModes.slice(2).join() === "companion,dm");
  globalThis.fetch = realFetch;

  // In-flight 去重：推進中重複 end/advance 回 409，AI 只呼叫一次
  let releaseAi, inflightCalls = 0;
  globalThis.fetch = () => { inflightCalls++; return new Promise((resolve) => { releaseAi = () => resolve(new Response(JSON.stringify({ text: "AI DM 推進：鐘聲響起。" }), { headers: { "content-type": "application/json" } })); }); };
  tr = await call(env, "POST", "/api/rooms", { name: "併發團", hostName: "房主", aiDm: true });
  const iCode = tr.data.code, iHost = tr.data.token, iHostId = tr.data.playerId;
  const ij = await call(env, "POST", `/api/rooms/${iCode}/join`, { displayName: "朋友" });
  await call(envTurn, "POST", `/api/rooms/${iCode}/turn/end`, { token: ij.data.token, playerId: ij.data.playerId, action: "end" });
  const pendingAdvance = call(envTurn, "POST", `/api/rooms/${iCode}/turn/end`, { token: iHost, playerId: iHostId, action: "end" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  check("推進中 AI 已呼叫一次", inflightCalls === 1);
  tr = await call(envTurn, "GET", `/api/rooms/${iCode}`, null, { "x-player-token": iHost });
  check("推進中 phase=advancing/inFlight", tr.data.room.turnFlow.phase === "advancing" && tr.data.room.turnFlow.inFlight === true, JSON.stringify(tr.data.room.turnFlow));
  tr = await call(envTurn, "POST", `/api/rooms/${iCode}/turn/end`, { token: ij.data.token, playerId: ij.data.playerId, action: "end" });
  check("推進中重複 end 409 去重", tr.status === 409 && inflightCalls === 1);
  tr = await call(envTurn, "POST", `/api/rooms/${iCode}/turn/advance`, { token: iHost });
  check("推進中 advance 409 去重", tr.status === 409 && inflightCalls === 1);
  releaseAi();
  tr = await pendingAdvance;
  check("推進完成 round2 且 AI 只呼叫一次", tr.data.advanced === true && tr.data.turnFlow.round === 2 && inflightCalls === 1);
  globalThis.fetch = realFetch;

  // 戰鬥：turn/end 推進先攻、NPC 自動結算跳過、wrap 換輪、權限
  tr = await call(env, "POST", "/api/rooms", { name: "戰鬥回合團", hostName: "DM", aiDm: false });
  const cCode = tr.data.code, cHost = tr.data.token;
  const cj1 = await call(env, "POST", `/api/rooms/${cCode}/join`, { displayName: "玩家一" });
  const cj2 = await call(env, "POST", `/api/rooms/${cCode}/join`, { displayName: "玩家二" });
  await call(env, "POST", `/api/rooms/${cCode}/characters`, { token: cj1.data.token, character: { name: "阿嵐", ancestry: "精靈", className: "遊俠" } });
  await call(env, "POST", `/api/rooms/${cCode}/characters`, { token: cj2.data.token, character: { name: "布魯", ancestry: "矮人", className: "戰士" } });
  tr = await call(env, "POST", `/api/rooms/${cCode}/combat`, { token: cHost, action: "start", entries: [
    { name: "阿嵐", initiative: 20, hp: 11, maxHp: 11, ac: 14 },
    { name: "霧鰻", initiative: 15, hp: 11, maxHp: 11, ac: 12, isNpc: true },
    { name: "布魯", initiative: 10, hp: 14, maxHp: 14, ac: 16 },
    { name: "哥布林", initiative: 5, hp: 7, maxHp: 7, ac: 15, isNpc: true },
  ] });
  check("戰鬥開始 currentTurnName/等待目前玩家", tr.data.room.turnFlow.combatActive === true && tr.data.room.turnFlow.currentTurnName === "阿嵐" && tr.data.room.turnFlow.currentPlayerId === cj1.data.playerId && tr.data.room.turnFlow.waitingNames.join() === "阿嵐" && tr.data.room.turnFlow.phase === "waiting", JSON.stringify(tr.data.room.turnFlow));
  tr = await call(env, "POST", `/api/rooms/${cCode}/turn/end`, { token: cj2.data.token, playerId: cj2.data.playerId, action: "end" });
  check("非目前先攻玩家 end 403", tr.status === 403);
  tr = await call(env, "POST", `/api/rooms/${cCode}/messages`, { token: cj1.data.token, text: "我射霧鰻！" });
  check("戰鬥中行動訊息標記但不推進先攻", tr.data.acted === true && tr.data.turnFlow.currentTurnName === "阿嵐");
  tr = await call(env, "POST", `/api/rooms/${cCode}/turn/end`, { token: cj1.data.token, playerId: cj1.data.playerId, action: "end" });
  check("turn/end 推進先攻並自動結算 NPC", tr.data.autoAdvance.reason === "combat-advanced" && tr.data.autoAdvance.resolvedNpc.join() === "霧鰻" && tr.data.turnFlow.currentTurnName === "布魯", JSON.stringify(tr.data.autoAdvance));
  check("NPC 自動結算敘事訊息", tr.data.room.messages.some(m => m.text.includes("霧鰻") && m.text.includes("自動結算")));
  tr = await call(env, "POST", `/api/rooms/${cCode}/turn/end`, { token: cj2.data.token, playerId: cj2.data.playerId, action: "skip" });
  check("skip 後 NPC 結算並 wrap 第 2 輪", tr.data.autoAdvance.resolvedNpc.join() === "哥布林" && tr.data.turnFlow.round === 2 && tr.data.room.combat.round === 2 && tr.data.turnFlow.currentTurnName === "阿嵐" && tr.data.turnFlow.actedPlayerIds.length === 0, JSON.stringify(tr.data.turnFlow));
  tr = await call(env, "POST", `/api/rooms/${cCode}/turn/advance`, { token: cHost });
  check("房主戰鬥 advance 同樣自動結算 NPC", tr.data.turnFlow.currentTurnName === "布魯" && tr.data.autoAdvance.resolvedNpc.join() === "霧鰻");
  tr = await call(env, "POST", `/api/rooms/${cCode}/combat`, { token: cHost, action: "end" });
  check("戰鬥結束 currentTurnName 清空/acted 清空", tr.data.room.turnFlow.combatActive === false && tr.data.room.turnFlow.currentTurnName === null && tr.data.room.turnFlow.actedPlayerIds.length === 0 && tr.data.room.turnFlow.phase === "waiting");
  // NPC 先攻首位：開戰即自動結算跳到玩家
  tr = await call(env, "POST", `/api/rooms/${cCode}/combat`, { token: cHost, action: "start", entries: [
    { name: "霧鰻", initiative: 20, hp: 11, maxHp: 11, ac: 12, isNpc: true },
    { name: "阿嵐", initiative: 10, hp: 11, maxHp: 11, ac: 14 },
  ] });
  check("NPC 先攻首位開戰自動跳到玩家", tr.data.room.turnFlow.currentTurnName === "阿嵐" && tr.data.room.messages.some(m => m.text.includes("霧鰻") && m.text.includes("自動結算")));
  await call(env, "POST", `/api/rooms/${cCode}/combat`, { token: cHost, action: "end" });
  // 全 NPC：迴圈保護停在 dm，不無限迴圈
  tr = await call(env, "POST", `/api/rooms/${cCode}/combat`, { token: cHost, action: "start", entries: [
    { name: "霧鰻", initiative: 20, hp: 11, maxHp: 11, ac: 12, isNpc: true },
    { name: "哥布林", initiative: 10, hp: 7, maxHp: 7, ac: 15, isNpc: true },
  ] });
  check("全 NPC 迴圈保護停 dm", tr.data.room.turnFlow.phase === "dm" && tr.data.room.turnFlow.isNpcTurn === true && tr.data.room.messages.some(m => m.text.includes("皆為怪物/NPC")), JSON.stringify(tr.data.room.turnFlow));
  tr = await call(env, "POST", `/api/rooms/${cCode}/turn/advance`, { token: cHost });
  check("全 NPC 房主推進仍受迴圈保護", tr.status === 200 && tr.data.autoAdvance.guard === true && tr.data.turnFlow.phase === "dm");
  await call(env, "POST", `/api/rooms/${cCode}/combat`, { token: cHost, action: "end" });
  // 關閉房間：turn 端點 423
  await call(env, "POST", `/api/rooms/${cCode}/lifecycle`, { token: cHost, action: "close" });
  for (const [sub, body, label] of [
    ["turn/end", { token: cj1.data.token, playerId: cj1.data.playerId, action: "end" }, "turn/end"],
    ["turn/settings", { token: cHost, autoAdvance: false }, "turn/settings"],
    ["turn/advance", { token: cHost }, "turn/advance"],
  ]) {
    tr = await call(env, "POST", `/api/rooms/${cCode}/${sub}`, body);
    check(`關閉後 ${label} 被拒 423`, tr.status === 423 && tr.data.closed === true, `${sub} status=${tr.status}`);
  }
  await call(env, "POST", `/api/rooms/${cCode}/lifecycle`, { token: cHost, action: "reopen" });
  tr = await call(env, "POST", `/api/rooms/${cCode}/turn/end`, { token: cj1.data.token, playerId: cj1.data.playerId, action: "end" });
  check("重開後 turn/end 恢復", tr.status === 200 && tr.data.acted === true);

  // 直接呼叫 handleRoomOp：舊房間遷移 / 每小時上限 / 隊友額度保留 / 卡死 advancing 回收
  {
    let direct = await handleRoomOp(null, "create", { name: "遷移團", hostName: "房主", aiDm: true }, env);
    const dRoom = direct.room, dHostToken = direct.data.token;
    delete dRoom.turnFlow;
    direct = await handleRoomOp(dRoom, "view", { token: dHostToken }, env);
    check("舊房間無 turnFlow 自動補預設", direct.data.room.turnFlow.round === 1 && direct.data.room.turnFlow.autoAdvance === true && direct.data.room.turnFlow.phase === "waiting");
  }
  {
    mockAiOk();
    let direct = await handleRoomOp(null, "create", { name: "額度團", hostName: "房主", aiDm: true }, envTurn);
    const dRoom = direct.room, dHostToken = direct.data.token, dHostId = direct.data.playerId;
    direct = await handleRoomOp(dRoom, "join", { displayName: "朋友" }, envTurn);
    const dFriendToken = direct.data.token, dFriendId = direct.data.playerId;
    dRoom.aiCompanion = { name: "霧子", className: "遊俠", personality: "沉穩", portraitId: "ai-companion", portraitUrl: null };
    dRoom.aiCalls = Array(29).fill(Date.now());
    await handleRoomOp(dRoom, "turnEnd", { token: dFriendToken, playerId: dFriendId, action: "end" }, envTurn, { persist: async () => {} });
    direct = await handleRoomOp(dRoom, "turnEnd", { token: dHostToken, playerId: dHostId, action: "end" }, envTurn, { persist: async () => {} });
    check("AI 額度剩 1 時隊友跳過、保留給 DM 推進", direct.data.advanced === true && aiModes.join() === "dm" && direct.data.room.messages.some(m => m.text.includes("保留 AI 額度")), aiModes.join());
    // 下一回合額度用滿（30）-> hourly-limit 停 dm
    await handleRoomOp(dRoom, "turnEnd", { token: dFriendToken, playerId: dFriendId, action: "end" }, envTurn, { persist: async () => {} });
    direct = await handleRoomOp(dRoom, "turnEnd", { token: dHostToken, playerId: dHostId, action: "end" }, envTurn, { persist: async () => {} });
    check("AI 每小時上限停 dm 不呼叫", direct.data.autoAdvance.reason === "hourly-limit" && direct.data.turnFlow.phase === "dm" && aiModes.length === 1);
    globalThis.fetch = realFetch;
  }
  {
    mockAiOk();
    let direct = await handleRoomOp(null, "create", { name: "卡死團", hostName: "房主", aiDm: true }, envTurn);
    const dRoom = direct.room, dHostToken = direct.data.token, dHostId = direct.data.playerId;
    direct = await handleRoomOp(dRoom, "join", { displayName: "朋友" }, envTurn);
    dRoom.turnFlow.actedPlayerIds = [dHostId, direct.data.playerId];
    dRoom.turnFlow.phase = "advancing";
    dRoom.turnFlow.inFlight = true;
    dRoom.turnFlow.advanceStartedAt = new Date(Date.now() - 180_000).toISOString();
    direct = await handleRoomOp(dRoom, "turnEnd", { token: dHostToken, playerId: dHostId, action: "end" }, envTurn, { persist: async () => {} });
    check("卡死 advancing 逾 2 分鐘回收並推進", direct.status === 200 && direct.data.advanced === true && direct.data.turnFlow.round === 2, JSON.stringify(direct.data.autoAdvance));
    globalThis.fetch = realFetch;
  }
}

// ---- UX 自動化流程前端：dock / 設定集中 / 回合 UI / 各頁流程版面 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const seg = (a, b) => html.slice(html.indexOf(a), html.indexOf(b));
  const game = seg('id="tab-table"', 'id="tab-characters"');
  const settings = seg('id="tab-settings"', "</main>");
  // 遊戲頁三段式：狀態列→河道→dock，順序正確
  check("遊戲頁狀態列/河道/dock 順序", game.indexOf('id="turnBar"') < game.indexOf('id="log"') && game.indexOf('id="log"') < game.indexOf('id="actionDock"'));
  check("行動 dock 含輸入/行動送出/場外聊天/擲骰收合", game.includes('id="msgText"') && game.includes('id="sendBtn"') && game.includes("行動送出") && game.includes('id="oocToggle"') && game.includes("場外聊天") && game.includes('id="diceToggle"') && game.includes('id="dicePanel"') && game.includes('id="dockContext"'));
  check("遊戲頁固定高度三段式 CSS", html.includes(".game-main{display:flex;flex-direction:column;height:calc(100dvh") && html.includes("#log{flex:1;max-height:none"));
  check("桌面雙欄河道+側欄", html.includes("@media(min-width:1024px)") && html.includes("grid-template-columns:minmax(0,1.55fr)") && game.includes('id="gameSide"') && game.includes('id="sideParty"') && game.includes('id="gameMapSlot"'));
  // 遊戲頁不得有設定控制
  for (const bad of ['id="voiceControls"', 'id="aiHostTools"', 'id="aiState"', 'id="mapTools"', 'id="advSwitch"', 'id="copyLink"', 'id="discordSave"', 'id="toggleAiDm"', 'id="setAutoAdvance"', 'id="handoutHost"', 'id="recapHost"', 'id="exportRoom"']) {
    check(`遊戲頁無設定控制 ${bad}`, !game.includes(bad));
  }
  // 設定頁集中全部
  for (const need of ['id="settingsRoomInfo"', 'id="inviteLink"', 'id="copyLink"', 'id="discordArea"', 'id="aiState"', 'id="turnSettings"', 'id="aiHostTools"', 'id="voiceControls"', 'id="advSwitch"', 'id="mapTools"', 'id="handoutHost"', 'id="recapHost"', 'id="settingsActions"']) {
    check(`設定頁含 ${need}`, settings.includes(need));
  }
  check("設定頁自動推進開關文案", html.includes("全員行動後自動推進") && html.includes("AI 隊友每回合自動行動") && html.includes('id="setAutoAdvance"') && html.includes('id="setAutoCompanion"'));
  check("設定頁 AI DM/隊友開關", html.includes('id="toggleAiDm"') && html.includes('id="addCompanion"'));
  check("八分頁順序", [...html.matchAll(/data-tab="(\w+)"/g)].map(m => m[1]).join() === "table,characters,combat,adventure,rules,guide,profile,settings");
  // 回合 UI 與 API 串接
  check("回合 chips 等待/已行動/全員", html.includes("⏳ 等待中") && html.includes("✓ 已行動") && html.includes("全員已行動") && html.includes("自動推進中") && html.includes("turn-chip"));
  check("我的回合高亮", html.includes("my-turn") && html.includes("輪到你了"));
  check("turn/end 串接 playerId/round/advanceToken", html.includes('post("turn/end",{playerId:state.playerId,action,round:tf?.round,advanceToken:tf?.advanceToken})'));
  check("turn/settings 與 turn/advance 串接", html.includes('post("turn/settings",{autoAdvance:') && html.includes('post("turn/settings",{autoCompanion:') && html.includes('post("turn/advance",{force:'));
  check("行動訊息 kind action / 場外 kind ooc", html.includes('kind:wasOoc?"ooc":"action"'));
  check("結束行動/跳過/推進情境按鈕", html.includes("結束行動") && html.includes("跳過本回合") && html.includes("推進回合") && html.includes("強制換回合") && html.includes('data-turn-act="end"'));
  check("autoAdvance reason 文案對照", html.includes("TURN_REASON_TEXT") && html.includes('"waiting-dm"') && html.includes('"auto-advance-off"') && html.includes('"hourly-limit"') && html.includes("showTurnOutcome"));
  check("手動 AI 備援收合", game.includes('id="aiManual"') && game.includes("手動請 AI（備援"));
  // 各頁流程版面
  check("首頁加入在開團前+sticky CTA", html.indexOf('id="joinCard"') < html.indexOf('id="scenarioGrid"') && html.includes('id="joinBtn" class="sticky-cta"') && html.includes('id="createBtn" class="sticky-cta"'));
  const chars = seg('id="tab-characters"', 'id="tab-combat"');
  check("角色頁範本→名字→sticky dock→隊伍", chars.indexOf('id="presetGrid"') < chars.indexOf('id="chName"') && chars.indexOf('id="chName"') < chars.indexOf('id="charDock"') && chars.indexOf('id="charDock"') < chars.indexOf('id="party"') && chars.includes('id="presetCreate"') && chars.includes('id="charActions"'));
  const combat = seg('id="tab-combat"', 'id="tab-adventure"');
  check("戰鬥頁地圖上/先攻條/dock/怪物抽屜", combat.indexOf('id="combatMapSlot"') < combat.indexOf('id="initiativeStrip"') && combat.indexOf('id="initiativeStrip"') < combat.indexOf('id="combatDock"') && combat.includes('id="monsterDrawer"') && combat.includes('id="combatSetupDrawer"'));
  check("地圖節點在桌面/戰鬥間搬移", html.includes('t==="combat"?$("combatMapSlot"):$("gameMapSlot")'));
  const adv = seg('id="tab-adventure"', 'id="tab-rules"');
  check("劇本頁無切換控制、DM 筆記收合", !adv.includes('id="advSwitch"') && html.includes("DM 筆記（僅房主，點開看）") && html.includes("<details><summary>DM 筆記"));
  const rules = seg('id="tab-rules"', 'id="tab-guide"');
  check("規則搜尋+sticky 分類", rules.includes('id="rulesSearch"') && rules.includes('id="rulesChips"') && html.includes("function filterRules") && html.includes(".sticky-chips{position:sticky"));
  check("說明 TOC sticky chips", html.includes('id="guideToc"') && html.includes('class="sticky-chips" id="guideToc"'));
  check("說明更新自動推進流程", html.includes("全員都行動完，DM 自己繼續推進") && html.includes("場外聊天") && !html.includes("房間選單"));
  check("輪詢保留輸入焦點", html.includes("focusSnap") && html.includes("monPrev") && html.includes("combatEntriesPrev"));
  check("發言身分輪詢保留+頂欄不換行", html.includes("speakPrev") && html.includes(".room-slim{flex-wrap:nowrap"));
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const workerSrc = fs.readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  check("SW v21 前後端一致", sw.includes("dicetower-shell-v21") && workerSrc.includes("dicetower-shell-v21") && !sw.includes("dicetower-shell-v8"));
}


// ---- 說明流程圖垂直步驟卡 + iOS 自動朗讀修復 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const guide = html.slice(html.indexOf('id="tab-guide"'), html.indexOf('id="tab-settings"'));
  check("流程圖為油畫徽章步驟清單（無號碼）", guide.includes('<ol class="flow"') && (guide.match(/data-guide-icon=/g)||[]).length===8 && !guide.includes("step-num") && guide.includes("探索回合") && guide.includes("全員行動完，AI 隊友與 AI DM 自動推進"));
  check("流程圖示金環徽章樣式", html.includes(".flow .step-icon{") && html.includes("border-radius:50%") && html.includes(".flow .step-icon img{"));
  check("流程圖示懶載入", html.includes("loadGuideIcon") && html.includes("/guide-icons/${id}.js") && html.includes("guideIconObserver") && html.includes("hydrateGuideIcons"));
  for (const id of ["start-party","invite","create-hero","opening","explore","combat","rest-level","recap-archive"]) {
    const js = fs.readFileSync(new URL(`../public/guide-icons/${id}.js`, import.meta.url), "utf8");
    const b64 = (js.match(/base64,([A-Za-z0-9+/=]+)/) || [])[1] || "";
    const buf = Buffer.from(b64, "base64");
    check(`說明圖示 ${id} WebP<=40KB`, js.includes(`GUIDE_ICON_ART["${id}"]`) && buf.subarray(0,4).toString() === "RIFF" && buf.subarray(8,12).toString() === "WEBP" && buf.length <= 40960);
  }
  check("流程圖無 chevron clip-path", !html.includes("clip-path:polygon(0 0,calc(100% - 12px) 0,100% 50%") && html.includes(".flow .step{position:relative;display:flex") && html.includes(".flow::before"));
  check("流程卡手機文字可換行", html.includes(".flow .step b{") && html.includes("overflow-wrap:anywhere") && html.includes("@media(min-width:760px){.flow{display:grid"));
  // TTS robust fixes
  check("測試聲音按鈕在設定頁", html.includes('id="voiceTest"') && html.includes("♪ 測試聲音") && guide.includes("測試聲音"));
  check("有聲 utterance 解鎖非空字串", html.includes('makeUtterance("語音已開啟")') && !html.includes('new SpeechSynthesisUtterance("")') && html.includes("async()=>{") && html.includes("await unlockVoice()"));
  check("等待 voices 載入", html.includes("function waitForVoices") && html.includes("onvoiceschanged") && html.includes("await waitForVoices()"));
  check("utterance 參照防 GC", html.includes("const liveUtterances=new Set()") && html.includes("liveUtterances.add(u)") && html.includes("liveUtterances.delete(u)"));
  check("cancel 後延遲再 speak", html.includes("speechSynthesis.cancel();\n  await new Promise(r=>setTimeout(r,80))"));
  check("短句分段 120 字", html.includes("chunkSpeechText(text,120)"));
  check("iOS resume 保活", html.includes("voiceResumeTimer=setInterval") && html.includes("speechSynthesis.paused") && html.includes("speechSynthesis.resume()"));
  check("watchdog 防朗讀中假死", html.includes("voiceWatchdog=setTimeout") && html.includes("語音朗讀逾時已重置") && html.includes("clearVoiceTimers()"));
  check("防爆音 Web Audio 管線 gain/compressor", html.includes("const TTS_GAIN=0.85") && html.includes("createDynamicsCompressor") && html.includes("comp.ratio.value=12") && html.includes("decodeAudioData"));
  check("防爆音 fade in/out + 淡出停止", html.includes("TTS_FADE_IN=0.04") && html.includes("TTS_FADE_OUT=0.05") && html.includes("exponentialRampToValueAtTime(0.0001,t+TTS_STOP_FADE)") && html.includes("function stopCurrentAudio()"));
  check("伺服器音訊不再全音量 HTMLAudio 硬播", !html.includes("currentAudio=new Audio(currentAudioUrl)") && html.includes("a.volume=TTS_GAIN") && html.includes("revokeAudioUrlLater"));
  check("自動朗讀佇列序列化不重疊", html.includes("autoSpeakQueue") && html.includes("processAutoSpeakQueue") && html.includes("{fromQueue:true}") && !html.includes("speakMessage(fresh[fresh.length-1])"));
  check("預抓下一段避免段間硬切", html.includes("fetchServerAudio(chunks[i+1],seq)"));
  check("onend/onerror 清狀態", html.includes("u.onend=()=>settle(resolve)") && html.includes("u.onerror=") && html.includes("if(seq===speakSeq)setSpeaking(null)"));
  check("無聲音誠實提示", html.includes("尚未載入瀏覽器聲音清單") && html.includes("若沒聽到聲音，請確認不是靜音模式"));
  check("手動朗讀走 speakText", html.includes("await speakText(m.text,m.id)") && html.includes('data-speak='));
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const workerSrc = fs.readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  check("SW v21 前後端一致", sw.includes("dicetower-shell-v21") && workerSrc.includes("dicetower-shell-v21") && !sw.includes("dicetower-shell-v8"));
}


// ---- 登入系統 / 玩家歷程 / 成就（KV mock）----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const wrangler = fs.readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  check("前端帳號卡/個人分頁/成就 toast", html.includes('id="accountCard"') && html.includes('id="tab-profile"') && html.includes('data-tab="profile"') && html.includes("成就解鎖") && html.includes("/api/auth/me") && html.includes('credentials:"same-origin"'));
  check("wrangler ACCOUNTS 綁既有 namespace id + keep_vars", wrangler.includes('binding = "ACCOUNTS"') && wrangler.includes('id = "abdcc31d3036489e8ca491a099f9630d"') && wrangler.includes("keep_vars = true") && !/^\[vars\]/m.test(wrangler));
  // 無 KV：降級
  let a = await call(env, "GET", "/api/config");
  check("無 KV config accountsEnabled false + 成就目錄", a.data.accountsEnabled === false && a.data.achievements.length >= 24);
  a = await call(env, "POST", "/api/auth/register", { username: "finrod", password: "secret1" });
  check("無 KV auth 501 誠實降級", a.status === 501 && a.data.accountsEnabled === false);
  // in-memory KV mock（含 TTL）
  const store = new Map();
  const kv = {
    async get(k) { const v = store.get(k); if (!v) return null; if (v.exp && v.exp < Date.now()) { store.delete(k); return null; } return v.value; },
    async put(k, value, opts = {}) { store.set(k, { value, exp: opts.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null }); },
    async delete(k) { store.delete(k); },
  };
  const envKv = { ...env, ACCOUNTS: kv };
  a = await call(envKv, "POST", "/api/auth/register", { username: "Finrod", password: "secret1", displayName: "Finrod" });
  const cookie = (a.headers.get("set-cookie") || "").split(";")[0];
  check("註冊 201 + HttpOnly cookie", a.status === 201 && a.data.account.username === "Finrod" && cookie.startsWith("dnd_account_session=") && (a.headers.get("set-cookie") || "").includes("HttpOnly"), JSON.stringify(a.data));
  const stored = JSON.parse(store.get("account:finrod").value);
  check("密碼 PBKDF2 雜湊不存明文", stored.password.algo.includes("PBKDF2") && stored.password.iterations >= 100000 && !!stored.password.salt && !JSON.stringify(stored).includes("secret1"));
  check("session 以雜湊存 KV", [...store.keys()].some(k => k.startsWith("session:") && !k.includes(cookie.split("=")[1])));
  a = await call(envKv, "POST", "/api/auth/register", { username: "finrod", password: "secret1" });
  check("重複帳號 409（大小寫不分）", a.status === 409);
  a = await call(envKv, "GET", "/api/auth/me", null, { cookie });
  check("cookie me 取得 profile", a.status === 200 && a.data.account.displayName === "Finrod" && a.data.account.totalAchievements >= 24);
  // 登入失敗鎖定
  for (let i = 0; i < 4; i++) a = await call(envKv, "POST", "/api/auth/login", { username: "finrod", password: "wrong-pass" });
  check("登入失敗 401 通用錯誤", a.status === 401);
  a = await call(envKv, "POST", "/api/auth/login", { username: "finrod", password: "wrong-pass" });
  check("第 5 次失敗鎖定 429", a.status === 429);
  // 登入玩家開團/建角/擲骰/戰鬥/封存 -> 歷程與成就
  a = await call(envKv, "POST", "/api/rooms", { name: "成就團", hostName: "Finrod", aiDm: true, scenarioId: "mistbell-harbor", _accountUsername: "spoofed" }, { cookie });
  check("登入開團成功且偽造 _accountUsername 被剝除", a.status === 201 && a.data.room.players[0].accountLinked === true && !JSON.stringify(a.data).includes("spoofed") && !JSON.stringify(a.data).includes("accountUsername"));
  const aCode = a.data.code, aHost = a.data.token;
  a = await call(envKv, "POST", `/api/rooms/${aCode}/characters`, { token: aHost, character: { presetClass: "戰士", name: "阿嵐" } }, { cookie });
  check("登入建角（範本）", a.status === 200 && a.data.character.className === "戰士");
  for (let i = 0; i < 12; i++) a = await call(envKv, "POST", `/api/rooms/${aCode}/roll`, { token: aHost, sides: 20, label: "檢定" }, { cookie });
  a = await call(envKv, "POST", `/api/rooms/${aCode}/combat`, { token: aHost, action: "start", entries: [{ name: "阿嵐", initiative: 18, hp: 12, maxHp: 12, ac: 18 }, { name: "巨魔", initiative: 10, hp: 0, maxHp: 84, ac: 15, isNpc: true, cr: 5, monsterId: "troll" }] }, { cookie });
  a = await call(envKv, "POST", `/api/rooms/${aCode}/combat`, { token: aHost, action: "end" }, { cookie });
  a = await call(envKv, "POST", `/api/rooms/${aCode}/lifecycle`, { token: aHost, action: "export" }, { cookie });
  a = await call(envKv, "POST", `/api/rooms/${aCode}/lifecycle`, { token: aHost, action: "close" }, { cookie });
  a = await call(envKv, "GET", "/api/auth/me", null, { cookie });
  const acct = a.data.account;
  check("歷程統計記錄", acct.stats.roomsCreated === 1 && acct.stats.charactersCreated === 1 && acct.stats.diceRolls === 12 && acct.stats.combatWins === 1 && acct.stats.maxCrDefeated >= 5 && acct.stats.exports === 1 && acct.stats.roomsArchived === 1, JSON.stringify(acct.stats));
  check("房間/角色/歷史清單", acct.rooms.some(x => x.code === aCode && x.completed) && acct.characters.some(x => x.name === "阿嵐") && acct.history.length >= 5);
  const unlockedIds = acct.achievements.filter(x => x.unlocked).map(x => x.id);
  check("成就解鎖（初入江湖/開團/建角/擲骰/戰鬥/屠巨/封存）", acct.unlockedCount >= 7 && acct.pendingUnlocks.length >= 7 && unlockedIds.length === acct.unlockedCount, JSON.stringify(unlockedIds));
  check("成就進度欄位", acct.achievements.every(x => x.progress <= x.target && x.tier && x.category && x.icon));
  a = await call(envKv, "POST", "/api/auth/ack-unlocks", {}, { cookie });
  check("ack-unlocks 清除待通知", a.status === 200 && a.data.account.pendingUnlocks.length === 0);
  a = await call(envKv, "POST", "/api/auth/profile", { displayName: "Finrod Chen", avatarPortraitId: "human-fighter" }, { cookie });
  check("更新顯示名稱/頭像", a.status === 200 && a.data.account.displayName === "Finrod Chen" && a.data.account.avatarPortraitId === "human-fighter");
  a = await call(envKv, "POST", "/api/auth/profile", { avatarPortraitId: "not-a-portrait" }, { cookie });
  check("非法頭像被拒", a.status === 400);
  a = await call(envKv, "POST", "/api/auth/logout", {}, { cookie });
  check("登出清 cookie", a.status === 200 && (a.headers.get("set-cookie") || "").includes("Max-Age=0"));
  a = await call(envKv, "GET", "/api/auth/me", null, { cookie });
  check("登出後 session 失效 401", a.status === 401);
  // 訪客不受影響
  a = await call(envKv, "POST", "/api/rooms", { name: "訪客團", hostName: "訪客", aiDm: false });
  check("訪客仍可開團（不需帳號）", a.status === 201 && a.data.room.players[0].accountLinked === false);
}


// ---- edge-tts ----
check("edge Sec-MS-GEC v2 token 向量1", edgeSecMsGec(1766534400) === "92608450A0C8A9E4-50CA31E5DB2D90AE3B6913122881286EC922B899A6878D7420FF6F65CC75657A", edgeSecMsGec(1766534400));
check("edge Sec-MS-GEC v2 token 向量2", edgeSecMsGec(1700000000) === "2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2");
check("edge SSML escape + 男聲 + 語速", buildEdgeSsml("霧<&>鐘", "zh-TW-YunJheNeural", 1.2).includes("霧&lt;&amp;&gt;鐘") && buildEdgeSsml("x", "zh-TW-YunJheNeural", 1.2).includes("name='zh-TW-YunJheNeural'") && buildEdgeSsml("x", "v", 1.2).includes("rate='+20%'"));
check("edge 聲音預設雲哲男聲", edgeVoice({}, "") === "zh-TW-YunJheNeural" && EDGE_TTS_VOICES[0].label.includes("男聲"));
check("edge 聲音白名單外退回設定", edgeVoice({ TTS_VOICE_ID: "zh-TW-HsiaoChenNeural" }, "evil-voice") === "zh-TW-HsiaoChenNeural");
const envEdge = { ...env, TTS_PROVIDER: "edge-tts" };
r = await call(envEdge, "GET", "/api/config");
check("config edge-tts 免金鑰已設定 + 聲音預設", r.data.ttsProvider === "edge-tts" && r.data.ttsConfigured === true && r.data.ttsVoices.length === 4 && r.data.ttsVoices[0].id === "zh-TW-YunJheNeural");
{
  const frame = () => { const f = new Uint8Array(417); f.set([0xff, 0xfb, 0x90, 0x00]); return f; };
  const xing = frame(); xing.set(new TextEncoder().encode("Xing"), 36);
  const id3 = new Uint8Array([0x49,0x44,0x33,4,0,0,0,0,0,5,1,2,3,4,5]);
  const junk = new Uint8Array([9,9,9]);
  const truncated = frame().subarray(0, 100);
  const dirty = new Uint8Array([...id3, ...frame(), ...junk, ...xing, ...frame(), ...truncated]);
  const clean = sanitizeMp3Stream(dirty);
  check("sanitizeMp3Stream 去 ID3/雜訊/重複 Xing/截斷尾", clean.length === 834 && clean[0] === 0xff && clean[417] === 0xff, String(clean.length));
  check("sanitizeMp3Stream 無效輸入回空", sanitizeMp3Stream(new Uint8Array([1,2,3])).length === 0);
  check("edge SSML 音量 -10% 防削波", buildEdgeSsml("x", "v", 1).includes("volume='-10%'"));
}
function mockEdgeWs({ failFirst = false } = {}) {
  let calls = 0; const sent = [];
  globalThis.fetch = async (url, opts) => {
    calls++;
    check("edge WS URL 含 Sec-MS-GEC", String(url).includes("speech.platform.bing.com") && String(url).includes("Sec-MS-GEC=") && String(url).includes("Sec-MS-GEC-Version=2-"), String(url));
    check("edge WS Upgrade header", opts.headers.Upgrade === "websocket");
    const listeners = {};
    const ws = {
      accept() {},
      addEventListener(ev, fn) { listeners[ev] = fn; },
      send(msg) {
        sent.push(msg);
        if (!msg.includes("Path:ssml")) return;
        setTimeout(() => {
          if (failFirst && calls === 1) { listeners.close && listeners.close(); return; }
          const head = new TextEncoder().encode("X-RequestId:x\r\nContent-Type:audio/mpeg\r\nPath:audio");
          const audio = new Uint8Array(417); audio.set([0xff, 0xfb, 0x90, 0x00]);
          const frame = new Uint8Array(2 + head.length + 2 + audio.length);
          frame[0] = head.length >> 8; frame[1] = head.length & 0xff;
          frame.set(head, 2); frame.set(audio, 2 + head.length + 2);
          listeners.message({ data: frame.buffer });
          listeners.message({ data: "Path:turn.end\r\n\r\n{}" });
        }, 0);
      },
      close() {},
    };
    return { status: 101, webSocket: ws };
  };
  return { sent, calls: () => calls };
}
let edgeMock = mockEdgeWs();
raw = await callRaw(envEdge, "POST", "/api/tts", { code, token: hostToken, text: "夜幕降臨霧汐港。", voice: "zh-TW-HsiaoChenNeural", rate: 1 });
check("edge-tts 合成回 mp3 bytes", raw.status === 200 && raw.buf.byteLength === 417 && raw.headers.get("content-length") === "417" && (raw.headers.get("content-type") || "").includes("audio/mpeg"));
check("edge-tts SSML 用指定女聲", edgeMock.sent.some((m) => m.includes("zh-TW-HsiaoChenNeural")));
globalThis.fetch = realFetch;
// 雲哲失敗自動備援雲希男聲
edgeMock = mockEdgeWs({ failFirst: true });
raw = await callRaw(envEdge, "POST", "/api/tts", { code, token: hostToken, text: "鐘聲迴盪。", voice: "zh-TW-YunJheNeural" });
check("edge 雲哲失敗備援雲希", raw.status === 200 && edgeMock.calls() === 2 && edgeMock.sent.some((m) => m.includes("zh-CN-YunxiNeural")));
globalThis.fetch = realFetch;

// ---- Top 3：場景生成 / NPC 對話 / 戰利品商店 ----
check("程序場景 SVG data URI + 誠實標示", proceduralSceneSvg("mistbell-harbor","scene","霧港").startsWith("data:image/svg+xml") && decodeURIComponent(proceduralSceneSvg("mistbell-harbor","map","x")).includes("非 AI 生成"));
check("rollLoot 含金幣與稀有度", (()=>{const l=rollLootItems({cr:3,scenarioId:"x",rng:()=>0.99});return l[0].kind==="貨幣"&&l.some(i=>["稀有","非常稀有"].includes(i.rarity))})());
check("imageConfigured 需 provider/base/model/key", !imageConfigured({IMAGE_PROVIDER:"openai-compatible",IMAGE_BASE_URL:"https://x/v1"}) && imageConfigured({IMAGE_PROVIDER:"openai-compatible",IMAGE_BASE_URL:"https://x/v1",IMAGE_MODEL:"m",IMAGE_API_KEY:"k"}));
check("MartLLM 圖片沿用 AI_API_KEY", isMartImageBase({IMAGE_BASE_URL:"https://api.martllm.com/v1"}) && imageApiKey({IMAGE_BASE_URL:"https://api.martllm.com/v1",AI_API_KEY:"mart-key"}) === "mart-key" && imageConfigured({IMAGE_PROVIDER:"openai-compatible",IMAGE_BASE_URL:"https://api.martllm.com/v1",IMAGE_MODEL:"google/nano-banana-3",AI_API_KEY:"mart-key"}));
check("非 MartLLM 不沿用 AI_API_KEY", imageApiKey({IMAGE_BASE_URL:"https://img.example/v1",AI_API_KEY:"mart-key"}) === "" && !imageConfigured({IMAGE_PROVIDER:"openai-compatible",IMAGE_BASE_URL:"https://img.example/v1",IMAGE_MODEL:"m",AI_API_KEY:"mart-key"}));
// 新房間跑 Top3 流程
r = await call(env, "POST", "/api/rooms", { name: "Top3 測試團", hostName: "DM", aiDm: false });
const code3 = r.data.code, host3 = r.data.token;
r = await call(env, "POST", `/api/rooms/${code3}/join`, { displayName: "小明" });
const friend3 = r.data.token;
check("publicView 含 NPC 目錄/戰利品池/商店", r.data.room.npcs.length >= 7 && Array.isArray(r.data.room.lootPool) && r.data.room.shopItems.length >= 8 && r.data.room.featureSettings.autoSceneImage === false);
check("玩家 NPC 目錄不含 DM 筆記", r.data.room.npcs.every(n=>n.dm===undefined));
r = await call(env, "POST", `/api/rooms/${code3}/characters`, { token: friend3, character: { name: "阿嵐", ancestry: "精靈", className: "遊俠", level: 1, abilities: { str:10,dex:15,con:12,int:13,wis:14,cha:8 }, hp: 11, maxHp: 11, ac: 14, speed: 30, currency:{gp:100,sp:0,cp:0} } });
const char3 = r.data.character.id;
// 場景生成：玩家被拒、DM 程序生成 fallback
r = await call(env, "POST", `/api/rooms/${code3}/scene`, { token: friend3, kind: "scene", prompt: "霧港" });
check("玩家生成場景被拒 403", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code3}/scene`, { token: host3, kind: "scene", prompt: "霧中的碼頭" });
check("DM 程序生成場景 + handout + log", r.status === 200 && r.data.source === "procedural" && r.data.imageConfigured === false && r.data.room.sceneImages.length === 1 && r.data.room.handouts.some(h=>h.sceneImageId) && r.data.room.messages.at(-1).kind === "scene");
r = await call(env, "POST", `/api/rooms/${code3}/scene`, { token: host3, kind: "map", prompt: "碼頭戰鬥" });
check("生成地圖並套用底圖", r.status === 200 && String(r.data.room.map.imageUrl).startsWith(`/api/rooms/${code3}/images/`));
// 圖片 API mock
globalThis.fetch = async (url, opts) => {
  check("圖片 API 打 /images/generations", String(url).endsWith("/images/generations") && JSON.parse(opts.body).model === "img-model");
  return new Response(JSON.stringify({ data: [{ url: "https://example.com/scene.png" }] }), { headers: { "content-type": "application/json" } });
};
const envImg = { ...env, IMAGE_PROVIDER: "openai-compatible", IMAGE_BASE_URL: "https://img.example/v1", IMAGE_MODEL: "img-model", IMAGE_API_KEY: "k" };
r = await call(envImg, "POST", `/api/rooms/${code3}/scene`, { token: host3, kind: "scene", prompt: "燈塔" });
check("AI 圖片生成 source=ai", r.status === 200 && r.data.source === "ai" && r.data.scene.imageUrl === "https://example.com/scene.png");
globalThis.fetch = realFetch;
// MartLLM nano-banana-3：沿用 AI_API_KEY、16:9/1K、artifact 帶 Bearer 下載轉 data URI
const martCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  martCalls.push({ url: u, auth: opts.headers?.authorization || "", body: opts.body ? JSON.parse(opts.body) : null });
  if (u.includes("/media/artifacts/")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  return new Response(JSON.stringify({ data: [{ url: `https://api.martllm.com/v1/media/artifacts/mock-${martCalls.length}/0` }] }), { headers: { "content-type": "application/json" } });
};
const envMart = { ...env, AI_API_KEY: "mart_test_key", IMAGE_PROVIDER: "openai-compatible", IMAGE_BASE_URL: "https://api.martllm.com/v1", IMAGE_MODEL: "google/nano-banana-3" };
r = await call(envMart, "POST", `/api/rooms/${code3}/scene`, { token: host3, kind: "scene", prompt: "霧港燈塔與沉鐘" });
check("MartLLM 文字生圖 artifact 下載轉 data URI", r.status === 200 && r.data.source === "ai" && r.data.scene.imageUrl === "data:image/png;base64,iVBORw==", JSON.stringify(r.data).slice(0, 240));
check("MartLLM generations 參數與沿用 key", martCalls[0].url === "https://api.martllm.com/v1/images/generations" && martCalls[0].auth === "Bearer mart_test_key" && martCalls[0].body.model === "google/nano-banana-3" && martCalls[0].body.aspect_ratio === "16:9" && martCalls[0].body.resolution === "1K" && !("image_url" in martCalls[0].body));
check("MartLLM artifact 下載帶 Bearer", martCalls[1].url.includes("/v1/media/artifacts/") && martCalls[1].auth === "Bearer mart_test_key");
// MartLLM nano-banana-3-edit：用目前場景 data URI 原圖、4:3/1K、打 /images/edits
const envMartEdit = { ...envMart, IMAGE_MODEL: "google/nano-banana-3-edit" };
r = await call(envMartEdit, "POST", `/api/rooms/${code3}/scene`, { token: host3, kind: "map", prompt: "把目前場景改成俯視戰棋地圖" });
const editCall = martCalls.find((c) => c.url.endsWith("/images/edits"));
check("MartLLM edit 用目前原圖生成地圖", r.status === 200 && r.data.source === "ai" && String(r.data.room.map.imageUrl).startsWith(`/api/rooms/${code3}/images/`) && !!editCall && editCall.body.model === "google/nano-banana-3-edit" && editCall.body.aspect_ratio === "4:3" && editCall.body.resolution === "1K" && String(editCall.body.image_url).startsWith("data:image/png;base64,"), JSON.stringify(martCalls).slice(0, 400));
globalThis.fetch = realFetch;
// edit 模型無原圖：不呼叫 API、誠實 fallback 並建議文字生圖模型
let editNoSourceFetch = 0;
globalThis.fetch = async () => { editNoSourceFetch++; throw new Error("不應呼叫"); };
r = await call(env, "POST", "/api/rooms", { name: "Edit 無原圖團", hostName: "DM" });
const codeEdit = r.data.code, hostEdit = r.data.token;
r = await call(envMartEdit, "POST", `/api/rooms/${codeEdit}/scene`, { token: hostEdit, kind: "scene", prompt: "夕陽下的港口" });
check("MartLLM edit 無原圖誠實 fallback", r.status === 200 && r.data.source === "procedural" && editNoSourceFetch === 0 && r.data.scene.caption.includes("圖生圖模型") && r.data.scene.caption.includes("google/nano-banana-3 文字生圖"), JSON.stringify(r.data).slice(0, 300));
globalThis.fetch = realFetch;
// MartLLM artifact 過大：下載前依 content-length 拒絕並 fallback
globalThis.fetch = async (url) => String(url).includes("/media/artifacts/")
  ? new Response(new Uint8Array([1]), { headers: { "content-type": "image/png", "content-length": "2000000" } })
  : new Response(JSON.stringify({ data: [{ url: "https://api.martllm.com/v1/media/artifacts/too-big/0" }] }), { headers: { "content-type": "application/json" } });
r = await call(envMart, "POST", `/api/rooms/${code3}/scene`, { token: host3, kind: "scene", prompt: "過大圖片測試" });
check("MartLLM artifact 過大 fallback", r.status === 200 && r.data.source === "procedural" && r.data.scene.caption.includes("圖片資料過大"));
globalThis.fetch = realFetch;
// NPC 對話：AI 未設定誠實 + DM 手動回覆
const npcId = r.data.room.npcs[0].id;
r = await call(env, "POST", `/api/rooms/${code3}/npc-dialogue`, { token: friend3, action: "talk", npcId, text: "老陶去哪了？" });
check("NPC 對話 AI 未設定誠實提示", r.status === 200 && r.data.aiConfigured === false && r.data.dialogue.messages.length === 2);
r = await call(env, "POST", `/api/rooms/${code3}/npc-dialogue`, { token: friend3, action: "dmReply", npcId, text: "冒充" });
check("玩家冒充 NPC 被拒", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code3}/npc-dialogue`, { token: host3, action: "dmReply", npcId, text: "他在燈塔裡。", postToLog: true });
check("DM 以 NPC 回覆並貼 log", r.status === 200 && r.data.room.messages.at(-1).kind === "npc");
// NPC AI 回覆 + 好感解析
globalThis.fetch = async () => new Response(JSON.stringify({ text: "DISPOSITION:+1\n好孩子，薑茶先喝了再說。" }), { headers: { "content-type": "application/json" } });
r = await call(envAi, "POST", `/api/rooms/${code3}/npc-dialogue`, { token: friend3, action: "talk", npcId, text: "謝謝你的薑茶，我講個外地故事給你聽。" });
check("NPC AI 回覆 + 好感 +1", r.status === 200 && r.data.reply.includes("薑茶") && r.data.dialogue.disposition === 1, JSON.stringify(r.data).slice(0,200));
globalThis.fetch = realFetch;
// 戰利品：擲、領取、發放稀有、商店買賣
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: friend3, action: "roll", cr: 1 });
check("玩家擲戰利品被拒", r.status === 403);
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: host3, action: "roll", cr: 3 });
check("DM 擲戰利品入池", r.status === 200 && r.data.room.lootPool.length >= 3);
const goldItem = r.data.room.lootPool.find(i=>i.kind==="貨幣");
const gpBefore = r.data.room.characters.find(c=>c.id===char3).currency.gp;
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: friend3, action: "claim", itemId: goldItem.id });
check("領取金幣入角色", r.status === 200 && r.data.room.characters.find(c=>c.id===char3).currency.gp === gpBefore + goldItem.qty && !r.data.room.lootPool.some(i=>i.id===goldItem.id));
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: host3, action: "grant", name: "守護戒指", kind: "奇物", rarity: "稀有" });
const rareItem = r.data.room.lootPool.find(i=>i.name==="守護戒指");
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: friend3, action: "claim", itemId: rareItem.id });
check("領取稀有物品入背包", r.data.room.characters.find(c=>c.id===char3).equipmentItems.some(i=>i.name==="守護戒指"));
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: friend3, action: "buy", shopItemId: "rations" });
check("商店未開啟買被拒", r.status === 400);
r = await call(env, "POST", `/api/rooms/${code3}/settings`, { token: host3, shopOpen: true, autoSceneImage: true });
check("設定開啟商店+自動場景圖", r.data.room.shopOpen === true && r.data.room.featureSettings.autoSceneImage === true);
const gp2 = r.data.room.characters.find(c=>c.id===char3).currency.gp;
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: friend3, action: "buy", shopItemId: "rations" });
check("商店購買扣金入背包", r.status === 200 && r.data.room.characters.find(c=>c.id===char3).currency.gp === gp2 - 5 && r.data.room.characters.find(c=>c.id===char3).equipmentItems.some(i=>i.name==="旅行口糧"));
r = await call(env, "POST", `/api/rooms/${code3}/loot`, { token: friend3, action: "sell", name: "旅行口糧" });
check("商店賣出半價", r.status === 200 && r.data.room.characters.find(c=>c.id===char3).currency.gp === gp2 - 5 + 2);
// 戰鬥勝利自動戰利品
r = await call(env, "POST", `/api/rooms/${code3}/combat`, { token: host3, action: "start", entries: [{ name: "阿嵐", initiative: 18, hp: 11, maxHp: 11, ac: 14 }, { name: "霧鰻", initiative: 12, hp: 0, maxHp: 11, ac: 12, isNpc: true, cr: 1 }] });
const poolBefore = r.data.room.lootPool.length;
r = await call(env, "POST", `/api/rooms/${code3}/combat`, { token: host3, action: "end" });
check("戰鬥勝利自動擲戰利品", r.data.room.lootPool.length > poolBefore && r.data.room.messages.some(m=>m.kind==="loot"));
// 前端 Top3 UI 存在
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("前端 NPC/戰利品/商店/場景 UI", html.includes("NPC 對話") && html.includes("戰利品池") && html.includes("生成場景圖") && html.includes("AI DM 自動場景圖") && html.includes("renderFeatures") && html.includes("npc-dialogue"));
}


// ---- 底部導覽統一油畫徽章圖示 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const navStart = html.indexOf('<nav class="tabs'); const nav = html.slice(navStart, html.indexOf("</nav>", navStart));
  check("底部 nav 八枚徽章圖示無 emoji 符號", (nav.match(/data-nav-icon=/g)||[]).length===8 && !/[⚜♞⚔✦❦❧♟⚙]/.test(nav));
  check("nav 圖示統一 28px 圓形", html.includes("nav.tabs button .ic img{width:28px;height:28px;border-radius:50%"));
  check("nav active 金環光暈/非 active 變暗", html.includes("nav.tabs button.on .ic img{opacity:1") && html.includes("opacity:.62;filter:saturate(.82)"));
  check("nav 圖示懶載入", html.includes("loadNavIcon") && html.includes("/nav-icons/${id}.js") && html.includes("hydrateNavIcons();"));
  for (const id of ["table","characters","combat","adventure","rules","guide","profile","settings"]) {
    const js = fs.readFileSync(new URL(`../public/nav-icons/${id}.js`, import.meta.url), "utf8");
    const b64 = (js.match(/base64,([A-Za-z0-9+/=]+)/) || [])[1] || "";
    const buf = Buffer.from(b64, "base64");
    check(`nav 圖示 ${id} WebP<=25KB`, js.includes(`NAV_ICON_ART["${id}"]`) && buf.subarray(0,4).toString() === "RIFF" && buf.subarray(8,12).toString() === "WEBP" && buf.length <= 25600);
  }
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const workerSrc = fs.readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  check("SW v21 前後端一致", sw.includes("dicetower-shell-v21") && workerSrc.includes("dicetower-shell-v21"));
}

// ---- QA 2026-12-26: 圖片輪詢瘦身 / preset / since ----
{
  let qr = await call(env, "POST", "/api/rooms", { name: "QA房", hostName: "DM", aiDm: true });
  const qc = qr.data.code, qt = qr.data.token;
  qr = await call(env, "POST", `/api/rooms/${qc}/characters`, { token: qt, presetClass: "戰士", character: { name: "", ancestry: "", className: "", hp: undefined } });
  check("QA presetClass 頂層+空欄不覆寫範本", qr.data.character.className === "戰士" && qr.data.character.hp === 12 && qr.data.character.name.length > 0, JSON.stringify(qr.data.character));
  qr = await call(env, "POST", `/api/rooms/${qc}/scene`, { token: qt, kind: "scene", prompt: "QA 燈塔" });
  const hid = qr.data.room.handouts.at(-1).id;
  check("QA publicView 圖片改端點不內嵌 base64", qr.data.room.handouts.at(-1).imageUrl === `/api/rooms/${qc}/images/${hid}` && !JSON.stringify(qr.data.room).includes("data:image"), JSON.stringify(qr.data).slice(0,200));
  const imgRes = await worker.fetch(new Request(`http://localhost/api/rooms/${qc}/images/${hid}?token=${qt}`), env);
  check("QA 圖片端點回圖+快取", imgRes.status === 200 && (imgRes.headers.get("content-type")||"").startsWith("image/") && (imgRes.headers.get("cache-control")||"").includes("immutable") && (await imgRes.arrayBuffer()).byteLength > 50);
  const noTok = await worker.fetch(new Request(`http://localhost/api/rooms/${qc}/images/${hid}`), env);
  check("QA 圖片端點需玩家身分", noTok.status === 401);
  qr = await call(env, "GET", `/api/rooms/${qc}`, null, { "x-player-token": qt });
  const upd = qr.data.room.updatedAt;
  qr = await call(env, "GET", `/api/rooms/${qc}?since=${encodeURIComponent(upd)}`, null, { "x-player-token": qt });
  check("QA since 輪詢未變更跳過", qr.data.unchanged === true && !qr.data.room);
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("QA 前端 imgSrc/since/背景暫停輪詢", html.includes("function imgSrc") && html.includes("d.unchanged") && html.includes("document.hidden"));
}

// ---- UI/UX 盤點優化 + DND 主題動畫 2026-12-26 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("UI 觸控目標>=44px", html.includes("button.small,.speak-btn") && html.includes("min-height:44px") && html.includes("button.chip{min-height:44px"));
  check("UI focus-visible/對比 muted 加深", html.includes(":focus-visible{outline:3px solid var(--red)") && html.includes("--muted:#5d4527"));
  check("UI AI 思考中 d20 指示+防重送", html.includes('id="aiThinking"') && html.includes("d20-spin") && html.includes("setAiThinking(true") && html.includes("state.busy.send"));
  check("UI 開團/加入驗證+busy", html.includes("房間代碼是 6 碼") && html.includes('setBusy("create",true)') && html.includes('setBusy("join",true)'));
  check("UI 同名角色顯示角色名（玩家名）", html.includes("w.characterName}（${w.displayName}）"));
  check("UI 個人統計延遲提示", html.includes("數秒到一分鐘才會反映到統計"));
  check("UI modal Esc/背景/焦點", html.includes('role="dialog" aria-modal="true"') && html.includes('e.key==="Escape"') && html.includes("opener.focus()"));
  check("UI 地圖格鍵盤可操作", html.includes('tabindex="0" role="button" aria-label="地圖格') && html.includes("cell.onkeydown"));
  check("動畫 擲骰翻滾/nat20金爆/nat1暗裂", html.includes("@keyframes diceTumble") && html.includes("@keyframes nat20Burst") && html.includes("@keyframes nat1Crack") && html.includes("natClass"));
  check("動畫 訊息墨跡只套新訊息", html.includes("msg-new") && html.includes("mi>prevMsgIdx"));
  check("動畫 分頁翻頁/回合橫幅/先攻滑入", html.includes("@keyframes pageIn") && html.includes("showTurnBanner") && html.includes("@keyframes initSlide"));
  check("動畫 HP震動治療/升級金光/成就徽章", html.includes("@keyframes hpShake") && html.includes("@keyframes healGlow") && html.includes("@keyframes levelRays") && html.includes("@keyframes achPop"));
  check("動畫 餘燼/迷霧揭露/戰利品光暈/蠟封按鈕", html.includes("emberFloat") && html.includes("@keyframes fogReveal") && html.includes("loot-new") && html.includes("button:active{transform:translateY(2px) scale(.97)"));
  check("動畫 prefers-reduced-motion", html.includes("@media(prefers-reduced-motion:reduce)") && html.includes(".embers{display:none}"));
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const workerSrc = fs.readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  check("SW v21 前後端一致", sw.includes("dicetower-shell-v21") && workerSrc.includes("dicetower-shell-v21"));
}

// ---- 劇本左右滑動輪播 2026-12-26 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  check("輪播 scroll-snap 置中+鄰卡露出", html.includes("scroll-snap-type:x mandatory") && html.includes("scroll-snap-align:center") && html.includes("flex:0 0 min(78%,420px)") && html.includes("padding:14px calc(50% - min(39%,210px))"));
  check("輪播 首頁箭頭/圓點/提示", html.includes('id="scPrev"') && html.includes('id="scNext"') && html.includes('id="scenarioDots"') && html.includes("左右滑動預覽"));
  check("輪播 設定切換同元件 compact", html.includes('class="sc-carousel compact"') && html.includes('id="scenarioSwitchTrack"') && html.includes('id="scenarioSwitchDots"') && !html.includes('<select id="scenarioSwitch">'));
  check("輪播 滑動置中即選取+點側卡置中", html.includes("滑動停下，置中卡即選取") && html.includes("if(i!==index)select(i,true)"));
  check("輪播 鍵盤方向鍵/Home/End", html.includes('e.key==="ArrowLeft"') && html.includes('e.key==="ArrowRight"') && html.includes('e.key==="Home"') && html.includes('e.key==="End"'));
  check("輪播 lift/rotateY/視差/鄰卡縮小變暗", html.includes("rotateY(${rot}deg)") && html.includes("translateX(${d*-22}px)") && html.includes("1-ad*0.42") && html.includes("is-center"));
  check("輪播 overlay 主題+金環選取", html.includes("sc-overlay") && html.includes("sc-shade") && html.includes(".scenario-card.selected{outline:3px solid var(--gold)") && html.includes("sc-check"));
  check("輪播 圓點同步+箭頭邊界停用", html.includes('dot.classList.toggle("on",i===best)') && html.includes("opts.prevBtn.disabled=best<=0"));
  check("輪播 reduced-motion 停用動效", html.includes("reducedMotion()") && html.includes('behavior:reducedMotion()?"auto":"smooth"'));
  check("輪播 設定輪詢不重建/草稿才套用", html.includes("state.advSwitchKey!==advKey") && html.includes("state.switchScenarioId") && html.includes("點卡片看詳情切換"));
  check("輪播 aria listbox/option", html.includes('role="listbox"') && html.includes('role="option"') && html.includes('aria-selected="${selected}"'));
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const workerSrc = fs.readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  check("SW v21 前後端一致", sw.includes("dicetower-shell-v21") && workerSrc.includes("dicetower-shell-v21"));
}

// ---- 劇本預覽卡 + 詳情彈窗開團 2026-12-26 ----
{
  const fs = await import("node:fs");
  const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const cardFn = html.slice(html.indexOf("function scenarioCardHTML"), html.indexOf("function initScenarioCarousel"));
  check("預覽卡只有主題+插圖", cardFn.includes("sc-theme") && cardFn.includes("scenarioArt(sc.id)") && !cardFn.includes("playerHandout") && !cardFn.includes("sc-desc") && !cardFn.includes("sc-body") && !cardFn.includes("氛圍"));
  check("預覽卡點選提示+aria-haspopup", cardFn.includes("點選查看詳情") && cardFn.includes('aria-haspopup="dialog"'));
  check("詳情彈窗大圖+完整內容", html.includes('id="scenarioModal"') && html.includes('id="scModalArt"') && html.includes('id="scModalTitle"') && html.includes('id="scModalMeta"') && html.includes('id="scModalTone"') && html.includes('id="scModalHandout"'));
  check("開團表單在彈窗內", html.indexOf('id="scenarioModal"') < html.indexOf('id="createName"') && html.indexOf('id="createName"') < html.indexOf('id="scSwitchForm"') && html.includes('id="createHost"') && html.includes('id="createPassword"') && html.includes('id="createDiscord"') && html.includes('id="dmAi"') && html.includes('id="createBtn" class="sticky-cta"'));
  check("首頁開團區只剩輪播", html.indexOf('id="scenarioGrid"') < html.indexOf('id="tab-table"') && !html.slice(html.indexOf('id="scenarioCarousel"'), html.indexOf('id="tab-table"')).includes('id="createBtn"'));
  check("點卡開彈窗/滑動仍瀏覽", html.includes("onTap:(id,card)=>openScenarioModal(id,\"create\",card)") && html.includes("滑動停下，置中卡即選取") && html.includes("select(i,i!==index)"));
  check("彈窗 a11y Esc/背景/Tab陷阱/焦點還原", html.includes('role="dialog" aria-modal="true" aria-labelledby="scModalTitle"') && html.includes('e.key==="Escape"') && html.includes("e.target===$\"scenarioModal\"") || html.includes('e.target===$("scenarioModal")'));
  check("彈窗 safe-area+pop動畫+reduced-motion", html.includes("env(safe-area-inset-bottom") && html.includes("@keyframes scPop") && html.includes(".sc-sheet{animation:none}"));
  check("設定點卡彈窗確認切換", html.includes('onTap:(id,card)=>openScenarioModal(id,"switch",card)') && html.includes('id="scSwitchConfirm"') && !html.includes('id="scenarioSwitchBtn"'));
  check("關閉彈窗還原主題與焦點", html.includes("function closeScenarioModal()") && html.includes("opener.focus({preventScroll:true})"));
  let dr = await call(env, "POST", "/api/rooms", { name: "Discord開團", hostName: "DM", scenarioId: "mistbell-harbor", discordUrl: "https://discord.gg/abc123" });
  check("開團可帶 Discord 連結", dr.status === 201 && dr.data.room.discordUrl === "https://discord.gg/abc123", JSON.stringify(dr.data).slice(0,200));
  dr = await call(env, "POST", "/api/rooms", { name: "壞Discord", hostName: "DM", scenarioId: "mistbell-harbor", discordUrl: "https://example.com/x" });
  check("開團壞 Discord 連結 400", dr.status === 400, JSON.stringify(dr.data).slice(0,200));
  const sw = fs.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
  const workerSrc = fs.readFileSync(new URL("../src/worker.js", import.meta.url), "utf8");
  check("SW v21 前後端一致", sw.includes("dicetower-shell-v21") && workerSrc.includes("dicetower-shell-v21"));
}


// ---- 導演工具 / 悄悄話 / 結構化結算 / 行動卡 v20 ----
{
  const { parseAiActions } = await import("../src/worker.js");
  const parsed = parseAiActions("敘事。\n```actions\n[{\"type\":\"xp\",\"target\":\"all\",\"amount\":10}]\n```");
  check("parseAiActions 剝除區塊", parsed.text === "敘事。" && parsed.actions.length === 1 && parsed.actions[0].type === "xp");
  check("parseAiActions 無效 JSON 忽略", parseAiActions("文\n```actions\n{bad json\n```").actions.length === 0);

  let dr = await call(env, "POST", "/api/rooms", { name: "導演房", hostName: "DM2", aiDm: true });
  const dc2 = dr.data.code, dh = dr.data.token;
  check("新房 seeded beats/quests", dr.data.room.beats.length === 3 && dr.data.room.beats[0].status === "current" && dr.data.room.quests[0].source === "beat:0" && dr.data.room.quests[0].status === "active", JSON.stringify(dr.data.room.beats));
  dr = await call(env, "POST", `/api/rooms/${dc2}/join`, { displayName: "阿友" });
  const df = dr.data.token, dfId = dr.data.playerId;
  dr = await call(env, "POST", `/api/rooms/${dc2}/join`, { displayName: "阿三" });
  const d3 = dr.data.token, d3Id = dr.data.playerId;
  dr = await call(env, "POST", `/api/rooms/${dc2}/characters`, { token: df, character: { name: "劍客", ancestry: "人類", className: "戰士", level: 1, abilities: { str: 16, dex: 14, con: 12, int: 16, wis: 10, cha: 10 }, hp: 5, maxHp: 20, ac: 12, equipmentItems: [{ name: "治療藥水", qty: 1 }] } });
  const dChar = dr.data.character.id;
  check("導演房建角含藥水", dr.status === 200 && dr.data.character.equipmentItems.some((i) => i.name === "治療藥水"));

  // 悄悄話：只有寄件/收件看得到，房主不在其中也看不到；不標記行動；匯出不含
  dr = await call(env, "POST", `/api/rooms/${dc2}/messages`, { token: df, kind: "whisper", toPlayerId: d3Id, text: "秘密悄悄話XYZ" });
  check("悄悄話寄出不標記行動", dr.status === 200 && dr.data.acted === false && dr.data.room.messages.some((m) => m.kind === "whisper" && m.toName === "阿三"));
  dr = await call(env, "GET", `/api/rooms/${dc2}`, null, { "x-player-token": dh });
  check("房主看不到他人悄悄話", !JSON.stringify(dr.data.room.messages).includes("秘密悄悄話XYZ"));
  dr = await call(env, "GET", `/api/rooms/${dc2}`, null, { "x-player-token": d3 });
  check("收件者看得到悄悄話", dr.data.room.messages.some((m) => m.kind === "whisper" && m.fromPlayerId === dfId));
  dr = await call(env, "POST", `/api/rooms/${dc2}/messages`, { token: df, kind: "whisper", toPlayerId: dfId, text: "自言自語" });
  check("悄悄話給自己 400", dr.status === 400);
  dr = await call(env, "POST", `/api/rooms/${dc2}/lifecycle`, { token: dh, action: "export" });
  check("匯出不含他人悄悄話", !JSON.stringify(dr.data.export).includes("秘密悄悄話XYZ"));

  // 釘選記憶上限（則數/總字數，拒絕不默默淘汰）+ 權限
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: df, action: "pin", text: "記住潮汐表" });
  const pinId = dr.data.room.pinnedMemory.at(-1).id;
  check("玩家可釘選", dr.status === 200 && dr.data.room.pinnedMemory.length === 1);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: d3, action: "unpin", pinId });
  check("他人取消釘選 403", dr.status === 403);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "pin", text: "x".repeat(2000) });
  check("釘選總字數超限 400", dr.status === 400);
  for (let i = 2; i <= 10; i++) dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "pin", text: `釘選${i}` });
  check("釘選達 10 則", dr.data.room.pinnedMemory.length === 10);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "pin", text: "第十一則" });
  check("釘選第 11 則 400", dr.status === 400);
  dr = await call(env, "GET", `/api/rooms/${dc2}`, null, { "x-player-token": dh });
  for (const pin of [...dr.data.room.pinnedMemory]) {
    if (pin.text !== "記住潮汐表") dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "unpin", pinId: pin.id });
  }
  check("房主清理釘選保留一則", dr.data.room.pinnedMemory.length === 1);

  // 快照 / 倒帶 + 安全快照 + 不踢人
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: df, action: "snapshot", label: "玩家快照" });
  check("玩家快照 403", dr.status === 403);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "snapshot", label: "出發前" });
  const snapId = dr.data.snapshot.id;
  check("房主快照且 view 不含 state", dr.status === 200 && !JSON.stringify(dr.data.room.snapshots).includes('"state"'));
  dr = await call(env, "POST", `/api/rooms/${dc2}/messages`, { token: df, kind: "ooc", text: "快照後訊息ABC" });
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "rewind", snapshotId: snapId });
  check("倒帶移除快照後訊息", dr.status === 200 && !JSON.stringify(dr.data.room.messages).includes("快照後訊息ABC"));
  check("倒帶保留安全快照與全員", dr.data.room.snapshots.some((x) => x.label === "倒帶前安全快照") && dr.data.room.players.length === 3);
  dr = await call(env, "GET", `/api/rooms/${dc2}`, null, { "x-player-token": df });
  check("玩家 view snapshots 為空", Array.isArray(dr.data.room.snapshots) && dr.data.room.snapshots.length === 0);

  // 導演指示：host-only、pending 旗標、AI 消耗
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: df, action: "director", text: "玩家指示" });
  check("玩家導演指示 403", dr.status === 403);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "director", text: "秘密導演指示ABC" });
  check("房主導演指示 pending", dr.status === 200 && dr.data.room.director.pending === true && dr.data.room.director.text === "秘密導演指示ABC");
  dr = await call(env, "GET", `/api/rooms/${dc2}`, null, { "x-player-token": df });
  check("玩家只見 directorPending 不見內容", dr.data.room.director === null && dr.data.room.directorPending === true && !JSON.stringify(dr.data.room).includes("秘密導演指示ABC"));

  const captured = [];
  const queue = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    captured.push(body);
    return new Response(JSON.stringify({ text: queue.shift() || "敘事推進。" }), { headers: { "content-type": "application/json" } });
  };
  const envMock = { ...env, AI_PROVIDER: "n8n-webhook", N8N_AI_WEBHOOK_URL: "https://example.invalid/webhook" };
  queue.push("霧裡傳來鐘聲，劍客感到一陣寒意。\n```actions\n" + JSON.stringify([
    { type: "request_roll", characterName: "劍客", label: "察覺檢定", ability: "wis", dc: 5, modifier: 10 },
    { type: "damage", target: "劍客", amount: 3 },
    { type: "loot", items: [{ name: "星圖寶石", qty: 1 }, { gp: 50 }] },
    { type: "xp", target: "劍客", amount: 50 },
    { type: "quest", title: "找老陶", detail: "在漲潮前找到守燈人", status: "active" },
  ]) + "\n```");
  dr = await call(envMock, "POST", `/api/rooms/${dc2}/ai`, { token: dh, mode: "dm", prompt: "推進劇情" });
  check("AI context 注入導演指示與釘選", captured.at(-1).context.includes("秘密導演指示ABC") && captured.at(-1).context.includes("記住潮汐表"));
  check("AI context 不含悄悄話", !captured.at(-1).prompt.includes("秘密悄悄話XYZ"));
  check("導演指示被消耗", dr.data.room.director.pending === false && dr.data.room.directorPending === false);
  check("系統訊息只說導演已安排", dr.data.room.messages.some((m) => m.text.includes("導演已安排了某件事")) && !JSON.stringify(dr.data.room.messages).includes("秘密導演指示ABC"));
  const aiMsg = dr.data.room.messages.find((m) => m.kind === "ai");
  check("actions 區塊不顯示", aiMsg && !aiMsg.text.includes("request_roll") && !aiMsg.text.includes("```"));
  check("結構化結算 pendingRoll/damage/loot/xp/quest", dr.data.room.pendingRolls.length === 1 && dr.data.room.pendingRolls[0].status === "pending"
    && dr.data.room.characters.find((c) => c.id === dChar).hp === 2
    && dr.data.room.lootPool.some((x) => x.name === "星圖寶石") && dr.data.room.lootPool.some((x) => x.name === "金幣" && x.qty === 50)
    && dr.data.room.characters.find((c) => c.id === dChar).xp === 50
    && dr.data.room.quests.some((q) => q.title === "找老陶"), JSON.stringify(dr.data.room.pendingRolls));
  check("actionAudit host-only 且不含 preState", dr.data.room.actionAudit.length >= 1 && !JSON.stringify(dr.data.room).includes("preState"));
  const pendingId = dr.data.room.pendingRolls[0].id;
  dr = await call(env, "GET", `/api/rooms/${dc2}`, null, { "x-player-token": df });
  check("玩家 view actionAudit 為空", dr.data.room.actionAudit.length === 0);

  // 待擲檢定結算權限與結果
  dr = await call(env, "POST", `/api/rooms/${dc2}/roll`, { token: d3, pendingRollId: pendingId });
  check("他人擲待擲檢定 403", dr.status === 403);
  dr = await call(env, "POST", `/api/rooms/${dc2}/roll`, { token: df, pendingRollId: pendingId });
  check("待擲檢定結算成功", dr.status === 200 && dr.data.pendingRoll.status === "done" && dr.data.pendingRoll.success === true && dr.data.pendingRoll.result >= 11, JSON.stringify(dr.data.pendingRoll));

  // undo 復原 AI 結算
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: df, action: "undoAction" });
  check("玩家 undo 403", dr.status === 403);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "undoAction" });
  check("undo 復原 hp/xp/loot/quest/pendingRolls", dr.status === 200
    && dr.data.room.characters.find((c) => c.id === dChar).hp === 5
    && dr.data.room.characters.find((c) => c.id === dChar).xp === 0
    && !dr.data.room.lootPool.some((x) => x.name === "星圖寶石")
    && !dr.data.room.quests.some((q) => q.title === "找老陶")
    && dr.data.room.pendingRolls.length === 0
    && dr.data.room.actionAudit.at(-1).undone === true, JSON.stringify(dr.data.room.actionAudit));
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "undoAction" });
  check("無可復原結算 400", dr.status === 400);

  // 任務 / 節拍
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: df, action: "questAdd", title: "玩家任務" });
  check("玩家 questAdd 403", dr.status === 403);
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "questAdd", title: "新任務", detail: "測試" });
  const nq = dr.data.room.quests.find((q) => q.title === "新任務");
  check("questAdd active", !!nq && nq.status === "active");
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "questUpdate", questId: nq.id, status: "done" });
  check("questUpdate done", dr.data.room.quests.find((q) => q.id === nq.id).status === "done");
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "beatUpdate", actIndex: 0, status: "done" });
  check("beat done 連動 quest done", dr.data.room.beats[0].status === "done" && dr.data.room.quests.find((q) => q.source === "beat:0").status === "done");
  dr = await call(env, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "beatUpdate", actIndex: 1, status: "current" });
  check("beat current", dr.data.room.beats[1].status === "current");

  // 重擲敘事
  queue.push("改寫後敘事，鐘聲如詩。");
  dr = await call(envMock, "POST", `/api/rooms/${dc2}/director-tools`, { token: df, action: "rerollNarration", messageId: aiMsg.id });
  check("玩家重擲敘事 403", dr.status === 403);
  dr = await call(envMock, "POST", `/api/rooms/${dc2}/director-tools`, { token: dh, action: "rerollNarration", messageId: aiMsg.id, style: "詩意" });
  check("重擲敘事同 id 換文字", dr.status === 200 && dr.data.message.id === aiMsg.id && dr.data.message.text.includes("改寫後敘事"), JSON.stringify(dr.data).slice(0, 200));

  // 敘事守衛：失敗檢定後 AI 說成功 -> 改寫一次
  queue.push("牆面濕滑，先擲攀爬。\n```actions\n" + JSON.stringify([{ type: "request_roll", characterName: "劍客", label: "攀爬", ability: "str", dc: 30, modifier: -10 }]) + "\n```");
  dr = await call(envMock, "POST", `/api/rooms/${dc2}/ai`, { token: dh, mode: "dm", prompt: "攀爬石階" });
  const climbId = dr.data.room.pendingRolls.at(-1).id;
  dr = await call(env, "POST", `/api/rooms/${dc2}/roll`, { token: df, pendingRollId: climbId });
  check("攀爬檢定必失敗", dr.data.pendingRoll.success === false);
  const callsBefore = captured.length;
  queue.push("你成功命中了落腳點，順利爬上石階！", "攀爬失敗，你滑了下來，摔在濕石上。");
  dr = await call(envMock, "POST", `/api/rooms/${dc2}/ai`, { token: dh, mode: "dm", prompt: "結算攀爬" });
  check("敘事守衛改寫矛盾敘事", dr.status === 200 && captured.length === callsBefore + 2 && dr.data.text.includes("滑了下來"), JSON.stringify(dr.data).slice(0, 200));
  globalThis.fetch = realFetch;

  // 行動卡：武器/藥水/行動經濟/end-turn
  dr = await call(env, "POST", `/api/rooms/${dc2}/combat`, { token: dh, action: "start", entries: [{ name: "劍客", initiative: 20, hp: 5, maxHp: 20, ac: 12 }, { name: "哥布林", initiative: 10, hp: 20, maxHp: 20, ac: 10, isNpc: true, cr: 0.25 }] });
  const gobId = dr.data.room.combat.entries.find((e) => e.name === "哥布林").id;
  check("戰鬥開始自動快照", dr.data.room.snapshots.some((x) => x.auto && x.label.includes("戰鬥開始前")));
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "weapon", characterId: dChar, targetEntryId: gobId, weaponName: "長劍", attackBonus: 20, damageDice: "1d8+3" });
  check("武器卡消耗 action", dr.status === 200 && !!dr.data.room.actionEconomy[dfId]?.action, JSON.stringify(dr.data).slice(0, 200));
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "weapon", characterId: dChar, targetEntryId: gobId, attackBonus: 20, damageDice: "1d8+3" });
  check("action 已用再攻擊 400", dr.status === 400);
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "potion", characterId: dChar });
  const healedChar = dr.data.room.characters.find((c) => c.id === dChar);
  check("藥水卡用 bonus 並回血同步", dr.status === 200 && !!dr.data.room.actionEconomy[dfId]?.bonus && healedChar.hp > 5
    && dr.data.room.combat.entries.find((e) => e.name === "劍客").hp === healedChar.hp
    && !healedChar.equipmentItems.some((i) => i.name.includes("藥水")), JSON.stringify(healedChar));
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "potion", characterId: dChar });
  check("無藥水/經濟用完 400", dr.status === 400);
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "dodge", characterId: dChar });
  check("action 已用閃避 400", dr.status === 400);
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "end-turn", characterId: dChar });
  check("end-turn 推進並重置經濟", dr.status === 200 && dr.data.actionCard.advanced === true && dr.data.room.combat.round === 2
    && !dr.data.room.actionEconomy[dfId]?.action, JSON.stringify(dr.data.room.combat));
  dr = await call(env, "POST", `/api/rooms/${dc2}/action-cards`, { token: df, card: "cantrip", characterId: dChar, targetEntryId: gobId, spellName: "火焰箭", attackBonus: 20, damageDice: "1d10" });
  check("戲法卡新回合可用", dr.status === 200 && !!dr.data.room.actionEconomy[dfId]?.action);

  // 劇本切換 reseed beats/quests（保留手動任務）
  dr = await call(env, "POST", `/api/rooms/${dc2}/settings`, { token: dh, scenarioId: "skywhale-heist" });
  check("切換劇本 reseed beats/quests", dr.status === 200 && dr.data.room.beats[0].status === "current"
    && dr.data.room.quests.find((q) => q.source === "beat:0").title === dr.data.room.beats[0].name
    && dr.data.room.quests.some((q) => q.title === "新任務"), JSON.stringify(dr.data.room.beats));
}


// ---- Server 擁有數字 A-D：attack 結算 / rejected 回饋 / 庫內鎖值 / loot·xp 上限 ----
{
  const { parseAiActions, applyAiActions, parseMonsterAttacks, crToXp, lootGpCapForCr, aiXpCap, narrationContradiction, MONSTERS, validUnitNames } = await import("../src/worker.js");
  // flaky 修復回歸：結算與上一則 AI 敘事同毫秒，守衛仍須觸發（序號判斷，不靠時間戳）
  const sameMs = "2026-12-28T02:00:00.000Z";
  const guardRoom = { messages: [{ kind: "ai", at: sameMs, text: "先擲攀爬。" }, { kind: "roll", at: sameMs, text: "攀爬失敗" }],
    pendingRolls: [{ status: "done", success: false, resolvedAt: sameMs, resolvedAfterMsg: 2, characterName: "阿嵐", label: "攀爬", dc: 30, result: 5 }] };
  check("敘事守衛同毫秒仍觸發（序號判斷）", !!narrationContradiction(guardRoom, "你成功命中落腳點！"));
  guardRoom.messages.push({ kind: "ai", at: sameMs, text: "攀爬失敗，你滑了下來。" });
  check("敘事守衛已被後續敘事消化則不觸發", narrationContradiction(guardRoom, "你成功命中落腳點！") === null);
  const realRandom = Math.random;
  const mkRoom = () => ({
    players: [{ id: "p1", displayName: "玩家一", isHost: true }],
    characters: [{ id: "c1", ownerId: "p1", name: "坦克", ancestry: "人類", className: "戰士", level: 1, abilities: { str: 16, dex: 10, con: 14, int: 10, wis: 10, cha: 10 }, hp: 30, maxHp: 30, ac: 10, xp: 0, conditions: "", equipmentItems: [], currency: { gp: 0 } }],
    messages: [], rolls: [], combat: { active: false, round: 0, turnIndex: 0, entries: [] },
    customMonsters: [], lootPool: [], quests: [], beats: [], pendingRolls: [], actionAudit: [],
    pinnedMemory: [], snapshots: [], director: { text: "", pending: false }, storyMemory: {},
    handouts: [], recaps: [], encounters: [], tokens: [], map: null, lastEncounterMaxCr: 0,
  });
  try {
    Math.random = () => 0.5; // d20=11，傷害骰取中間值，結果可預測
    check("parseMonsterAttacks 解析撕咬", parseMonsterAttacks("撕咬 +7，1d6+4；爪擊 +7，2d6+4")[0].bonus === 7
      && parseMonsterAttacks("撕咬 +7，1d6+4")[0].damage === "1d6+4");
    check("CR->XP SRD 表", crToXp(0.25) === 50 && crToXp(1) === 200 && crToXp(5) === 1800 && crToXp(0.125) === 25);
    check("loot gp 上限依 CR", lootGpCapForCr(0) === 100 && lootGpCapForCr(5) === 1500 && lootGpCapForCr(20) === 25000);
    check("parseAiActions 無效 JSON 進 rejected", parseAiActions("文\n```actions\n{bad\n```").rejected.length === 1
      && parseAiActions("文\n```actions\n{bad\n```").rejected[0].reason.includes("JSON"));

    // C：庫內怪物鎖值 + 自訂怪物照常（clamp）
    let room = mkRoom();
    let res = applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "哥布林", count: 1, hp: 999, ac: 30, cr: 20, attacks: "核彈 +99，9d20" }] }]);
    const gob = room.combat.entries.find((e) => e.isNpc);
    check("C 庫內怪物 hp/ac/cr/attacks 不被覆寫", gob.hp === 7 && gob.ac === 15 && gob.cr === 0.25 && gob.attacks.includes("彎刀"), JSON.stringify(gob));
    check("C 模型給的庫內數字記進 rejected+audit", res.rejected.length >= 4 && room.actionAudit.at(-1).rejected.length >= 4
      && res.rejected.every((r) => r.partial));
    room = mkRoom();
    res = applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "霧鰻王", count: 1, hp: 9999, ac: 14, cr: 2, attacks: "咬擊 +5，1d8+3" }] }]);
    const custom = room.combat.entries.find((e) => e.isNpc);
    check("C 庫外自訂怪物吃模型數字並 clamp", custom.hp === 999 && custom.ac === 14 && custom.cr === 2 && custom.attacks.includes("咬擊"));

    // A：怪物 attack server 結算（巨魔撕咬 +7，1d6+4；nat11 命中 AC10，傷害 4+4=8）
    room = mkRoom();
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "巨魔", count: 1 }] }]);
    const hpBefore = room.characters[0].hp;
    res = applyAiActions(room, [{ type: "attack", attacker: "巨魔", target: "坦克", attackName: "撕咬" }]);
    check("A 怪物攻擊命中扣血", room.characters[0].hp === hpBefore - 8, `hp=${room.characters[0].hp}`);
    check("A rolls 留下 d20 與傷害骰", room.rolls.some((r) => r.sides === 20 && r.dice[0] === 11)
      && room.rolls.some((r) => r.sides === 6 && r.label.includes("傷害")));
    check("A actionAudit summary 含攻擊結算", room.actionAudit.at(-1).summary.includes("撕咬") && res.applied.length === 1);
    // A：沒命中不扣血（AC30）
    room.characters[0].ac = 30;
    room.combat.entries.find((e) => !e.isNpc).ac = 30;
    const hp2 = room.characters[0].hp;
    applyAiActions(room, [{ type: "attack", attacker: "巨魔", target: "坦克", attackName: "爪擊" }]);
    check("A 未命中不扣血", room.characters[0].hp === hp2 && room.messages.some((m) => m.text.includes("未命中")));
    // A：角色 attack 用行動卡加值（2+str3=+5，nat11=16 vs 巨魔 AC15 命中，1d8+3=5+3=8）
    const trollHp = room.combat.entries.find((e) => e.isNpc).hp;
    applyAiActions(room, [{ type: "attack", attacker: "坦克", target: "巨魔", attackName: "長劍" }]);
    check("A 角色攻擊 server 結算", room.combat.entries.find((e) => e.isNpc).hp === trollHp - 8);
    // A：damage dice server 擲 + 舊 amount 相容
    const hp3 = room.characters[0].hp;
    applyAiActions(room, [{ type: "damage", target: "坦克", dice: "2d6" }]);
    check("A damage dice 由 server 擲", room.characters[0].hp === hp3 - 8);
    applyAiActions(room, [{ type: "heal", target: "坦克", amount: 3 }]);
    check("A 舊 amount 格式還能用", room.characters[0].hp === hp3 - 5);
    // B：未知 type / 找不到目標進 rejected（不靜默丟掉）
    res = applyAiActions(room, [{ type: "fireball", target: "坦克" }, { type: "damage", target: "不存在的人", amount: 5 }]);
    check("B 未知 type 與找不到目標進 rejected", res.rejected.length === 2
      && res.rejected[0].reason.includes("未知") && res.rejected[1].reason.includes("找不到目標")
      && room.actionAudit.at(-1).rejected.length === 2);

    // D：xp 非戰鬥上限（Lv1 上限 75）+ 戰鬥中拒絕；loot gp 上限 clamp 並記錄
    room = mkRoom();
    check("D aiXpCap Lv1 = 75", aiXpCap(room) === 75);
    res = applyAiActions(room, [{ type: "xp", target: "坦克", amount: 5000 }]);
    check("D 過量 xp 被 clamp 並記錄", room.characters[0].xp === 75 && res.rejected.some((r) => r.reason.includes("上限")));
    res = applyAiActions(room, [{ type: "loot", items: [{ gp: 999999 }] }]);
    check("D 過量 loot gp 被擋下並記錄", room.lootPool.some((x) => x.name === "金幣" && x.qty === 100)
      && res.rejected.some((r) => r.reason.includes("loot gp")));
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "哥布林", count: 1 }] }]);
    res = applyAiActions(room, [{ type: "xp", target: "all", amount: 10 }]);
    check("D 戰鬥中 xp action 被拒絕", res.rejected.some((r) => r.reason.includes("戰鬥 XP")));
    // PR1 review：庫內怪物攻擊全有傷害骰；沒寫骰的自訂攻擊依武器推定，不退回裸 1d6
    check("PR1 庫內怪物攻擊全有傷害骰", MONSTERS.every((m) => parseMonsterAttacks(m.attacks).every((x) => x.damage && x.damage !== "1d6")),
      JSON.stringify(MONSTERS.flatMap((m) => parseMonsterAttacks(m.attacks).filter((x) => !x.damage || x.damage === "1d6").map((x) => m.name + x.name))));
    check("PR1 骷髏短弓傷害骰 1d6+2", parseMonsterAttacks(MONSTERS.find((m) => m.id === "skeleton").attacks).find((x) => x.name === "短弓").damage === "1d6+2");
    check("PR1 自訂短弓推定 1d6+2、輕弩 1d8+1、棍棒 1d4",
      parseMonsterAttacks("短弓 +4")[0].damage === "1d6+2"
      && parseMonsterAttacks("輕弩 +3")[0].damage === "1d8+1"
      && parseMonsterAttacks("棍棒 +2")[0].damage === "1d4");
    // PR2 review：rejected 帶正確單位名稱；attack 守衛抓未命中卻寫砍中
    room = mkRoom();
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "哥布林", count: 1 }] }]);
    res = applyAiActions(room, [{ type: "damage", target: "不存在的人", amount: 1 }]);
    check("PR2 rejected 附正確單位名稱", res.rejected[0].reason.includes("正確單位名稱") && res.rejected[0].reason.includes("坦克") && res.rejected[0].reason.includes("哥布林"));
    check("PR2 validUnitNames", validUnitNames(room).includes("坦克") && validUnitNames(room).includes("哥布林"));
    room.characters[0].ac = 30; room.combat.entries.find((e) => !e.isNpc).ac = 30;
    applyAiActions(room, [{ type: "attack", attacker: "哥布林", target: "坦克", attackName: "彎刀" }]);
    check("PR2 attack 守衛抓未命中寫砍中", narrationContradiction(room, "哥布林一刀砍中坦克，鮮血直流！")?.kind === "attack");
    check("PR2 attack 守衛不誤殺未命中敘事", narrationContradiction(room, "哥布林的彎刀擦過坦克，沒有命中。") === null);
    check("PR2 attack 守衛不提單位不觸發", narrationContradiction(room, "遠處有人砍中了什麼東西。") === null);
    // PR4 review：非金幣物品共用預算（CR0 上限 100：寶石 80x2 只給 1 件，再加金幣 50 只剩 20）
    room = mkRoom();
    res = applyAiActions(room, [{ type: "loot", items: [{ name: "寶石", qty: 2, value: 80 }, { gp: 50 }] }]);
    const gem = room.lootPool.find((x) => x.name === "寶石");
    const coin = room.lootPool.find((x) => x.name === "金幣");
    check("PR4 loot 共用預算 clamp 數量與金幣", gem.qty === 1 && coin.qty === 20
      && res.rejected.some((r) => r.reason.includes("共用預算") || r.reason.includes("剩餘預算")), JSON.stringify(room.lootPool));
    // PR4 review：怪物全滅自動結算 XP，不等正式 end；end 不重複發
    room = mkRoom();
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "哥布林", count: 1 }] }]);
    applyAiActions(room, [{ type: "damage", target: "哥布林", dice: "2d6" }]); // 8 傷害 > 7 HP
    check("PR4 全滅自動結算 XP", room.characters[0].xp === 50 && room.combat.active
      && room.messages.some((m) => m.text.includes("自動結算")), `xp=${room.characters[0].xp}`);
    // 增援 XP：第一波結算後加入增援，xpAwarded 重置；增援被擊敗再得 XP 且不重複第一波
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "骷髏", count: 1 }] }]);
    check("增援加入重置 xpAwarded", room.combat.xpAwarded === false && room.combat.xpAwardedIds.length === 1);
    applyAiActions(room, [{ type: "damage", target: "骷髏", amount: 99 }]);
    check("增援被擊敗得 XP 且不重複", room.characters[0].xp === 100 && room.combat.xpAwardedIds.length === 2
      && new Set(room.combat.xpAwardedIds).size === 2, `xp=${room.characters[0].xp} ids=${JSON.stringify(room.combat.xpAwardedIds)}`);
    // 友善 NPC 存活不擋自動結算；友善被打倒不給 XP
    room = mkRoom();
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "哥布林", count: 1 }, { name: "NPC・旅店老闆", count: 1 }] }]);
    applyAiActions(room, [{ type: "damage", target: "哥布林", dice: "2d6" }]);
    const innkeeper = room.combat.entries.find((e) => e.name.includes("旅店老闆"));
    check("友善 NPC 存活仍自動結算", room.characters[0].xp === 50 && innkeeper.hp > 0, `xp=${room.characters[0].xp}`);
    room = mkRoom();
    applyAiActions(room, [{ type: "start_encounter", monsters: [{ name: "NPC・旅店老闆", count: 1 }] }]);
    applyAiActions(room, [{ type: "damage", target: "NPC・旅店老闆", amount: 99 }]);
    check("友善 NPC 被打倒不給 XP", room.characters[0].xp === 0, `xp=${room.characters[0].xp}`);
    // loot value=0 以 1gp 計入預算（CR0 上限 100：99 件石頭 + 金幣 50 只剩 1）
    room = mkRoom();
    res = applyAiActions(room, [{ type: "loot", items: [{ name: "石頭", qty: 99, value: 0 }, { gp: 50 }] }]);
    check("loot value=0 計 1gp 受預算限制", room.lootPool.find((x) => x.name === "石頭").qty === 99
      && room.lootPool.find((x) => x.name === "金幣").qty === 1, JSON.stringify(room.lootPool));
    room = mkRoom();
    res = applyAiActions(room, [{ type: "loot", items: [{ name: "石頭", qty: 99, value: 0 }, { name: "木棍", qty: 99, value: 0 }] }]);
    check("loot value=0 總量不超過預算", room.lootPool.find((x) => x.name === "木棍").qty === 1
      && res.rejected.some((r) => r.reason.includes("clamp")), JSON.stringify(room.lootPool));
  } finally {
    Math.random = realRandom;
  }

  // A：resolveNpcChain 怪物回合自動攻擊隨機存活玩家
  let ar = await call(env, "POST", "/api/rooms", { name: "NPC攻擊房", hostName: "DM3", aiDm: true });
  const acode = ar.data.code, ahost = ar.data.token;
  ar = await call(env, "POST", `/api/rooms/${acode}/join`, { displayName: "阿友" });
  const afriend = ar.data.token;
  ar = await call(env, "POST", `/api/rooms/${acode}/characters`, { token: afriend, character: { name: "阿嵐", ancestry: "人類", className: "戰士", level: 1, abilities: { str: 16, dex: 14, con: 12, int: 10, wis: 10, cha: 10 }, hp: 20, maxHp: 20, ac: 10 } });
  Math.random = () => 0.5;
  try {
    ar = await call(env, "POST", `/api/rooms/${acode}/combat`, { token: ahost, action: "start", entries: [{ name: "哥布林", initiative: 20, hp: 7, maxHp: 7, ac: 15, isNpc: true, cr: 0.25, monsterId: "goblin" }, { name: "阿嵐", initiative: 10, hp: 20, maxHp: 20, ac: 10 }] });
  } finally { Math.random = realRandom; }
  check("A 怪物回合自動攻擊玩家", ar.data.room.messages.some((m) => m.text.includes("哥布林") && m.text.includes("攻擊 阿嵐"))
    && ar.data.room.rolls.some((r) => r.sides === 20) && ar.data.room.characters[0].hp === 14, JSON.stringify(ar.data.room.messages.slice(-4)));

  // D：戰後 XP 等於 CR 對應值總和（哥布林 CR0.25=50，單人全拿）
  const xpBefore = ar.data.room.characters[0].xp || 0;
  ar = await call(env, "POST", `/api/rooms/${acode}/combat`, { token: ahost, action: "update", entryId: ar.data.room.combat.entries.find((e) => e.isNpc).id, hp: 0 });
  check("PR4 怪物全滅未 end 就自動結算 XP", ar.data.room.characters[0].xp === xpBefore + 50 && ar.data.room.combat.active);
  ar = await call(env, "POST", `/api/rooms/${acode}/combat`, { token: ahost, action: "end" });
  check("D 戰後 XP = CR 表總和且 end 不重複發", ar.data.room.characters[0].xp === xpBefore + 50
    && ar.data.room.messages.some((m) => m.text.includes("遭遇戰 XP 結算") && m.text.includes("50 XP")), JSON.stringify(ar.data.room.characters[0].xp));

  // B：rejected 回饋模型重試一次 + 敘事延後（紀錄不出現錯誤敘事）
  const captured2 = [];
  const queue2 = [];
  globalThis.fetch = async (url, opts) => {
    captured2.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ text: queue2.shift() || "敘事推進。" }), { headers: { "content-type": "application/json" } });
  };
  const envMock2 = { ...env, AI_PROVIDER: "n8n-webhook", N8N_AI_WEBHOOK_URL: "https://example.invalid/webhook" };
  queue2.push("落石砸中不存在的人！\n```actions\n" + JSON.stringify([{ type: "damage", target: "不存在的人", amount: 3 }]) + "\n```",
    "落石擦過阿嵐肩膀。\n```actions\n" + JSON.stringify([{ type: "damage", target: "阿嵐", dice: "1d4" }]) + "\n```");
  const hpB = ar.data.room.characters[0].hp;
  ar = await call(envMock2, "POST", `/api/rooms/${acode}/ai`, { token: ahost, mode: "dm", prompt: "落石陷阱" });
  check("B 模型收到 rejected 原因並重試", captured2.length === 2 && captured2[1].context.includes("找不到目標")
    && captured2[1].context.includes("正確單位名稱") && captured2[1].context.includes("阿嵐")
    && captured2[1].context.includes("系統驗證失敗"), JSON.stringify(captured2[1]?.context).slice(0, 200));
  check("B 重試修正後結算且紀錄無錯誤敘事", ar.data.room.characters[0].hp < hpB
    && !JSON.stringify(ar.data.room.messages).includes("砸中不存在的人")
    && ar.data.room.messages.some((m) => m.kind === "ai" && m.text.includes("擦過阿嵐")));
  // B：重試仍失敗 -> narrationContradiction 改寫，紀錄不出現矛盾敘事
  queue2.push("石階濕滑，先擲攀爬。\n```actions\n" + JSON.stringify([{ type: "request_roll", characterName: "阿嵐", label: "攀爬", ability: "str", dc: 30, modifier: -10 }]) + "\n```");
  ar = await call(envMock2, "POST", `/api/rooms/${acode}/ai`, { token: ahost, mode: "dm", prompt: "攀爬" });
  const climb2 = ar.data.room.pendingRolls.at(-1).id;
  ar = await call(env, "POST", `/api/rooms/${acode}/roll`, { token: afriend, pendingRollId: climb2 });
  check("B 攀爬必失敗（前置）", ar.data.pendingRoll.success === false);
  const callsB = captured2.length;
  queue2.push("你成功命中落腳點，爬上去了！\n```actions\n" + JSON.stringify([{ type: "damage", target: "不存在的人", amount: 1 }]) + "\n```",
    "你成功命中落腳點，爬上去了！\n```actions\n" + JSON.stringify([{ type: "damage", target: "還是不存在", amount: 1 }]) + "\n```",
    "攀爬失敗，你滑了下來。");
  ar = await call(envMock2, "POST", `/api/rooms/${acode}/ai`, { token: ahost, mode: "dm", prompt: "結算攀爬" });
  check("B 重試仍失敗走敘事守衛改寫", captured2.length === callsB + 3 && ar.data.text.includes("滑了下來")
    && !ar.data.room.messages.some((m) => m.kind === "ai" && m.text.includes("成功命中落腳點")), JSON.stringify(ar.data.text));
  // PR2 review：partial-only 修正不重試（只呼叫一次）；attack 未命中敘事寫砍中走守衛改寫
  const callsP = captured2.length;
  queue2.push("哥布林現身！\n```actions\n" + JSON.stringify([{ type: "start_encounter", monsters: [{ name: "哥布林", count: 1, hp: 999 }] }]) + "\n```");
  ar = await call(envMock2, "POST", `/api/rooms/${acode}/ai`, { token: ahost, mode: "dm", prompt: "哥布林" });
  check("PR2 partial-only 不重試", captured2.length === callsP + 1, `calls=${captured2.length - callsP}`);
  const callsA = captured2.length;
  Math.random = () => 0; // d20=1 必未命中
  queue2.push("哥布林一刀砍中阿嵐，鮮血直流！\n```actions\n" + JSON.stringify([{ type: "attack", attacker: "哥布林", target: "阿嵐", attackName: "彎刀" }]) + "\n```",
    "哥布林的彎刀落空，擦過阿嵐的衣角。");
  try {
    ar = await call(envMock2, "POST", `/api/rooms/${acode}/ai`, { token: ahost, mode: "dm", prompt: "哥布林攻擊" });
  } finally { Math.random = realRandom; }
  check("PR2 attack 未命中敘事守衛改寫", captured2.length === callsA + 2 && ar.data.text.includes("落空")
    && !ar.data.room.messages.some((m) => m.kind === "ai" && m.text.includes("砍中阿嵐")), JSON.stringify(ar.data.text));
  globalThis.fetch = realFetch;
}


  // ---- 自動 recap / 累積合併 / 結構化 JSON / 友善 NPC 勝利判定 ----
  {
    const recapQueue = [];
    const recapCaptured = [];
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      recapCaptured.push(body);
      return new Response(JSON.stringify({ text: recapQueue.shift() || "{}" }), { headers: { "content-type": "application/json" } });
    };
    const envRecap = { ...env, AI_PROVIDER: "n8n-webhook", N8N_AI_WEBHOOK_URL: "https://example.invalid/webhook" };
    let rr = await call(env, "POST", "/api/rooms", { name: "Recap房", hostName: "DMR", aiDm: false });
    const rcode = rr.data.code, rhost = rr.data.token;
    rr = await call(env, "POST", `/api/rooms/${rcode}/recap`, { token: rhost, action: "save", title: "前情", text: "前情提要。", summary: "舊劇情：沉鐘鑰匙在老陶手上。", threads: "三份晚餐給誰？", npcNotes: "阿葵：忘記亡夫的臉" });
    await call(env, "POST", `/api/rooms/${rcode}/messages`, { token: rhost, kind: "chat", text: "新段一：隊伍抵達燈塔頂層。" });
    recapQueue.push(JSON.stringify({ recap: "隊伍抵達燈塔頂層。", summary: "舊劇情：沉鐘鑰匙在老陶手上；隊伍抵達燈塔頂層。", threads: ["沉鐘何時響？"], npcNotes: [{ name: "老陶", note: "躲在燈塔頂層" }] }));
    rr = await call(envRecap, "POST", `/api/rooms/${rcode}/recap`, { token: rhost, action: "generate" });
    check("recap 累積合併保留舊劇情", rr.status === 200 && rr.data.room.storyMemory.summary.includes("沉鐘鑰匙") && rr.data.room.storyMemory.summary.includes("燈塔頂層")
      && recapCaptured.at(-1).context.includes("沉鐘鑰匙"), JSON.stringify(rr.data).slice(0, 200));
    check("recap threads 以新清單為準、npcNotes 依名稱合併", rr.data.room.storyMemory.threads.includes("沉鐘何時響") && !rr.data.room.storyMemory.threads.includes("晚餐")
      && rr.data.room.storyMemory.npcNotes.includes("阿葵") && rr.data.room.storyMemory.npcNotes.includes("老陶：躲在燈塔頂層"));
    // 不重複摘要：沒有新訊息再 generate 被拒，且不呼叫模型
    const callsBeforeDup = recapCaptured.length;
    rr = await call(envRecap, "POST", `/api/rooms/${rcode}/recap`, { token: rhost, action: "generate" });
    check("recap 不重複摘要（無新訊息不呼叫模型）", rr.status === 400 && recapCaptured.length === callsBeforeDup);
    // 第二段：prompt 只含新訊息，context 含累積 summary，舊劇情仍保留
    await call(env, "POST", `/api/rooms/${rcode}/messages`, { token: rhost, kind: "chat", text: "新段二：沉鐘自己響了一聲。" });
    recapQueue.push(JSON.stringify({ recap: "沉鐘自鳴。", summary: "舊劇情：沉鐘鑰匙在老陶手上；隊伍抵達燈塔頂層；沉鐘自鳴。", threads: ["誰敲了沉鐘？"], npcNotes: [] }));
    rr = await call(envRecap, "POST", `/api/rooms/${rcode}/recap`, { token: rhost, action: "generate" });
    check("recap 只摘要 lastRecapMsgSeq 後訊息且舊劇情保留", rr.status === 200
      && recapCaptured.at(-1).prompt.includes("新段二") && !recapCaptured.at(-1).prompt.includes("新段一")
      && rr.data.room.storyMemory.summary.includes("沉鐘鑰匙") && rr.data.room.storyMemory.summary.includes("沉鐘自鳴"));
    // JSON 壞掉：保留舊記憶、記 audit、seq 不推進（修好後可重試同一段）
    const summaryBeforeBad = rr.data.room.storyMemory.summary;
    await call(env, "POST", `/api/rooms/${rcode}/messages`, { token: rhost, kind: "chat", text: "新段三：霧裡有人喊名字。" });
    recapQueue.push("這不是 JSON，只是一段提要。");
    rr = await call(envRecap, "POST", `/api/rooms/${rcode}/recap`, { token: rhost, action: "generate" });
    check("recap JSON 壞掉不洗掉舊記憶並記 audit", rr.status === 502 && rr.data.room === undefined
      && (await call(env, "GET", `/api/rooms/${rcode}`, null, { "x-player-token": rhost })).data.room.storyMemory.summary === summaryBeforeBad);
    const auditView = (await call(env, "GET", `/api/rooms/${rcode}`, null, { "x-player-token": rhost })).data.room;
    check("recap 解析失敗寫入 actionAudit", auditView.actionAudit.some((a) => a.summary.includes("recap") && a.summary.includes("解析失敗")));
    recapQueue.push(JSON.stringify({ recap: "霧裡有人喊名字。", summary: summaryBeforeBad + "霧裡有人喊名字。", threads: ["誰在霧裡喊名字？"], npcNotes: [] }));
    rr = await call(envRecap, "POST", `/api/rooms/${rcode}/recap`, { token: rhost, action: "generate" });
    check("recap 解析失敗後同一段可重試", rr.status === 200 && recapCaptured.at(-1).prompt.includes("新段三")
      && rr.data.room.storyMemory.summary.includes("沉鐘鑰匙"));
    check("recaps 只保留最近 5 則", rr.data.room.recaps.length <= 5);

    // 累積 40 則自動 recap（開房系統訊息算第 1 則）
    rr = await call(env, "POST", "/api/rooms", { name: "自動Recap房", hostName: "DMA", aiDm: false });
    const acode2 = rr.data.code, ahost2 = rr.data.token;
    recapQueue.push(JSON.stringify({ recap: "四十則自動提要。", summary: "自動提要 summary。", threads: [], npcNotes: [] }));
    const callsBefore40 = recapCaptured.length;
    for (let i = 1; i <= 38; i++) rr = await call(envRecap, "POST", `/api/rooms/${acode2}/messages`, { token: ahost2, kind: "chat", text: `累積訊息 ${i}` });
    check("未滿 40 則不自動 recap", recapCaptured.length === callsBefore40 && rr.data.room.recaps.length === 0);
    rr = await call(envRecap, "POST", `/api/rooms/${acode2}/messages`, { token: ahost2, kind: "chat", text: "累積訊息 39" });
    check("累積 40 則自動產生 recap", recapCaptured.length === callsBefore40 + 1
      && rr.data.room.recaps.at(-1)?.source === "auto" && rr.data.room.recaps.at(-1)?.trigger === "messages", JSON.stringify(rr.data.room.recaps));
    rr = await call(envRecap, "POST", `/api/rooms/${acode2}/messages`, { token: ahost2, kind: "chat", text: "提要後第一則" });
    check("自動 recap 後不重複觸發", recapCaptured.length === callsBefore40 + 1);

    // 友善 NPC 存活：手動 end 仍判定勝利 + 戰利品；戰鬥結束自動 recap；關房 session 結束自動 recap
    rr = await call(env, "POST", `/api/rooms/${acode2}/join`, { displayName: "阿友2" });
    const afriend2 = rr.data.token;
    await call(env, "POST", `/api/rooms/${acode2}/characters`, { token: afriend2, character: { name: "阿嵐2", ancestry: "人類", className: "戰士", level: 1, abilities: { str: 16, dex: 14, con: 12, int: 10, wis: 10, cha: 10 }, hp: 20, maxHp: 20, ac: 12 } });
    rr = await call(env, "POST", `/api/rooms/${acode2}/combat`, { token: ahost2, action: "start", entries: [
      { name: "阿嵐2", initiative: 18, hp: 20, maxHp: 20, ac: 12 },
      { name: "哥布林", initiative: 12, hp: 0, maxHp: 7, ac: 15, isNpc: true, cr: 0.25, monsterId: "goblin" },
      { name: "NPC・衛兵隊長", initiative: 10, hp: 52, maxHp: 52, ac: 18, isNpc: true, cr: 3, monsterId: "npc-captain" },
    ] });
    recapQueue.push(JSON.stringify({ recap: "戰鬥結束提要。", summary: "自動提要 summary；哥布林被擊敗，衛兵隊長在旁。", threads: [], npcNotes: [{ name: "衛兵隊長", note: "目擊戰鬥" }] }));
    rr = await call(envRecap, "POST", `/api/rooms/${acode2}/combat`, { token: ahost2, action: "end" });
    check("友善 NPC 存活手動 end 仍判定勝利", rr.data.room.messages.some((m) => m.text.includes("戰鬥結束，隊伍獲勝"))
      && rr.data.room.lootPool.length > 0, JSON.stringify(rr.data.room.messages.slice(-4)));
    check("戰鬥結束自動 recap", rr.data.room.recaps.at(-1)?.trigger === "combat-end" && rr.data.room.recaps.at(-1)?.source === "auto");
    recapQueue.push(JSON.stringify({ recap: "結團提要。", summary: "自動提要 summary；哥布林被擊敗；冒險封存。", threads: [], npcNotes: [] }));
    rr = await call(envRecap, "POST", `/api/rooms/${acode2}/lifecycle`, { token: ahost2, action: "close" });
    check("session 結束自動 recap", rr.data.room.recaps.at(-1)?.trigger === "session-end");
    globalThis.fetch = realFetch;
  }

  // ---- Recap 並發 / 退避 / quota 保留 / 分段 / 截斷 / 背景執行 ----
  {
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const envBg = { ...env, AI_PROVIDER: "n8n-webhook", N8N_AI_WEBHOOK_URL: "https://example.invalid/webhook" };
    const recapJson = (summary, extra = {}) => JSON.stringify({ recap: "本段提要。", summary, threads: [], npcNotes: [], ...extra });
    const jsonRes = (text) => new Response(JSON.stringify({ text }), { headers: { "content-type": "application/json" } });
    let handlers = [];
    const bgCaptured = [];
    const bgOpts = [];
    globalThis.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      bgCaptured.push(body);
      bgOpts.push(opts);
      const h = handlers.shift();
      if (h) return h(body);
      return jsonRes(recapJson("預設 summary。"));
    };
    // 模擬 DO storage：persist/load 都 clone，background 收集後手動 flush（落盤後才執行）
    function storageStore(initial) {
      let stored = clone(initial);
      const bg = [];
      return {
        hooks: {
          persist: async (r) => { stored = clone(r); },
          load: async () => clone(stored),
          background: (t) => bg.push(t),
        },
        get: () => stored,
        set: (v) => { stored = clone(v); },
        bg,
        startBg: () => Promise.all(bg.splice(0).map((t) => t())),
        flush: async () => { for (const t of bg.splice(0)) await t(); },
      };
    }
    async function runOp(store, op, body, e = envBg) {
      const result = await handleRoomOp(clone(store.get()), op, body, e, store.hooks);
      if (result.room && !result.noPersist) store.set(result.room); // 模擬 DO 最終 put
      return result;
    }
    async function makeStore(name, aiDm = false) {
      const created = await handleRoomOp(null, "create", { name, hostName: "DM", aiDm }, env);
      return { store: storageStore(created.room), token: created.data.token };
    }
    const seedMessages = (store, n, textFn = (i) => `種子訊息 ${i}`) => {
      const room = clone(store.get());
      for (let i = 0; i < n; i++) room.messages.push({ id: `seed-${room.messages.length}-${i}`, at: new Date().toISOString(), author: "DM", kind: "chat", text: textFn(i) });
      store.set(room);
    };

    // 1) 背景自動 recap 不擋玩家回應 + 期間插入的訊息/擲骰不遺失（reload-merge）
    {
      const { store, token } = await makeStore("並發Recap房");
      seedMessages(store, 38); // 開房 1 + 38 = 39，再一則觸發 40
      let resolveAi;
      handlers = [() => new Promise((res) => { resolveAi = () => res(jsonRes(recapJson("並發 summary。", { npcNotes: [{ name: "新NPC", note: "登場" }] }))); })];
      const callsBefore = bgCaptured.length;
      const res = await runOp(store, "message", { token, kind: "chat", text: "觸發自動提要" });
      check("自動 recap 背景執行不擋訊息回應", res.status === 200 && res.data.room.recaps.length === 0 && store.bg.length === 1);
      check("背景 recap 已 claim 落盤", store.get()._recapInFlight === true && !!store.get()._recapClaimId);
      const bgPromise = store.startBg(); // 模擬 DO 落盤後 state.waitUntil 立即啟動
      for (let i = 0; i < 50 && !resolveAi; i++) await new Promise((r) => setImmediate(r));
      // AI 回來前並發插入訊息與擲骰（另一 op 已落盤）
      const concurrent = clone(store.get());
      concurrent.messages.push({ id: "conc-msg", at: new Date().toISOString(), author: "阿友", kind: "chat", text: "並發訊息不可遺失" });
      concurrent.rolls.push({ id: "conc-roll", at: new Date().toISOString(), author: "阿友", label: "並發檢定", sides: 20, dice: [17], kept: [17], total: 17 });
      concurrent.messages.push({ id: "conc-roll-msg", at: new Date().toISOString(), author: "阿友", kind: "roll", text: "✦ 並發檢定：d20 擲出 [17] = 17" });
      store.set(concurrent);
      resolveAi();
      await bgPromise;
      const after = store.get();
      check("recap 期間並發訊息/擲骰不遺失", after.messages.some((m) => m.text.includes("並發訊息不可遺失"))
        && after.rolls.some((x) => x.id === "conc-roll") && after.messages.some((m) => m.id === "conc-roll-msg"));
      check("背景 recap 合併進最新房間", after.recaps.length === 1 && after.recaps[0].trigger === "messages"
        && after.storyMemory.summary.includes("並發 summary") && after._recapInFlight === false
        && bgCaptured.length === callsBefore + 1);
      check("並發訊息不被序號跳過", after.lastRecapMsgSeq === 40 && after.messages.length === 43, `seq=${after.lastRecapMsgSeq} len=${after.messages.length}`);
    }

    // 2) aiTurn 並發：AI 期間插入的訊息/擲骰不遺失，actions 套在最新狀態
    {
      const { store, token } = await makeStore("並發AiTurn房", true);
      handlers = [() => {
        const concurrent = clone(store.get());
        concurrent.messages.push({ id: "ai-conc-msg", at: new Date().toISOString(), author: "阿友", kind: "chat", text: "AI 期間的並發訊息" });
        concurrent.rolls.push({ id: "ai-conc-roll", at: new Date().toISOString(), author: "阿友", label: "並發擲骰", sides: 20, dice: [3], kept: [3], total: 3 });
        store.set(concurrent);
        return jsonRes("霧裡傳來鐘聲。\n```actions\n" + JSON.stringify([{ type: "quest", title: "並發任務", detail: "查鐘聲", status: "active" }]) + "\n```");
      }];
      const res = await runOp(store, "ai", { token, mode: "dm", prompt: "推進劇情" });
      const after = store.get();
      check("aiTurn 期間並發訊息/擲骰不遺失", res.status === 200
        && after.messages.some((m) => m.text.includes("AI 期間的並發訊息"))
        && after.rolls.some((x) => x.id === "ai-conc-roll"));
      check("aiTurn 產出合併進最新房間", after.messages.some((m) => m.kind === "ai" && m.text.includes("鐘聲"))
        && after.quests.some((q) => q.title === "並發任務") && after.aiCalls.length === 1);
    }

    // 3) 失敗退避：callAI 例外算失敗，之後不每則訊息重試；手動不受退避影響
    {
      const { store, token } = await makeStore("退避房");
      seedMessages(store, 38);
      handlers = [() => { throw new Error("AI 掛了"); }];
      await runOp(store, "message", { token, kind: "chat", text: "觸發失敗 recap" });
      await store.flush();
      let after = store.get();
      check("recap 失敗記錄退避狀態", after.recaps.length === 0 && after.recapFailures === 1
        && !!after.lastRecapAttemptAt && !!after.lastRecapFailureAt && after._recapInFlight === false);
      const callsAfterFail = bgCaptured.length;
      await runOp(store, "message", { token, kind: "chat", text: "失敗後下一則" });
      await store.flush();
      check("失敗後不每則訊息重試 recap", bgCaptured.length === callsAfterFail && store.bg.length === 0);
      handlers = [() => jsonRes(recapJson("手動重試 summary。"))];
      const manual = await runOp(store, "recap", { token, action: "generate" });
      after = store.get();
      check("手動 recap 不受退避影響且成功清退避", manual.status === 200 && after.recapFailures === 0
        && after.storyMemory.summary.includes("手動重試"));
      // 連續失敗等待倍增：failures=2 需等 20 分鐘，15 分鐘仍退避、21 分鐘可重試
      const room2 = clone(store.get());
      room2.messages.push({ id: "backoff-fresh", at: new Date().toISOString(), author: "DM", kind: "chat", text: "退避測試新訊息" });
      room2.recapFailures = 2;
      room2.lastRecapFailureAt = Date.now() - 15 * 60_000;
      room2.lastRecapFailureMsgSeq = room2.messages.length;
      const callsBeforeBackoff = bgCaptured.length;
      let attempt = await maybeAutoRecap(clone(room2), envBg, "combat-end", store.hooks);
      check("連續失敗等待倍增（2 次失敗 15 分鐘仍退避）", attempt.skipped && attempt.reason === "backoff" && bgCaptured.length === callsBeforeBackoff);
      room2.lastRecapFailureAt = Date.now() - 21 * 60_000;
      handlers = [() => jsonRes(recapJson("退避結束 summary。"))];
      attempt = await maybeAutoRecap(clone(room2), envBg, "combat-end", store.hooks);
      check("退避時間到可重試自動 recap", attempt.ok === true && bgCaptured.length === callsBeforeBackoff + 1);
      // +20 則新訊息提前重試
      const room3 = clone(store.get());
      room3.recapFailures = 1;
      room3.lastRecapFailureAt = Date.now();
      room3.lastRecapFailureMsgSeq = room3.messages.length;
      for (let i = 0; i < 20; i++) room3.messages.push({ id: `escape-${i}`, at: new Date().toISOString(), author: "DM", kind: "chat", text: `逃逸訊息 ${i}` });
      handlers = [() => jsonRes(recapJson("+20 則重試 summary。"))];
      attempt = await maybeAutoRecap(clone(room3), envBg, "combat-end", store.hooks);
      check("失敗後 +20 則新訊息可提前重試", attempt.ok === true);
    }

    // 4) quota 保留：剩 <=5 跳過自動 recap，手動不受影響
    {
      const { store, token } = await makeStore("Quota房");
      seedMessages(store, 5);
      const roomQ = clone(store.get());
      roomQ.aiCalls = Array.from({ length: 25 }, () => Date.now()); // 上限 30，剩 5
      store.set(roomQ);
      const callsBeforeQuota = bgCaptured.length;
      let attempt = await maybeAutoRecap(clone(store.get()), envBg, "combat-end", store.hooks);
      check("AI 額度剩 5 跳過自動 recap（保留給 DM）", attempt.skipped && attempt.reason === "quota-reserve" && bgCaptured.length === callsBeforeQuota);
      handlers = [() => jsonRes(recapJson("手動 quota summary。"))];
      const manual = await runOp(store, "recap", { token, action: "generate" });
      check("手動 recap 不受 quota 保留影響", manual.status === 200 && store.get().storyMemory.summary.includes("手動 quota"));
      const roomQ2 = clone(store.get());
      roomQ2.messages.push({ id: "quota-fresh", at: new Date().toISOString(), author: "DM", kind: "chat", text: "quota 測試新訊息" });
      roomQ2.aiCalls = Array.from({ length: 24 }, () => Date.now()); // 剩 6
      store.set(roomQ2);
      handlers = [() => jsonRes(recapJson("額度足夠 summary。"))];
      attempt = await maybeAutoRecap(clone(store.get()), envBg, "combat-end", store.hooks);
      check("AI 額度剩 6 自動 recap 照常", attempt.ok === true);
    }

    // 5) 舊房間長歷史分段：>12,000 字不跳段，序號只推進到實際餵入處
    {
      const { store } = await makeStore("舊房間長歷史房");
      const roomOld = clone(store.get());
      roomOld.messages = Array.from({ length: 100 }, (_, i) => ({
        id: `old-${i}`, at: new Date().toISOString(), author: "DM", kind: "chat",
        text: `SEG${String(i).padStart(3, "0")} ` + "劇".repeat(390),
      }));
      roomOld.lastRecapMsgSeq = 0;
      store.set(roomOld);
      const prompts = [];
      handlers = Array.from({ length: 10 }, () => (body) => { prompts.push(body.prompt); return jsonRes(recapJson("分段累積 summary。")); });
      let room = clone(store.get());
      let res = await generateRecap(room, envBg, { trigger: "manual", hooks: store.hooks });
      check("舊房間第一次 recap 只餵前段", res.ok && prompts[0].includes("SEG000") && !prompts[0].includes("SEG099")
        && prompts[0].length < 13000, `promptLen=${prompts[0].length}`);
      check("分段序號只推進到實際餵入處", store.get().lastRecapMsgSeq > 0 && store.get().lastRecapMsgSeq < 100,
        `seq=${store.get().lastRecapMsgSeq}`);
      let guard = 0;
      while (store.get().lastRecapMsgSeq < 100 && guard++ < 10) {
        room = clone(store.get());
        res = await generateRecap(room, envBg, { trigger: "manual", hooks: store.hooks });
        if (!res.ok) break;
      }
      const allPrompts = prompts.join("\n");
      const missing = Array.from({ length: 100 }, (_, i) => `SEG${String(i).padStart(3, "0")}`).filter((m) => !allPrompts.includes(m));
      check("長歷史分段 recap 無跳段", missing.length === 0 && store.get().lastRecapMsgSeq >= 100, `missing=${missing.slice(0, 5)}`);
    }

    // 6) npcNotes 截斷保留最近更新 + 新 NPC 不被截掉
    {
      const { store } = await makeStore("Npc截斷房");
      const roomNpc = clone(store.get());
      roomNpc.storyMemory.npcNotes = Array.from({ length: 40 }, (_, i) => `舊NPC${i}：${"筆".repeat(60)}`).join("\n");
      roomNpc.messages.push({ id: "npc-fresh", at: new Date().toISOString(), author: "DM", kind: "chat", text: "新NPC 登場" });
      store.set(roomNpc);
      handlers = [() => jsonRes(recapJson("NPC summary。", { npcNotes: [{ name: "新NPC", note: "剛登場的關鍵人物" }, { name: "舊NPC1", note: "剛更新的筆記" }] }))];
      const res = await generateRecap(clone(store.get()), envBg, { trigger: "manual", hooks: store.hooks });
      const notes = store.get().storyMemory.npcNotes;
      check("npcNotes 超長保留新 NPC 與最近更新", res.ok && notes.includes("新NPC：剛登場的關鍵人物")
        && notes.includes("舊NPC1：剛更新的筆記") && notes.includes("舊NPC39") && notes.length <= 2000,
        `len=${notes.length}`);
      check("npcNotes 超長丟最舊", !notes.includes("舊NPC0："));
    }

    // 7) summary >1,500 字再壓縮一次；再壓縮失敗截句界
    {
      const { store } = await makeStore("Summary壓縮房");
      seedMessages(store, 1);
      const longSummary = ("甲".repeat(100) + "。").repeat(20); // 2,020 字
      handlers = [
        () => jsonRes(recapJson(longSummary)),
        () => jsonRes("壓縮後 summary。"),
      ];
      const callsBeforeCompress = bgCaptured.length;
      let res = await generateRecap(clone(store.get()), envBg, { trigger: "manual", hooks: store.hooks });
      check("summary 超長請模型再壓縮一次", res.ok && bgCaptured.length === callsBeforeCompress + 2
        && store.get().storyMemory.summary === "壓縮後 summary。");
      seedMessages(store, 1);
      handlers = [
        () => jsonRes(recapJson(longSummary)),
        () => { throw new Error("壓縮失敗"); },
      ];
      res = await generateRecap(clone(store.get()), envBg, { trigger: "manual", hooks: store.hooks });
      const summary = store.get().storyMemory.summary;
      check("再壓縮失敗截在句界", res.ok && summary.length <= 1500 && summary.endsWith("。"), `len=${summary.length}`);
    }

    // 8) 戰鬥結束 / 關房自動 recap 背景排程（回應先回、flush 後才有提要）
    {
      const { store, token } = await makeStore("背景觸發房");
      seedMessages(store, 3);
      const roomCombat = clone(store.get());
      roomCombat.combat = { active: true, round: 1, turnIndex: 0, entries: [{ id: "e1", name: "哥布林", hp: 0, maxHp: 7, ac: 15, isNpc: true, cr: 0.25, monsterId: "goblin" }] };
      store.set(roomCombat);
      handlers = [() => jsonRes(recapJson("戰鬥背景 summary。"))];
      let res = await runOp(store, "combat", { token, action: "end" });
      check("戰鬥結束 recap 背景排程不擋回應", res.status === 200 && res.data.room.recaps.length === 0 && store.bg.length === 1);
      await store.flush();
      check("戰鬥結束背景 recap 完成", store.get().recaps.at(-1)?.trigger === "combat-end");
      handlers = [() => jsonRes(recapJson("結團背景 summary。"))];
      res = await runOp(store, "lifecycle", { token, action: "close" });
      check("關房 recap 背景排程不擋回應", res.status === 200 && store.bg.length === 1);
      await store.flush();
      check("關房背景 recap 完成", store.get().recaps.at(-1)?.trigger === "session-end" && store.get().status === "closed");
    }

    // 9) worker.fetch ctx.waitUntil 路徑（memory fallback）：回應先回，背景完成後提要出現
    {
      let rr = await call(env, "POST", "/api/rooms", { name: "Ctx背景房", hostName: "DM", aiDm: false });
      const ctxCode = rr.data.code, ctxToken = rr.data.token;
      for (let i = 0; i < 38; i++) rr = await call(env, "POST", `/api/rooms/${ctxCode}/messages`, { token: ctxToken, kind: "chat", text: `ctx 累積 ${i}` });
      let resolveCtx;
      handlers = [() => new Promise((res) => { resolveCtx = () => res(jsonRes(recapJson("ctx 背景 summary。"))); })];
      const waitUntilTasks = [];
      const ctxStub = { waitUntil: (p) => waitUntilTasks.push(p) };
      const fetchRes = await worker.fetch(new Request(`http://localhost/api/rooms/${ctxCode}/messages`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: ctxToken, kind: "chat", text: "ctx 觸發" }),
      }), envBg, ctxStub);
      const fetchData = await fetchRes.json();
      check("ctx.waitUntil 背景 recap 不擋回應", fetchRes.status === 200 && fetchData.room.recaps.length === 0 && waitUntilTasks.length === 1);
      for (let i = 0; i < 50 && !resolveCtx; i++) await new Promise((r) => setImmediate(r));
      resolveCtx();
      await Promise.all(waitUntilTasks);
      rr = await call(env, "GET", `/api/rooms/${ctxCode}`, null, { "x-player-token": ctxToken });
      check("ctx 背景 recap 完成後提要出現", rr.data.room.recaps.length === 1 && rr.data.room.storyMemory.summary.includes("ctx 背景"));
    }
    // 10) AI 回合互斥：兩個同時的 AI DM 請求只結算一次，撞到回 409
    {
      const { store, token } = await makeStore("互斥房", true);
      let resolveAi;
      handlers = [() => new Promise((res) => { resolveAi = () => res(jsonRes("鐘聲只響一次。\n```actions\n" + JSON.stringify([{ type: "quest", title: "互斥任務", detail: "只加一次", status: "active" }]) + "\n```")); })];
      const callsBefore = bgCaptured.length;
      const first = runOp(store, "ai", { token, mode: "dm", prompt: "推進劇情" });
      for (let i = 0; i < 50 && !resolveAi; i++) await new Promise((r) => setImmediate(r));
      check("AI 回合 claim 已落盤", !!store.get()._aiTurnInFlight?.claimId && Number.isFinite(store.get()._aiTurnInFlight.startedAt));
      const second = await runOp(store, "ai", { token, mode: "dm", prompt: "同時推進" });
      check("同時第二個 AI DM 請求回 409", second.status === 409 && second.data.error === "AI 正在回應中，請稍候", JSON.stringify(second.data));
      resolveAi();
      const firstRes = await first;
      const after = store.get();
      check("兩個同時 AI DM 只結算一次", firstRes.status === 200 && bgCaptured.length === callsBefore + 1
        && after.messages.filter((m) => m.kind === "ai" && m.text.includes("鐘聲只響一次")).length === 1
        && after.quests.filter((q) => q.title === "互斥任務").length === 1
        && after.aiCalls.length === 1 && !after._aiTurnInFlight);
      // 失敗也釋放自己的 claim，之後可再呼叫
      handlers = [() => { throw new Error("AI 掛了"); }, () => jsonRes("恢復後的敘事。")];
      const failed = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("AI 失敗釋放 claim", failed.status === 502 && !store.get()._aiTurnInFlight);
      const recovered = await runOp(store, "ai", { token, mode: "dm", prompt: "再推進" });
      check("claim 釋放後 AI 可再呼叫", recovered.status === 200 && store.get().messages.some((m) => m.text.includes("恢復後的敘事")));
    }
    // 11) claim 逾時回收：逾 2 分鐘的舊 claim 不擋新回合；未逾時仍擋
    {
      const { store, token } = await makeStore("回收房", true);
      const stale = clone(store.get());
      stale._aiTurnInFlight = { claimId: "stale-claim", startedAt: Date.now() - 121_000 };
      store.set(stale);
      handlers = [() => jsonRes("回收後推進。")];
      const res = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("claim 逾 2 分鐘可回收", res.status === 200 && store.get().messages.some((m) => m.text.includes("回收後推進")) && !store.get()._aiTurnInFlight);
      const fresh = clone(store.get());
      fresh._aiTurnInFlight = { claimId: "fresh-claim", startedAt: Date.now() - 60_000 };
      store.set(fresh);
      const callsBefore = bgCaptured.length;
      const blocked = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("未逾時 claim 仍擋 AI 回合", blocked.status === 409 && bgCaptured.length === callsBefore
        && store.get()._aiTurnInFlight.claimId === "fresh-claim");
    }
    // 12) recap 退避訊息門檻倍增：failures=2 需 +40 則（+20 不夠）、failures=5 上限 200
    {
      const { store } = await makeStore("退避門檻房");
      seedMessages(store, 5);
      const mkRoom = (failures, extra) => {
        const room = clone(store.get());
        room.recapFailures = failures;
        room.lastRecapFailureAt = Date.now();
        room.lastRecapFailureMsgSeq = room.messages.length;
        for (let i = 0; i < extra; i++) room.messages.push({ id: `thr-${failures}-${i}`, at: new Date().toISOString(), author: "DM", kind: "chat", text: `門檻訊息 ${i}` });
        return room;
      };
      const callsBefore = bgCaptured.length;
      let attempt = await maybeAutoRecap(mkRoom(2, 20), envBg, "combat-end", store.hooks);
      check("退避門檻倍增（2 次失敗 +20 則仍退避）", attempt.skipped && attempt.reason === "backoff" && bgCaptured.length === callsBefore);
      handlers = [() => jsonRes(recapJson("+40 則重試 summary。"))];
      attempt = await maybeAutoRecap(mkRoom(2, 40), envBg, "combat-end", store.hooks);
      check("退避門檻倍增（2 次失敗 +40 則可重試）", attempt.ok === true);
      attempt = await maybeAutoRecap(mkRoom(5, 199), envBg, "combat-end", store.hooks);
      check("退避訊息門檻上限 200（5 次失敗 +199 仍退避）", attempt.skipped && attempt.reason === "backoff");
      handlers = [() => jsonRes(recapJson("+200 則重試 summary。"))];
      attempt = await maybeAutoRecap(mkRoom(5, 200), envBg, "combat-end", store.hooks);
      check("退避訊息門檻上限 200（+200 可重試）", attempt.ok === true);
    }
    // 13) recap 空 threads 保留舊線索；非空才替換
    {
      const { store, token } = await makeStore("空線索房");
      seedMessages(store, 5);
      const seeded = clone(store.get());
      seeded.storyMemory = { summary: "舊 summary。", threads: "鐘樓的鑰匙下落不明\n失蹤的漁夫", npcNotes: "" };
      store.set(seeded);
      handlers = [() => jsonRes(recapJson("新 summary。", { threads: [] }))];
      let res = await runOp(store, "recap", { token, action: "generate" });
      check("recap 空 threads 不清空線索", res.status === 200
        && store.get().storyMemory.threads.includes("鐘樓的鑰匙") && store.get().storyMemory.summary.includes("新 summary"));
      const more = clone(store.get());
      more.messages.push({ id: "threads-fresh", at: new Date().toISOString(), author: "DM", kind: "chat", text: "鑰匙找到了" });
      store.set(more);
      handlers = [() => jsonRes(recapJson("更新 summary。", { threads: ["失蹤的漁夫"] }))];
      res = await runOp(store, "recap", { token, action: "generate" });
      check("recap 非空 threads 替換舊線索", res.status === 200
        && store.get().storyMemory.threads === "失蹤的漁夫");
    }

    // 14) 最後一位玩家撞上 ai-in-flight：AI 結束釋放 claim 後背景自動推進，不卡回合
    {
      const { store, token } = await makeStore("卡回合房", true);
      let resolveAi;
      handlers = [
        () => new Promise((res) => { resolveAi = () => res(jsonRes("手動 DM 敘事。")); }),
        () => jsonRes("背景推進敘事。"),
      ];
      const first = runOp(store, "ai", { token, mode: "dm", prompt: "推進劇情" });
      for (let i = 0; i < 50 && !resolveAi; i++) await new Promise((r) => setImmediate(r));
      const endRes = await runOp(store, "turnEnd", { token, action: "end" });
      check("最後玩家撞 ai-in-flight 推進被擋", endRes.status === 200 && endRes.data.autoAdvance.reason === "ai-in-flight"
        && store.get().turnFlow.round === 1 && store.get().turnFlow.actedPlayerIds.length === 1);
      resolveAi();
      const firstRes = await first;
      check("AI 結束後排背景推進", firstRes.status === 200 && store.bg.length === 1 && store.get().turnFlow.round === 1);
      await store.flush();
      check("背景推進自動換回合", store.get().turnFlow.round === 2 && store.get().turnFlow.actedPlayerIds.length === 0
        && store.get().messages.some((m) => m.text.includes("背景推進敘事")) && !store.get()._aiTurnInFlight);
    }
    // 15) 長時間 aiTurn claim 刷新不過期 + callAI 60 秒 timeout signal
    {
      const { store, token } = await makeStore("長回合房", true);
      let claimSeenAtRetry = null;
      handlers = [
        () => {
          // 模擬第一次 callAI 跑了很久：claim 時間戳已逾 2 分鐘
          store.get()._aiTurnInFlight.startedAt = Date.now() - 121_000;
          return jsonRes("敘事。\n```actions\n" + JSON.stringify([{ type: "bogus" }]) + "\n```");
        },
        () => { claimSeenAtRetry = store.get()._aiTurnInFlight?.startedAt; return jsonRes("修正後敘事。"); },
      ];
      const res = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("長時間 aiTurn persist 前刷新 claim 不過期", res.status === 200 && claimSeenAtRetry > Date.now() - 10_000,
        `claimSeenAtRetry=${claimSeenAtRetry}`);
      check("callAI fetch 帶 AbortSignal timeout", bgOpts.at(-1)?.signal instanceof AbortSignal);
      handlers = [() => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }];
      const timedOut = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("callAI 逾時視為失敗並釋放 claim", timedOut.status === 502 && !store.get()._aiTurnInFlight);
    }
    // 16) npcDialogue / directorTools reroll 期間插入訊息不遺失（reload-merge）
    {
      const { store, token } = await makeStore("Npc並發房", true);
      const view = await runOp(store, "view", { token });
      const npcId = view.data.room.npcs[0].id;
      let resolveNpc;
      handlers = [() => new Promise((res) => { resolveNpc = () => res(jsonRes("DISPOSITION:0\n慢慢說，我聽著。")); })];
      const talk = runOp(store, "npcDialogue", { token, action: "talk", npcId, text: "你好" });
      for (let i = 0; i < 50 && !resolveNpc; i++) await new Promise((r) => setImmediate(r));
      await runOp(store, "message", { token, kind: "chat", text: "NPC 對話期間的並發訊息" });
      resolveNpc();
      const talkRes = await talk;
      check("npcDialogue 期間插入訊息不遺失", talkRes.status === 200
        && store.get().messages.some((m) => m.text.includes("NPC 對話期間的並發訊息"))
        && Object.values(store.get().npcDialogues)[0].messages.some((m) => m.text.includes("慢慢說")));
      const seeded = clone(store.get());
      seeded.messages.push({ id: "ai-msg-reroll", at: new Date().toISOString(), author: "❦ AI DM", kind: "ai", text: "舊敘事。" });
      store.set(seeded);
      let resolveReroll;
      handlers = [() => new Promise((res) => { resolveReroll = () => res(jsonRes("新敘事。")); })];
      const reroll = runOp(store, "directorTools", { token, action: "rerollNarration", messageId: "ai-msg-reroll" });
      for (let i = 0; i < 50 && !resolveReroll; i++) await new Promise((r) => setImmediate(r));
      await runOp(store, "message", { token, kind: "chat", text: "重擲期間的並發訊息" });
      resolveReroll();
      const rerollRes = await reroll;
      check("directorTools 重擲期間插入訊息不遺失", rerollRes.status === 200
        && store.get().messages.some((m) => m.text.includes("重擲期間的並發訊息"))
        && store.get().messages.find((m) => m.id === "ai-msg-reroll").text === "新敘事。");
    }
    // 17) 世界狀態：npc/location/faction/item actions、死亡鎖定、undo、context 上限、並發合併
    {
      const { applyAiActions: applyWs, worldStateContext, validNpcNames } = await import("../src/worker.js");
      const { store, token } = await makeStore("世界狀態房", true);
      const view = await runOp(store, "view", { token });
      const npc = view.data.room.npcs[0];
      check("validNpcNames 含劇本 NPC", validNpcNames(store.get()).includes(npc.name));
      let room = clone(store.get());
      let res = applyWs(room, [
        { type: "location_update", name: "霧汐港碼頭", discovered: true, setCurrent: true, note: "潮濕的石階" },
        { type: "npc_update", name: npc.name, location: "霧汐港碼頭", dispositionDelta: 5, note: "在碼頭徘徊" },
        { type: "faction_update", name: "守鐘人", reputationDelta: 1 },
        { type: "loot", items: [{ name: "沉鐘鑰匙", qty: 1, value: 10 }] },
      ]);
      check("worldState 四 action 結算", res.applied.length === 4
        && room.worldState.locations[0].name === "霧汐港碼頭"
        && room.worldState.currentLocationId === room.worldState.locations[0].id
        && room.worldState.npcs[npc.id].location === "霧汐港碼頭"
        && room.npcDialogues[npc.id].disposition === 1
        && res.rejected.some((r) => r.partial && r.reason.includes("dispositionDelta"))
        && room.worldState.factions[0].reputation === 1
        && room.worldState.items.some((it) => it.name === "沉鐘鑰匙" && it.ownerType === "party"),
        JSON.stringify(res.rejected));
      // item_transfer：from 不對 hard reject；正確 from 可轉交；不存在物品不憑空生成
      res = applyWs(room, [{ type: "item_transfer", item: "沉鐘鑰匙", from: npc.name, to: "隊伍" }]);
      check("item_transfer from 不對被拒絕", res.applied.length === 0 && res.rejected.some((r) => !r.partial && r.reason.includes("目前屬於"))
        && room.worldState.items[0].ownerType === "party");
      res = applyWs(room, [
        { type: "item_transfer", item: "沉鐘鑰匙", from: "隊伍", to: npc.name },
        { type: "item_transfer", item: "不存在的神器", from: "隊伍", to: npc.name },
      ]);
      check("item_transfer 正確轉交且不憑空生成", res.applied.length === 1
        && room.worldState.items[0].ownerType === "npc" && room.worldState.items[0].ownerId === npc.id
        && res.rejected.some((r) => r.reason.includes("不能憑空生成")));
      // 未知 NPC hard reject 附正確名稱
      res = applyWs(room, [{ type: "npc_update", name: "不存在的人", alive: false }]);
      check("未知 NPC hard reject 附正確名稱", res.applied.length === 0
        && res.rejected.some((r) => !r.partial && r.reason.includes(npc.name)));
      // undo 還原 worldState 與好感度（preState 含兩者）
      store.set(room);
      const dispBefore = store.get().npcDialogues[npc.id].disposition;
      room = clone(store.get());
      applyWs(room, [{ type: "npc_update", name: npc.name, dispositionDelta: 1, note: "undo 前" }]);
      store.set(room);
      check("undo 前好感已變", store.get().npcDialogues[npc.id].disposition === dispBefore + 1);
      const undoRes = await runOp(store, "directorTools", { token, action: "undoAction" });
      check("undo 還原 worldState 與好感度", undoRes.status === 200
        && store.get().npcDialogues[npc.id].disposition === dispBefore
        && !store.get().worldState.npcs[npc.id].notes.includes("undo 前"));
      // 死亡鎖定：不能復活/移動/改好感，只能加 note；不能對話
      room = clone(store.get());
      applyWs(room, [{ type: "npc_update", name: npc.name, alive: false }]);
      res = applyWs(room, [
        { type: "npc_update", name: npc.name, alive: true },
        { type: "npc_update", name: npc.name, location: "別處" },
        { type: "npc_update", name: npc.name, dispositionDelta: 1 },
        { type: "npc_update", name: npc.name, note: "遺體在碼頭" },
      ]);
      check("死亡 NPC 不能復活或移動、只能加 note", room.worldState.npcs[npc.id].alive === false
        && room.worldState.npcs[npc.id].location === "霧汐港碼頭"
        && room.worldState.npcs[npc.id].notes.includes("遺體在碼頭")
        && res.rejected.filter((r) => !r.partial).length === 3, JSON.stringify(res.rejected));
      store.set(room);
      const talkDead = await runOp(store, "npcDialogue", { token, action: "talk", npcId: npc.id, text: "你還好嗎" });
      check("死亡 NPC 不能對話回 400", talkDead.status === 400 && talkDead.data.error.includes("已死亡"));
      // recap npcNotes 死亡前綴
      seedMessages(store, 3);
      handlers = [() => jsonRes(recapJson("死亡 summary。", { npcNotes: [{ name: npc.name, note: "死於碼頭" }] }))];
      const recapRes = await runOp(store, "recap", { token, action: "generate" });
      check("recap 死亡 NPC 筆記加前綴", recapRes.status === 200
        && store.get().storyMemory.npcNotes.includes(`${npc.name}：（已死亡）死於碼頭`),
        store.get().storyMemory.npcNotes);
      // context 長度上限：塞滿陣營/物品/死亡名單仍 <=800
      room = clone(store.get());
      room.worldState.factions = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, name: `陣營${i}很長的名字`, reputation: 5, notes: "" }));
      room.worldState.items = Array.from({ length: 100 }, (_, i) => ({ id: `i${i}`, name: `重要物品${i}`, ownerType: "party", ownerId: "party" }));
      const ctx = worldStateContext(room);
      check("worldState context 不超過 800 字", ctx.length <= 800 && ctx.includes("世界狀態"), `len=${ctx.length}`);
      // 未知 NPC 觸發重試，retry context 附 validNpcNames，修正後套用
      const npc2 = view.data.room.npcs[1];
      let retryCtx = "";
      handlers = [
        () => jsonRes("敘事。\n```actions\n" + JSON.stringify([{ type: "npc_update", name: "打錯的名字", note: "x" }]) + "\n```"),
        (body) => { retryCtx = body.context; return jsonRes("修正敘事。\n```actions\n" + JSON.stringify([{ type: "npc_update", name: npc2.name, note: "重試後登記" }]) + "\n```"); },
      ];
      const retryRes = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("未知 NPC hard reject 觸發重試並附正確名稱", retryRes.status === 200
        && retryCtx.includes("正確 NPC 名稱") && retryCtx.includes(npc2.name)
        && store.get().worldState.npcs[npc2.id].notes.includes("重試後登記"));
      // aiTurn reload-merge：AI 期間並發改 worldState 不遺失，actions 套在最新狀態
      handlers = [() => {
        const concurrent = clone(store.get());
        concurrent.worldState.factions.push({ id: "conc-fac", name: "並發陣營", reputation: 2, notes: "" });
        store.set(concurrent);
        return jsonRes("推進。\n```actions\n" + JSON.stringify([{ type: "faction_update", name: "守鐘人", reputationDelta: 1 }]) + "\n```");
      }];
      const concRes = await runOp(store, "ai", { token, mode: "dm", prompt: "推進" });
      check("aiTurn 並發 worldState 修改不遺失", concRes.status === 200
        && store.get().worldState.factions.some((f) => f.name === "並發陣營")
        && store.get().worldState.factions.some((f) => f.name === "守鐘人"));
      // 圖片 API fetch 帶 90 秒 timeout signal（generations；edits/artifact 共用同一寫法）
      let imgSignal = null;
      globalThis.fetch = async (url, opts) => {
        imgSignal = opts.signal;
        return new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgo=" }] }), { headers: { "content-type": "application/json" } });
      };
      const envImg = { ...env, IMAGE_PROVIDER: "openai-compatible", IMAGE_BASE_URL: "https://img.example.invalid/v1", IMAGE_MODEL: "img-model", IMAGE_API_KEY: "k" };
      const sceneRes = await runOp(store, "scene", { token, kind: "scene", prompt: "碼頭" }, envImg);
      check("圖片 API fetch 帶 AbortSignal timeout", sceneRes.status === 200 && imgSignal instanceof AbortSignal);
    }
    // 18) 物品歸屬同步 / undo 只還原好感 / 同名轉交 / 戰鬥擊殺 NPC 標記死亡
    {
      const { applyAiActions: applyWs2 } = await import("../src/worker.js");
      const { store, token } = await makeStore("歸屬同步房", true);
      const view = await runOp(store, "view", { token });
      const npc = view.data.room.npcs[0];
      let room = clone(store.get());
      room.characters.push({ id: "char-sync", name: "阿嵐", ownerId: room.hostId, hp: 10, maxHp: 10, ac: 14, level: 1, xp: 0, equipmentItems: [], currency: { gp: 0, sp: 0, cp: 0 }, inventory: "" });
      store.set(room);
      // DM grant 進 lootPool 登記隊伍持有；claim 後 owner 變角色；sell 後從 worldState 移除
      await runOp(store, "loot", { token, action: "grant", name: "同步鑰匙", kind: "奇物", qty: 1, value: 10 });
      const poolItem = store.get().lootPool.find((x) => x.name === "同步鑰匙");
      check("DM grant 入池登記 worldState 隊伍持有", !!poolItem
        && store.get().worldState.items.some((it) => it.id === poolItem.id && it.ownerType === "party"));
      await runOp(store, "loot", { token, action: "claim", itemId: poolItem.id, characterId: "char-sync" });
      check("loot claim 後 owner 變成該角色", store.get().worldState.items.find((it) => it.id === poolItem.id)?.ownerType === "character"
        && store.get().worldState.items.find((it) => it.id === poolItem.id)?.ownerId === "char-sync");
      await runOp(store, "loot", { token, action: "sell", name: "同步鑰匙", characterId: "char-sync" });
      check("sell 後從 worldState 移除", !store.get().worldState.items.some((it) => it.id === poolItem.id));
      // DM grant 直接給角色登記角色持有；DM roll 非金幣登記隊伍；loot remove 同步刪除
      await runOp(store, "loot", { token, action: "grant", name: "登記短劍", kind: "武器", qty: 1, value: 10, characterId: "char-sync" });
      check("DM grant 給角色登記角色持有", store.get().worldState.items.some((it) => it.name === "登記短劍" && it.ownerType === "character" && it.ownerId === "char-sync"));
      await runOp(store, "loot", { token, action: "roll", cr: 1 });
      const rolled = store.get().lootPool.filter((x) => x.kind !== "貨幣");
      check("DM roll 非金幣戰利品登記 worldState", rolled.length > 0
        && rolled.every((x) => store.get().worldState.items.some((it) => it.id === x.id && it.ownerType === "party")));
      await runOp(store, "loot", { token, action: "remove", itemId: rolled[0].id });
      check("loot remove 同步刪除 worldState 項目", !store.get().worldState.items.some((it) => it.id === rolled[0].id));
      // 同名物品依 from 正確轉交（先名稱+from，找不到才退回名稱）
      room = clone(store.get());
      room.worldState.items = [
        { id: "key-party", name: "銀鑰匙", ownerType: "party", ownerId: "party" },
        { id: "key-npc", name: "銀鑰匙", ownerType: "npc", ownerId: npc.id },
      ];
      let res = applyWs2(room, [{ type: "item_transfer", item: "銀鑰匙", from: npc.name, to: "阿嵐" }]);
      check("同名物品依 from 正確轉交", res.applied.length === 1
        && room.worldState.items.find((it) => it.id === "key-npc").ownerType === "character"
        && room.worldState.items.find((it) => it.id === "key-party").ownerType === "party");
      store.set(room);
      // undo 只還原好感度，不刪除之後新增的 NPC 對話；preState 不 clone 整個 npcDialogues
      room = clone(store.get());
      applyWs2(room, [{ type: "npc_update", name: npc.name, dispositionDelta: 1 }]);
      const audit = room.actionAudit.at(-1);
      check("preState 存 npcDispositions 不存 npcDialogues", !!audit.preState.npcDispositions && !("npcDialogues" in audit.preState));
      room.npcDialogues[npc.id].messages.push({ id: "later-msg", at: new Date().toISOString(), from: "player", author: "阿嵐", text: "undo 之後才新增的對話" });
      store.set(room);
      const undoRes = await runOp(store, "directorTools", { token, action: "undoAction" });
      check("undo 還原好感且不刪之後新增對話", undoRes.status === 200
        && store.get().npcDialogues[npc.id].disposition === 0
        && store.get().npcDialogues[npc.id].messages.some((m) => m.id === "later-msg"));
      // 舊 audit（preState 含 npcDialogues）undo 也只取 disposition
      room = clone(store.get());
      room.npcDialogues[npc.id].disposition = 3;
      room.actionAudit.push({ id: "old-audit", at: new Date().toISOString(), summary: "舊結算", rejected: [], undone: false,
        preState: { characters: clone(room.characters), combat: clone(room.combat), lootPool: clone(room.lootPool), quests: clone(room.quests),
          pendingRolls: clone(room.pendingRolls), rolls: clone(room.rolls), worldState: clone(room.worldState),
          npcDialogues: { [npc.id]: { npcId: npc.id, name: npc.name, disposition: -2, messages: [{ id: "old-msg", text: "舊對話" }] } },
          lastEncounterMaxCr: 0 } });
      store.set(room);
      const oldUndo = await runOp(store, "directorTools", { token, action: "undoAction" });
      check("舊 audit undo 只還原 disposition 保留新對話", oldUndo.status === 200
        && store.get().npcDialogues[npc.id].disposition === -2
        && store.get().npcDialogues[npc.id].messages.some((m) => m.id === "later-msg"));
      // 戰鬥擊殺對應 npcCatalog 的單位：worldState 標記死亡 + audit（劇本 NPC 與庫內 NPC 各一）
      room = clone(store.get());
      room.combat = { active: true, round: 1, turnIndex: 0, xpAwarded: false, xpAwardedIds: [], entries: [
        { id: "e-char", name: "阿嵐", initiative: 18, hp: 10, maxHp: 10, ac: 14, conditions: "", isNpc: false, characterId: "char-sync", cr: 0, monsterId: null, attacks: "" },
        { id: "e-npc", name: npc.name, initiative: 12, hp: 5, maxHp: 5, ac: 12, conditions: "", isNpc: true, characterId: null, cr: 0, monsterId: null, attacks: "" },
      ] };
      store.set(room);
      await runOp(store, "combat", { token, action: "update", entryId: "e-npc", hp: 0 });
      check("戰鬥擊殺 NPC 標記 worldState 死亡並記 audit", store.get().worldState.npcs[npc.id]?.alive === false
        && store.get().actionAudit.some((a) => a.summary.includes(npc.name) && a.summary.includes("已死亡")));
      room = clone(store.get());
      room.combat = { active: true, round: 1, turnIndex: 0, xpAwarded: false, xpAwardedIds: [], entries: [
        { id: "e-char2", name: "阿嵐", initiative: 18, hp: 10, maxHp: 10, ac: 14, conditions: "", isNpc: false, characterId: "char-sync", cr: 0, monsterId: null, attacks: "" },
        { id: "e-inn", name: "NPC・旅店老闆", initiative: 10, hp: 8, maxHp: 8, ac: 10, conditions: "", isNpc: true, characterId: null, cr: 0, monsterId: "npc-innkeeper", attacks: "" },
      ] };
      store.set(room);
      await runOp(store, "combat", { token, action: "update", entryId: "e-inn", hp: 0 });
      check("戰鬥擊殺庫內 NPC 標記死亡（library id）", store.get().worldState.npcs["library-npc-innkeeper"]?.alive === false);
    }

    // ---- Session intro：reopen / 閒置 6 小時 / 去重 / quota / autoIntro / 並發 / 商店同步 ----
    {
      // 前段圖片測試換過 fetch mock，這裡恢復 handlers 版
      globalThis.fetch = async (url, opts) => {
        const body = JSON.parse(opts.body);
        bgCaptured.push(body);
        bgOpts.push(opts);
        const h = handlers.shift();
        if (h) return h(body);
        return jsonRes(recapJson("預設 summary。"));
      };
      const setupIntroRoom = async (name) => {
        const { store, token } = await makeStore(name);
        await runOp(store, "character", { token, character: { name: "阿嵐", ancestry: "精靈", className: "遊俠", level: 2, abilities: { str: 10, dex: 15, con: 12, int: 13, wis: 14, cha: 8 }, hp: 9, maxHp: 14, ac: 14 } });
        const room = clone(store.get());
        room.storyMemory = { summary: "隊伍抵達霧汐港，沉鐘在午夜響起。", threads: "找出沉鐘下落\n查燈塔守衛", npcNotes: "" };
        room.worldState.locations = [{ id: "loc-dock", name: "霧汐港碼頭", discovered: true, notes: "潮濕的石階" }];
        room.worldState.currentLocationId = "loc-dock";
        room.messages.push({ id: "plot-1", at: new Date().toISOString(), author: "阿嵐", kind: "action", text: "我檢查碼頭的濕腳印。" });
        store.set(room);
        return { store, token };
      };
      // reopen 排程 intro 不擋回應；結尾含地點/隊伍狀態/下一步
      {
        const { store, token } = await setupIntroRoom("IntroReopen房");
        const room = clone(store.get()); room.status = "closed"; room.closedAt = new Date().toISOString(); store.set(room);
        handlers = [() => jsonRes("上次隊伍在碼頭發現濕腳印，沉鐘聲仍未解。")];
        const res = await runOp(store, "lifecycle", { token, action: "reopen" });
        check("reopen 排程 intro 且不擋回應", res.status === 200 && store.bg.length === 1
          && !store.get().messages.some((m) => m.kind === "recap-intro") && store.get()._introInFlight === true);
        await store.flush();
        const intro = store.get().messages.find((m) => m.kind === "recap-intro");
        check("intro 結尾含地點/隊伍狀態/下一步", !!intro && intro.text.includes("目前地點：霧汐港碼頭")
          && intro.text.includes("隊伍狀態：阿嵐 HP 9/14") && intro.text.includes("可行的下一步")
          && intro.text.includes("找出沉鐘下落") && store.get()._introInFlight === false, JSON.stringify(store.get().messages.slice(-3)) + " failures=" + store.get().introFailures);
      }
      // 回歸：reopen 觸發 intro 後，第一個遊玩 op 不得因仍閒置 >6 小時再觸發一次
      {
        const { store, token } = await setupIntroRoom("IntroReopen不重複房");
        const room = clone(store.get());
        room.status = "closed"; room.closedAt = new Date().toISOString();
        room.lastActivityAt = Date.now() - 7 * 3600_000;
        store.set(room);
        handlers = [() => jsonRes("reopen 後的開場提要。")];
        await runOp(store, "lifecycle", { token, action: "reopen" });
        await store.flush();
        await runOp(store, "message", { token, kind: "chat", text: "reopen 後第一句" });
        await store.flush();
        check("reopen 後 message 只有 1 則 recap-intro",
          store.get().messages.filter((m) => m.kind === "recap-intro").length === 1,
          JSON.stringify(store.get().messages.filter((m) => m.kind === "recap-intro").map((m) => m.text)));
      }
      // 回歸：閒置 6 小時後 join 觸發 intro，第一個遊玩 op 不得再觸發一次
      {
        const { store, token } = await setupIntroRoom("IntroJoin不重複房");
        const room = clone(store.get());
        room.lastActivityAt = Date.now() - 7 * 3600_000;
        store.set(room);
        handlers = [() => jsonRes("join 後的開場提要。")];
        await runOp(store, "join", { displayName: "閒置後朋友" });
        await store.flush();
        await runOp(store, "message", { token, kind: "chat", text: "join 後第一句" });
        await store.flush();
        check("閒置 join 後 message 只有 1 則 recap-intro",
          store.get().messages.filter((m) => m.kind === "recap-intro").length === 1,
          JSON.stringify(store.get().messages.filter((m) => m.kind === "recap-intro").map((m) => m.text)));
      }
      // 閒置未滿 6 小時不觸發、超過觸發；join/ttsReserve 不更新 lastActivityAt
      {
        const { store, token } = await setupIntroRoom("IntroIdle房");
        let room = clone(store.get()); room.lastActivityAt = Date.now() - 5 * 3600_000; store.set(room);
        await runOp(store, "message", { token, kind: "chat", text: "五小時後回來" });
        check("閒置未滿 6 小時不觸發 intro", store.bg.length === 0);
        check("遊玩 op 更新 lastActivityAt", Date.now() - store.get().lastActivityAt < 60_000);
        room = clone(store.get()); room.lastActivityAt = Date.now() - 7 * 3600_000; store.set(room);
        handlers = [() => jsonRes("七小時後的開場提要。")];
        const res = await runOp(store, "message", { token, kind: "chat", text: "七小時後回來" });
        check("閒置超過 6 小時第一個遊玩 op 觸發 intro", res.status === 200 && store.bg.length === 1);
        await store.flush();
        check("閒置 intro 背景完成", store.get().messages.some((m) => m.kind === "recap-intro"));
        room = clone(store.get());
        const stamp = Date.now() - 8 * 3600_000;
        room.lastActivityAt = stamp; room.autoIntro = false; store.set(room);
        await runOp(store, "join", { displayName: "晚到朋友" });
        check("join 不更新 lastActivityAt", store.get().lastActivityAt === stamp);
        await runOp(store, "ttsReserve", { token }, { ...envBg, TTS_PROVIDER: "edge-tts" });
        check("ttsReserve 不更新 lastActivityAt", store.get().lastActivityAt === stamp);
      }
      // 沒有新劇情不重產（join 觸發判斷但去重擋下）
      {
        const { store } = await setupIntroRoom("Intro去重房");
        const room = clone(store.get());
        room.lastIntroMsgSeq = room.messages.length;
        room.lastIntroRecapId = room.recaps.at(-1)?.id || null;
        room.lastActivityAt = Date.now() - 7 * 3600_000;
        store.set(room);
        const callsBefore = bgCaptured.length;
        await runOp(store, "join", { displayName: "去重朋友" });
        check("沒有新劇情不重產 intro", store.bg.length === 0 && bgCaptured.length === callsBefore);
      }
      // 額度 <=5 跳過自動 intro
      {
        const { store, token } = await setupIntroRoom("IntroQuota房");
        const room = clone(store.get());
        room.aiCalls = Array.from({ length: 25 }, () => Date.now()); // 剩 5
        room.lastActivityAt = Date.now() - 7 * 3600_000;
        store.set(room);
        const callsBefore = bgCaptured.length;
        await runOp(store, "message", { token, kind: "chat", text: "額度低時回來" });
        check("額度剩 5 跳過自動 intro", store.bg.length === 0 && bgCaptured.length === callsBefore);
      }
      // autoIntro 關掉不自動、手動仍可用
      {
        const { store, token } = await setupIntroRoom("Intro開關房");
        await runOp(store, "settings", { token, autoIntro: false });
        check("settings autoIntro 關閉落盤", store.get().autoIntro === false);
        const room = clone(store.get()); room.lastActivityAt = Date.now() - 7 * 3600_000; store.set(room);
        await runOp(store, "message", { token, kind: "chat", text: "關閉後回來" });
        check("autoIntro 關掉不自動產生", store.bg.length === 0 && !store.get().messages.some((m) => m.kind === "recap-intro"));
        handlers = [() => jsonRes("手動開場提要。")];
        const manual = await runOp(store, "recap", { token, action: "intro" });
        check("autoIntro 關掉時手動 intro 仍可用", manual.status === 200
          && store.get().messages.some((m) => m.kind === "recap-intro" && m.text.includes("手動開場提要")));
      }
      // intro 進行中插入的訊息不遺失
      {
        const { store, token } = await setupIntroRoom("Intro並發房");
        const room = clone(store.get()); room.lastActivityAt = Date.now() - 7 * 3600_000; store.set(room);
        let resolveIntro;
        handlers = [() => new Promise((res) => { resolveIntro = () => res(jsonRes("並發開場提要。")); })];
        await runOp(store, "message", { token, kind: "chat", text: "觸發 intro" });
        const bgPromise = store.startBg();
        for (let i = 0; i < 50 && !resolveIntro; i++) await new Promise((r) => setImmediate(r));
        const concurrent = clone(store.get());
        concurrent.messages.push({ id: "intro-conc", at: new Date().toISOString(), author: "阿友", kind: "chat", text: "intro 期間的並發訊息" });
        store.set(concurrent);
        resolveIntro();
        await bgPromise;
        check("intro 期間並發訊息不遺失", store.get().messages.some((m) => m.id === "intro-conc")
          && store.get().messages.some((m) => m.kind === "recap-intro"));
      }
      // 商店買登記、賣光清所有同名記錄
      {
        const { store, token } = await setupIntroRoom("商店同步房");
        await runOp(store, "settings", { token, shopOpen: true });
        const room = clone(store.get());
        room.characters[0].currency = { pp: 0, gp: 500, ep: 0, sp: 0, cp: 0 };
        room.characters[0].equipmentItems = [];
        store.set(room);
        const charId2 = store.get().characters[0].id;
        await runOp(store, "loot", { token, characterId: charId2, action: "buy", shopItemId: "potion-healing" });
        await runOp(store, "loot", { token, characterId: charId2, action: "buy", shopItemId: "potion-healing" });
        const owned = store.get().worldState.items.filter((it) => it.name === "治療藥水" && it.ownerType === "character" && it.ownerId === charId2);
        check("商店買的物品登記 worldState", owned.length === 2);
        await runOp(store, "loot", { token, characterId: charId2, action: "sell", name: "治療藥水" });
        check("賣一瓶未賣光刪一筆記錄", store.get().worldState.items.filter((it) => it.name === "治療藥水").length === 1);
        await runOp(store, "loot", { token, characterId: charId2, action: "sell", name: "治療藥水" });
        check("賣光清掉所有同名 worldState 記錄", !store.get().worldState.items.some((it) => it.name === "治療藥水" && it.ownerId === charId2));
      }

      // 世界狀態 DM 編輯器：worldEdit 權限/復活/snapshot/audit/rewind/上限/過濾 view
      {
        const { worldStateContext: wsCtx } = await import("../src/worker.js");
        const { store, token } = await makeStore("世界編輯房", true);
        const hostView = await runOp(store, "view", { token });
        const npc = hostView.data.room.npcs[0];
        const joined = await runOp(store, "join", { displayName: "編輯朋友" });
        const friendToken = joined.data.token;
        // 非房主 403
        const denied = await runOp(store, "directorTools", { token: friendToken, action: "worldEdit", kind: "location", op: "upsert", name: "偷改地點" });
        check("非房主 worldEdit 回 403", denied.status === 403 && !store.get().worldState.locations.some((l) => l.name === "偷改地點"));
        // 先登記死亡 NPC + 地點/陣營/物品，再復活
        let res = await runOp(store, "directorTools", { token, action: "worldEdit", kind: "npc", op: "upsert", npcId: npc.id, alive: false, location: "沉鐘塔", notes: "DM 秘密筆記" });
        check("worldEdit 登記死亡 NPC", res.status === 200 && store.get().worldState.npcs[npc.id].alive === false);
        await runOp(store, "directorTools", { token, action: "worldEdit", kind: "location", op: "upsert", name: "沉鐘塔", discovered: true, notes: "塔頂有鐘" });
        await runOp(store, "directorTools", { token, action: "worldEdit", kind: "location", op: "upsert", name: "秘密地窖", discovered: false, notes: "未發現" });
        await runOp(store, "directorTools", { token, action: "worldEdit", kind: "faction", op: "upsert", name: "守鐘人", reputation: 99, notes: "陣營筆記" });
        check("worldEdit 陣營聲望 clamp +5", store.get().worldState.factions[0].reputation === 5);
        await runOp(store, "directorTools", { token, action: "worldEdit", kind: "item", op: "upsert", name: "沉鐘鑰匙", ownerType: "party", ownerId: "party" });
        const tower = store.get().worldState.locations.find((l) => l.name === "沉鐘塔");
        await runOp(store, "directorTools", { token, action: "worldEdit", kind: "currentLocation", op: "upsert", currentLocationId: tower.id });
        check("worldEdit 設定目前地點", store.get().worldState.currentLocationId === tower.id);
        const badCurrent = await runOp(store, "directorTools", { token, action: "worldEdit", kind: "currentLocation", op: "upsert", currentLocationId: "不存在" });
        check("worldEdit 目前地點不存在回 400", badCurrent.status === 400 && store.get().worldState.currentLocationId === tower.id);
        // 戰鬥中倒下單位復活：不動 combat、回提示
        const seeded = clone(store.get());
        seeded.combat = { active: true, round: 1, turnIndex: 0, entries: [{ id: "e-npc", name: npc.name, isNpc: true, hp: 0, maxHp: 10, ac: 12, initiative: 10 }] };
        store.set(seeded);
        const snapsBefore = store.get().snapshots.length;
        res = await runOp(store, "directorTools", { token, action: "worldEdit", kind: "npc", op: "upsert", npcId: npc.id, alive: true });
        const afterRevive = store.get();
        check("復活 NPC alive + snapshot + audit(dm)", res.status === 200 && afterRevive.worldState.npcs[npc.id].alive === true
          && afterRevive.snapshots.length === snapsBefore + 1
          && afterRevive.snapshots.at(-1).label === "DM 編輯世界狀態" && afterRevive.snapshots.at(-1).auto === true
          && afterRevive.actionAudit.at(-1).source === "dm" && afterRevive.actionAudit.at(-1).summary.includes("復活"));
        check("復活戰鬥中倒下 NPC 不動 combat 並附提示", res.data.hint === "戰鬥中的單位需另外處理"
          && afterRevive.combat.entries[0].hp === 0);
        // rewind 還原編輯前（死亡）狀態
        const snapId = afterRevive.snapshots.at(-1).id;
        res = await runOp(store, "directorTools", { token, action: "rewind", snapshotId: snapId });
        check("rewind 還原 worldEdit 前狀態", res.status === 200 && store.get().worldState.npcs[npc.id].alive === false);
        // 刪除目前地點清 currentLocationId
        res = await runOp(store, "directorTools", { token, action: "worldEdit", kind: "location", op: "delete", id: tower.id });
        check("刪除目前地點清掉 currentLocationId", res.status === 200 && store.get().worldState.currentLocationId === null
          && !store.get().worldState.locations.some((l) => l.id === tower.id));
        // 超過上限 400（陣營 20）
        const full = clone(store.get());
        full.worldState.factions = Array.from({ length: 20 }, (_, i) => ({ id: `ff${i}`, name: `滿陣營${i}`, reputation: 0, notes: "" }));
        store.set(full);
        res = await runOp(store, "directorTools", { token, action: "worldEdit", kind: "faction", op: "upsert", name: "第二十一陣營" });
        check("worldEdit 超過上限回 400 中文錯誤", res.status === 400 && /上限 20/.test(res.data.error)
          && store.get().worldState.factions.length === 20);
        // 非房主 view 過濾：無 notes、無未發現地點；房主完整；context 不受影響
        const friendView = await runOp(store, "view", { token: friendToken });
        const fws = friendView.data.room.worldState;
        check("非房主 view 看不到 NPC notes 與未發現地點", fws.npcs[npc.id].notes === undefined
          && !fws.locations.some((l) => l.name === "秘密地窖")
          && fws.factions.every((f) => f.notes === undefined)
          && fws.items.some((it) => it.name === "沉鐘鑰匙"));
        const hostView2 = await runOp(store, "view", { token });
        const hws = hostView2.data.room.worldState;
        check("房主 view 看得到完整 worldState", hws.npcs[npc.id].notes === "DM 秘密筆記"
          && hws.locations.some((l) => l.name === "秘密地窖" && l.notes === "未發現"));
        const ctxRoom = clone(store.get());
        ctxRoom.worldState.locations.push({ id: "loc-tower2", name: "沉鐘塔", discovered: true, notes: "塔頂有鐘" });
        ctxRoom.worldState.currentLocationId = "loc-tower2";
        ctxRoom.worldState.npcs[npc.id].location = "沉鐘塔";
        const ctx = wsCtx(ctxRoom);
        check("worldStateContext 不受 view 過濾影響", ctx.includes("沉鐘塔") && ctx.includes("塔頂有鐘") && ctx.includes(npc.name));
      }
    }

    // 19) 房間大小 / 落盤保護 / scene 並發 / DM audit preState / intro 與 view 防洩漏
    {
      const { fitRoomForStorage, roomJsonBytes, worldStateContext: wsCtx2 } = await import("../src/worker.js");
      const { store, token } = await makeStore("房間大小房", true);
      seedMessages(store, 399); // 開房 1 + 399 = 400 則
      for (let i = 0; i < 10; i++) {
        await runOp(store, "directorTools", { token, action: "worldEdit", kind: "location", op: "upsert", name: "大小地點", discovered: true, notes: `第 ${i} 次編輯` });
      }
      const sized = store.get();
      check("400 則訊息 + 10 次 worldEdit 後 JSON < 1.6MB",
        JSON.stringify(sized).length < 1_600_000 && roomJsonBytes(sized) < 1_600_000,
        `len=${JSON.stringify(sized).length} bytes=${roomJsonBytes(sized)} snaps=${sized.snapshots.length}`);
      const snap = sized.snapshots.at(-1);
      check("快照不存 messages 陣列、只存 messageCount",
        snap.messageCount === 400 && !("messages" in JSON.parse(snap.state)));
      // rewind：訊息截到快照時長度（+1 為倒帶公告本身）
      seedMessages(store, 5);
      const rw = await runOp(store, "directorTools", { token, action: "rewind", snapshotId: snap.id });
      check("rewind 後 messages 截到快照時長度",
        rw.status === 200 && store.get().messages.length === snap.messageCount + 1
        && store.get().messages.at(-1).text.includes("倒帶")
        && !store.get().messages.some((m) => m.id.startsWith("seed-400")),
        `len=${store.get().messages.length}`);
      // 舊快照相容：無 messageCount、state 含 messages
      const legacy = clone(store.get());
      const legacyState = clone(legacy); delete legacyState.snapshots;
      legacyState.messages = legacyState.messages.slice(0, 3);
      legacy.snapshots.push({ id: "legacy-snap", at: new Date().toISOString(), label: "舊快照", auto: false, state: JSON.stringify(legacyState) });
      store.set(legacy);
      const rwLegacy = await runOp(store, "directorTools", { token, action: "rewind", snapshotId: "legacy-snap" });
      check("舊快照 rewind 用快照裡的 messages", rwLegacy.status === 200 && store.get().messages.length === 4);
      // 超大 data URI：fit 依序丟 auto 快照、換最舊圖（同圖一起換）、不丟錯
      const huge = "data:image/png;base64," + "A".repeat(1_700_000);
      const fitRoom = clone(store.get());
      fitRoom.snapshots = [
        { id: "auto-1", at: new Date().toISOString(), label: "auto", auto: true, messageCount: 0, state: "{}" },
        { id: "manual-1", at: new Date().toISOString(), label: "manual", auto: false, messageCount: 0, state: "{}" },
      ];
      fitRoom.sceneImages = [{ id: "sc1", at: "2026-01-01T00:00:00.000Z", kind: "scene", title: "舊圖", imageUrl: huge }];
      fitRoom.handouts = [{ id: "h1", at: "2026-01-01T00:00:00.000Z", title: "舊圖", imageUrl: huge, revealed: true }];
      fitRoom.messages = [{ id: "m1", at: "2026-01-01T00:00:00.000Z", author: "系統", kind: "scene", text: "舊圖", imageUrl: huge }];
      fitRoom.map = { ...fitRoom.map, imageUrl: huge };
      let fitOk = false, fitThrew = false;
      try { fitOk = fitRoomForStorage(fitRoom); } catch { fitThrew = true; }
      check("超大 data URI 存檔前換程序 SVG 不丟錯",
        fitOk && !fitThrew && roomJsonBytes(fitRoom) <= 1_600_000
        && fitRoom.sceneImages[0].imageUrl.startsWith("data:image/svg+xml")
        && fitRoom.handouts[0].imageUrl === fitRoom.sceneImages[0].imageUrl
        && fitRoom.messages[0].imageUrl === fitRoom.sceneImages[0].imageUrl
        && fitRoom.map.imageUrl === fitRoom.sceneImages[0].imageUrl
        && !fitRoom.snapshots.some((x) => x.id === "auto-1")
        && fitRoom.snapshots.some((x) => x.id === "manual-1"));
      // 無法瘦身（超大純文字）回 false，呼叫端回 507 而非 put 丟錯
      const stuck = clone(store.get());
      stuck.snapshots = []; stuck.sceneImages = []; stuck.handouts = [];
      stuck.messages = [{ id: "big", at: new Date().toISOString(), author: "DM", kind: "chat", text: "字".repeat(600_000) }];
      check("無法瘦身時 fit 回 false（507 路徑）", fitRoomForStorage(stuck) === false);
      // scene 並發：callImage await 期間插入的玩家訊息不遺失；同時兩個都計入 imageCalls
      const envImg2 = { ...env, IMAGE_PROVIDER: "openai-compatible", IMAGE_BASE_URL: "https://img.example.invalid/v1", IMAGE_MODEL: "img-model", IMAGE_API_KEY: "k" };
      const resolvers = [];
      globalThis.fetch = () => new Promise((res) => resolvers.push(() =>
        res(new Response(JSON.stringify({ data: [{ b64_json: "iVBORw0KGgo=" }] }), { headers: { "content-type": "application/json" } }))));
      const scene1 = runOp(store, "scene", { token, kind: "scene", prompt: "第一張" }, envImg2);
      for (let i = 0; i < 50 && resolvers.length < 1; i++) await new Promise((r) => setImmediate(r));
      check("scene callImage 前 imageCalls 已落盤", store.get().imageCalls.length === 1, `calls=${store.get().imageCalls.length}`);
      const concurrent = clone(store.get());
      concurrent.messages.push({ id: "scene-conc", at: new Date().toISOString(), author: "阿友", kind: "chat", text: "生圖期間的玩家訊息" });
      store.set(concurrent);
      const scene2 = runOp(store, "scene", { token, kind: "scene", prompt: "第二張" }, envImg2);
      for (let i = 0; i < 50 && resolvers.length < 2; i++) await new Promise((r) => setImmediate(r));
      resolvers.forEach((fn) => fn());
      const [sr1, sr2] = await Promise.all([scene1, scene2]);
      check("scene 期間並發訊息不遺失", sr1.status === 200 && sr2.status === 200
        && store.get().messages.some((m) => m.id === "scene-conc")
        && store.get().sceneImages.length >= 1, `sr=${sr1.status}/${sr2.status} scenes=${store.get().sceneImages.length} conc=${store.get().messages.some((m) => m.id === "scene-conc")} msgs=${store.get().messages.length}`);
      check("同時兩個 scene 都計入 imageCalls", store.get().imageCalls.length === 2, `calls=${store.get().imageCalls.length}`);
      // 圖片失敗保留已計入的 imageCalls（改程序圖）
      globalThis.fetch = async () => { throw new Error("圖片 API 掛了"); };
      const failScene = await runOp(store, "scene", { token, kind: "scene", prompt: "失敗圖" }, envImg2);
      check("圖片失敗保留 imageCalls 並改程序圖", failScene.status === 200
        && store.get().imageCalls.length === 3 && failScene.data.source === "procedural");
      // DM audit preState 只有 worldState；undo 不打回之後扣的 HP、還原 worldState、訊息文字正確
      const roomHp = clone(store.get());
      roomHp.characters = [{ id: "char-hp", name: "阿嵐", ownerId: roomHp.hostId, hp: 10, maxHp: 10, ac: 14, level: 1, xp: 0, equipmentItems: [], currency: { gp: 0 }, inventory: "" }];
      store.set(roomHp);
      await runOp(store, "directorTools", { token, action: "worldEdit", kind: "faction", op: "upsert", name: "undo 陣營", reputation: 1 });
      const dmAudit = store.get().actionAudit.at(-1);
      check("worldEdit preState 只存 worldState",
        dmAudit.source === "dm" && Object.keys(dmAudit.preState).join(",") === "worldState");
      const hurt = clone(store.get());
      hurt.characters[0].hp = 3;
      store.set(hurt);
      const undoDm = await runOp(store, "directorTools", { token, action: "undoAction" });
      check("undo DM 編輯不打回 HP、還原 worldState",
        undoDm.status === 200 && store.get().characters[0].hp === 3
        && !store.get().worldState.factions.some((f) => f.name === "undo 陣營")
        && store.get().messages.at(-1).text.startsWith("↩ 房主復原了上一次世界狀態編輯："));
      // intro context 不含目前地點 notes（forPlayers）；AI context 仍含
      await runOp(store, "directorTools", { token, action: "worldEdit", kind: "location", op: "upsert", name: "提要地點", discovered: true, notes: "DM-only-提要秘密" });
      const introLoc = store.get().worldState.locations.find((l) => l.name === "提要地點");
      await runOp(store, "directorTools", { token, action: "worldEdit", kind: "currentLocation", op: "upsert", currentLocationId: introLoc.id });
      check("worldStateContext forPlayers 不輸出 notes",
        !wsCtx2(store.get(), { forPlayers: true }).includes("DM-only-提要秘密")
        && wsCtx2(store.get()).includes("DM-only-提要秘密"));
      let introCtx = "";
      globalThis.fetch = async (url, opts) => { introCtx = JSON.parse(opts.body).context; return jsonRes("開場提要內容。"); };
      const manualIntro = await runOp(store, "recap", { token, action: "intro" });
      check("intro context 不含目前地點 notes", manualIntro.status === 200 && !introCtx.includes("DM-only-提要秘密"));
      // 非房主 view：NPC location 指向未發現地點 -> 空字串；已發現保留
      const view0 = await runOp(store, "view", { token });
      const npc0 = view0.data.room.npcs[0];
      await runOp(store, "directorTools", { token, action: "worldEdit", kind: "location", op: "upsert", name: "未發現巢穴", discovered: false });
      await runOp(store, "directorTools", { token, action: "worldEdit", kind: "npc", op: "upsert", npcId: npc0.id, alive: true, location: "未發現巢穴" });
      const joined2 = await runOp(store, "join", { displayName: "防洩漏朋友" });
      const friendView2 = await runOp(store, "view", { token: joined2.data.token });
      check("非房主 view 未發現地點的 NPC location 為空字串",
        friendView2.data.room.worldState.npcs[npc0.id].location === "");
      await runOp(store, "directorTools", { token, action: "worldEdit", kind: "npc", op: "upsert", npcId: npc0.id, alive: true, location: "提要地點" });
      const friendView3 = await runOp(store, "view", { token: joined2.data.token });
      check("非房主 view 已發現地點的 NPC location 保留",
        friendView3.data.room.worldState.npcs[npc0.id].location === "提要地點");
    }
    globalThis.fetch = realFetch;
  }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
