// DND 線上跑團 — 公網版 Worker
// 房間狀態存 Durable Object（每房一個 DO，SQLite-backed storage）。
// 本地測試 / 無 DO binding 時退回 in-memory（僅供開發，正式部署必須綁 DO）。
// 環境變數（Cloudflare Worker > Settings > Variables and Secrets / Bindings）：
//   Secrets: AI_API_KEY, SESSION_SECRET, TTS_API_KEY
//   Plain vars: AI_PROVIDER (openai-compatible | n8n-webhook), AI_BASE_URL, AI_MODEL,
//     N8N_AI_WEBHOOK_URL, PUBLIC_BASE_URL, ALLOWED_ORIGINS, MAX_PLAYERS_PER_ROOM,
//     ROOM_TTL_DAYS, AI_MAX_TOKENS, AI_TEMPERATURE, TURN_AUTO_MIN_INTERVAL_MS（自動推進最小間隔，預設 5000）,
//     TTS_PROVIDER (browser | edge-tts | fish-audio | openai-compatible), TTS_BASE_URL,
//     TTS_MODEL, TTS_VOICE_ID, TTS_FORMAT
//   Binding: ROOMS (Durable Object)、ACCOUNTS (KV，帳號/歷史/成就，選配；未綁定時帳號功能停用)
// AI 未設定時 /api/.../ai 回 501 + 設定狀態，不假裝 AI 已接通。金鑰絕不進前端。
// 注意：plain vars 只在 Dashboard 設定，wrangler.toml 不放 [vars] 且 keep_vars=true，
// 否則部署會覆寫 Dashboard 設定。未設定變數時以下預設生效：
// AI_PROVIDER=openai-compatible、TTS_PROVIDER=browser、TTS_FORMAT=mp3、
// MAX_PLAYERS_PER_ROOM=12、ROOM_TTL_DAYS=30、AI_MAX_TOKENS=800、AI_TEMPERATURE=0.8。

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_AI_PER_HOUR = 30;
const TURN_AUTO_MIN_INTERVAL_MS = 5000; // 自動推進最小間隔（env TURN_AUTO_MIN_INTERVAL_MS 可覆寫，0=不限）
const MAX_TTS_PER_HOUR = 60;
const MAX_TTS_TEXT = 1000;
const MAX_IMAGE_PER_HOUR = 10;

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

export const SCENARIO_THEMES = {
  "mistbell-harbor": { name:"霧港青灰", accent:"#1f4a4d", accent2:"#2e6b6e", deep:"#10292c", parchment:"#eef0dc", parchment2:"#f7f6e6", parchment3:"#dde3c8", gold:"#b8a86a", gold2:"#8f7f4a", goldlight:"#e6ddae", ink:"#1c2422" },
  "sunken-sun-tomb": { name:"沉日沙金", accent:"#8a4b12", accent2:"#b06a1e", deep:"#3d2008", parchment:"#f7ead0", parchment2:"#fdf3dc", parchment3:"#eed3a3", gold:"#c9ad6a", gold2:"#a8894a", goldlight:"#f0d9a0", ink:"#2a1c0e" },
  "hollowmere-manor": { name:"空湖紫灰", accent:"#4a2c4d", accent2:"#6b4066", deep:"#241226", parchment:"#f1e8dc", parchment2:"#faf2e4", parchment3:"#e2d2c4", gold:"#b09a72", gold2:"#8a7656", goldlight:"#e4d4b4", ink:"#241a24" },
  "skywhale-heist": { name:"雲鯨靛藍", accent:"#2c3a6b", accent2:"#42569c", deep:"#141c3a", parchment:"#eef0e2", parchment2:"#f8f6e8", parchment3:"#d9dec4", gold:"#c9ad6a", gold2:"#a8894a", goldlight:"#f0e2ae", ink:"#1a2033" },
  "frostfall-north": { name:"霜落冰藍", accent:"#1d4e6b", accent2:"#2e749c", deep:"#0d2a3d", parchment:"#edf2ea", parchment2:"#f7faf2", parchment3:"#d3e0d8", gold:"#a8b8a0", gold2:"#7d8f76", goldlight:"#dfead8", ink:"#16242c" },
  "verdant-temple": { name:"翠蔓叢林", accent:"#2c5a2a", accent2:"#3f7d3a", deep:"#142e12", parchment:"#f2eed6", parchment2:"#faf6e2", parchment3:"#e0dcb4", gold:"#c2a85e", gold2:"#9c8646", goldlight:"#ecdfa8", ink:"#1e2a18" },
  "clockwork-city": { name:"齒輪銅鏽", accent:"#6b3a1d", accent2:"#96522a", deep:"#2e1a0d", parchment:"#f5ead8", parchment2:"#fcf3e2", parchment3:"#e8d3b4", gold:"#c98a4a", gold2:"#a06a34", goldlight:"#f0d2a0", ink:"#2a1e12" },
  "fey-carnival": { name:"妖精嘉年華", accent:"#7a2a5e", accent2:"#a03a7d", deep:"#38122c", parchment:"#f7ecdc", parchment2:"#fdf4e6", parchment3:"#ecd8c8", gold:"#d4a85e", gold2:"#b08644", goldlight:"#f4dfae", ink:"#2c1826" },
};
export function themeForScenario(id){ return SCENARIO_THEMES[id] || SCENARIO_THEMES["mistbell-harbor"]; }
// ---- 原創劇本目錄（SRD 相容；player 為玩家可見，dm 僅房主可見）----
export const SCENARIOS = [
  {
    id: "mistbell-harbor", title: "霧汐港與沉鐘", genre: "海岸懸疑", tone: "潮濕、陰鬱、帶一點溫情",
    level: "1–3 級", party: "3–5 人", duration: "2–3 小時",
    playerHandout: "霧汐港是座靠潮汐吃飯的小港。三年前港外沉了一口鑄鐘，之後每逢大霧，港裡就有人聽見鐘聲，聽見的人會忘記自己剛才要去哪。昨夜，守燈人老陶失蹤了，燈塔的燈卻還亮著——只是光是往海裡照的。鎮長請你們在今晚漲潮前查清楚。",
    acts: [
      { name: "第一幕・霧裡的港", player: "在港邊打聽老陶的去向，檢查燈塔與碼頭的異常。", dm: "DM-ONLY-MISTBELL：線索：碼頭木樁有新鮮的濕腳印往海裡走；酒館老闆娘記得老陶買了三份晚餐；燈塔樓梯有海草，但門是從裡面閂上的。遭遇（可選）：2 隻霧鰻（原創生物，AC 12、HP 11、咬擊 +4，1d6+2）從排水溝竄出。" },
      { name: "第二幕・退潮的石階", player: "退潮時港外露出一道石階，通往沉鐘所在的礁洞。", dm: "石階濕滑（敏捷豁免 DC 12，失敗滑倒受 1d6 傷害）。礁洞壁上有潮汐刻痕，記錄著『鐘響三次，霧就記住一個名字』。老陶被困在洞內結界後，神智清醒但說不出自己的名字。" },
      { name: "第三幕・沉鐘", player: "沉鐘半埋在礁洞深處，霧正從鐘口往外湧。", dm: "抉擇：敲鐘（全員感知豁免 DC 13，成功者想起被霧偷走的記憶，霧退散）、封鐘（智力（奧秘）DC 14 連續成功 2 次，期間霧鰻增援）、或帶老陶逃離（鐘聲追隨，留下續集鉤子）。獎勵建議：每人 300 XP、謝禮 150 gp、老陶的手繪潮汐圖。" },
    ],
    npcs: [
      { name: "老陶（守燈人）", player: "守了燈塔四十年的老人，記性極好，唯獨不記得自己昨夜做了什麼。", dm: "他自願用名字換霧退三年；救他的方法是讓三個記得他的人同時喊他的全名陶守潮。" },
      { name: "阿葵（酒館老闆娘）", player: "消息靈通，免費請冒險者喝薑茶，條件是講一個外地故事。", dm: "她聽過鐘聲，忘記的是亡夫的臉；若玩家幫她想起，她會交出老陶寄放的鑰匙。" },
      { name: "鎮長羅衡", player: "急著在漲潮前結案，願意付謝禮，但不希望消息傳到鄰港。", dm: "他年輕時參與沉鐘，怕真相曝光；可用魅力（說服）DC 13 逼他說出沉鐘位置。" },
    ],
    locations: [
      { name: "燈塔", player: "燈光往海裡照，樓梯有海草，門從裡面閂上。", dm: "窗台有三份未拆的晚餐，暗示老陶在等『霧裡的客人』。" },
      { name: "退潮石階", player: "只在退潮時出現的石階，通往礁洞。", dm: "石階刻著潮汐表，讀懂者（智力 DC 12）可預知霧的漲退。" },
      { name: "沉鐘礁洞", player: "半埋的鑄鐘，霧從鐘口湧出。", dm: "鐘內刻著歷任守燈人的名字，最後一個位置空著。" },
    ],
    encounters: [
      { name: "排水溝霧鰻", player: "霧裡竄出的滑溜生物，咬人後鑽回霧中。", dm: "2 隻霧鰻（AC 12、HP 11、咬擊 +4，1d6+2）；被火光照到時攻擊劣勢。" },
      { name: "忘名霧牆", player: "霧牆擋住礁洞入口，靠近就想不起自己要做什麼。", dm: "感知豁免 DC 12，失敗者忘記當前目標一輪；說出同伴名字可給予優勢。" },
    ],
    hooks: [
      { player: "老陶失蹤前買了三份晚餐——另外兩份是給誰的？", dm: "給霧裡兩位前任守燈人的亡魂，他們是談判對象而非敵人。" },
      { player: "鄰港的商船說，霧汐港的燈昨夜照出了一條不存在的航道。", dm: "航道通往沉鐘的鑄造地，可接續集《鑄鐘師的遺囑》。" },
    ],
  },
  {
    id: "sunken-sun-tomb", title: "沉日王陵與九道影門", genre: "沙漠古墓探索", tone: "乾燥、莊嚴、機關與抉擇",
    level: "3–5 級", party: "3–6 人", duration: "3–4 小時",
    playerHandout: "沙海中央每逢日食會露出一座倒置的金字塔尖。商隊嚮導說，沉日王把王冠與影子一起埋了進去；三天前，一支探險隊進去後只回來一隻駱駝，鞍上綁著一面寫滿警告的銅鏡。你們受雇在下一次日食結束前，把探險隊的測繪圖帶出來——或者把人帶出來。",
    acts: [
      { name: "第一幕・鏡面沙丘", player: "穿越會反射人影的沙丘，找到倒置塔尖的入口與探險隊營地。", dm: "DM-ONLY-SUNKEN-SUN：沙丘反射的是『慢一拍的影子』；跟影子對視（感知 DC 13 失敗）會被影子先一步走進王陵，之後機關都像被預知。營地日誌顯示探險隊共五人，隊長故意留下銅鏡警告『不要數門』。" },
      { name: "第二幕・九道影門", player: "王陵內有九道一模一樣的石門，每道門後傳來不同的聲音：水聲、鐘聲、哭聲、風聲……", dm: "只有三道是真門（水、風、寂靜），其餘是影門：推開會複製推門者的影子成為敵人（用其能力值，HP 半）。智力（調查）DC 14 可從門縫灰塵判斷真門；數門超過九次會觸發流沙陷阱（敏捷 DC 13，2d6 傷害並被掩埋需救援）。" },
      { name: "第三幕・無影王座", player: "墓室中央，王冠懸在王座上方，探險隊被困在影子的牢籠裡。", dm: "沉日王的影子守衛王冠（原創敵人：AC 15、HP 45、影刃 +6，1d8+3 黯蝕；強光下攻擊劣勢）。抉擇：奪冠（影子附身奪冠者，續集鉤子）、以鏡換冠（用銅鏡反射日食光封印影子，探險隊獲救）、或只救人撤退（王陵再度沉沒，測繪圖成為下次鑰匙）。獎勵：每人 600 XP、測繪圖、王陵陪葬的星圖寶石（250 gp）。" },
    ],
    npcs: [
      { name: "嚮導薩米拉", player: "沙漠商隊嚮導，只送你們到塔尖，絕不進王陵，理由是『我影子欠它錢』。", dm: "她祖先是守陵人，知道真門口訣『聽水、聞風、敬寂靜』，需好感或 50 gp 才肯說。" },
      { name: "探險隊長賀蘭", player: "被困在影籠裡，仍冷靜地記錄每一次日食的時間。", dm: "她已摸清影子弱點：強光與真名；救出後她會把測繪圖副本交給隊伍。" },
      { name: "銅鏡裡的聲音", player: "銅鏡偶爾映出不屬於任何人的臉，低聲報出倒數。", dm: "那是沉日王的影子在試探；回答它問題三次，它就能借回答者的聲音開門。" },
    ],
    locations: [
      { name: "鏡面沙丘", player: "沙面如鏡，影子總是慢一拍。", dm: "在此休息會夢見王陵地圖，但醒來影子會短一截（敘事效果）。" },
      { name: "九門迴廊", player: "九道石門，門後聲音各異。", dm: "真門：水聲、風聲、完全寂靜；其餘為影門。" },
      { name: "無影王座室", player: "王冠懸空，室內沒有任何影子——除了你們的。", dm: "王座下藏著日食計時沙漏，翻轉它可延長停留十分鐘。" },
    ],
    encounters: [
      { name: "影子複製體", player: "推開影門的人，會看見自己的影子站起來。", dm: "複製體用原角色攻擊加值，HP 為其一半，強光下每輪受 1d6 光耀傷害。" },
      { name: "流沙陷阱", player: "地面忽然變成流動的沙。", dm: "敏捷豁免 DC 13，失敗受 2d6 傷害並被困，需同伴力量檢定 DC 12 拉出。" },
      { name: "沉日王之影", player: "沒有臉的王影，手持影刃守護王冠。", dm: "AC 15、HP 45、影刃 +6（1d8+3 黯蝕）；被銅鏡反射的日光照中時定身一輪。" },
    ],
    hooks: [
      { player: "回來的駱駝鞍上，除了銅鏡還有一袋不屬於沙漠的海鹽。", dm: "暗示王陵與霧汐港沉鐘同源：都是『用名字/影子換平安』的古老交易。" },
      { player: "測繪圖邊緣畫著第十道門，但王陵只有九道。", dm: "第十道門在日食全食的瞬間出現在王座後，通往續集《第十門後的日出》。" },
    ],
  },
  {
    id: "hollowmere-manor", title: "空湖莊園的第十三位客人", genre: "哥德懸疑／社交推理", tone: "優雅、詭譎、以談判代替戰鬥",
    level: "2–4 級", party: "3–5 人", duration: "2–3 小時",
    playerHandout: "空湖莊園每十年舉辦一次『歸鄉宴』，邀請離鄉的遊子回來吃一頓飯。今年邀請函多寄了一封，收件人寫著你們的名字——但你們從未住過空湖鎮。管家說，宴席必須湊滿十三位客人，少一位，莊園就『不完整』。你們抵達時，其他十二位客人已經入座，而且每個人都說：自己是被多寄的那一封邀請來的。",
    acts: [
      { name: "第一幕・入席", player: "與十二位客人寒暄，查明各自的來歷與邀請函的差異。", dm: "DM-ONLY-HOLLOWMERE：十二位客人中有十一位是莊園記憶凝成的『回聲』，只有一位是真人（老郵差，十年前誤投了邀請函）。分辨方法：回聲說不出邀請函背面的字、沒有影子、餐具不會留下指紋。社交檢定 DC 12–14 逐步揭露。" },
      { name: "第二幕・莊園的規矩", player: "晚宴開始，管家宣讀規矩：不可離席、不可說謊、不可拒絕主人的提問。", dm: "規矩是莊園的束縛法術：違反者感知豁免 DC 13，失敗者被迫坐回並遺忘剛才的念頭。主人『空湖夫人』只以畫像與聲音出現，她在挑選一位客人留下來當第十三位『家人』，被選中者將成為下一個十年的回聲。" },
      { name: "第三幕・第十三把椅子", player: "主菜上桌，第十三把椅子自己滑了出來，夫人請你們推薦一位客人入座。", dm: "抉擇：推薦回聲（它會微笑入座，宴席圓滿，但真人老郵差被留下）、揭穿真相（全員魅力豁免 DC 14，成功則回聲消散、莊園沉睡，夫人留下詛咒鉤子）、或自願入座一人（該角色獲得『空湖家人』印記與莊園鑰匙，成為續集核心）、或找出夫人的真名（書房族譜，智力 DC 15）喊名解除束縛。獎勵：每人 450 XP、莊園銀器謝禮、老郵差的未投信件束（劇情道具）。" },
    ],
    npcs: [
      { name: "管家默先生", player: "禮貌得無可挑剔，記得每位客人十年前的口味。", dm: "他是第一位回聲，渴望被揭穿以獲得解脫；私下會給暗示。" },
      { name: "老郵差阿伯", player: "十二位客人中最緊張的一位，不停摸口袋裡的信。", dm: "唯一真人，十年前誤投邀請函導致一位客人沒來，莊園因此『不完整』至今。" },
      { name: "空湖夫人", player: "只見畫像與聲音，說話如晚宴主持人般溫柔。", dm: "真名寫在書房族譜最後一頁：沈空湖。她不是惡意，只是寂寞到把記憶做成客人。" },
    ],
    locations: [
      { name: "宴會廳", player: "長桌十三個座位，燭光永遠不晃。", dm: "第十三把椅子會自己移動到被夫人注視的人身後。" },
      { name: "畫像廊", player: "歷代家人的畫像，每幅都少了一個人。", dm: "數畫像人數可發現少的那位正是老郵差誤投的客人。" },
      { name: "書房", player: "族譜、未寄出的信、十年前的菜單。", dm: "族譜最後一頁寫著夫人真名與解除束縛的方法。" },
    ],
    encounters: [
      { name: "規矩束縛", player: "想離席或說謊時，身體先一步坐了回去。", dm: "感知豁免 DC 13；連續成功兩次者可短暫離席探索莊園。" },
      { name: "回聲的質問", player: "客人輪流向你們提問，問題越來越私密。", dm: "魅力（表演/說服）DC 12–14；答得真誠可獲得回聲的好感與線索。" },
    ],
    hooks: [
      { player: "邀請函背面有一行小字：『請帶一位你想念的人來。』", dm: "若玩家說出想念的人的名字，該回聲客人會短暫變成那個人的模樣，給予關鍵提示。" },
      { player: "老郵差口袋裡的信，收件人是十年前的你們。", dm: "信中是警告與莊園地圖，拆信時機由玩家決定，適合續集開場。" },
    ],
  },
  {
    id: "skywhale-heist", title: "雲鯨背上的午夜拍賣會", genre: "天空島／空中飛船劫案", tone: "輕快、華麗、計畫與即興",
    level: "4–6 級", party: "3–6 人", duration: "3–4 小時",
    playerHandout: "每年最長的夜晚，雲鯨『慢吞吞』會浮上雲海，背上的拍賣會只賣一件東西：今年是『明天的一小時』——買下它的人，明天將多出一小時，代價是今晚少睡一小時。僱主請你們不是去買，而是去偷：把那一小時偷回來，因為它本來是從整座城市的人夢裡一點一點借走的。拍賣會守衛森嚴，但規矩只有一條：不許在雲鯨背上打架，吵醒它，大家一起掉下去。",
    acts: [
      { name: "第一幕・登上雲鯨", player: "以賓客、樂手或侍者身分混上雲鯨，摸清拍賣廳、寶庫與守衛輪班。", dm: "DM-ONLY-SKYWHALE：混入檢定（魅力/敏捷 DC 13）決定起始身分與可活動區域。守衛隊長是退役海盜，認錢不認人；拍賣師是隻會說話的渡鴉，愛聽笑話。雲鯨的鼾聲是天然掩護：每輪擲 d6，5–6 時所有隱匿檢定有優勢。" },
      { name: "第二幕・拍賣與調包", player: "『明天的一小時』被裝在沙漏裡展示，競標開始，你們的計畫必須在落槌前完成。", dm: "沙漏真品在寶庫，展示的是贗品；寶庫門需兩把鑰匙（守衛隊長與拍賣師各一）或盜賊工具 DC 16。競標環節用社交檢定拖延時間，每成功一次多一輪行動。被發現時守衛只會驅逐不會攻擊（怕吵醒雲鯨），但會把人丟進『醒酒籠』吊在鯨側。" },
      { name: "第三幕・把時間還給城市", player: "得手後必須在雲鯨下沉前離開，並決定那一小時的去向。", dm: "抉擇：歸還城市（全城人今晚多睡一小時，僱主付雙倍酬勞）、自己留用（隊伍獲得『額外一小時』劇情資源，城市繼續被借夢）、或賣給最高出價者（巨額金幣，但渡鴉拍賣師會記仇，續集鉤子）。逃離需駕駛滑翔翼（敏捷 DC 13）或說服雲鯨噴水送客（動物 handling DC 14）。獎勵：每人 700 XP、酬勞 400 gp、渡鴉的羽毛信物。" },
    ],
    npcs: [
      { name: "渡鴉拍賣師呱先生", player: "西裝筆挺的渡鴉，落槌前必講一個冷笑話。", dm: "它知道沙漏是借來的時間，立場中立；講贏它的笑話（魅力 DC 14）可換一把鑰匙的線索。" },
      { name: "守衛隊長羅莎", player: "退役海盜，巡邏時哼著船歌，口袋裡總有骰子。", dm: "可被賭局拖住：贏她三局骰子（對抗檢定）她會『剛好』去巡邏另一邊。" },
      { name: "僱主『守夜人』", player: "只以紙條聯絡，從不露面，酬勞先付一半。", dm: "他是城市鐘樓的守鐘人，那一小時是他年輕時借給雲鯨的，現在想贖回給臨終的妻子。" },
    ],
    locations: [
      { name: "雲鯨背脊花園", player: "雲霧做成的花園，賓客在此寒暄，腳下是鯨魚溫暖的背。", dm: "花園的雲椅會記住坐過的人的夢，坐下可窺見他人夢境片段（線索來源）。" },
      { name: "拍賣廳", player: "水晶穹頂下，沙漏在台上發光。", dm: "穹頂可開啟通往寶庫通風道，敏捷（特技）DC 13 可攀爬。" },
      { name: "寶庫與醒酒籠", player: "寶庫門有兩把鎖；鯨側吊著關醉客的籠子。", dm: "醒酒籠的鎖很鬆（盜賊工具 DC 10），被關者反而能從鯨側接近寶庫窗。" },
    ],
    encounters: [
      { name: "守衛巡邏", player: "守衛提著燈籠走過，鼾聲忽大忽小。", dm: "隱匿對抗察覺；被發現先警告驅逐，第二次才關醒酒籠。" },
      { name: "競標拖延戰", player: "出價聲此起彼落，落槌隨時可能敲下。", dm: "每輪社交檢定 DC 13，成功延後落槌一輪；失敗則價格翻倍、賓客起疑。" },
      { name: "雲鯨翻身", player: "整座拍賣會忽然傾斜，酒杯滑向一邊。", dm: "全員敏捷豁免 DC 12，失敗者滑到牆邊並暴露位置；成功者可趁亂行動。" },
    ],
    hooks: [
      { player: "賓客名單上有一位客人，名字欄寫著『明天』。", dm: "那是時間本身的人形化身，它來看看誰會買走它的一小時，態度好奇而非敵對。" },
      { player: "雲鯨的夢話裡反覆出現一座沉鐘的聲音。", dm: "與《霧汐港與沉鐘》跨劇本彩蛋：雲鯨曾在霧汐港上空睡過。" },
    ],
  },
  {
    id: "frostfall-north", title: "霜落北境與不熄的爐火", genre: "極地生存／護送", tone: "寒冷、堅韌、人情暖意",
    level: "2–4 級", party: "3–5 人", duration: "2–4 小時",
    playerHandout: "北境的冬天提前一個月降臨，雪原驛站的爐火是方圓百里唯一的暖。昨夜爐火無故熄滅，驛站主人說：爐心裡沉睡著一位『借火的客人』，每十年要收一次利息。今年的利息，是一段關於溫暖的記憶。你們護送的商隊被暴風雪困在驛站，必須在爐火徹底冷卻前，決定拿什麼來付。",
    acts: [
      { name: "第一幕・熄滅的爐", player: "檢查驛站、安撫商隊，在暴風雪中找尋燃料與線索。", dm: "DM-ONLY-FROSTFALL：爐心客人是百年前凍死在門外的旅人殘響，它只想要有人記得它的名字。線索：驛站牆上刻著歷任主人的名字，最早一個被刮掉；商隊貨物中有南方香料，燃燒可暫時續火。生存檢定：體質豁免 DC 12 抵禦寒冷，失敗累積疲勞敘事。" },
      { name: "第二幕・雪原的客人", player: "暴風雪中有人敲門，門外站著與你們長得一模一樣的人。", dm: "敲門者是爐火熄滅後寒氣凝成的『冷影』，複製開門者的外貌與聲音，但說不出溫暖的記憶。社交/洞悉 DC 13 分辨；戰鬥時冷影 AC 13、HP 22、寒觸 +4（1d6+2 寒冷），靠近爐火殘燼時攻擊劣勢。" },
      { name: "第三幕・利息", player: "爐心傳來聲音，開價：一段溫暖的記憶，換一冬的火。", dm: "抉擇：自願獻出一段記憶（角色忘記一段往事，爐火重燃且更旺，驛站主人贈謝禮）、找回旅人真名（調查驛站舊帳本 DC 14，喊名後客人安息，爐火成為普通火焰需人力維護）、或強行點火（奧秘 DC 15，成功續火一夜但客人記仇，續集鉤子）。獎勵：每人 450 XP、北境商隊通行證、保暖斗篷。" },
    ],
    npcs: [
      { name: "驛站主人瑪格", player: "六十歲的北境女人，說話簡短，煮的湯能讓人忘記寒冷。", dm: "她知道真名寫在舊帳本裡，但祖訓禁止她自己翻；玩家提出她才會拿出來。" },
      { name: "商隊領隊阿徹", player: "急著趕路的年輕商人，貨物是南方的香料與布匹。", dm: "他願意獻出記憶換火，但他要獻的是亡母的臉——玩家可勸阻或代付。" },
      { name: "借火的客人", player: "爐心裡的聲音，禮貌、疲憊，像很久沒人跟它說話。", dm: "真名：伊凡・雪松。百年前凍死在驛站門外，爐火收留了它。" },
    ],
    locations: [
      { name: "雪原驛站", player: "石木建築，爐火熄滅後室內比室外還冷。", dm: "牆上刻名、舊帳本、香料貨物都在此。" },
      { name: "暴風雪雪原", player: "能見度不到十呎，風聲像有人在喊名字。", dm: "外出每小時體質豁免 DC 12；雪下埋著百年前旅人的行囊（線索）。" },
      { name: "爐心", player: "爐膛深處有一點不肯熄滅的藍色火星。", dm: "對火星說話可與客人談判；它聽得懂真誠，謊言會讓火星變小。" },
    ],
    encounters: [
      { name: "冷影敲門", player: "門外的人和你長得一模一樣，只是笑容慢了半拍。", dm: "冷影 AC 13、HP 22、寒觸 +4（1d6+2 寒冷）；說出溫暖記憶可使其退散。" },
      { name: "暴風雪", player: "風雪吞沒道路，連聲音都被凍住。", dm: "體質豁免 DC 12，失敗疲勞敘事；生火/香料可給予優勢。" },
    ],
    hooks: [
      { player: "驛站牆上最早的主人名字被刮掉了，刮痕還很新。", dm: "是瑪格年輕時刮的，她怕客人被喊名後離開，驛站就沒火了。" },
      { player: "商隊貨物清單上有一項：『給北境的春天』，箱子是空的。", dm: "箱子裡裝的是南方的種子與一封信，續集《北境的春天》鉤子。" },
    ],
  },
  {
    id: "verdant-temple", title: "翠蔓神殿與會說話的雨", genre: "叢林神殿探索", tone: "潮濕、神秘、自然的幽默",
    level: "3–5 級", party: "3–6 人", duration: "3–4 小時",
    playerHandout: "叢林深處的雨會說話——至少嚮導是這麼說的。雨聲裡混著人聲，說的是失蹤探險隊的名字。翠蔓神殿的大門被藤蔓封了三百年，昨夜藤蔓自己讓開了一條路，門口放著一雙還濕著的靴子。你們受雇進去把探險隊帶出來，嚮導只送到門口，並提醒：神殿裡不要回答雨的問題。",
    acts: [
      { name: "第一幕・雨的問題", player: "穿越叢林抵達神殿，雨聲不斷提問。", dm: "DM-ONLY-VERDANT：雨是神殿守護靈的聲音，回答問題者（感知豁免 DC 13 失敗）會被雨記住名字，之後幻聽加重。探險隊靴子是隊長的，腳印往內不往外。叢林遭遇：2 隻藤蔓獵手（原創，AC 12、HP 16、藤鞭 +4，1d6+2 並束縛 DC 12 掙脫）。" },
      { name: "第二幕・倒生花園", player: "神殿內是倒著生長的花園，花開在天花板，雨從地面往上落。", dm: "重力局部顛倒：移動需敏捷 DC 12，失敗漂浮一輪。探險隊被困在花苞裡沉睡，夢見自己還在探險；喚醒需說出他們的名字或敲響神殿銅鈴（鈴在花園中央，由藤蔓巨像守護，AC 14、HP 40、重擊 +5，1d10+3）。" },
      { name: "第三幕・雨的答案", player: "守護靈現身，開價：回答它一個問題，換所有人離開。", dm: "問題是『你們為什麼來』——誠實回答（DM 判斷）即放行並贈禮；說謊或拒絕則藤蔓封門，需戰鬥或奧秘 DC 15 解封。探險隊醒來後不記得被困，只記得做了一個很長的雨天的夢。獎勵：每人 600 XP、雨聲貝殼（聽雨聲的魔法小物）、探險隊地圖。" },
    ],
    npcs: [
      { name: "嚮導帕魯", player: "叢林嚮導，雨衣是用大葉子縫的，堅決不進神殿。", dm: "他年輕時回答過雨的問題，至今雨天會聽見自己的名字；他知道銅鈴的位置。" },
      { name: "探險隊長賽琳", player: "沉睡在花苞裡，表情安詳，手裡還握著測繪筆。", dm: "她的夢境可被進入（奧秘 DC 13），夢裡她已找到神殿寶藏——那是守護靈給的安慰。" },
      { name: "雨之守護靈", player: "聲音如雨，形態是水與藤蔓編成的人形。", dm: "它不惡意，只是寂寞三百年，想知道外面的人為什麼而來。" },
    ],
    locations: [
      { name: "藤蔓大門", player: "藤蔓讓開的路，門口一雙濕靴子。", dm: "靴子裡有一張紙條：『不要回答雨』，是隊長留的。" },
      { name: "倒生花園", player: "花開在天花板，雨往上落。", dm: "重力顛倒區、沉睡花苞、銅鈴與藤蔓巨像在此。" },
      { name: "雨聲大廳", player: "大廳中央的水池倒映著不屬於這裡的天空。", dm: "守護靈在此現身談判；水池可看見探險隊的夢。" },
    ],
    encounters: [
      { name: "藤蔓獵手", player: "藤蔓忽然活了過來，纏向腳踝。", dm: "2 隻藤蔓獵手 AC 12、HP 16、藤鞭 +4（1d6+2，束縛 DC 12 掙脫）；火焰傷害加倍。" },
      { name: "藤蔓巨像", player: "花園中央的巨像睜開眼睛，守護銅鈴。", dm: "AC 14、HP 40、重擊 +5（1d10+3）；只攻擊靠近銅鈴者，退開即停手。" },
    ],
    hooks: [
      { player: "雨聲裡偶爾混著鐘聲，嚮導說那不是叢林的聲音。", dm: "跨劇本彩蛋：雨記得霧汐港的沉鐘，守護靈與沉鐘同源。" },
      { player: "探險隊地圖上標著神殿下方還有第二層。", dm: "續集《雨下之城》鉤子，入口在水池底。" },
    ],
  },
  {
    id: "clockwork-city", title: "齒輪城與停擺的一分鐘", genre: "機械城市懸疑", tone: "精密、荒謬、時間壓力",
    level: "4–6 級", party: "3–6 人", duration: "3–4 小時",
    playerHandout: "齒輪城的一切都按時刻表運行：麵包出爐、雨水落下、甚至笑聲都有排程。今早全城停擺了一分鐘——只有一分鐘，但那一分鐘裡發生的事，沒有任何紀錄。市政廳請你們查清那一分鐘，因為鐘樓的齒輪少了一顆，而少掉的那顆，正是全城最重要的一顆：『明天』的齒輪。",
    acts: [
      { name: "第一幕・停擺的一分鐘", player: "訪談市民，拼湊停擺時各自的記憶。", dm: "DM-ONLY-CLOCKWORK：市民記憶互相矛盾，因為那一分鐘被『借走』了。線索：麵包師記得烤了兩次同一爐麵包；巡警的紀錄本多了一頁空白；鐘樓學徒口袋裡有一顆不屬於任何鐘的齒輪。調查/洞悉 DC 13 拼湊時間線。" },
      { name: "第二幕・鐘樓內部", player: "進入鐘樓，在巨大的齒輪間攀爬調查。", dm: "齒輪平台移動需敏捷 DC 13；自動守衛（原創構裝，AC 15、HP 30、重擊 +5，1d8+3）把闖入者當成故障零件。學徒坦承：他借走一分鐘，是為了讓病重的妹妹多活一分鐘——但齒輪被『時間商人』掉包了。" },
      { name: "第三幕・明天的齒輪", player: "時間商人在鐘樓頂層等你們，開價販售那一分鐘。", dm: "商人不要金幣，要『一段無聊的下午』或『一次遲到的藉口』。抉擇：交易（付出敘事代價，齒輪歸位）、搶奪（戰鬥，商人會倒轉一輪時間）、或說服學徒坦白（全城原諒，市政廳赦免，齒輪由市民共同的記憶鑄回）。獎勵：每人 700 XP、齒輪城榮譽市民徽章、懷錶（每天一次重擲先攻的敘事道具）。" },
    ],
    npcs: [
      { name: "鐘樓學徒小齒", player: "十六歲學徒，手指總沾著機油，說話比時刻表還準。", dm: "他借走一分鐘救妹妹，妹妹因此多活了一分鐘並等到醫生；他愧疚但不後悔。" },
      { name: "時間商人", player: "穿著過時禮服的人，影子比本人慢三秒。", dm: "它收集被借走的時間，弱點是『準時』：約定時間分秒不差地赴約，它必須守約。" },
      { name: "市政廳書記官", player: "說話像讀時刻表，私下卻偷偷寫詩。", dm: "她的詩寫的就是停擺的那一分鐘，她記得全部——因為她當時在寫詩，沒看鐘。" },
    ],
    locations: [
      { name: "時刻表廣場", player: "全城最大的鐘與公告欄，市民按表活動。", dm: "公告欄上停擺那天的時刻表被撕掉一角。" },
      { name: "鐘樓齒輪間", player: "巨型齒輪緩緩轉動，平台隨齒輪升降。", dm: "攀爬與自動守衛在此；缺齒的位置形狀像一顆心。" },
      { name: "鐘樓頂層", player: "俯瞰全城，風裡有齒輪的聲音。", dm: "時間商人在此交易；日落時分是它的營業時間。" },
    ],
    encounters: [
      { name: "自動守衛", player: "銅製守衛舉起手臂，胸口寫著『故障排除』。", dm: "AC 15、HP 30、重擊 +5（1d8+3）；出示市政廳許可或修復它胸口的齒輪（工具 DC 14）可停機。" },
      { name: "時間倒轉", player: "商人打了個響指，剛才的一輪重來了。", dm: "戰鬥中商人可倒轉一輪（所有人位置/HP 回到上一輪開始），每場一次；玩家記得發生過。" },
    ],
    hooks: [
      { player: "書記官的詩裡寫著停擺一分鐘裡，她看見全城人同時抬頭。", dm: "那一分鐘全城人其實都醒著，只是被借走後忘了；詩是唯一紀錄。" },
      { player: "缺齒的位置形狀像一顆心，學徒妹妹的病歷上畫著同樣的形狀。", dm: "續集鉤子：妹妹的心跳與鐘樓同步，她是下一任守鐘人。" },
    ],
  },
  {
    id: "fey-carnival", title: "妖精嘉年華與遺失的笑聲", genre: "妖精荒野嘉年華", tone: "繽紛、詭譎、歡樂中帶刺",
    level: "2–5 級", party: "3–6 人", duration: "2–4 小時",
    playerHandout: "嘉年華只在月圓夜出現，門票不要錢，只要一個笑話。鎮上孩子們去了一趟，回來後再也笑不出來——他們的笑聲被嘉年華收走了。嘉年華主人說：笑聲是自願抵押的，想要回去，就在嘉年華裡贏回來。攤位遊戲看似簡單，但每輸一次，你們也會少一點什麼。",
    acts: [
      { name: "第一幕・門票", player: "以笑話換門票，進入嘉年華，摸清攤位規則。", dm: "DM-ONLY-FEYCARNIVAL：笑話不好笑（魅力 DC 12 失敗）門票改收一段小記憶。攤位：套圈（敏捷）、猜謎（智力）、比力氣（力量）、跳舞（魅力表演），每攤贏得一枚笑聲代幣，輸則抵押小東西（影子、倒影、打嗝聲等敘事效果）。" },
      { name: "第二幕・後台", player: "嘉年華後台堆滿瓶裝的笑聲，標籤寫著孩子們的名字。", dm: "後台守衛是三隻穿禮服的狐狸（原創，AC 13、HP 18、咬擊 +4，1d6+2），它們其實想辭職，談判 DC 13 可策反。主人『笑面夫人』的弱點：她自己笑不出來，嘉年華是她收集笑聲的理由。" },
      { name: "第三幕・壓軸表演", player: "主人邀請你們上台壓軸：逗笑全場，或永遠留下笑聲。", dm: "表演檢定（魅力 DC 14，可由隊伍接力加成）；成功則笑聲歸還、孩子恢復、主人第一次真心笑；失敗可選擇戰鬥（笑面夫人 AC 14、HP 38、幻術為主）或以一段真心話交易。獎勵：每人 500 XP、嘉年華代幣、孩子們的手繪感謝卡。" },
    ],
    npcs: [
      { name: "笑面夫人", player: "嘉年華主人，面具永遠在笑，聲音卻很疲倦。", dm: "她千年前把自己的笑聲抵押給了更古老的存在，收集笑聲是為了贖回。" },
      { name: "狐狸守衛三兄弟", player: "穿禮服的狐狸，站崗時偷偷打牌。", dm: "它們想去人類城鎮開麵包店，策反條件是幫它們寫推薦信。" },
      { name: "小丑阿默", player: "不會說話的小丑，用手語和氣球溝通。", dm: "他的笑聲是第一個被收走的，他知道後台的鑰匙藏在摩天輪頂。" },
    ],
    locations: [
      { name: "嘉年華大門", player: "彩燈拱門，售票亭寫著『門票：一個笑話』。", dm: "笑話檢定在此；不好笑改收記憶（敘事）。" },
      { name: "攤位大道", player: "套圈、猜謎、比力氣、舞池，燈火通明。", dm: "四個攤位遊戲，代幣經濟在此運作。" },
      { name: "笑聲後台", player: "瓶裝笑聲堆成牆，每瓶標籤一個名字。", dm: "狐狸守衛與鑰匙在此；打破瓶子笑聲會自己飛回家。" },
    ],
    encounters: [
      { name: "攤位遊戲", player: "每攤看似簡單，攤主笑得意味深長。", dm: "套圈敏捷 DC 12、猜謎智力 DC 13、比力氣力量 DC 13、跳舞魅力 DC 12；贏得代幣，輸抵押小東西。" },
      { name: "狐狸守衛", player: "三隻狐狸放下牌，站了起來。", dm: "AC 13、HP 18、咬擊 +4（1d6+2）；談判 DC 13 可策反，戰鬥則它們邊打邊抱怨薪水。" },
    ],
    hooks: [
      { player: "孩子們的笑聲瓶標籤上，有一瓶寫著你們某人的名字。", dm: "那是未來抵押的笑聲，暗示隊伍曾在另一條時間線來過；續集鉤子。" },
      { player: "摩天輪頂端掛著一顆星星，嚮導說那是嘉年華的『招牌』。", dm: "星星是笑面夫人抵押的笑聲，取下它嘉年華就會提前結束。" },
    ],
  },

];
export function scenarioById(id) {
  return SCENARIOS.find((x) => x.id === id) || SCENARIOS[0];
}
export function seedAdventure(scenarioId) {
  const adv = JSON.parse(JSON.stringify(scenarioById(scenarioId)));
  adv.theme = themeForScenario(adv.id);
  return adv;
}
export function scenarioCatalog() {
  return SCENARIOS.map(({ id, title, genre, tone, level, party, duration, playerHandout }) =>
    ({ id, title, genre, tone, level, party, duration, playerHandout, theme: themeForScenario(id) }));
}


// ---- PWA：manifest / service worker / offline / logo icons（原創 d20 塔樓徽記）----
export const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#58180d"/><rect x="28" y="28" width="456" height="456" rx="76" fill="none" stroke="#c9ad6a" stroke-width="10"/><g fill="#c9ad6a"><rect x="196" y="58" width="34" height="52"/><rect x="239" y="58" width="34" height="52"/><rect x="282" y="58" width="34" height="52"/><rect x="186" y="104" width="140" height="26"/></g><g fill="none" stroke="#e8d29a" stroke-width="13" stroke-linejoin="round"><polygon points="256,138 392,216 392,372 256,450 120,372 120,216" fill="#431207"/><polygon points="256,196 340,340 172,340"/><path d="M256 138v58M392 216l-52 124M120 216l52 124M256 450l-84-110M256 450l84-110M120 372h272"/></g><text x="256" y="322" text-anchor="middle" font-family="Georgia,serif" font-size="86" font-weight="900" fill="#e8d29a">20</text><path d="M140 452 Q198 430 256 452 Q314 430 372 452 L372 478 Q314 456 256 478 Q198 456 140 478Z" fill="#c9ad6a"/></svg>`;
export const LOGO_MASKABLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#58180d"/><g transform="translate(256 256) scale(0.78) translate(-256 -256)"><g fill="#c9ad6a"><rect x="196" y="58" width="34" height="52"/><rect x="239" y="58" width="34" height="52"/><rect x="282" y="58" width="34" height="52"/><rect x="186" y="104" width="140" height="26"/></g><g fill="none" stroke="#e8d29a" stroke-width="13" stroke-linejoin="round"><polygon points="256,138 392,216 392,372 256,450 120,372 120,216" fill="#431207"/><polygon points="256,196 340,340 172,340"/><path d="M256 138v58M392 216l-52 124M120 216l52 124M256 450l-84-110M256 450l84-110M120 372h272"/></g><text x="256" y="322" text-anchor="middle" font-family="Georgia,serif" font-size="86" font-weight="900" fill="#e8d29a">20</text></g></svg>`;
export const MANIFEST = {
  name: "骰塔編年史｜Chronicle of the Dice Tower",
  short_name: "骰塔編年史",
  description: "貼連結給朋友就能加入的線上桌上角色扮演：建角、擲骰、戰鬥追蹤、AI 隊友與 AI DM。",
  lang: "zh-Hant", start_url: "/", scope: "/", display: "standalone",
  background_color: "#10292c", theme_color: "#1f4a4d",
  icons: [
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/icon-maskable.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
};
export const SERVICE_WORKER = `
const CACHE = "dicetower-shell-v21";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icon.svg", "/icon-maskable.svg", "/offline.html"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.pathname.startsWith("/api/")) return; // 房間資料/AI 永不快取，走網路
  if (e.request.mode === "navigate") {
    e.respondWith(fetch(e.request).then((res) => { const copy = res.clone(); caches.open(CACHE).then((c) => c.put("/index.html", copy)); return res; }).catch(() => caches.match("/index.html").then((r) => r || caches.match("/offline.html"))));
    return;
  }
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => { if (res.ok && url.origin === location.origin) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); } return res; })));
});
`;
export const OFFLINE_HTML = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>骰塔編年史｜離線</title><meta name="theme-color" content="#1f4a4d"><style>body{margin:0;font-family:Georgia,"Noto Serif TC",serif;background:#2b0c05;color:#241a12;display:grid;place-items:center;min-height:100vh;padding:20px}.card{background:#f7ead0;border:1px solid #a8894a;box-shadow:0 0 0 4px rgba(201,173,106,.25);max-width:520px;padding:28px;text-align:center}h1{color:#58180d;letter-spacing:.1em}img{width:96px;height:96px}button{background:#58180d;color:#e8d29a;border:1px solid #a8894a;padding:11px 22px;font-size:16px;cursor:pointer}</style></head><body><div class="card"><img src="/icon.svg" alt="骰塔編年史 logo"><h1>骰塔編年史</h1><p>目前離線。冒險紀錄與房間同步需要網路；連上網路後重新整理，就能回到你的團。</p><button onclick="location.reload()">重新連線</button></div></body></html>`;
function textRes(body, type, cache="public, max-age=3600") {
  return new Response(body, { headers: { "content-type": type, "cache-control": cache } });
}
// PNG 圖示由 Worker 即時產生（避免 binary 檔案無法經 connector 推送）：
// 以未壓縮 PNG 編碼繪製酒紅底 + 金色 d20 菱形 + 塔樓垛口的簡化徽記。
const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(bytes) { let c = 0xffffffff; for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export async function iconPng(size) {
  const raw = new Uint8Array(size * (1 + size * 4));
  const bg = [88, 24, 13], gold = [201, 173, 106], light = [232, 210, 154], dark = [67, 18, 7];
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 4);
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;
      let c = bg;
      const border = Math.min(u, v, 1 - u, 1 - v);
      if (border < 0.045) c = gold;
      // 塔樓垛口
      if (v > 0.10 && v < 0.24 && u > 0.36 && u < 0.64 && (Math.floor((u - 0.36) / 0.07) % 2 === 0 || v > 0.19)) c = gold;
      // d20 菱形
      const dx = Math.abs(u - 0.5), dy = Math.abs(v - 0.58);
      const diamond = dx / 0.30 + dy / 0.34;
      if (diamond < 1) c = dark;
      if (diamond > 0.88 && diamond < 1.02) c = light;
      if (Math.abs(u - 0.5) < 0.018 && v > 0.28 && v < 0.88) c = light;
      if (Math.abs(v - 0.72) < 0.016 && dx < 0.24) c = light;
      const i = row + 1 + x * 4;
      raw[i] = c[0]; raw[i + 1] = c[1]; raw[i + 2] = c[2]; raw[i + 3] = 255;
    }
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size); dv.setUint32(4, size);
  ihdr[8] = 8; ihdr[9] = 6;
  const parts = [new Uint8Array([137,80,78,71,13,10,26,10]), pngChunk("IHDR", ihdr), pngChunk("IDAT", await deflate(raw)), pngChunk("IEND", new Uint8Array(0))];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total); let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
// ---- 角色形象（內建原創油畫風肖像 ID；前端懶載入 base64 模組）----
export const PORTRAIT_IDS = [
  "human-fighter","elf-ranger","dwarf-cleric","halfling-rogue","tiefling-warlock","dragonborn-paladin",
  "gnome-wizard","halforc-barbarian","human-bard","elf-druid","dwarf-fighter","human-monk",
  "halfelf-sorcerer","tiefling-rogue","dragonborn-sorcerer","gnome-cleric","halfling-bard","human-cleric",
  "ai-dm","ai-companion",
  ...["goblin","orc","skeleton","zombie","wolf","giant-rat","bandit","cultist","guard","acolyte","bugbear","hobgoblin","ogre","troll","owlbear","mimic","gelatinous-cube","green-dragon-wyrmling","vampire-spawn","dire-wolf","ghoul","gargoyle","npc-innkeeper","npc-priest","npc-captain","npc-merchant"].map((id) => "monster-" + id),
];
const CLASS_PORTRAIT = { "戰士":"human-fighter","法師":"gnome-wizard","牧師":"human-cleric","盜賊":"halfling-rogue","遊俠":"elf-ranger","聖騎士":"dragonborn-paladin","野蠻人":"halforc-barbarian","吟遊詩人":"human-bard","德魯伊":"elf-druid","武僧":"human-monk","術士":"halfelf-sorcerer","邪術師":"tiefling-warlock" };
const ANCESTRY_PORTRAIT = { "精靈":"elf-ranger","矮人":"dwarf-fighter","半身人":"halfling-rogue","侏儒":"gnome-wizard","半精靈":"halfelf-sorcerer","半獸人":"halforc-barbarian","提夫林":"tiefling-warlock","龍裔":"dragonborn-paladin","人類":"human-fighter" };
export function defaultPortrait(ancestry, className) {
  return CLASS_PORTRAIT[className] || ANCESTRY_PORTRAIT[ancestry] || "human-fighter";
}
export function validatePortraitUrl(v) {
  if (v === undefined || v === null || v === "") return { ok: true, url: null };
  const url = String(v).trim();
  if (url.length > 500) return { ok: false, error: "形象圖片網址太長（上限 500 字元）" };
  let u;
  try { u = new URL(url); } catch { return { ok: false, error: "形象圖片網址格式不正確" }; }
  if (u.protocol !== "https:") return { ok: false, error: "形象圖片只接受 https:// 網址" };
  if (u.username || u.password) return { ok: false, error: "形象圖片網址不可包含帳號密碼" };
  if (!u.hostname.includes(".")) return { ok: false, error: "形象圖片網址主機名稱不正確" };
  return { ok: true, url };
}
function resolvePortrait(body, ancestry, className) {
  const checked = validatePortraitUrl(body?.portraitUrl);
  if (!checked.ok) return checked;
  let portraitId = body?.portraitId ? String(body.portraitId) : null;
  if (portraitId && !PORTRAIT_IDS.includes(portraitId)) return { ok: false, error: "未知的內建形象，請從圖庫選擇" };
  if (!portraitId) portraitId = defaultPortrait(ancestry, className);
  return { ok: true, portraitId, portraitUrl: checked.url };
}

// ---- Top 5：地圖 / recap / handout / 角色深度 / 怪物庫 / Discord ----
export const BUILTIN_MAPS = [
  { id: "parchment-grid", name: "羊皮紙戰棋", desc: "原創羊皮紙底圖，適合任何遭遇" },
  { id: "harbor-docks", name: "霧港碼頭", desc: "原創碼頭與倉庫佈局" },
  { id: "tomb-chamber", name: "古墓墓室", desc: "原創石室與石棺佈局" },
  { id: "manor-hall", name: "莊園宴會廳", desc: "原創長桌宴會廳佈局" },
  { id: "skywhale-deck", name: "雲鯨甲板", desc: "原創雲端甲板佈局" },
  { id: "forest-clearing", name: "森林空地", desc: "原創林間空地佈局" },
];
export function validateHttpsUrl(v, label = "圖片") {
  if (v === undefined || v === null || v === "") return { ok: true, url: null };
  const url = String(v).trim();
  if (url.length > 500) return { ok: false, error: `${label}網址太長（上限 500 字元）` };
  let u; try { u = new URL(url); } catch { return { ok: false, error: `${label}網址格式不正確` }; }
  if (u.protocol !== "https:") return { ok: false, error: `${label}只接受 https:// 網址` };
  if (u.username || u.password) return { ok: false, error: `${label}網址不可包含帳號密碼` };
  if (!u.hostname.includes(".")) return { ok: false, error: `${label}網址主機名稱不正確` };
  return { ok: true, url };
}
export function validateDiscordUrl(v) {
  if (v === undefined || v === null || v === "") return { ok: true, url: null };
  const checked = validateHttpsUrl(v, "Discord 連結");
  if (!checked.ok) return checked;
  const u = new URL(checked.url);
  const host = u.hostname.toLowerCase();
  if (!["discord.gg", "discord.com", "www.discord.com", "discordapp.com"].includes(host)) {
    return { ok: false, error: "Discord 語音連結只接受 discord.gg 或 discord.com 網址" };
  }
  return checked;
}
export const XP_THRESHOLDS = [0,300,900,2700,6500,14000,23000,34000,48000,64000,85000,100000,120000,140000,165000,195000,225000,265000,305000,355000];
export function levelForXp(xp) { let lv = 1; XP_THRESHOLDS.forEach((t, i) => { if (xp >= t) lv = i + 1; }); return Math.min(20, lv); }
// SRD 5.1 CR -> XP（數字一律由 server 決定，模型只表達意圖）
export const CR_XP = [[0,10],[0.125,25],[0.25,50],[0.5,100],[1,200],[2,450],[3,700],[4,1100],[5,1800],[6,2300],[7,2900],[8,3900],[9,5000],[10,5900],[11,7200],[12,8400],[13,10000],[14,11500],[15,13000],[16,15000],[17,18000],[18,20000],[19,22000],[20,25000],[21,33000],[22,41000],[23,50000],[24,62000],[25,75000],[26,90000],[27,105000],[28,120000],[29,135000],[30,155000]];
export function crToXp(cr) {
  const v = Math.min(30, Math.max(0, parseFloat(cr) || 0));
  let xp = CR_XP[0][1];
  for (const [c, x] of CR_XP) if (v >= c) xp = x;
  return xp;
}
export function lootGpCapForCr(cr) {
  const v = Math.max(0, parseFloat(cr) || 0);
  if (v <= 0.25) return 100;
  if (v <= 1) return 250;
  if (v <= 2) return 500;
  if (v <= 3) return 750;
  if (v <= 5) return 1500;
  if (v <= 8) return 3000;
  if (v <= 11) return 6000;
  if (v <= 16) return 12000;
  return 25000;
}
export function encounterMaxCr(room) {
  const inCombat = (room?.combat?.entries || []).filter((e) => e.isNpc).map((e) => parseFloat(e.cr) || 0);
  return Math.max(0, parseFloat(room?.lastEncounterMaxCr) || 0, ...inCombat);
}
// AI xp action（非戰鬥獎勵）上限：隊伍平均等級升下一級所需 XP 的 25%
export function aiXpCap(room) {
  const levels = (room?.characters || []).map((c) => clampInt(c.level, 1, 20, 1));
  const avg = levels.length ? Math.round(levels.reduce((a, b) => a + b, 0) / levels.length) : 1;
  const lv = Math.min(19, Math.max(1, avg));
  return Math.floor((XP_THRESHOLDS[lv] - XP_THRESHOLDS[lv - 1]) * 0.25);
}
export function grantXp(room, ch, amount) {
  Object.assign(ch, sanitizeCharacterDepth({}, ch));
  ch.xp = Math.max(0, (ch.xp || 0) + amount);
  const lv = levelForXp(ch.xp);
  if (lv > ch.level) { ch.level = lv; ch.hitDice.total = Math.max(ch.hitDice.total, lv); return `${ch.name} 獲得 ${amount} XP，升級到 ${lv} 級！`; }
  return `${ch.name} 獲得 ${amount} XP（共 ${ch.xp}）`;
}
// SRD 5.1 法術（僅名稱/環階/學派/職業，摘要為原創簡述；CC-BY 4.0）
export const SPELLS = [
  ["光亮術",0,"塑能","吟遊詩人/牧師/術士/法師","觸碰物件發光一小時"],
  ["法師之手",0,"咒法","吟遊詩人/術士/邪術師/法師","幽靈手操控小物件"],
  ["火焰箭",0,"塑能","術士/法師","遠程火焰攻擊"],
  ["冷凍射線",0,"塑能","術士/法師","冷凍射線並減速"],
  ["電爪",0,"塑能","術士/法師","近戰閃電攻擊"],
  ["聖火術",0,"塑能","牧師","聖光落下，敏捷豁免"],
  ["維生術",0,"死靈","牧師","穩定瀕死生物"],
  ["惡毒嘲弄",0,"附魔","吟遊詩人/邪術師","心靈傷害並使下次攻擊劣勢"],
  ["魔能爆",0,"塑能","邪術師","遠程力場攻擊，邪術師招牌戲法"],
  ["德魯伊伎倆",0,"變化","德魯伊","小型自然戲法"],
  ["荊棘鞭",0,"變化","德魯伊","拉近目標的荊棘鞭"],
  ["魔法飛彈",1,"塑能","術士/法師","三發必中力場飛鏢"],
  ["護盾術",1,"防護","術士/法師","反應 +5 AC"],
  ["法師護甲",1,"防護","術士/法師","無甲者 AC 13+敏捷"],
  ["睡眠術",1,"附魔","吟遊詩人/術士/法師","使低生命生物沉睡"],
  ["魅惑人類",1,"附魔","吟遊詩人/德魯伊/術士/邪術師/法師","使人類視你為友善"],
  ["治療傷勢",1,"塑能","吟遊詩人/牧師/德魯伊/聖騎士/遊俠","觸碰回復生命"],
  ["治癒真言",1,"塑能","吟遊詩人/牧師/德魯伊","附贈動作遠程小治療"],
  ["祝福術",1,"附魔","牧師/聖騎士","三名盟友攻擊與豁免 +1d4"],
  ["偵測魔法",1,"預言","吟遊詩人/牧師/德魯伊/聖騎士/遊俠/術士/法師","感知魔法靈光"],
  ["獵人印記",1,"預言","遊俠","標記目標額外傷害"],
  ["雷鳴波",1,"塑能","吟遊詩人/德魯伊/術士/法師","雷鳴衝擊推開周圍敵人"],
  ["燃燒之手",1,"塑能","術士/法師","錐形火焰"],
  ["隱形術",2,"幻術","吟遊詩人/術士/邪術師/法師","目標隱形至攻擊或施法"],
  ["迷蹤步",2,"咒法","術士/邪術師/法師","附贈動作短距傳送"],
  ["蛛網術",2,"咒法","術士/法師","蛛網束縛區域"],
  ["灼熱射線",2,"塑能","術士/法師","三道火焰射線"],
  ["次級復原術",2,"防護","吟遊詩人/牧師/德魯伊/聖騎士/遊俠","解除一種狀態或疾病"],
  ["人類定身術",2,"附魔","吟遊詩人/牧師/德魯伊/術士/邪術師/法師","麻痺一名人類"],
  ["火球術",3,"塑能","術士/法師","大範圍火焰爆炸"],
  ["閃電束",3,"塑能","術士/法師","直線閃電"],
  ["飛行術",3,"變化","術士/邪術師/法師","目標獲得飛行速度"],
  ["解除魔法",3,"防護","吟遊詩人/牧師/德魯伊/聖騎士/術士/邪術師/法師","解除目標法術效果"],
  ["死者交談",3,"死靈","吟遊詩人/牧師","向屍體提問"],
  ["群體治癒真言",3,"塑能","吟遊詩人/牧師/德魯伊","多名盟友小治療"],
].map(([name, level, school, classes, summary]) => ({ name, level, school, classes, summary }));

// ---- 新手預設範本：每職業一套完整 1 級設定（SRD 5.1 相容，原創人物）----
const presetItems = (arr) => arr.map(([name, qty]) => ({ name, qty: qty || 1 }));
export const CLASS_PRESETS = [
  { className:"戰士", title:"可靠前鋒", ancestry:"人類", level:1, nameSuggestions:["阿嵐","鐵盾・洛恩","米拉"], abilities:{str:16,dex:15,con:14,int:11,wis:13,cha:9}, hp:12, maxHp:12, ac:18, speed:30, hitDie:10, skills:"運動、察覺", spellsKnown:[], spellsPrepared:[], spellSlots:{}, equipmentItems:presetItems([["長劍"],["盾牌"],["鏈甲"],["輕弩"],["弩矢",20],["冒險者背包"],["治療藥水"]]), inventory:"長劍、盾牌、鏈甲、輕弩與弩矢、冒險者背包、治療藥水", currency:{gp:10,sp:0,cp:0}, portraitId:"human-fighter", background:"退役守衛，想證明自己不只是聽命行事的人。", personality:"沉穩可靠，習慣站到隊友前面。", playstyle:"新手提示：站前排擋敵人，攻擊用長劍（d20+5，命中 1d8+3）；危險時先保護隊友。" },
  { className:"法師", title:"脆皮智囊", ancestry:"侏儒", level:1, nameSuggestions:["諾姆・星塵","艾莉絲","小卷軸・芬"], abilities:{str:8,dex:14,con:14,int:17,wis:12,cha:10}, hp:8, maxHp:8, ac:12, speed:25, hitDie:6, skills:"奧秘、調查", spellsKnown:["火焰箭","法師之手","光亮術","魔法飛彈","護盾術","法師護甲","睡眠術","偵測魔法","燃燒之手"], spellsPrepared:["魔法飛彈","護盾術","法師護甲","睡眠術"], spellSlots:{1:{max:2,used:0}}, equipmentItems:presetItems([["法杖"],["法術書"],["匕首"],["學者背包"],["墨水與羽毛筆"],["治療藥水"]]), inventory:"法杖、法術書、匕首、學者背包、治療藥水", currency:{gp:10,sp:0,cp:0}, portraitId:"gnome-wizard", background:"圖書館學徒，偷偷抄了不該看的那一頁。", personality:"好奇心旺盛，講話喜歡引經據典。", playstyle:"新手提示：站後排，戲法火焰箭不用法術位；先施法師護甲 AC 變 15，魔法飛彈必中救急。" },
  { className:"牧師", title:"治療守護者", ancestry:"矮人", level:1, nameSuggestions:["布倫希爾","石爐・朵拉","安瑟"], abilities:{str:13,dex:10,con:16,int:8,wis:16,cha:12}, hp:12, maxHp:12, ac:18, speed:25, hitDie:8, skills:"醫藥、宗教", spellsKnown:["聖火術","維生術","光亮術","治療傷勢","治癒真言","祝福術","偵測魔法"], spellsPrepared:["治療傷勢","治癒真言","祝福術","偵測魔法"], spellSlots:{1:{max:2,used:0}}, equipmentItems:presetItems([["戰錘"],["盾牌"],["鏈甲"],["聖徽"],["祭司背包"],["治療藥水"]]), inventory:"戰錘、盾牌、鏈甲、聖徽、祭司背包、治療藥水", currency:{gp:15,sp:0,cp:0}, portraitId:"dwarf-cleric", background:"神殿巡迴醫者，哪裡有傷者就往哪裡去。", personality:"溫厚堅定，不輕易放棄任何人。", playstyle:"新手提示：開戰先祝福術幫全隊；隊友倒地用治癒真言遠程拉起，聖火術是免費攻擊戲法。" },
  { className:"盜賊", title:"靈巧斥候", ancestry:"半身人", level:1, nameSuggestions:["皮普","夜梟・莎拉","小鑰匙・提姆"], abilities:{str:8,dex:17,con:14,int:13,wis:12,cha:11}, hp:10, maxHp:10, ac:14, speed:25, hitDie:8, skills:"隱匿、巧手、察覺、欺瞞", spellsKnown:[], spellsPrepared:[], spellSlots:{}, equipmentItems:presetItems([["短劍"],["短弓"],["箭矢",20],["皮甲"],["盜賊工具"],["竊賊背包"],["治療藥水"]]), inventory:"短劍、短弓與箭矢、皮甲、盜賊工具、竊賊背包、治療藥水", currency:{gp:15,sp:0,cp:0}, portraitId:"halfling-rogue", background:"碼頭跑腿出身，認得每條小巷與每把鎖。", personality:"機靈愛笑，危險時跑得比誰都快。", playstyle:"新手提示：先隱匿探路；隊友在敵人旁邊時你的攻擊觸發偷襲額外 1d6，記得提醒 DM。" },
  { className:"遊俠", title:"荒野嚮導", ancestry:"精靈", level:1, nameSuggestions:["霧子","葉影・瑟蘭","凱爾"], abilities:{str:12,dex:17,con:13,int:10,wis:15,cha:8}, hp:11, maxHp:11, ac:16, speed:35, hitDie:10, skills:"察覺、隱匿、生存", spellsKnown:[], spellsPrepared:[], spellSlots:{}, equipmentItems:presetItems([["長弓"],["箭矢",20],["短劍",2],["鱗甲"],["探索者背包"],["治療藥水"]]), inventory:"長弓與箭矢、雙短劍、鱗甲、探索者背包、治療藥水", currency:{gp:10,sp:0,cp:0}, portraitId:"elf-ranger", background:"邊境巡林客，追著一串不屬於任何野獸的足跡。", personality:"話少敏銳，對自然比對人有耐心。", playstyle:"新手提示：長弓遠程輸出（d20+5，1d8+3）；負責追蹤、警戒與找路，2 級開始學法術。" },
  { className:"聖騎士", title:"誓言騎士", ancestry:"龍裔", level:1, nameSuggestions:["奧瑞克","晨誓・薇拉","巴哈"], abilities:{str:17,dex:10,con:13,int:8,wis:12,cha:15}, hp:11, maxHp:11, ac:18, speed:30, hitDie:10, skills:"運動、說服", spellsKnown:[], spellsPrepared:[], spellSlots:{}, equipmentItems:presetItems([["長劍"],["盾牌"],["鏈甲"],["標槍",5],["聖徽"],["祭司背包"],["治療藥水"]]), inventory:"長劍、盾牌、鏈甲、標槍、聖徽、祭司背包、治療藥水", currency:{gp:15,sp:0,cp:0}, portraitId:"dragonborn-paladin", background:"立誓守護弱者，誓言比盔甲更重。", personality:"正直熱忱，談判時先禮後兵。", playstyle:"新手提示：前排坦克兼交涉擔當；聖療之手可治療 5 HP，2 級開始施法與神聖懲擊。" },
  { className:"野蠻人", title:"狂怒鬥士", ancestry:"半獸人", level:1, nameSuggestions:["格羅姆","碎岩・烏娜","巴圖"], abilities:{str:17,dex:13,con:15,int:8,wis:12,cha:10}, hp:14, maxHp:14, ac:13, speed:30, hitDie:12, skills:"運動、威嚇", spellsKnown:[], spellsPrepared:[], spellSlots:{}, equipmentItems:presetItems([["巨斧"],["手斧",2],["探索者背包"],["治療藥水"]]), inventory:"巨斧、雙手斧、探索者背包、治療藥水（無甲防禦）", currency:{gp:10,sp:0,cp:0}, portraitId:"halforc-barbarian", background:"部落獵手，為了找失蹤的族人走出荒原。", personality:"直來直往，認定朋友就拚命護著。", playstyle:"新手提示：開戰先狂暴（附贈動作），受物理傷害減半；巨斧 d20+5、命中 1d12+3。" },
  { className:"吟遊詩人", title:"魅力支援", ancestry:"半精靈", level:1, nameSuggestions:["萊拉","銀弦・喬","梅洛迪"], abilities:{str:8,dex:15,con:13,int:10,wis:13,cha:17}, hp:9, maxHp:9, ac:13, speed:30, hitDie:8, skills:"表演、說服、欺瞞", spellsKnown:["惡毒嘲弄","法師之手","睡眠術","治療傷勢","魅惑人類","雷鳴波"], spellsPrepared:["睡眠術","治療傷勢","魅惑人類","雷鳴波"], spellSlots:{1:{max:2,used:0}}, equipmentItems:presetItems([["細劍"],["皮甲"],["魯特琴"],["藝人背包"],["匕首"],["治療藥水"]]), inventory:"細劍、皮甲、魯特琴、藝人背包、匕首、治療藥水", currency:{gp:15,sp:0,cp:0}, portraitId:"human-bard", background:"巡迴樂手，歌裡藏著聽來的所有秘密。", personality:"風趣健談，總能把場面炒熱。", playstyle:"新手提示：交涉與支援擔當；吟遊激勵給隊友 +1d6，惡毒嘲弄免費干擾敵人。" },
  { className:"德魯伊", title:"自然守望", ancestry:"精靈", level:1, nameSuggestions:["苔衣","溪語・艾拉","芬恩"], abilities:{str:8,dex:15,con:14,int:12,wis:16,cha:10}, hp:10, maxHp:10, ac:15, speed:35, hitDie:8, skills:"自然、察覺、醫藥", spellsKnown:["德魯伊伎倆","荊棘鞭","治療傷勢","雷鳴波","魅惑人類","偵測魔法"], spellsPrepared:["治療傷勢","雷鳴波","魅惑人類","偵測魔法"], spellSlots:{1:{max:2,used:0}}, equipmentItems:presetItems([["彎刀"],["木盾"],["皮甲"],["德魯伊法器"],["探索者背包"],["治療藥水"]]), inventory:"彎刀、木盾、皮甲、德魯伊法器、探索者背包、治療藥水", currency:{gp:10,sp:0,cp:0}, portraitId:"elf-druid", background:"林地守望者，森林的聲音最近變了調。", personality:"平靜敏銳，討厭無謂的破壞。", playstyle:"新手提示：治療加控制；荊棘鞭把敵人拉近，2 級可野性變形變動物。" },
  { className:"武僧", title:"疾風拳手", ancestry:"人類", level:1, nameSuggestions:["阿風","靜水・蓮","鐵拳・悟"], abilities:{str:13,dex:16,con:14,int:9,wis:15,cha:11}, hp:10, maxHp:10, ac:15, speed:30, hitDie:8, skills:"雜技、隱匿", spellsKnown:[], spellsPrepared:[], spellSlots:{}, equipmentItems:presetItems([["短劍"],["飛鏢",10],["探索者背包"],["治療藥水"]]), inventory:"短劍、飛鏢、探索者背包、治療藥水（無甲防禦）", currency:{gp:5,sp:0,cp:0}, portraitId:"human-monk", background:"寺院修行者下山歷練，尋找心中的答案。", personality:"自律謙和，出手卻快如疾風。", playstyle:"新手提示：徒手攻擊附贈動作再打一拳；移動快、打完就退，別跟重甲敵人硬拚。" },
  { className:"術士", title:"天生魔力", ancestry:"半精靈", level:1, nameSuggestions:["星焰・諾亞","薇薇安","灰燼・凱"], abilities:{str:8,dex:14,con:15,int:10,wis:12,cha:17}, hp:8, maxHp:8, ac:12, speed:30, hitDie:6, skills:"奧秘、說服", spellsKnown:["火焰箭","冷凍射線","電爪","光亮術","魔法飛彈","護盾術"], spellsPrepared:["魔法飛彈","護盾術"], spellSlots:{1:{max:2,used:0}}, equipmentItems:presetItems([["匕首",2],["奧術法器"],["地城探索背包"],["治療藥水"]]), inventory:"雙匕首、奧術法器、地城探索背包、治療藥水", currency:{gp:15,sp:0,cp:0}, portraitId:"halfelf-sorcerer", background:"血脈裡流著龍焰，情緒激動時指尖冒火花。", personality:"自信耀眼，魅力就是武器。", playstyle:"新手提示：戲法多又免費，火焰箭主力輸出；護盾術保命，站位別太前。" },
  { className:"邪術師", title:"契約施法者", ancestry:"提夫林", level:1, nameSuggestions:["夜語・莉莉絲","墨契・賽恩","烏鴉"], abilities:{str:8,dex:13,con:14,int:13,wis:10,cha:17}, hp:10, maxHp:10, ac:12, speed:30, hitDie:8, skills:"奧秘、欺瞞", spellsKnown:["魔能爆","惡毒嘲弄","魅惑人類","雷鳴波"], spellsPrepared:["魅惑人類","雷鳴波"], spellSlots:{1:{max:1,used:0}}, equipmentItems:presetItems([["輕弩"],["弩矢",20],["皮甲"],["奧術法器"],["學者背包"],["匕首"],["治療藥水"]]), inventory:"輕弩與弩矢、皮甲、奧術法器、學者背包、匕首、治療藥水", currency:{gp:15,sp:0,cp:0}, portraitId:"tiefling-warlock", background:"與神秘存在訂下契約，代價尚未揭曉。", personality:"神秘從容，說話總留三分。", playstyle:"新手提示：魔能爆是主力（免費）；契約法術位只有 1 個但短休就回復，省著用。" },
];
export function presetForClass(className) { return CLASS_PRESETS.find((p) => p.className === className) || null; }

// SRD 5.1 怪物/NPC（精簡 stat block；CC-BY 4.0。攻擊文字為原創簡述）
export const MONSTERS = [
  ["goblin","哥布林",0.25,"類人生物",15,7,30,"彎刀 +4，1d6+2 揮砍；短弓 +4，1d6+2 穿刺","靈活逃脫：附贈動作撤離或躲藏"],
  ["orc","獸人",0.5,"類人生物",13,15,30,"巨斧 +5，1d12+3 揮砍","侵略：附贈動作朝敵人移動"],
  ["skeleton","骷髏",0.25,"不死生物",13,13,30,"短劍 +4，1d6+2 穿刺；短弓 +4，1d6+2 穿刺","免疫毒素"],
  ["zombie","殭屍",0.25,"不死生物",8,22,20,"重擊 +3，1d6+1 鈍擊","不死堅韌：致命傷可能剩 1 HP"],
  ["wolf","狼",0.25,"野獸",13,11,40,"咬擊 +4，2d4+2 穿刺，可能擊倒","成群戰術：盟友在旁攻擊優勢"],
  ["giant-rat","巨鼠",0.125,"野獸",12,7,30,"咬擊 +4，1d4+2 穿刺","成群戰術"],
  ["bandit","強盜",0.125,"類人生物",12,11,30,"彎刀 +3，1d6+1 揮砍；輕弩 +3，1d8+1 穿刺","—"],
  ["cultist","邪教徒",0.125,"類人生物",12,9,30,"彎刀 +3，1d6+1","黑暗虔誠：對魅惑/恐懼豁免優勢"],
  ["guard","守衛",0.125,"類人生物",16,11,30,"長矛 +3，1d6+1 穿刺","—"],
  ["acolyte","侍僧",0.25,"類人生物",10,9,30,"棍棒 +2，1d4 鈍擊；施法：聖火術、治療傷勢、祝福術","一環法術位 3"],
  ["bugbear","熊地精",1,"類人生物",16,27,30,"晨星 +4，2d8+2 穿刺；標槍 +4，2d6+2 穿刺","奇襲：突襲回合額外傷害"],
  ["hobgoblin","大地精",0.5,"類人生物",18,11,30,"長劍 +3，1d8+1 揮砍；長弓 +3，1d8+1 穿刺","武術優勢：盟友在旁額外傷害"],
  ["ogre","食人魔",2,"巨人",11,59,40,"巨棒 +6，2d8+4 鈍擊","—"],
  ["troll","巨魔",5,"巨人",15,84,30,"撕咬 +7，1d6+4；爪擊 +7，2d6+4","再生：每回合回復 10（酸/火抑制）"],
  ["owlbear","梟熊",3,"怪獸",13,59,40,"喙擊 +7，1d10+5；爪擊 +7，2d8+5","敏銳嗅覺與視覺"],
  ["mimic","寶箱怪",2,"怪獸",12,58,15,"偽足 +5，1d8+3；咬擊 +5，1d8+3+1d8 酸","形狀變化、黏著"],
  ["gelatinous-cube","膠質方塊",2,"泥怪",6,84,15,"偽足 +4，3d6 酸；吞噬","透明：未察覺者可能撞入"],
  ["green-dragon-wyrmling","綠龍雛龍",2,"龍",17,38,30,"咬擊 +4，1d10+2+1d6 毒；毒息","免疫毒素；兩棲"],
  ["vampire-spawn","吸血鬼衍體",5,"不死生物",15,82,30,"爪擊 +6，2d4+3；咬擊吸血","再生、蛛行、弱點陽光"],
  ["dire-wolf","恐狼",1,"野獸",14,37,50,"咬擊 +5，2d6+3，可能擊倒","成群戰術"],
  ["ghoul","食屍鬼",1,"不死生物",12,22,30,"咬擊 +2，2d6+2 穿刺；爪擊 +4，2d4+2 揮砍，可能麻痺","免疫毒素與魅惑"],
  ["gargoyle","石像鬼",2,"元素生物",15,52,30,"撕咬/爪擊 +4，1d6+2","偽裝成石像；抗非魔法武器"],
  ["npc-innkeeper","NPC・旅店老闆",0,"NPC",10,8,30,"無武裝或棍棒 +2，1d4 鈍擊","消息靈通，熟悉鎮上八卦"],
  ["npc-priest","NPC・神殿祭司",1,"NPC",12,27,30,"棍棒 +3，1d4+1 鈍擊；治療傷勢、祝福術","可提供治療與神聖知識"],
  ["npc-captain","NPC・衛兵隊長",3,"NPC",18,52,30,"長劍 +5，1d8+3 兩次攻擊","指揮守衛，維護治安"],
  ["npc-merchant","NPC・行商",0,"NPC",11,12,30,"匕首 +3，1d4+1","販售補給與奇物，消息來源"],
].map(([id, name, cr, type, ac, hp, speed, attacks, traits]) => ({ id, name, cr, type, ac, hp, speed, attacks, traits }));

// ---- Top 3：AI 場景/地圖生成、NPC 對話、戰利品/商店 ----
export const SHOP_ITEMS = [
  { id:"potion-healing", name:"治療藥水", kind:"藥水", rarity:"普通", price:50, notes:"飲用回復 2d4+2 HP" },
  { id:"potion-greater", name:"高等治療藥水", kind:"藥水", rarity:"非普通", price:150, notes:"飲用回復 4d4+4 HP" },
  { id:"rations", name:"旅行口糧", kind:"補給", rarity:"普通", price:5, notes:"一天份乾糧" },
  { id:"rope", name:"麻繩（50 呎）", kind:"工具", rarity:"普通", price:10, notes:"攀爬與捆綁" },
  { id:"torch", name:"火把 x5", kind:"補給", rarity:"普通", price:2, notes:"照明 1 小時" },
  { id:"antitoxin", name:"解毒劑", kind:"藥水", rarity:"普通", price:50, notes:"1 小時毒素豁免優勢" },
  { id:"silver-dagger", name:"鍍銀匕首", kind:"武器", rarity:"普通", price:102, notes:"對部分怪物有效" },
  { id:"chain-shirt", name:"鏈衫", kind:"防具", rarity:"普通", price:50, notes:"AC 13+敏捷修正（上限2）" },
  { id:"scroll-magic-missile", name:"魔法飛彈卷軸", kind:"卷軸", rarity:"普通", price:75, notes:"一環法術卷軸" },
  { id:"gem-pouch", name:"寶石袋", kind:"奇物", rarity:"非普通", price:200, notes:"可轉售的寶石" },
];
const LOOT_POOL = [
  { name:"治療藥水", kind:"藥水", rarity:"普通", value:50, notes:"飲用回復 2d4+2 HP" },
  { name:"旅行口糧", kind:"補給", rarity:"普通", value:5, notes:"一天份" },
  { name:"火把 x5", kind:"補給", rarity:"普通", value:2, notes:"照明" },
  { name:"麻繩（50 呎）", kind:"工具", rarity:"普通", value:10, notes:"" },
  { name:"解毒劑", kind:"藥水", rarity:"普通", value:50, notes:"" },
  { name:"鍍銀匕首", kind:"武器", rarity:"普通", value:102, notes:"" },
  { name:"高等治療藥水", kind:"藥水", rarity:"非普通", value:150, notes:"回復 4d4+4 HP" },
  { name:"魔法飛彈卷軸", kind:"卷軸", rarity:"非普通", value:150, notes:"" },
  { name:"星圖寶石", kind:"奇物", rarity:"非普通", value:250, notes:"閃著微光的寶石" },
  { name:"守護戒指", kind:"奇物", rarity:"稀有", value:800, notes:"AC +1（需 DM 確認生效）" },
  { name:"火焰長劍", kind:"武器", rarity:"稀有", value:1200, notes:"命中額外 1d6 火焰（需 DM 確認）" },
  { name:"龍鱗盾", kind:"防具", rarity:"非常稀有", value:3000, notes:"抗性由 DM 裁定" },
];
export function rollLootItems({ cr = 1, scenarioId = "", count = null, rng = Math.random } = {}) {
  const tier = cr >= 5 ? 3 : cr >= 3 ? 2 : cr >= 1 ? 1 : 0;
  const n = count === null ? 2 + tier : clampInt(count, 1, 12, 3);
  const gold = Math.round((10 + rng() * 40) * (1 + tier * 1.6) * Math.max(0.5, cr || 0.5));
  const items = [{ id: uid(), name: "金幣", kind: "貨幣", rarity: "普通", qty: gold, value: gold, notes: `戰利品金幣（${scenarioId || "冒險"}）`, source: "loot" }];
  const maxRarityIdx = [5, 8, 10, 11][tier];
  for (let i = 0; i < n; i++) {
    const roll = rng();
    let idx;
    if (roll > 0.97 && tier >= 2) idx = 9 + Math.floor(rng() * 3);
    else if (roll > 0.85) idx = 6 + Math.floor(rng() * Math.max(1, maxRarityIdx - 5));
    else idx = Math.floor(rng() * 6);
    const base = LOOT_POOL[Math.min(idx, LOOT_POOL.length - 1)];
    items.push({ id: uid(), ...base, qty: 1, source: "loot" });
  }
  return items;
}
export function npcCatalog(room) {
  const adv = room.adventure || seedAdventure();
  const scenarioNpcs = (adv.npcs || []).map((n, i) => ({
    id: `scenario-${adv.id}-${i}`, name: n.name, player: n.player || "", dm: n.dm || "",
    portraitId: "ai-dm", portraitUrl: null, source: "scenario",
    personality: n.player || "劇本登場人物",
  }));
  const libraryNpcs = MONSTERS.filter((m) => m.type === "NPC").map((m) => ({
    id: `library-${m.id}`, name: m.name.replace(/^NPC・/, ""), player: m.traits || "", dm: "",
    portraitId: `monster-${m.id}`, portraitUrl: null, source: "library",
    personality: `${m.name}，${m.traits || ""}。攻擊：${m.attacks || ""}`,
  }));
  const custom = (room.customMonsters || []).map((m) => ({
    id: `custom-${m.id}`, name: m.name, player: m.traits || "", dm: "",
    portraitId: "ai-dm", portraitUrl: null, source: "custom",
    personality: `${m.name}，${m.traits || ""}`,
  }));
  return [...scenarioNpcs, ...libraryNpcs, ...custom];
}
function hashSeed(text) { let h = 2166136261; for (const ch of String(text)) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
export function proceduralSceneSvg(scenarioId = "mistbell-harbor", kind = "scene", seedText = "") {
  const theme = themeForScenario(scenarioId);
  let seed = hashSeed(`${scenarioId}:${kind}:${seedText}`);
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const terrain = {
    "mistbell-harbor": ["#31565a", "#7d9b8a", "港灣水道與碼頭"],
    "sunken-sun-tomb": ["#c99a4b", "#8a5a24", "沙丘與王陵石門"],
    "hollowmere-manor": ["#5a435e", "#8b7a6a", "莊園廳堂與長桌"],
    "skywhale-heist": ["#42569c", "#aebfe0", "雲海與鯨背甲板"],
    "frostfall-north": ["#bcd6e2", "#5d7d8c", "雪原與驛站爐火"],
    "verdant-temple": ["#2c5a2a", "#7da05a", "叢林神殿與藤蔓"],
    "clockwork-city": ["#8a5a34", "#c98a4a", "齒輪廣場與鐘樓"],
    "fey-carnival": ["#7a2a5e", "#d48ab0", "嘉年華彩燈與攤位"],
  }[scenarioId] || ["#58180d", "#c9ad6a", "冒險場景"];
  let shapes = "";
  for (let i = 0; i < 26; i++) {
    const x = Math.round(rnd() * 760), y = Math.round(90 + rnd() * 330), r = Math.round(18 + rnd() * 70);
    shapes += i % 3 === 0
      ? `<circle cx="${x}" cy="${y}" r="${r}" fill="${terrain[1]}" opacity="${(0.16 + rnd() * 0.3).toFixed(2)}"/>`
      : `<polygon points="${x},${y - r} ${x + r},${y + r} ${x - r},${y + r}" fill="${terrain[0]}" opacity="${(0.2 + rnd() * 0.35).toFixed(2)}"/>`;
  }
  let grid = "";
  if (kind === "map") for (let i = 1; i < 10; i++) grid += `<path d="M${i * 80} 0V450M0 ${i * 45}H800" stroke="${theme.gold}" stroke-width="1" opacity="0.35"/>`;
  const label = kind === "map" ? "程序生成戰棋地圖" : "程序生成場景圖";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${theme.deep}"/><stop offset="0.55" stop-color="${terrain[0]}"/><stop offset="1" stop-color="${theme.parchment3}"/></linearGradient></defs><rect width="800" height="450" fill="url(#g)"/><circle cx="650" cy="82" r="42" fill="${theme.goldlight}" opacity="0.9"/>${shapes}${grid}<rect x="18" y="18" width="764" height="414" fill="none" stroke="${theme.gold}" stroke-width="4"/><text x="400" y="408" text-anchor="middle" font-family="Georgia,serif" font-size="28" fill="${theme.parchment2}">${terrain[2]}</text><text x="400" y="48" text-anchor="middle" font-family="Georgia,serif" font-size="19" fill="${theme.goldlight}">${label}（非 AI 生成）</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
const MAX_IMAGE_DATA_URI_CHARS = 1_500_000;
const MAX_IMAGE_BYTES = 1_100_000;
function imageBaseUrl(env) { return String(env.IMAGE_BASE_URL || "").trim().replace(/\/+$/, ""); }
export function isMartImageBase(env) {
  try {
    const host = new URL(imageBaseUrl(env)).hostname.toLowerCase();
    return host === "martllm.com" || host.endsWith(".martllm.com");
  } catch { return false; }
}
export function imageApiKey(env) {
  const own = String(env.IMAGE_API_KEY || "").trim();
  if (own) return own;
  // MartLLM 文字與圖片共用同一把 key：站長已設 AI_API_KEY 時不必再複製一份 IMAGE_API_KEY。
  return isMartImageBase(env) ? String(env.AI_API_KEY || "").trim() : "";
}
export function imageConfigured(env) {
  return String(env.IMAGE_PROVIDER || "").trim().toLowerCase() === "openai-compatible"
    && !!(imageApiKey(env) && imageBaseUrl(env) && String(env.IMAGE_MODEL || "").trim());
}
function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
async function downloadMartArtifact(env, url) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error("MartLLM artifact URL 無效"); }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:" || !(host === "martllm.com" || host.endsWith(".martllm.com"))) {
    throw new Error("MartLLM artifact URL 網域異常，未送出 API key");
  }
  const res = await fetch(parsed.toString(), {
    headers: { authorization: `Bearer ${imageApiKey(env)}`, accept: "image/*" },
    signal: AbortSignal.timeout(90_000), // 逾時視為圖片失敗（呼叫端 catch 改程序生成圖）
  });
  if (!res.ok) throw new Error(`MartLLM artifact 下載回應 ${res.status}`);
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_IMAGE_BYTES) throw new Error("圖片資料過大，已改用程序生成圖");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!bytes.length) throw new Error("MartLLM artifact 下載到空圖片");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("圖片資料過大，已改用程序生成圖");
  let mime = String(res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!mime || mime === "application/octet-stream") mime = "image/png";
  if (!/^image\/(png|jpe?g|webp|gif)$/.test(mime)) throw new Error(`MartLLM artifact 不是支援的圖片格式（${mime}）`);
  const uri = `data:${mime};base64,${bytesToBase64(bytes)}`;
  if (uri.length > MAX_IMAGE_DATA_URI_CHARS) throw new Error("圖片資料過大，已改用程序生成圖");
  return uri;
}
function usableEditImage(value) {
  const url = String(value || "").trim();
  return /^https:\/\//i.test(url) || /^data:image\/(png|jpe?g|webp|gif);base64,/i.test(url) ? url : "";
}
function currentEditImage(room, kind) {
  if (!room) return "";
  const scenes = [...(room.sceneImages || [])].reverse();
  const handouts = [...(room.handouts || [])].filter((h) => h.revealed).reverse();
  const messages = [...(room.messages || [])].reverse();
  const candidates = kind === "map"
    ? [room.map?.imageUrl, ...scenes.filter((x) => x.kind === "map").map((x) => x.imageUrl), ...scenes.map((x) => x.imageUrl), ...handouts.map((x) => x.imageUrl), ...messages.map((x) => x.imageUrl)]
    : [...scenes.filter((x) => x.kind === "scene").map((x) => x.imageUrl), ...handouts.map((x) => x.imageUrl), ...messages.map((x) => x.imageUrl), room.map?.imageUrl, ...scenes.map((x) => x.imageUrl)];
  for (const candidate of candidates) {
    const usable = usableEditImage(candidate);
    if (usable) return usable;
  }
  return "";
}
async function callImage(env, prompt, kind, room = null) {
  const model = String(env.IMAGE_MODEL || "").trim();
  const mart = isMartImageBase(env);
  const edit = model.toLowerCase().includes("-edit");
  if (edit && !mart) throw new Error(`${model} 是圖生圖（edit）模型，目前只支援 MartLLM /images/edits；請改用文字生圖模型`);
  const payload = { model, prompt, n: 1 };
  if (mart) {
    payload.aspect_ratio = kind === "map" ? "4:3" : "16:9";
    payload.resolution = "1K";
  } else {
    payload.size = kind === "map" ? "1024x1024" : "1792x1024";
  }
  if (edit) {
    let source = currentEditImage(room, kind);
    if (!source) throw new Error(`${model} 是圖生圖模型，需要目前場景／地圖原圖，但房間裡沒有可用的 https 或點陣 data URI 原圖；建議改用 google/nano-banana-3 文字生圖`);
    // 舊版可能存了需 Bearer 才能下載的 artifact URL；先由 Worker 下載成 data URI 再送 edit。
    if (/^https:\/\/(?:[^/]+\.)?martllm\.com\/.*\/media\/artifacts\//i.test(source)) source = await downloadMartArtifact(env, source);
    payload.image_url = source;
  }
  const endpoint = edit ? "images/edits" : "images/generations";
  const res = await fetch(`${imageBaseUrl(env)}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${imageApiKey(env)}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(90_000), // images/generations 與 images/edits 共用；逾時視為失敗
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = clampStr(data?.error?.message || data?.message || data?.error || "", 180);
    throw new Error(`圖片 API 回應 ${res.status}${detail ? `：${detail}` : ""}`);
  }
  const item = data.data?.[0] || {};
  if (item.b64_json) {
    const mime = /^image\/(png|jpe?g|webp|gif)$/.test(item.mime_type || item.content_type || "") ? (item.mime_type || item.content_type) : "image/png";
    const uri = `data:${mime};base64,${item.b64_json}`;
    if (uri.length > MAX_IMAGE_DATA_URI_CHARS) throw new Error("圖片資料過大，已改用程序生成圖");
    return uri;
  }
  const url = item.url || item.artifact_url || "";
  if (url && /^https:\/\//.test(url)) return mart ? downloadMartArtifact(env, url) : url;
  throw new Error("圖片 API 沒有回傳 url 或 b64_json");
}
async function generateScene(room, env, { kind = "scene", prompt = "", setMap = false, hooks = null } = {}) {
  ensureRoomShape(room);
  const hourAgo = Date.now() - 3600_000;
  room.imageCalls = room.imageCalls.filter((t) => t > hourAgo);
  if (room.imageCalls.length >= MAX_IMAGE_PER_HOUR) return { ok: false, status: 429, error: "本房間場景生成已達每小時上限（10 次）" };
  const scenePrompt = clampStr(prompt, 600) || room.messages.filter((m) => m.kind !== "whisper").slice(-3).map((m) => m.text).join(" ").slice(0, 400) || room.adventure.playerHandout;
  const fullPrompt = kind === "map"
    ? `Top-down tabletop RPG battle map, painterly fantasy rulebook style, no text, no labels, clear terrain and paths. Scenario: ${room.adventure.title}. Scene: ${scenePrompt}`
    : `Painterly fantasy RPG rulebook illustration, rich oil painting, no text, no watermark. Scenario: ${room.adventure.title}. Scene: ${scenePrompt}`;
  let imageUrl = null, source = "procedural", note = "圖片 API 未設定，使用程序生成圖（誠實標示，非 AI 生成）。";
  // 並發：callImage await 前先計入 imageCalls 並落盤，回來後 adopt 最新房間再寫產出，
  // 期間插入的玩家訊息不被舊快照覆寫；圖片失敗也保留已計入的 imageCalls。
  room.imageCalls.push(Date.now());
  if (imageConfigured(env)) {
    await persistRoom(room, hooks);
    try { imageUrl = await callImage(env, fullPrompt, kind, room); source = "ai"; note = String(env.IMAGE_MODEL || "").toLowerCase().includes("-edit") ? "AI 圖生圖生成" : "AI 生成圖"; }
    catch (e) { note = `圖片 API 失敗（${e.message}），已改用程序生成圖。`; }
    await adoptLatestRoom(room, hooks);
    ensureRoomShape(room);
  }
  if (!imageUrl) imageUrl = proceduralSceneSvg(room.adventure.id, kind, scenePrompt);
  const title = kind === "map" ? `戰棋地圖：${room.adventure.title}` : `場景：${room.adventure.title}`;
  const rec = { id: uid(), at: now(), kind, title, caption: `${note} ${clampStr(scenePrompt, 240)}`, imageUrl, source, prompt: clampStr(scenePrompt, 600) };
  room.sceneImages.push(rec);
  room.sceneImages = room.sceneImages.slice(-30);
  room.handouts.push({ id: uid(), at: now(), title, caption: rec.caption, imageUrl, revealed: true, sceneImageId: rec.id });
  if (setMap || kind === "map") { room.map.imageUrl = imageUrl; room.map.builtin = room.map.builtin || "parchment-grid"; }
  room.messages.push({ id: uid(), at: now(), author: "系統", kind: "scene", text: `✦ ${title}（${source === "ai" ? "AI 生成" : "程序生成"}）`, imageUrl, sceneImageId: rec.id, portraitId: "ai-dm" });
  // adopt 後寫入的產出立即落盤，同時進行的第二個 scene adopt 時看得到，不被其最終 put 蓋掉
  if (imageConfigured(env)) await persistRoom(room, hooks);
  return { ok: true, scene: rec, source, imageConfigured: imageConfigured(env) };
}
function addItemToCharacter(ch, item) {
  Object.assign(ch, sanitizeCharacterDepth({}, ch));
  if (item.kind === "貨幣") { ch.currency.gp = Math.min(999999, (ch.currency.gp || 0) + clampInt(item.qty, 1, 999999, 1)); return; }
  const found = ch.equipmentItems.find((x) => x.name === item.name);
  if (found) found.qty = Math.min(999, found.qty + clampInt(item.qty, 1, 999, 1));
  else ch.equipmentItems.push({ name: clampStr(item.name, 60), qty: clampInt(item.qty, 1, 999, 1), notes: clampStr(item.notes || item.rarity || "", 120) });
  ch.inventory = ch.equipmentItems.map((x) => `${x.name} x${x.qty}`).join("、").slice(0, 500);
}

function defaultMap() { return { imageUrl: null, builtin: "parchment-grid", cols: 10, rows: 8, fogEnabled: false, revealed: [] }; }
// ---- 導演工具 / 任務節拍 / 待擲骰 / 行動卡（原創實作，概念參考 open-game-master MIT）----
function deepClone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function abilityMod(ch, key) { return Math.floor(((ch?.abilities?.[key] || 10) - 10) / 2); }
function seedBeatsAndQuests(room, force = false) {
  const acts = room.adventure?.acts || [];
  if (force || !Array.isArray(room.beats) || !room.beats.length) {
    room.beats = acts.map((a, i) => ({ actIndex: i, name: a.name, status: i === 0 ? "current" : "pending" }));
  }
  if (force || !Array.isArray(room.quests) || !room.quests.length) {
    const keep = force && Array.isArray(room.quests) ? room.quests.filter((q) => !String(q.source || "").startsWith("beat:")) : [];
    room.quests = [...acts.map((a, i) => ({ id: uid(), title: a.name, detail: a.player || "", status: "active", source: `beat:${i}` })), ...keep];
  }
}
function stripLargeData(v) {
  if (typeof v === "string") return v.length > 20000 && v.startsWith("data:") ? null : v;
  if (Array.isArray(v)) return v.map(stripLargeData);
  if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = stripLargeData(x); return o; }
  return v;
}
function takeSnapshot(room, label, auto = false) {
  if (!Array.isArray(room.snapshots)) room.snapshots = [];
  const copy = { ...room };
  delete copy.snapshots; // 避免遞迴膨脹
  delete copy.messages; // 訊息不進快照（房間大小）：只記 messageCount，rewind 時截目前訊息
  const snap = { id: uid(), at: now(), label: clampStr(label || "手動快照", 80), auto: !!auto, messageCount: (room.messages || []).length, state: JSON.stringify(stripLargeData(copy)) };
  room.snapshots.push(snap);
  while (room.snapshots.length > 10) {
    const idx = room.snapshots.findIndex((x) => x.auto);
    room.snapshots.splice(idx >= 0 ? idx : 0, 1); // 先丟最舊自動快照
  }
  return snap;
}
function autoSnapshot(room, label) { return takeSnapshot(room, label, true); }
function restoreSnapshot(room, snap) {
  const players = room.players, snapshots = room.snapshots, code = room.code, hostId = room.hostId, expiresAt = room.expiresAt;
  const currentMessages = room.messages || [];
  const state = JSON.parse(snap.state);
  for (const k of Object.keys(room)) delete room[k];
  Object.assign(room, state);
  // 新快照不存 messages：保留目前訊息截到快照時的長度；舊快照（無 messageCount）用快照裡的 messages
  if (Number.isFinite(snap.messageCount)) room.messages = currentMessages.slice(0, snap.messageCount);
  room.code = code; room.hostId = hostId; room.expiresAt = expiresAt;
  room.players = players; // 不踢任何人：保留目前玩家名單（含 token）
  room.snapshots = snapshots;
  ensureRoomShape(room);
}
// 落盤保護：DO 單值上限約 2MB，房間 JSON 超過 1.6MB 時依序瘦身，避免 storage.put 直接丟錯。
// 順序：丟最舊 auto 快照 → 最舊 data:image URI 換程序生成 SVG（同一張圖所有引用一起換）
// → 丟最舊手動快照。仍超過回 false，呼叫端回 507。
export const ROOM_STORAGE_MAX_BYTES = 1_600_000;
export function roomJsonBytes(room) { return new TextEncoder().encode(JSON.stringify(room)).length; }
function replaceDataUriEverywhere(room, uri, replacement) {
  const walk = (v) => {
    if (typeof v === "string") return v.includes(uri) ? v.split(uri).join(replacement) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") { for (const k of Object.keys(v)) v[k] = walk(v[k]); return v; }
    return v;
  };
  room.sceneImages = walk(room.sceneImages || []);
  room.handouts = walk(room.handouts || []);
  room.messages = walk(room.messages || []);
  if (room.map?.imageUrl === uri) room.map.imageUrl = replacement;
}
function oldestDataImageUri(room) {
  const re = /data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+/g;
  let best = null;
  const scan = (list) => {
    for (const rec of list || []) {
      const text = JSON.stringify(rec);
      for (const m of text.matchAll(re)) {
        const at = Date.parse(rec?.at || "") || 0;
        if (!best || at < best.at) best = { uri: m[0], at, kind: rec?.kind === "map" ? "map" : "scene" };
      }
    }
  };
  scan(room.sceneImages); scan(room.handouts); scan(room.messages);
  return best;
}
export function fitRoomForStorage(room) {
  if (!room || typeof room !== "object") return true;
  let guard = 0;
  while (roomJsonBytes(room) > ROOM_STORAGE_MAX_BYTES && guard++ < 500) {
    const snaps = Array.isArray(room.snapshots) ? room.snapshots : [];
    const autoIdx = snaps.findIndex((x) => x.auto);
    if (autoIdx >= 0) { snaps.splice(autoIdx, 1); continue; }
    const oldest = oldestDataImageUri(room);
    if (oldest) {
      replaceDataUriEverywhere(room, oldest.uri,
        proceduralSceneSvg(room.adventure?.id || "mistbell-harbor", oldest.kind, `fit-${oldest.uri.length}`));
      continue;
    }
    if (snaps.length) { snaps.splice(0, 1); continue; }
    return false;
  }
  return roomJsonBytes(room) <= ROOM_STORAGE_MAX_BYTES;
}
function economySignature(room) {
  return room.combat?.active ? `combat:${room.combat.round}:${room.combat.turnIndex}` : `round:${room.turnFlow?.round || 1}`;
}
function refreshActionEconomy(room) {
  if (!room.actionEconomy || typeof room.actionEconomy !== "object" || Array.isArray(room.actionEconomy)) room.actionEconomy = {};
  const sig = economySignature(room);
  if (room._economySig !== sig) { room._economySig = sig; room.actionEconomy = {}; }
  return room.actionEconomy;
}
function economyFor(room, playerId) {
  refreshActionEconomy(room);
  if (!room.actionEconomy[playerId]) {
    room.actionEconomy[playerId] = { action: false, bonus: false, reaction: false, round: room.combat?.active ? room.combat.round : (room.turnFlow?.round || 1) };
  }
  return room.actionEconomy[playerId];
}
// 怪物全數倒下就自動結算遭遇 XP（不等 DM 正式 end 戰鬥）；xpAwarded 防重複，正式 end 時不再發第二次。
export function maybeAutoAwardEncounterXp(room) {
  const c = room.combat;
  if (!c?.active || c.xpAwarded || room._xpAwarding) return false;
  // 「全倒」只看敵對怪物，友善 NPC 存活不擋結算、被打倒也不給 XP
  const hostiles = (c.entries || []).filter((e) => e.isNpc && !isFriendlyNpcEntry(room, e));
  if (!hostiles.length || !hostiles.every((e) => e.hp <= 0)) return false;
  if (!Array.isArray(c.xpAwardedIds)) c.xpAwardedIds = [];
  const unawarded = hostiles.filter((e) => !c.xpAwardedIds.includes(e.id));
  if (!unawarded.length) { c.xpAwarded = true; return false; }
  room._xpAwarding = true;
  try {
    c.xpAwarded = true;
    c.xpAwardedIds.push(...unawarded.map((e) => e.id));
    const encounterXp = unawarded.reduce((sum, e) => sum + crToXp(e.cr), 0);
    const living = (room.characters || []).filter((ch) => ch.hp > 0);
    if (encounterXp > 0 && living.length) {
      const share = Math.floor(encounterXp / living.length);
      let remainder = encounterXp - share * living.length;
      const grantSummaries = living.map((ch) => grantXp(room, ch, share + (remainder-- > 0 ? 1 : 0)));
      systemMsg(room, `✦ 遭遇戰 XP 結算（server 依 SRD CR 表，怪物全數倒下自動結算）：擊敗 ${unawarded.map((e) => `${e.name}（CR ${e.cr || 0}，${crToXp(e.cr)} XP）`).join("、")}，共 ${encounterXp} XP，平分給存活角色。${grantSummaries.join("；")}`);
    }
    return true;
  } finally { room._xpAwarding = false; }
}
function syncHp(room, entry, character, hp) {
  let ch = character || (entry?.characterId ? room.characters.find((c) => c.id === entry.characterId) : null);
  let en = entry || (ch ? (room.combat?.entries || []).find((e) => e.characterId === ch.id) : null);
  if (en) en.hp = clampInt(hp, 0, en.maxHp || 999, en.hp);
  if (ch) ch.hp = clampInt(hp, 0, ch.maxHp || 999, ch.hp);
  if (en?.isNpc && en.hp <= 0) {
    // 對應 npcCatalog 的單位倒下：worldState 標記死亡（只在存活→死亡轉換時記 audit，避免重複）
    const npc = catalogNpcForEntry(room, en);
    if (npc) {
      if (!room.worldState || typeof room.worldState !== "object") normalizeWorldState(room);
      const st = worldNpc(room, npc);
      if (st.alive !== false) {
        st.alive = false;
        if (!Array.isArray(room.actionAudit)) room.actionAudit = [];
        room.actionAudit.push({ id: uid(), at: now(), summary: `NPC「${npc.name}」在戰鬥中倒下，世界狀態標記已死亡`, rejected: [], undone: false, preState: null });
        room.actionAudit = room.actionAudit.slice(-30);
      }
    }
    maybeAutoAwardEncounterXp(room);
  }
  return { entry: en || null, character: ch || null, hp: en ? en.hp : (ch ? ch.hp : hp) };
}
function parseDiceExpr(expr, fallback) {
  const m = String(expr || "").trim().match(/^(\d+)d(\d+)([+-]\d+)?$/i);
  if (!m) return parseDiceExpr(fallback, "1d8");
  return { count: clampInt(m[1], 1, 10, 1), sides: [4, 6, 8, 10, 12, 20].includes(parseInt(m[2], 10)) ? parseInt(m[2], 10) : 8, modifier: clampInt(m[3] || 0, -10, 20, 0) };
}
function rollDiceExpr(expr, crit = false) {
  const dice = Array.from({ length: expr.count * (crit ? 2 : 1) }, () => 1 + Math.floor(Math.random() * expr.sides));
  return { dice, total: Math.max(0, dice.reduce((a, b) => a + b, 0) + expr.modifier) };
}
function resolveTarget(room, name) {
  const q = clampStr(name, 60).trim();
  if (!q) return null;
  const entries = room.combat?.entries || [];
  let ch = room.characters.find((c) => c.name === q) || room.characters.find((c) => c.name.includes(q) || q.includes(c.name));
  let en = entries.find((e) => e.name === q) || entries.find((e) => e.name.includes(q) || q.includes(e.name));
  if (ch && !en) en = entries.find((e) => e.characterId === ch.id) || null;
  if (en && !ch && en.characterId) ch = room.characters.find((c) => c.id === en.characterId) || null;
  if (!ch && !en) return null;
  return { character: ch || null, entry: en || null, name: en?.name || ch.name };
}
// AI DM 結構化結算：數字一律由 server 決定，模型只表達意圖。
// 解析文末 ```actions [JSON]``` 區塊；無效 action 不靜默丟掉，回傳 rejected 帶原文與原因。
export function validUnitNames(room) {
  const names = [...(room.characters || []).map((c) => c.name),
    ...(room.combat?.entries || []).map((e) => e.name)];
  return [...new Set(names.filter(Boolean))];
}
function targetHint(room) {
  const names = validUnitNames(room);
  return names.length ? `；正確單位名稱：${names.join("、")}` : "";
}
export function validNpcNames(room) {
  return [...new Set(npcCatalog(room).map((n) => n.name).filter(Boolean))];
}
// ---- 世界狀態（NPC 生死/地點/陣營/物品歸屬）：server 權威登記，模型只能用 action 改 ----
// 好感度沿用 room.npcDialogues[npcId].disposition（-5~+5），worldState 不另建第二套。
export function defaultWorldState() {
  return { npcs: {}, locations: [], currentLocationId: null, factions: [], items: [] };
}
function normalizeWorldState(room) {
  const ws = (room.worldState && typeof room.worldState === "object" && !Array.isArray(room.worldState))
    ? room.worldState : defaultWorldState();
  const npcs = {};
  if (ws.npcs && typeof ws.npcs === "object" && !Array.isArray(ws.npcs)) {
    for (const [id, v] of Object.entries(ws.npcs).slice(0, 100)) {
      if (!v || typeof v !== "object") continue;
      npcs[clampStr(id, 80)] = {
        alive: v.alive !== false,
        location: clampStr(v.location, 80),
        notes: clampStr(v.notes, 500),
      };
    }
  }
  const seenLoc = new Set();
  const locations = (Array.isArray(ws.locations) ? ws.locations : []).slice(0, 50)
    .map((l) => ({
      id: clampStr(l?.id, 80) || uid(), name: clampStr(l?.name, 80).trim(),
      discovered: !!l?.discovered, notes: clampStr(l?.notes, 500),
    }))
    .filter((l) => l.name && !seenLoc.has(l.name) && seenLoc.add(l.name));
  const seenFac = new Set();
  const factions = (Array.isArray(ws.factions) ? ws.factions : []).slice(0, 20)
    .map((f) => ({
      id: clampStr(f?.id, 80) || uid(), name: clampStr(f?.name, 80).trim(),
      reputation: clampInt(f?.reputation, -5, 5, 0), notes: clampStr(f?.notes, 500),
    }))
    .filter((f) => f.name && !seenFac.has(f.name) && seenFac.add(f.name));
  const items = (Array.isArray(ws.items) ? ws.items : []).slice(0, 100)
    .map((it) => ({
      id: clampStr(it?.id, 80) || uid(), name: clampStr(it?.name, 80).trim(),
      ownerType: ["character", "npc", "location", "party"].includes(it?.ownerType) ? it.ownerType : "party",
      ownerId: clampStr(it?.ownerId, 80) || "party",
    }))
    .filter((it) => it.name);
  room.worldState = {
    npcs, locations, factions, items,
    currentLocationId: locations.some((l) => l.id === ws.currentLocationId) ? ws.currentLocationId : null,
  };
  return room.worldState;
}
function worldNpc(room, npc) {
  const ws = room.worldState;
  if (!ws.npcs[npc.id]) ws.npcs[npc.id] = { alive: true, location: "", notes: "" };
  return ws.npcs[npc.id];
}
// 物品歸屬同步：非金幣物品登記進 worldState.items（同 id 更新 owner，找不到就登記，上限 100）
function registerWorldItem(room, item, ownerType, ownerId) {
  if (!item || item.kind === "貨幣" || item.name === "金幣") return null;
  if (!room.worldState || !Array.isArray(room.worldState.items)) normalizeWorldState(room);
  const existing = room.worldState.items.find((it) => it.id === item.id);
  if (existing) { existing.name = clampStr(item.name, 80); existing.ownerType = ownerType; existing.ownerId = ownerId; return existing; }
  if (room.worldState.items.length >= 100) return null;
  const rec = { id: clampStr(item.id, 80) || uid(), name: clampStr(item.name, 80), ownerType, ownerId };
  room.worldState.items.push(rec);
  return rec;
}
function removeWorldItem(room, match) {
  if (!room.worldState || !Array.isArray(room.worldState.items)) return false;
  const idx = room.worldState.items.findIndex(match);
  if (idx < 0) return false;
  room.worldState.items.splice(idx, 1);
  return true;
}
// preState 只存好感度快照（全目錄 NPC，缺 thread 視為 0），undo 不碰對話 messages
function npcDispositionsSnapshot(room) {
  const out = {};
  for (const npc of npcCatalog(room)) out[npc.id] = clampInt(room.npcDialogues?.[npc.id]?.disposition, -5, 5, 0);
  for (const [id, t] of Object.entries(room.npcDialogues || {})) {
    if (!(id in out)) out[id] = clampInt(t?.disposition, -5, 5, 0);
  }
  return out;
}
function restoreNpcDispositions(room, dispositions) {
  if (!dispositions || typeof dispositions !== "object") return;
  if (!room.npcDialogues || typeof room.npcDialogues !== "object") room.npcDialogues = {};
  const catalog = new Map(npcCatalog(room).map((n) => [n.id, n]));
  for (const [id, disp] of Object.entries(dispositions)) {
    const thread = room.npcDialogues[id] || { npcId: id, name: catalog.get(id)?.name || id, disposition: 0, messages: [] };
    thread.disposition = clampInt(disp, -5, 5, 0);
    room.npcDialogues[id] = thread;
  }
}
// 戰鬥單位對應 npcCatalog id：monsterId（library-/custom- 前綴）或名稱（去編號、去 NPC・前綴）
function catalogNpcForEntry(room, entry) {
  if (!entry?.isNpc) return null;
  const catalog = npcCatalog(room);
  const byId = new Map(catalog.map((n) => [n.id, n]));
  if (entry.monsterId) {
    const hit = byId.get(entry.monsterId) || byId.get(`library-${entry.monsterId}`) || byId.get(`custom-${entry.monsterId}`);
    if (hit) return hit;
  }
  const name = String(entry.name || "").replace(/\s+\d+$/, "").trim();
  return catalog.find((n) => n.name === name) || catalog.find((n) => n.name === name.replace(/^NPC・/, "")) || null;
}
function findWorldLocation(room, name, create = false) {
  const q = clampStr(name, 80).trim();
  if (!q) return null;
  let loc = room.worldState.locations.find((l) => l.name === q);
  if (!loc && create && room.worldState.locations.length < 50) {
    loc = { id: uid(), name: q, discovered: false, notes: "" };
    room.worldState.locations.push(loc);
  }
  return loc || null;
}
function appendNote(old, note, max = 500) {
  const n = clampStr(note, max).trim();
  if (!n) return clampStr(old, max);
  const joined = old ? `${old}；${n}` : n;
  return joined.length > max ? joined.slice(joined.length - max) : joined;
}
function ownerLabel(room, ownerType, ownerId) {
  if (ownerType === "party") return "隊伍";
  if (ownerType === "character") return room.characters.find((c) => c.id === ownerId)?.name || ownerId;
  if (ownerType === "npc") return npcCatalog(room).find((n) => n.id === ownerId)?.name || ownerId;
  if (ownerType === "location") return room.worldState.locations.find((l) => l.id === ownerId)?.name || ownerId;
  return ownerId;
}
function resolveOwner(room, spec) {
  const q = clampStr(typeof spec === "object" && spec ? (spec.name ?? spec.id ?? spec.ownerId) : spec, 80).trim();
  if (!q) return null;
  if (q === "party" || q === "隊伍") return { ownerType: "party", ownerId: "party", label: "隊伍" };
  const ch = room.characters.find((c) => c.name === q || c.id === q);
  if (ch) return { ownerType: "character", ownerId: ch.id, label: ch.name };
  const npc = npcCatalog(room).find((n) => n.name === q || n.id === q);
  if (npc) return { ownerType: "npc", ownerId: npc.id, label: npc.name };
  const loc = room.worldState.locations.find((l) => l.name === q || l.id === q);
  if (loc) return { ownerType: "location", ownerId: loc.id, label: loc.name };
  return null;
}
export function worldStateContext(room, { forPlayers = false } = {}) {
  ensureRoomShape(room);
  const ws = room.worldState;
  const catalog = npcCatalog(room);
  const byId = new Map(catalog.map((n) => [n.id, n]));
  const current = ws.locations.find((l) => l.id === ws.currentLocationId) || null;
  const parts = [];
  if (current) parts.push(`目前地點：${current.name}${!forPlayers && current.notes ? `（${current.notes}）` : ""}`);
  if (current) {
    const here = Object.entries(ws.npcs)
      .filter(([, v]) => v.location === current.name)
      .map(([id, v]) => `${byId.get(id)?.name || id}（${v.alive ? "存活" : "已死亡"}，好感 ${clampInt(room.npcDialogues[id]?.disposition, -5, 5, 0)}）`);
    if (here.length) parts.push(`此地 NPC：${here.join("、")}`);
  }
  if (ws.factions.length) parts.push(`陣營聲望：${ws.factions.map((f) => `${f.name} ${f.reputation > 0 ? "+" : ""}${f.reputation}`).join("、")}`);
  const dead = Object.entries(ws.npcs).filter(([, v]) => !v.alive).map(([id]) => byId.get(id)?.name || id);
  if (dead.length) parts.push(`已死亡 NPC：${dead.join("、")}`);
  const partyItems = ws.items.filter((it) => it.ownerType === "party").map((it) => it.name);
  if (partyItems.length) parts.push(`隊伍重要物品：${partyItems.join("、")}`);
  if (!parts.length) return "";
  const text = `世界狀態：${parts.join("；")}`;
  return text.length > 800 ? text.slice(0, 799) + "…" : text;
}
// DM 世界狀態編輯（directorTools worldEdit）：驗證先行，通過才 snapshot + audit + 套用。
// 回傳 {error,status} 或 {summary,hint}；所有數值/字串走 normalizeWorldState 的 clamp 與上限。
function applyWorldEdit(room, body) {
  normalizeWorldState(room);
  const ws = room.worldState;
  const kind = clampStr(body.kind, 20);
  const op = clampStr(body.op, 20);
  const src = (body.data && typeof body.data === "object") ? { ...body, ...body.data } : body;
  if (!["npc", "location", "faction", "item", "currentLocation"].includes(kind)) {
    return { status: 400, error: "世界狀態編輯 kind 必須是 npc/location/faction/item/currentLocation" };
  }
  if (!["upsert", "delete"].includes(op)) return { status: 400, error: "世界狀態編輯 op 必須是 upsert/delete" };
  const fail = (error) => ({ status: 400, error });
  // 先解析目標與驗證（不動狀態），通過後才 snapshot/audit/套用
  let apply = null, summary = "", hint = "";
  if (kind === "npc") {
    const catalog = npcCatalog(room);
    const q = clampStr(src.npcId ?? src.id ?? src.name, 80).trim();
    const npc = catalog.find((n) => n.id === q || n.name === q);
    if (!npc) return fail(`找不到 NPC「${q}」；正確名稱：${validNpcNames(room).join("、")}`);
    const existing = ws.npcs[npc.id];
    if (op === "delete") {
      if (!existing) return fail(`NPC「${npc.name}」尚未登記世界狀態，無可刪除`);
      summary = `DM 刪除 NPC「${npc.name}」的世界狀態登記`;
      apply = () => { delete ws.npcs[npc.id]; };
    } else {
      if (!existing && Object.keys(ws.npcs).length >= 100) return fail("NPC 世界狀態已達上限 100 筆，請先刪除不需要的登記");
      const wasDead = existing && existing.alive === false;
      const alive = src.alive === undefined ? (existing ? existing.alive : true) : !!src.alive;
      summary = wasDead && alive ? `DM 復活 NPC「${npc.name}」` : `DM 更新 NPC「${npc.name}」世界狀態`;
      if (wasDead && alive && room.combat?.active
        && (room.combat.entries || []).some((e) => e.hp <= 0 && catalogNpcForEntry(room, e)?.id === npc.id)) {
        hint = "戰鬥中的單位需另外處理";
      }
      apply = () => {
        const rec = worldNpc(room, npc);
        rec.alive = alive;
        if (src.location !== undefined) rec.location = clampStr(src.location, 80);
        if (src.notes !== undefined) rec.notes = clampStr(src.notes, 500);
      };
    }
  } else if (kind === "currentLocation") {
    const targetId = op === "delete" ? null : (src.currentLocationId ?? src.locationId ?? src.id ?? null);
    if (targetId !== null && !ws.locations.some((l) => l.id === targetId)) {
      return fail("目前地點必須是已登記的地點，或設為 null");
    }
    const loc = ws.locations.find((l) => l.id === targetId);
    summary = loc ? `DM 設定目前地點為「${loc.name}」` : "DM 清除目前地點";
    apply = () => { ws.currentLocationId = targetId; };
  } else {
    const conf = {
      location: { list: ws.locations, cap: 50, label: "地點" },
      faction: { list: ws.factions, cap: 20, label: "陣營" },
      item: { list: ws.items, cap: 100, label: "物品" },
    }[kind];
    const id = clampStr(src.id, 80).trim();
    const name = clampStr(src.name, 80).trim();
    let existing = id ? conf.list.find((x) => x.id === id) : null;
    // 地點/陣營名稱唯一（normalize 會去重）：同名視為更新同一筆；物品同名可多筆，只認 id
    if (!existing && kind !== "item" && name) existing = conf.list.find((x) => x.name === name) || null;
    if (op === "delete") {
      if (!existing) return fail(`找不到要刪除的${conf.label}「${name || id}」`);
      summary = `DM 刪除${conf.label}「${existing.name}」`;
      apply = () => {
        conf.list.splice(conf.list.indexOf(existing), 1);
        if (kind === "location" && ws.currentLocationId === existing.id) ws.currentLocationId = null;
      };
    } else {
      if (!existing && conf.list.length >= conf.cap) return fail(`${conf.label}已達上限 ${conf.cap} 筆，請先刪除不需要的項目`);
      const finalName = name || existing?.name || "";
      if (!finalName) return fail(`${conf.label}需要名稱`);
      if (kind !== "item" && conf.list.some((x) => x !== existing && x.name === finalName)) {
        return fail(`已有同名${conf.label}「${finalName}」，請改名或直接編輯該筆`);
      }
      if (kind === "item" && src.ownerType !== undefined
        && !["character", "npc", "location", "party"].includes(src.ownerType)) {
        return fail("物品 ownerType 必須是 character/npc/location/party");
      }
      summary = existing ? `DM 更新${conf.label}「${finalName}」` : `DM 新增${conf.label}「${finalName}」`;
      apply = () => {
        const rec = existing || { id: id || uid() };
        rec.name = finalName;
        if (kind === "location") {
          if (src.discovered !== undefined) rec.discovered = !!src.discovered;
          else if (!existing) rec.discovered = false;
          if (src.notes !== undefined) rec.notes = clampStr(src.notes, 500);
          else if (!existing) rec.notes = "";
        } else if (kind === "faction") {
          if (src.reputation !== undefined) rec.reputation = clampInt(src.reputation, -5, 5, 0);
          else if (!existing) rec.reputation = 0;
          if (src.notes !== undefined) rec.notes = clampStr(src.notes, 500);
          else if (!existing) rec.notes = "";
        } else {
          if (src.ownerType !== undefined) rec.ownerType = src.ownerType;
          else if (!existing) rec.ownerType = "party";
          if (src.ownerId !== undefined) rec.ownerId = clampStr(src.ownerId, 80) || "party";
          else if (!existing) rec.ownerId = "party";
          if (rec.ownerType === "party") rec.ownerId = "party";
        }
        if (!existing) conf.list.push(rec);
      };
    }
  }
  takeSnapshot(room, "DM 編輯世界狀態", true);
  const preState = { worldState: deepClone(room.worldState) }; // DM 編輯只還原世界狀態，不打回 HP/戰鬥等之後的變更
  apply();
  normalizeWorldState(room);
  if (!Array.isArray(room.actionAudit)) room.actionAudit = [];
  room.actionAudit.push({
    id: uid(), at: now(), source: "dm", summary, rejected: [], undone: false, preState,
  });
  room.actionAudit = room.actionAudit.slice(-30);
  return { summary, hint };
}
// publicView 世界狀態過濾：非房主看不到 notes 與未發現地點；AI 的 worldStateContext 不受影響
function worldStateView(room, isHost) {
  const ws = room.worldState;
  if (isHost) return ws;
  const discoveredNames = new Set(ws.locations.filter((l) => l.discovered).map((l) => l.name));
  return {
    npcs: Object.fromEntries(Object.entries(ws.npcs).map(([id, v]) => [id, { alive: v.alive, location: discoveredNames.has(v.location) ? v.location : "" }])),
    locations: ws.locations.filter((l) => l.discovered).map((l) => ({ id: l.id, name: l.name, discovered: true })),
    currentLocationId: ws.currentLocationId,
    factions: ws.factions.map((f) => ({ id: f.id, name: f.name, reputation: f.reputation })),
    items: ws.items,
  };
}
export function parseMonsterAttacks(attacks) {
  const out = [];
  for (const seg of String(attacks || "").split(/[；;]/)) {
    const m = seg.trim().match(/^(.+?)\s*([+-]\d+)\s*(?:[，,]\s*(\d+d\d+(?:[+-]\d+)?))?/);
    if (!m) continue;
    const name = m[1].replace(/^無武裝或/, "").trim();
    if (!name || /施法/.test(name)) continue;
    const bonus = clampInt(m[2], -10, 30, 0);
    // 沒寫傷害骰的攻擊（自訂怪物常見）：依武器類型推定骰面，修正約為加值扣熟練 +2，不退回裸 1d6。
    let damage = m[3] || null;
    if (!damage) {
      const die = /長弓|輕弩|重弩|長劍|戰錘|巨棒/.test(name) ? 8
        : /棍棒|匕首|飛鏢|徒手|拳/.test(name) ? 4
        : /巨斧/.test(name) ? 12 : 6;
      const mod = Math.max(0, bonus - 2);
      damage = `1d${die}${mod ? "+" + mod : ""}`;
    }
    out.push({ name, bonus, damage });
  }
  return out;
}
export function pickMonsterAttack(attacks, attackName) {
  const list = parseMonsterAttacks(attacks);
  if (!list.length) return null;
  const q = clampStr(attackName, 40).trim();
  if (q) {
    const hit = list.find((x) => x.name.includes(q) || q.includes(x.name));
    if (hit) return hit;
  }
  return list.find((x) => x.damage) || list[0];
}
function findLibraryMonster(room, spec) {
  const id = spec?.monsterId || spec?.id;
  if (id) {
    const byId = MONSTERS.find((m) => m.id === id) || (room.customMonsters || []).find((m) => m.id === id);
    if (byId) return byId;
  }
  const name = clampStr(spec?.name, 40).trim();
  if (name) return MONSTERS.find((m) => m.name === name) || (room.customMonsters || []).find((m) => m.name === name) || null;
  return null;
}
function characterAttackProfile(ch, attackName) {
  const label = clampStr(attackName, 40).trim() || "武器攻擊";
  const str = abilityMod(ch, "str"), dex = abilityMod(ch, "dex");
  const cast = Math.max(abilityMod(ch, "int"), abilityMod(ch, "wis"), abilityMod(ch, "cha"));
  if (/火焰箭|冷凍射線|電爪|魔能爆|聖火術|惡毒嘲弄|荊棘鞭|戲法|法術/.test(label)) {
    return { label, bonus: 2 + cast, expr: parseDiceExpr(/聖火術|惡毒嘲弄/.test(label) ? "1d8" : "1d10") };
  }
  if (/弓|弩/.test(label)) return { label, bonus: 2 + dex, expr: parseDiceExpr(`1d8${dex >= 0 ? "+" : ""}${dex}`) };
  if (/匕首|短劍|細劍/.test(label)) { const mod = Math.max(str, dex); return { label, bonus: 2 + mod, expr: parseDiceExpr(`1d6${mod >= 0 ? "+" : ""}${mod}`) }; }
  if (/巨斧/.test(label)) return { label, bonus: 2 + str, expr: parseDiceExpr(`1d12${str >= 0 ? "+" : ""}${str}`) };
  if (/巨劍|雙手劍/.test(label)) return { label, bonus: 2 + str, expr: parseDiceExpr(`2d6${str >= 0 ? "+" : ""}${str}`) };
  const mod = Math.max(str, dex); // 行動卡武器加值算法：2 + max(力量, 敏捷)
  return { label, bonus: 2 + mod, expr: parseDiceExpr(`1d8${mod >= 0 ? "+" : ""}${mod}`) };
}
// Server 結算一次攻擊：擲 d20+加值 vs AC，自然 20 爆擊雙倍骰、自然 1 失手，命中才擲傷害。
function recordAttackOutcome(room, attackerName, targetName, hit, crit, damage) {
  if (!Array.isArray(room.attackOutcomes)) room.attackOutcomes = [];
  room.attackOutcomes.push({ attacker: attackerName, target: targetName, hit, crit, damage, at: now(), afterMsg: (room.messages || []).length });
  room.attackOutcomes = room.attackOutcomes.slice(-20);
}
export function serverAttack(room, attacker, target, attackName = "") {
  if (!attacker?.name) return { ok: false, reason: "找不到攻擊者" };
  if (!target?.name) return { ok: false, reason: "找不到目標" };
  const attackerHp = attacker.entry ? attacker.entry.hp : attacker.character.hp;
  if (attackerHp <= 0) return { ok: false, reason: `${attacker.name} 已倒下，不能攻擊` };
  const targetHp = target.entry ? target.entry.hp : target.character.hp;
  if (targetHp <= 0) return { ok: false, reason: `${target.name} 已倒下，不需要再攻擊` };
  let label, bonus, expr;
  const isMonster = !!attacker.entry?.isNpc || (!attacker.character && !!attacker.entry);
  if (isMonster) {
    const baseName = String(attacker.entry.name || "").replace(/\s+\d+$/, "");
    const base = MONSTERS.find((m) => m.id === attacker.entry.monsterId)
      || (room.customMonsters || []).find((m) => m.id === attacker.entry.monsterId)
      || MONSTERS.find((m) => m.name === baseName)
      || (room.customMonsters || []).find((m) => m.name === baseName);
    const pick = pickMonsterAttack(base?.attacks || attacker.entry.attacks || "", attackName);
    if (pick) { label = pick.name; bonus = pick.bonus; expr = parseDiceExpr(pick.damage || "1d6"); }
    else { label = clampStr(attackName, 40).trim() || "攻擊"; bonus = 3; expr = parseDiceExpr("1d6+1"); }
  } else {
    ({ label, bonus, expr } = characterAttackProfile(attacker.character, attackName));
  }
  const ac = target.entry ? target.entry.ac : target.character.ac;
  const nat = 1 + Math.floor(Math.random() * 20);
  const total = nat + bonus;
  const crit = nat === 20;
  const hit = crit || (nat !== 1 && total >= ac);
  if (!Array.isArray(room.rolls)) room.rolls = [];
  room.rolls.push({ id: uid(), at: now(), author: attacker.name, label, characterId: attacker.character?.id || null, portraitId: attacker.entry?.portraitId || attacker.character?.portraitId || null, portraitUrl: attacker.entry?.portraitUrl || attacker.character?.portraitUrl || null, sides: 20, count: 1, modifier: bonus, advantage: null, dice: [nat], kept: [nat], total });
  const bonusText = bonus ? (bonus > 0 ? ` +${bonus}` : ` ${bonus}`) : "";
  if (!hit) {
    const summary = `⚔ ${attacker.name} 以${label}攻擊 ${target.name}：d20 [${nat}]${bonusText} = ${total}（AC ${ac}，${nat === 1 ? "自然 1，" : ""}未命中）`;
    systemMsg(room, summary);
    recordAttackOutcome(room, attacker.name, target.name, false, false, 0);
    return { ok: true, hit: false, crit: false, attackRoll: nat, attackTotal: total, damage: 0, targetName: target.name, summary };
  }
  const dmg = rollDiceExpr(expr, crit);
  room.rolls.push({ id: uid(), at: now(), author: attacker.name, label: `${label}傷害`, characterId: attacker.character?.id || null, portraitId: attacker.entry?.portraitId || attacker.character?.portraitId || null, portraitUrl: attacker.entry?.portraitUrl || attacker.character?.portraitUrl || null, sides: expr.sides, count: dmg.dice.length, modifier: expr.modifier, advantage: null, dice: dmg.dice, kept: dmg.dice, total: dmg.total });
  const synced = syncHp(room, target.entry, target.character, Math.max(0, targetHp - dmg.total));
  const summary = `⚔ ${attacker.name} 以${label}攻擊 ${target.name}：d20 [${nat}]${bonusText} = ${total}（AC ${ac}，${crit ? "自然 20 爆擊！" : "命中"}）造成 ${dmg.total} 傷害 [${dmg.dice.join(", ")}]，${target.name} HP ${synced.hp}${synced.hp <= 0 ? "，倒下了！" : ""}`;
  systemMsg(room, summary);
  recordAttackOutcome(room, attacker.name, target.name, true, crit, dmg.total);
  return { ok: true, hit: true, crit, attackRoll: nat, attackTotal: total, damage: dmg.total, targetName: target.name, targetHp: synced.hp, summary };
}
export function parseAiActions(text) {
  const actions = [];
  const rejected = [];
  const stripped = String(text || "").replace(/```actions\s*([\s\S]*?)```/gi, (_m, body) => {
    try {
      const parsed = JSON.parse(body.trim());
      if (Array.isArray(parsed)) actions.push(...parsed);
      else if (parsed && typeof parsed === "object") actions.push(parsed);
      else rejected.push({ action: body.trim().slice(0, 500), reason: "actions JSON 不是陣列或物件" });
    } catch (e) {
      rejected.push({ action: body.trim().slice(0, 500), reason: `actions JSON 解析失敗：${e.message}` });
    }
    return "";
  }).trim();
  if (actions.length > 8) {
    for (const extra of actions.slice(8)) rejected.push({ action: extra, reason: "actions 超過 8 個上限，未執行" });
  }
  return { text: stripped, actions: actions.slice(0, 8), rejected };
}
// 回傳 { applied:[{action,summary}], rejected:[{action,reason,partial?}], summaries:[...] }
// partial=true 表示 action 已用 server 數值套用、只有模型給的數字被 clamp/忽略，重試時不要重送。
export function applyAiActions(room, actions, opts = {}) {
  ensureRoomShape(room);
  const list = (Array.isArray(actions) ? actions : []).slice(0, 8);
  const applied = [];
  const rejected = [...(opts.preRejected || [])];
  const summaries = [];
  const msgSummaries = [];
  const reject = (action, reason, partial = false) => rejected.push({ action, reason, ...(partial ? { partial: true } : {}) });
  const done = (action, summary, alreadyMessaged = false) => {
    applied.push({ action, summary });
    if (summary) { summaries.push(summary); if (!alreadyMessaged) msgSummaries.push(summary); }
  };
  if (!list.length && !rejected.length) return { applied, rejected, summaries };
  const preState = stripLargeData(deepClone({
    characters: room.characters, combat: room.combat, lootPool: room.lootPool,
    quests: room.quests, pendingRolls: room.pendingRolls, rolls: room.rolls,
    worldState: room.worldState, npcDispositions: npcDispositionsSnapshot(room),
    lastEncounterMaxCr: room.lastEncounterMaxCr || 0,
  }));
  for (const a of list) {
    if (!a || typeof a !== "object" || Array.isArray(a)) { reject(a, "action 不是物件"); continue; }
    try {
      if (a.type === "request_roll") {
        const ch = a.characterName ? room.characters.find((c) => c.name === clampStr(a.characterName, 40)) || room.characters.find((c) => c.name.includes(clampStr(a.characterName, 40))) : null;
        const pl = ch ? room.players.find((p) => p.id === ch.ownerId)
          : room.players.find((p) => p.displayName === clampStr(a.playerName, 30));
        if (!pl) { reject(a, `找不到要擲骰的玩家/角色「${clampStr(a.characterName || a.playerName, 40)}」`); continue; }
        const dc = clampInt(a.dc, 5, 30, 10);
        const modifier = clampInt(a.modifier, -10, 20, 0);
        if (a.dc !== undefined && Number(a.dc) !== dc) reject(a, `dc ${a.dc} 超出 5–30，已 clamp 為 ${dc}`, true);
        if (a.modifier !== undefined && Number(a.modifier) !== modifier) reject(a, `modifier ${a.modifier} 超出 -10–20，已 clamp 為 ${modifier}`, true);
        const own = ch || room.characters.find((c) => c.ownerId === pl.id) || null;
        const pr = {
          id: uid(), playerId: pl.id, characterName: own?.name || clampStr(a.characterName, 40) || pl.displayName,
          label: clampStr(a.label || "檢定", 60), ability: clampStr(a.ability, 20),
          dc, modifier, status: "pending", result: null, success: null,
        };
        room.pendingRolls.push(pr);
        done(a, `請 ${pr.characterName} 做「${pr.label}」檢定（DC ${pr.dc}${pr.modifier ? `，修正 ${pr.modifier > 0 ? "+" : ""}${pr.modifier}` : ""}）`);
      } else if (a.type === "attack") {
        const attacker = resolveTarget(room, a.attacker);
        const target = resolveTarget(room, a.target);
        if (!attacker) { reject(a, `找不到攻擊者「${clampStr(a.attacker, 40)}」${targetHint(room)}`); continue; }
        if (!target) { reject(a, `找不到目標「${clampStr(a.target, 40)}」${targetHint(room)}`); continue; }
        const res = serverAttack(room, attacker, target, a.attackName || "");
        if (!res.ok) { reject(a, res.reason); continue; }
        done(a, res.summary, true);
      } else if (a.type === "start_encounter") {
        const specs = [];
        if (Array.isArray(a.monsterIds)) for (const id of a.monsterIds) specs.push({ monsterId: id, count: 1 });
        if (Array.isArray(a.monsters)) for (const m of a.monsters) specs.push(m || {});
        if (!specs.length && (a.name || a.monsterId)) specs.push({ name: a.name, monsterId: a.monsterId, count: a.count });
        if (!specs.length) { reject(a, "start_encounter 需要 monsters（庫內只需 name 與 count）或 monsterIds"); continue; }
        const monsterEntries = [];
        for (const spec of specs) {
          if (monsterEntries.length >= 10) { reject(a, "start_encounter 怪物總數超過 10，多餘的未加入", true); break; }
          const base = findLibraryMonster(room, spec);
          const countRaw = spec.count === undefined ? 1 : Number(spec.count);
          const count = Math.min(clampInt(spec.count, 1, 10, 1), 10 - monsterEntries.length);
          if (countRaw !== count) reject(a, `怪物數量 ${spec.count} 已 clamp 為 ${count}`, true);
          let hp, ac, cr, attacks, monsterId, portraitId;
          if (base) {
            // 庫內怪物數值鎖定：模型給的 hp/ac/cr/attacks 一律忽略並記錄
            for (const field of ["hp", "ac", "cr", "attacks"]) {
              if (spec[field] !== undefined && String(spec[field]) !== String(base[field])) {
                reject(a, `庫內怪物「${base.name}」的 ${field} 由 server 鎖定為 ${base[field]}，模型給的 ${spec[field]} 已忽略`, true);
              }
            }
            hp = base.hp; ac = base.ac; cr = base.cr; attacks = base.attacks; monsterId = base.id;
            portraitId = MONSTERS.some((m) => m.id === base.id) ? "monster-" + base.id : "ai-dm";
          } else {
            if (!clampStr(spec.name, 40).trim()) { reject(a, "自訂怪物需要 name（庫內怪物請給正確名稱）"); continue; }
            hp = clampInt(spec.hp, 1, 999, 10); ac = clampInt(spec.ac, 0, 30, 10);
            cr = Math.min(30, Math.max(0, parseFloat(spec.cr) || 0));
            attacks = clampStr(spec.attacks, 300); monsterId = null; portraitId = "ai-dm";
            if (spec.hp !== undefined && Number(spec.hp) !== hp) reject(a, `自訂怪物 hp ${spec.hp} 已 clamp 為 ${hp}`, true);
            if (spec.ac !== undefined && Number(spec.ac) !== ac) reject(a, `自訂怪物 ac ${spec.ac} 已 clamp 為 ${ac}`, true);
            if (spec.cr !== undefined && Number(spec.cr) !== cr) reject(a, `自訂怪物 cr ${spec.cr} 已 clamp 為 ${cr}`, true);
          }
          for (let i = 0; i < count; i++) {
            const name = clampStr(spec.name || base?.name || "敵人", 40) + (count > 1 ? ` ${i + 1}` : "");
            monsterEntries.push({
              id: uid(), name, initiative: 1 + Math.floor(Math.random() * 20),
              hp, maxHp: hp, ac, conditions: "",
              isNpc: true, characterId: null, portraitId, portraitUrl: null,
              monsterId, cr, attacks,
            });
          }
        }
        if (!monsterEntries.length) { reject(a, "start_encounter 沒有可加入的怪物"); continue; }
        room.lastEncounterMaxCr = Math.max(encounterMaxCr(room), ...monsterEntries.map((e) => e.cr || 0));
        if (!room.combat?.active) {
          autoSnapshot(room, "戰鬥開始前（自動）");
          const party = room.characters.map((c) => ({
            id: uid(), name: c.name, initiative: 1 + Math.floor(Math.random() * 20) + abilityMod(c, "dex"),
            hp: c.hp, maxHp: c.maxHp, ac: c.ac, conditions: c.conditions || "", isNpc: false,
            characterId: c.id, portraitId: c.portraitId || defaultPortrait(c.ancestry, c.className),
            portraitUrl: c.portraitUrl || null, cr: 0, monsterId: null, attacks: "",
          }));
          room.combat = { active: true, round: 1, turnIndex: 0, xpAwarded: false, xpAwardedIds: [], entries: [...party, ...monsterEntries].sort((x, y) => y.initiative - x.initiative) };
          room.turnFlow.actedPlayerIds = [];
        } else {
          // 增援加入：重新開啟 XP 結算，已發過的 entry id 保留避免重複
          room.combat.xpAwarded = false;
          if (!Array.isArray(room.combat.xpAwardedIds)) room.combat.xpAwardedIds = [];
          room.combat.entries.push(...monsterEntries);
          room.combat.entries.sort((x, y) => y.initiative - x.initiative);
          room.combat.turnIndex = Math.min(room.combat.turnIndex, room.combat.entries.length - 1);
        }
        syncCombatTurn(room);
        let summary = `戰鬥開始：${monsterEntries.map((e) => e.name).join("、")} 加入先攻`;
        if (combatCurrentEntry(room)?.isNpc) {
          const chain = resolveNpcChain(room);
          if (chain.attacks?.length) summary += `；${chain.attacks.join("；")}`;
        } else if (combatCurrentEntry(room)) systemMsg(room, `⚔ 第 ${room.combat.round} 輪，輪到 ${combatCurrentEntry(room).name}。`);
        done(a, summary);
      } else if (a.type === "damage" || a.type === "heal") {
        const t = resolveTarget(room, a.target);
        if (!t) { reject(a, `找不到目標「${clampStr(a.target, 40)}」${targetHint(room)}`); continue; }
        let amount, diceNote = "";
        if (a.dice !== undefined && a.dice !== null && a.dice !== "") {
          const diceStr = String(a.dice).trim();
          if (!/^\d+d(4|6|8|10|12|20)([+-]\d+)?$/i.test(diceStr)) { reject(a, `dice「${diceStr.slice(0, 30)}」格式無效，請用如 "2d6" 的骰式`); continue; }
          const expr = parseDiceExpr(diceStr);
          const rawCount = parseInt(diceStr, 10);
          if (rawCount !== expr.count) reject(a, `dice 顆數 ${rawCount} 已 clamp 為 ${expr.count}`, true);
          const roll = rollDiceExpr(expr);
          amount = roll.total;
          diceNote = `（${diceStr} 擲出 [${roll.dice.join(", ")}]）`;
          if (!Array.isArray(room.rolls)) room.rolls = [];
          room.rolls.push({ id: uid(), at: now(), author: "系統", label: a.type === "damage" ? "傷害骰" : "治療骰", characterId: t.character?.id || null, portraitId: t.entry?.portraitId || t.character?.portraitId || null, portraitUrl: null, sides: expr.sides, count: roll.dice.length, modifier: expr.modifier, advantage: null, dice: roll.dice, kept: roll.dice, total: roll.total });
        } else if (a.amount !== undefined) {
          amount = clampInt(a.amount, 0, 100, 0);
          if (Number(a.amount) !== amount) reject(a, `${a.type} amount ${a.amount} 已 clamp 為 ${amount}；攻擊請改用 attack action`, true);
        } else { reject(a, `${a.type} 需要 dice（如 "2d6"）或 amount`); continue; }
        const cur = t.entry ? t.entry.hp : t.character.hp;
        const max = t.entry ? t.entry.maxHp : t.character.maxHp;
        const next = a.type === "damage" ? Math.max(0, cur - amount) : Math.min(max, cur + amount);
        syncHp(room, t.entry, t.character, next);
        done(a, a.type === "damage"
          ? `${t.name} 受到 ${amount} 傷害${diceNote}（HP ${next}/${max}）${next <= 0 ? "，倒下了" : ""}`
          : `${t.name} 回復 ${amount} HP${diceNote}（${next}/${max}）`);
      } else if (a.type === "condition") {
        const t = resolveTarget(room, a.target);
        const cond = clampStr(a.condition, 30).trim();
        if (!t) { reject(a, `找不到目標「${clampStr(a.target, 40)}」${targetHint(room)}`); continue; }
        if (!cond) { reject(a, "condition 需要狀態名稱"); continue; }
        const apply = (obj) => {
          const list2 = String(obj.conditions || "").split(/[、,]/).map((x) => x.trim()).filter(Boolean);
          obj.conditions = (a.remove ? list2.filter((x) => x !== cond) : [...new Set([...list2, cond])]).join("、");
        };
        if (t.entry) apply(t.entry);
        if (t.character) apply(t.character);
        done(a, `${t.name} ${a.remove ? "解除" : "獲得"}狀態「${cond}」`);
      } else if (a.type === "loot") {
        const items = (Array.isArray(a.items) ? a.items : []).slice(0, 10);
        if (!items.length) { reject(a, "loot 需要 items 陣列"); continue; }
        const maxCr = encounterMaxCr(room);
        const cap = lootGpCapForCr(maxCr);
        let gpBudget = cap; // 金幣與非金幣物品價值共用同一個預算上限
        const names = [];
        for (const it of items) {
          if (!it || typeof it !== "object") { reject(a, "loot item 不是物件，已略過", true); continue; }
          const name = clampStr(it.name || (it.gp ? "金幣" : ""), 60);
          if (!name) { reject(a, "loot item 缺 name/gp，已略過", true); continue; }
          const isCoin = name === "金幣";
          const gpRaw = clampInt(it.gp ?? (isCoin ? it.qty : 0), 0, 999999, 0);
          const gp = Math.min(gpRaw, gpBudget);
          if (gp < gpRaw) reject(a, `loot gp ${gpRaw} 超過上限 ${cap}（遭遇最高 CR ${maxCr}），已 clamp 為 ${gp}`, true);
          gpBudget -= gp;
          if (isCoin && gp <= 0) continue;
          let qty = isCoin ? gp : clampInt(it.qty, 1, 99, 1);
          if (!isCoin && it.qty !== undefined && Number(it.qty) !== qty) reject(a, `loot qty ${it.qty} 已 clamp 為 ${qty}`, true);
          let value = clampInt(it.value, 0, 999999, 0);
          if (!isCoin) {
            // 非金幣物品以 value×qty 計入共用預算；value=0 以 1 gp 計，避免無限量
            const unit = Math.max(1, value);
            const affordable = Math.floor(gpBudget / unit);
            if (affordable <= 0) {
              if (gpBudget > 0 && value > 0) { value = gpBudget; qty = 1; reject(a, `loot「${name}」價值超過剩餘預算 ${gpBudget}（上限 ${cap}，遭遇最高 CR ${maxCr}），已 clamp 價值為 ${value}`, true); gpBudget -= value * qty; }
              else { reject(a, `loot「${name}」超過共用預算上限 ${cap}（遭遇最高 CR ${maxCr}），未發放`, true); continue; }
            } else {
              if (qty > affordable) {
                reject(a, `loot「${name}」x${qty} 價值 ${unit * qty} 超過剩餘預算 ${gpBudget}（上限 ${cap}），已 clamp 為 x${affordable}`, true);
                qty = affordable;
              }
              gpBudget -= unit * qty;
            }
          }
          const lootItem = { id: uid(), name, kind: isCoin ? "貨幣" : clampStr(it.kind || "奇物", 20), rarity: "普通", qty, value: gp || value, notes: "AI DM 發放", source: "ai" };
          room.lootPool.push(lootItem);
          // 新物品只能透過既有 loot 進入世界狀態（隊伍持有），item_transfer 不憑空生成
          if (!isCoin) {
            if (room.worldState.items.length < 100) room.worldState.items.push({ id: lootItem.id, name, ownerType: "party", ownerId: "party" });
            else reject(a, `世界物品已達上限 100，「${name}」未登記進世界狀態`, true);
          }
          names.push(isCoin ? `${qty} gp` : `${name} x${qty}`);
        }
        if (!names.length) { reject(a, `loot 金幣全數超過上限 ${cap}（遭遇最高 CR ${maxCr}），未發放`); continue; }
        done(a, `戰利品加入戰利品池：${names.join("、")}`);
      } else if (a.type === "xp") {
        if (room.combat?.active) { reject(a, "戰鬥 XP 由 server 依 CR 在遭遇結束時結算，xp action 只用於非戰鬥獎勵"); continue; }
        const cap = aiXpCap(room);
        const amountRaw = clampInt(a.amount, 0, 999999, 0);
        const amount = Math.min(amountRaw, cap);
        if (amount < amountRaw) reject(a, `xp ${amountRaw} 超過非戰鬥獎勵上限 ${cap}（隊伍平均等級升級所需 XP 的 25%），已 clamp 為 ${amount}`, true);
        if (amount <= 0) { reject(a, "xp amount 必須大於 0"); continue; }
        const targets = (a.all || a.target === "all") ? [...room.characters]
          : [resolveTarget(room, a.target)?.character].filter(Boolean);
        if (!targets.length) { reject(a, `找不到 XP 目標「${clampStr(a.target, 40)}」${targetHint(room)}`); continue; }
        for (const ch of targets) done(a, grantXp(room, ch, amount));
      } else if (a.type === "npc_update") {
        const npc = npcCatalog(room).find((n) => n.name === clampStr(a.name, 80).trim());
        if (!npc) { reject(a, `找不到 NPC「${clampStr(a.name, 80)}」；正確 NPC 名稱：${validNpcNames(room).join("、")}`); continue; }
        const st = worldNpc(room, npc);
        const wantsRevive = a.alive === true && !st.alive;
        const wantsMove = a.location !== undefined && clampStr(a.location, 80).trim() !== st.location;
        const wantsDisp = a.dispositionDelta !== undefined && Number(a.dispositionDelta) !== 0;
        if (!st.alive && (wantsRevive || wantsMove || wantsDisp)) {
          reject(a, `NPC「${npc.name}」已死亡，不能復活、移動或改好感度，只能加 note`); continue;
        }
        if (a.alive === undefined && a.location === undefined && a.dispositionDelta === undefined && !clampStr(a.note, 500).trim()) {
          reject(a, "npc_update 需要 alive/location/dispositionDelta/note 至少一項"); continue;
        }
        const changes = [];
        if (a.alive === false && st.alive) { st.alive = false; changes.push("已死亡"); }
        if (a.location !== undefined && st.alive) {
          const locName = clampStr(a.location, 80).trim();
          if (locName && !findWorldLocation(room, locName, true)) reject(a, `地點已達上限 50，「${locName}」未登記`, true);
          st.location = locName; changes.push(`位於${locName || "未知地點"}`);
        }
        if (a.dispositionDelta !== undefined && st.alive) {
          const delta = clampInt(a.dispositionDelta, -1, 1, 0);
          if (Number(a.dispositionDelta) !== delta) reject(a, `dispositionDelta ${a.dispositionDelta} 已 clamp 為 ${delta}（-1~+1）`, true);
          if (delta) {
            const thread = room.npcDialogues[npc.id] || { npcId: npc.id, name: npc.name, disposition: 0, messages: [] };
            thread.disposition = clampInt((thread.disposition || 0) + delta, -5, 5, 0);
            room.npcDialogues[npc.id] = thread;
            changes.push(`好感 ${delta > 0 ? "+" : ""}${delta}（現 ${thread.disposition}）`);
          }
        }
        if (clampStr(a.note, 500).trim()) { st.notes = appendNote(st.notes, a.note); changes.push("筆記更新"); }
        done(a, `NPC「${npc.name}」${changes.join("、") || "無變化"}`);
      } else if (a.type === "location_update") {
        const name = clampStr(a.name, 80).trim();
        if (!name) { reject(a, "location_update 需要 name"); continue; }
        let loc = findWorldLocation(room, name, false);
        if (!loc) {
          if (room.worldState.locations.length >= 50) { reject(a, `地點已達上限 50，「${name}」未建立`); continue; }
          loc = findWorldLocation(room, name, true);
        }
        if (a.discovered !== undefined) loc.discovered = !!a.discovered;
        if (clampStr(a.note, 500).trim()) loc.notes = appendNote(loc.notes, a.note);
        if (a.setCurrent) { room.worldState.currentLocationId = loc.id; loc.discovered = true; }
        done(a, `地點「${loc.name}」${a.setCurrent ? "設為目前地點" : "更新"}${loc.discovered ? "（已探索）" : ""}`);
      } else if (a.type === "faction_update") {
        const name = clampStr(a.name, 80).trim();
        if (!name) { reject(a, "faction_update 需要 name"); continue; }
        let fac = room.worldState.factions.find((f) => f.name === name);
        if (!fac) {
          if (room.worldState.factions.length >= 20) { reject(a, `陣營已達上限 20，「${name}」未建立`); continue; }
          fac = { id: uid(), name, reputation: 0, notes: "" };
          room.worldState.factions.push(fac);
        }
        if (a.reputationDelta !== undefined) {
          const delta = clampInt(a.reputationDelta, -1, 1, 0);
          if (Number(a.reputationDelta) !== delta) reject(a, `reputationDelta ${a.reputationDelta} 已 clamp 為 ${delta}（-1~+1）`, true);
          fac.reputation = clampInt(fac.reputation + delta, -5, 5, 0);
        }
        if (clampStr(a.note, 500).trim()) fac.notes = appendNote(fac.notes, a.note);
        done(a, `陣營「${fac.name}」聲望 ${fac.reputation > 0 ? "+" : ""}${fac.reputation}`);
      } else if (a.type === "item_transfer") {
        const itemName = clampStr(a.item, 80).trim();
        const from = resolveOwner(room, a.from);
        // 同名物品先用名稱+from 的 owner 找，找不到才退回只用名稱（再由下方 owner 檢查拒絕）
        const candidates = room.worldState.items.filter((it) => it.name === itemName || it.id === itemName);
        const item = (from && candidates.find((it) => it.ownerType === from.ownerType && it.ownerId === from.ownerId)) || candidates[0];
        if (!item) { reject(a, `找不到物品「${itemName}」；物品不能憑空生成，新物品只能透過 loot`); continue; }
        const currentLabel = ownerLabel(room, item.ownerType, item.ownerId);
        if (!from || from.ownerType !== item.ownerType || from.ownerId !== item.ownerId) {
          reject(a, `物品「${item.name}」目前屬於「${currentLabel}」，與 from「${clampStr(a.from, 80)}」不符`); continue;
        }
        const to = resolveOwner(room, a.to);
        if (!to) { reject(a, `找不到接收者「${clampStr(a.to, 80)}」；可用隊伍、角色名、NPC 名或已登記地點名`); continue; }
        item.ownerType = to.ownerType; item.ownerId = to.ownerId;
        done(a, `物品「${item.name}」由${from.label}轉交給${to.label}`);
      } else if (a.type === "quest") {
        const title = clampStr(a.title, 80).trim();
        if (!title) { reject(a, "quest 需要 title"); continue; }
        const status = ["active", "done", "failed"].includes(a.status) ? a.status : "active";
        if (a.status !== undefined && status !== a.status) reject(a, `quest status「${a.status}」無效，已改為 active`, true);
        const existing = room.quests.find((q) => q.title === title);
        if (existing) { existing.status = status; if (a.detail) existing.detail = clampStr(a.detail, 500); }
        else room.quests.push({ id: uid(), title, detail: clampStr(a.detail, 500), status, source: "ai" });
        done(a, `任務「${title}」${status === "done" ? "完成" : status === "failed" ? "失敗" : "更新"}`);
      } else {
        reject(a, `未知 action type「${clampStr(a.type, 40)}」`);
      }
    } catch (e) {
      reject(a, `結算失敗：${e.message}`);
    }
  }
  if (summaries.length || rejected.length) {
    const rejectedNote = rejected.length ? `拒絕/修正 ${rejected.length} 個 action：${rejected.map((r) => r.reason).join("；")}` : "";
    room.actionAudit.push({
      id: uid(), at: now(),
      summary: [summaries.join("；"), rejectedNote].filter(Boolean).join("；"),
      rejected: deepClone(rejected), undone: false,
      preState: summaries.length ? preState : null,
    });
    room.actionAudit = room.actionAudit.slice(-30);
    for (const s2 of msgSummaries) systemMsg(room, `✦ AI DM 結算：${s2}`);
  }
  return { applied, rejected, summaries };
}
export function narrationContradiction(room, text, opts = {}) {
  const t0 = String(text || "");
  // 攻擊守衛：敘事在 server 擲 attack 前就寫好，可能寫「砍中」其實未命中（或反之）。
  // 偏向漏抓不誤殺：敘事須提到攻擊者或目標、且命中/落空用詞明確、無否定詞才觸發。
  const msgs0 = room.messages || [];
  let lastAiIdx0 = -1;
  for (let i = msgs0.length - 1; i >= 0; i--) { if (msgs0[i].kind === "ai") { lastAiIdx0 = i; break; } }
  const outcomes = (room.attackOutcomes || []).filter((o) => (!Number.isInteger(o.afterMsg) || o.afterMsg > lastAiIdx0)
    && (!Number.isInteger(opts.sinceMsg) || (Number.isInteger(o.afterMsg) && o.afterMsg > opts.sinceMsg)));
  for (const o of outcomes.slice(-4).reverse()) {
    const mentions = t0.includes(o.target) || t0.includes(o.attacker)
      || t0.includes(String(o.target).replace(/\s+\d+$/, "")) || t0.includes(String(o.attacker).replace(/\s+\d+$/, ""));
    if (!mentions) continue;
    const claimsHit = /(砍中|刺中|擊中|打中|命中|咬中|射中|劈中|重創|造成.{0,6}傷害)/.test(t0)
      && !/(沒有命中|未命中|沒打中|沒砍中|落空|閃開|躲開|未能|擦過|撲空)/.test(t0);
    const claimsMiss = /(未命中|沒有命中|沒打中|落空|閃開了|躲開了|撲空|擦過)/.test(t0);
    if (!o.hit && claimsHit) return { kind: "attack", ...o, summary: `${o.attacker} 攻擊 ${o.target} 未命中（server 已結算）` };
    if (o.hit && claimsMiss && !claimsHit) return { kind: "attack", ...o, summary: `${o.attacker} 攻擊 ${o.target} 已命中造成 ${o.damage} 傷害（server 已結算）` };
  }
  const done = [...(room.pendingRolls || [])].reverse().find((r) => r.status === "done");
  if (!done || !done.resolvedAt) return null;
  // 用訊息序號判斷檢定是否已被後續 AI 敘事消化，不靠毫秒時間戳（同毫秒會誤判為舊檢定）。
  const msgs = room.messages || [];
  let lastAiIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i].kind === "ai") { lastAiIdx = i; break; } }
  if (Number.isInteger(done.resolvedAfterMsg)) {
    if (lastAiIdx >= done.resolvedAfterMsg) return null; // 結算後已有 AI 敘事，舊檢定不干擾
  } else {
    // 舊房間無序號：嚴格小於才算舊檢定，同毫秒視為剛結算。
    const lastAiAt = lastAiIdx >= 0 ? msgs[lastAiIdx].at : null;
    if (lastAiAt && done.resolvedAt < lastAiAt) return null;
  }
  const t = String(text || "");
  if (done.success === false && /(成功|命中|擊中|打中)/.test(t) && !/(沒有命中|未命中|沒打中|沒有成功|未能|失敗|落空)/.test(t)) return done;
  if (done.success === true && /(檢定失敗|攻擊落空|落空|閃開了攻擊|沒有命中|未命中)/.test(t)) return done;
  return null;
}


function ensureRoomShape(room) {
  if (!room.map) room.map = defaultMap();
  if (!Array.isArray(room.handouts)) room.handouts = [];
  if (!Array.isArray(room.recaps)) room.recaps = [];
  if (!room.storyMemory) room.storyMemory = { summary: "", threads: "", npcNotes: "" };
  if (!Number.isInteger(room.lastRecapMsgSeq) || room.lastRecapMsgSeq < 0) room.lastRecapMsgSeq = 0;
  if (room.lastRecapMsgSeq > (room.messages || []).length) room.lastRecapMsgSeq = (room.messages || []).length;
  // recap 進行中旗標逾 2 分鐘回收（Worker 中斷），避免永久擋住自動 recap
  if (room._recapInFlight && room._recapStartedAt && Date.now() - room._recapStartedAt > 120_000) { room._recapInFlight = false; room._recapClaimId = null; }
  // AI 回合 claim 逾 2 分鐘回收（Worker 中斷），避免永久擋住 AI DM；格式異常一併清掉
  if (room._aiTurnInFlight !== undefined && !aiTurnClaim(room)) room._aiTurnInFlight = null;
  // recap 失敗退避狀態（舊房間補預設）：連續失敗次數 / 上次嘗試與失敗時間 / 失敗時訊息數
  if (!Number.isFinite(room.lastRecapAttemptAt)) room.lastRecapAttemptAt = null;
  if (!Number.isFinite(room.lastRecapFailureAt)) room.lastRecapFailureAt = null;
  room.recapFailures = clampInt(room.recapFailures, 0, 99, 0);
  if (!Number.isInteger(room.lastRecapFailureMsgSeq) || room.lastRecapFailureMsgSeq < 0) room.lastRecapFailureMsgSeq = 0;
  // lastActivityAt：只由真正遊玩的 op 更新（見 PLAY_OPS）；舊房間以 updatedAt 為初值
  if (!Number.isFinite(room.lastActivityAt)) {
    const t = Date.parse(room.updatedAt || "");
    room.lastActivityAt = Number.isFinite(t) ? t : Date.now();
  }
  room.autoIntro = room.autoIntro !== false; // 預設 true，DM 可在 settings 關閉
  if (room._introInFlight && room._introStartedAt && Date.now() - room._introStartedAt > 120_000) { room._introInFlight = false; room._introClaimId = null; }
  if (!Number.isInteger(room.lastIntroMsgSeq) || room.lastIntroMsgSeq < 0) room.lastIntroMsgSeq = 0;
  if (room.lastIntroMsgSeq > (room.messages || []).length) room.lastIntroMsgSeq = (room.messages || []).length;
  if (typeof room.lastIntroRecapId !== "string") room.lastIntroRecapId = null;
  if (!Number.isFinite(room.lastIntroAttemptAt)) room.lastIntroAttemptAt = null;
  if (!Number.isFinite(room.lastIntroFailureAt)) room.lastIntroFailureAt = null;
  room.introFailures = clampInt(room.introFailures, 0, 99, 0);
  if (!Number.isInteger(room.lastIntroFailureMsgSeq) || room.lastIntroFailureMsgSeq < 0) room.lastIntroFailureMsgSeq = 0;
  if (!Array.isArray(room.customMonsters)) room.customMonsters = [];
  if (!Array.isArray(room.encounters)) room.encounters = [];
  if (room.discordUrl === undefined) room.discordUrl = null;
  if (!Array.isArray(room.ttsCalls)) room.ttsCalls = [];
  if (!Array.isArray(room.aiCalls)) room.aiCalls = [];
  if (!Array.isArray(room.sceneImages)) room.sceneImages = [];
  if (!Array.isArray(room.imageCalls)) room.imageCalls = [];
  if (!room.featureSettings || typeof room.featureSettings !== "object") room.featureSettings = { autoSceneImage: false };
  if (room.featureSettings.autoSceneImage === undefined) room.featureSettings.autoSceneImage = false;
  if (!room.npcDialogues || typeof room.npcDialogues !== "object" || Array.isArray(room.npcDialogues)) room.npcDialogues = {};
  if (!Array.isArray(room.lootPool)) room.lootPool = [];
  if (room.shopOpen === undefined) room.shopOpen = false;
  if (room.status !== "closed") room.status = "open";
  if (room.closedAt === undefined) room.closedAt = null;
  if (!Array.isArray(room.snapshots)) room.snapshots = [];
  if (!room.director || typeof room.director !== "object") room.director = { text: "", at: null, pending: false };
  room.director.text = clampStr(room.director.text, 1000); room.director.at = room.director.at || null; room.director.pending = !!room.director.pending;
  if (!Array.isArray(room.pinnedMemory)) room.pinnedMemory = [];
  if (!Array.isArray(room.pendingRolls)) room.pendingRolls = [];
  if (!Array.isArray(room.actionAudit)) room.actionAudit = [];
  if (!Number.isFinite(parseFloat(room.lastEncounterMaxCr))) room.lastEncounterMaxCr = 0;
  if (!room.actionEconomy || typeof room.actionEconomy !== "object" || Array.isArray(room.actionEconomy)) room.actionEconomy = {};
  normalizeWorldState(room);
  seedBeatsAndQuests(room);
  // 原地正規化保持物件參照：推進流程中途呼叫 ensureRoomShape 不可換掉 turnFlow，否則 tf 參照變舊、inFlight 卡死
  if (!room.turnFlow || typeof room.turnFlow !== "object") room.turnFlow = normalizeTurnFlow(room.turnFlow);
  else Object.assign(room.turnFlow, normalizeTurnFlow(room.turnFlow));
  // 卡死的 advancing（Worker 中斷）逾 2 分鐘回收，避免永久鎖死
  if (room.turnFlow.inFlight && room.turnFlow.advanceStartedAt && Date.now() - Date.parse(room.turnFlow.advanceStartedAt) > 120_000) {
    room.turnFlow.inFlight = false;
    if (room.turnFlow.phase === "advancing") room.turnFlow.phase = turnAllActed(room) ? "dm" : "waiting";
  }
  return room;
}
function sanitizeCharacterDepth(c, existing) {
  const base = existing || {};
  const slots = {};
  for (let lv = 1; lv <= 9; lv++) {
    const src = c.spellSlots?.[lv] ?? c.spellSlots?.[String(lv)] ?? base.spellSlots?.[lv] ?? {};
    const max = clampInt(src.max, 0, 20, 0);
    slots[lv] = { max, used: Math.min(max, clampInt(src.used, 0, 20, 0)) };
  }
  const strList = (v, fb) => (Array.isArray(v) ? v : (fb || [])).slice(0, 60).map((x) => clampStr(x, 60)).filter(Boolean);
  const items = (Array.isArray(c.equipmentItems) ? c.equipmentItems : (base.equipmentItems || [])).slice(0, 80)
    .map((it) => ({ name: clampStr(it?.name, 60), qty: clampInt(it?.qty, 1, 999, 1), notes: clampStr(it?.notes, 120) })).filter((it) => it.name);
  const cur = c.currency || base.currency || {};
  return {
    spellSlots: slots,
    spellsKnown: strList(c.spellsKnown, base.spellsKnown),
    spellsPrepared: strList(c.spellsPrepared, base.spellsPrepared),
    equipmentItems: items,
    currency: Object.fromEntries(["pp","gp","ep","sp","cp"].map((k) => [k, clampInt(cur[k], 0, 999999, 0)])),
    xp: clampInt(c.xp ?? base.xp, 0, 999999, 0),
    tempHp: clampInt(c.tempHp ?? base.tempHp, 0, 999, 0),
    inspiration: !!(c.inspiration ?? base.inspiration),
    hitDice: { die: [6,8,10,12].includes(c.hitDice?.die) ? c.hitDice.die : (base.hitDice?.die || 8), total: clampInt(c.hitDice?.total ?? base.hitDice?.total, 1, 20, clampInt(c.level, 1, 20, 1)), used: clampInt(c.hitDice?.used ?? base.hitDice?.used, 0, 20, 0) },
    deathSaves: { success: clampInt(c.deathSaves?.success ?? base.deathSaves?.success, 0, 3, 0), failure: clampInt(c.deathSaves?.failure ?? base.deathSaves?.failure, 0, 3, 0) },
  };
}

function newRoom({ name, hostName, passwordHash, aiDm, scenarioId, discordUrl, _forceCode, _accountUsername }) {
  const hostId = uid();
  const room = {
    code: _forceCode || roomCode(),
    name: clampStr(name || "未命名冒險", 60),
    createdAt: now(),
    updatedAt: now(),
    status: "open",
    closedAt: null,
    passwordHash: passwordHash || null,
    aiDm: !!aiDm,
    aiCompanion: null,
    hostId,
    players: [{ id: hostId, displayName: clampStr(hostName || "DM", 30), isHost: true, joinedAt: now(), tokenHash: null, accountUsername: USERNAME_RE.test(String(_accountUsername || "")) ? String(_accountUsername) : null }],
    characters: [],
    messages: [{ id: uid(), at: now(), author: "系統", kind: "system", text: "房間建立完成。把連結貼給朋友，他們輸入顯示名稱就能加入，不需要帳號。" }],
    rolls: [],
    combat: { active: false, round: 0, turnIndex: 0, entries: [] },
    tokens: [],
    adventure: seedAdventure(scenarioId),
    aiCalls: [],
    ttsCalls: [],
    discordUrl: discordUrl || null,
    map: defaultMap(),
    handouts: [],
    recaps: [], lastRecapMsgSeq: 0,
    storyMemory: { summary: "", threads: "", npcNotes: "" },
    customMonsters: [],
    encounters: [],
    turnFlow: defaultTurnFlow(),
    sceneImages: [], imageCalls: [], featureSettings: { autoSceneImage: false },
    npcDialogues: {}, lootPool: [], shopOpen: false, lastEncounterMaxCr: 0,
    snapshots: [], director: { text: "", at: null, pending: false },
    pinnedMemory: [], quests: [], beats: [], pendingRolls: [], actionAudit: [], actionEconomy: {},
    worldState: defaultWorldState(),
    lastActivityAt: Date.now(), autoIntro: true,
  };
  seedBeatsAndQuests(room, true);
  return room;
}

export function roomImageUrl(room, ownerId, imageUrl) {
  if (!imageUrl || !String(imageUrl).startsWith("data:image/")) return imageUrl || null;
  return `/api/rooms/${room.code}/images/${ownerId}`;
}
function publicView(room, viewerId) {
  ensureRoomShape(room);
  const isHost = viewerId === room.hostId;
  const revealedSet = new Set(room.map.revealed || []);
  const visibleTokens = room.tokens.filter((t) => isHost || !room.map.fogEnabled || revealedSet.has(`${t.x},${t.y}`) || t.ownerId === viewerId);
  return {
    code: room.code,
    name: room.name,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    status: room.status,
    closed: room.status === "closed",
    closedAt: room.closedAt || null,
    hasPassword: !!room.passwordHash,
    aiDm: room.aiDm,
    aiCompanion: room.aiCompanion ? { portraitId: "ai-companion", portraitUrl: null, ...room.aiCompanion } : null,
    isHost,
    // accountUsername 為私有連結資訊，不外露；只給 accountLinked 旗標
    players: room.players.map((p) => ({ id: p.id, displayName: p.displayName, isHost: p.isHost, joinedAt: p.joinedAt, accountLinked: !!p.accountUsername })),
    characters: room.characters.map((c) => ({ portraitId: defaultPortrait(c.ancestry, c.className), portraitUrl: null, ...sanitizeCharacterDepth({}, c), ...c })),
    messages: room.messages.filter((m) => m.kind !== "whisper" || m.fromPlayerId === viewerId || m.toPlayerId === viewerId)
      .slice(-200).map((m) => m.imageUrl ? { ...m, imageUrl: roomImageUrl(room, m.id, m.imageUrl) } : m),
    rolls: room.rolls.slice(-100),
    combat: room.combat,
    turnFlow: turnFlowView(room),
    tokens: visibleTokens,
    discordUrl: room.discordUrl || null,
    map: { ...room.map, imageUrl: roomImageUrl(room, "map", room.map.imageUrl), revealed: [...(room.map.revealed || [])] },
    handouts: room.handouts.filter((h) => isHost || h.revealed).map((h) => h.imageUrl ? { ...h, imageUrl: roomImageUrl(room, h.id, h.imageUrl) } : h),
    recaps: room.recaps,
    storyMemory: room.storyMemory,
    customMonsters: room.customMonsters,
    encounters: room.encounters,
    sceneImages: room.sceneImages.map((x) => x.imageUrl ? { ...x, imageUrl: roomImageUrl(room, x.id, x.imageUrl) } : x),
    featureSettings: room.featureSettings,
    npcs: npcCatalog(room).map(({ dm, ...rest }) => ({ ...rest, dm: isHost ? dm : undefined })),
    npcDialogues: room.npcDialogues,
    lootPool: room.lootPool,
    shopOpen: !!room.shopOpen,
    autoIntro: room.autoIntro !== false,
    shopItems: SHOP_ITEMS,
    snapshots: isHost ? room.snapshots.map(({ state, ...rest }) => rest) : [],
    director: isHost ? room.director : null,
    directorPending: !!room.director.pending,
    pinnedMemory: room.pinnedMemory,
    quests: room.quests,
    beats: room.beats,
    pendingRolls: room.pendingRolls,
    actionAudit: isHost ? room.actionAudit.map(({ preState, ...rest }) => rest) : [],
    actionEconomy: refreshActionEconomy(room),
    worldState: worldStateView(room, isHost),
    adventure: (() => {
      const adv = room.adventure || seedAdventure();
      const strip = (arr) => (arr || []).map((x) => ({ name: x.name, player: x.player, dm: isHost ? x.dm : undefined }));
      return {
        id: adv.id || "mistbell-harbor", title: adv.title, genre: adv.genre || "海岸懸疑",
        tone: adv.tone || "", level: adv.level || "", party: adv.party || "", duration: adv.duration || "",
        playerHandout: adv.playerHandout,
        theme: adv.theme || themeForScenario(adv.id || "mistbell-harbor"),
        acts: (adv.acts || []).map((a) => ({ name: a.name, player: a.player, dm: isHost ? a.dm : undefined })),
        npcs: strip(adv.npcs), locations: strip(adv.locations),
        encounters: strip(adv.encounters), hooks: strip(adv.hooks),
      };
    })(),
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

export function aiProvider(env) {
  return String(env.AI_PROVIDER || "openai-compatible").trim().toLowerCase() === "n8n-webhook" ? "n8n-webhook" : "openai-compatible";
}
async function callAI(env, { mode, prompt, context }) {
  if (aiProvider(env) === "n8n-webhook" && env.N8N_AI_WEBHOOK_URL) {
    const headers = { "content-type": "application/json" };
    if (env.SESSION_SECRET) headers["x-ai-secret"] = env.SESSION_SECRET;
    const res = await fetch(env.N8N_AI_WEBHOOK_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode, prompt, context }),
      signal: AbortSignal.timeout(60_000), // 逾時視為 AI 失敗（呼叫端 catch 處理），不無限等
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
        temperature: Math.min(2, Math.max(0, Number.isFinite(parseFloat(env.AI_TEMPERATURE)) ? parseFloat(env.AI_TEMPERATURE) : 0.8)),
        max_tokens: clampInt(env.AI_MAX_TOKENS, 64, 8000, 800),
      }),
      signal: AbortSignal.timeout(60_000), // 逾時視為 AI 失敗（呼叫端 catch 處理），不無限等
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
  if (aiProvider(env) === "n8n-webhook") return !!env.N8N_AI_WEBHOOK_URL;
  return !!(env.AI_API_KEY && env.AI_BASE_URL && env.AI_MODEL);
}

// ---- AI 回合共用（手動 /ai 與自動推進共用 context、限流與訊息寫入）----
function buildAiContext(room, mode) {
  ensureRoomShape(room);
  const party = room.characters.map((c) => `${c.name}（${c.ancestry} ${c.className} Lv${c.level}，HP ${c.hp}/${c.maxHp}）`).join("、") || "（尚無角色）";
  const memory = room.storyMemory || { summary: "", threads: "", npcNotes: "" };
  const lastRecap = (room.recaps || []).at(-1);
  const memoryText = [memory.summary && `劇情記憶：${memory.summary}`, memory.threads && `未解線索：${memory.threads}`, memory.npcNotes && `NPC 筆記：${memory.npcNotes}`, lastRecap && `上回提要：${lastRecap.text}`].filter(Boolean).join("\n");
  const pinnedText = room.pinnedMemory.length ? `釘選記憶（務必記住）：\n${room.pinnedMemory.map((x) => `- ${x.text}`).join("\n")}` : "";
  if (mode !== "dm") {
    return `你是桌上角色扮演遊戲的 AI 隊友「${room.aiCompanion.name}」（${room.aiCompanion.className}，個性：${room.aiCompanion.personality}），用繁體中文以角色身分說話與行動。隊伍：${party}。${memoryText}${pinnedText ? "\n" + pinnedText : ""} 不要替其他玩家或 DM 做決定；需要檢定時說出你想做的檢定。`;
  }
  const questText = room.quests.length ? `任務日誌：${room.quests.map((q) => `「${q.title}」[${q.status}]${q.detail ? " " + q.detail : ""}`).join("；")}` : "";
  const beatText = room.beats.length ? `劇情節拍：${room.beats.map((b) => `${b.name}[${b.status}]`).join(" → ")}` : "";
  const directorText = room.director.pending && room.director.text
    ? `【導演祕密指示】${room.director.text}\n請自然融入本次敘事，不要提及導演指示本身，也不要洩漏這段文字。` : "";
  const pendingText = room.pendingRolls.length ? `待擲/已擲檢定：${room.pendingRolls.slice(-6).map((r) => `${r.characterName}「${r.label}」DC ${r.dc} ${r.status === "done" ? `結果 ${r.result}（${r.success ? "成功" : "失敗"}）` : "待擲"}`).join("；")}` : "";
  const worldText = worldStateContext(room);
  const combatText = room.combat?.active ? `戰鬥中（第 ${room.combat.round} 輪）：${room.combat.entries.map((e) => `${e.name} HP ${e.hp}/${e.maxHp} AC ${e.ac}${e.conditions ? " " + e.conditions : ""}`).join("；")}` : "";
  const actionsHelp = [
    "結構化結算（重要）：敘事寫完後，如需結算遊戲狀態，在文末附上一個 fenced block，格式 ```actions 後接 JSON 陣列再以 ``` 結尾。可用 type：",
    'attack{attacker,target,attackName}（攻擊一律用 attack，不要用 damage 自己給數字；命中與傷害由 server 擲骰結算，attackName 用怪物攻擊名如「撕咬」或角色武器名）、request_roll{characterName,label,ability,dc,modifier}（需要檢定時用這個，不要自己編造擲骰結果）、start_encounter{monsters:[{name,count}]} 或 {monsterIds:[...]}（庫內怪物只需給名稱與數量，hp/ac/cr/attacks 由 server 鎖定，不要給數字；只有庫外自訂怪物才給 hp/ac/cr/attacks）、damage{target,dice}（只用於陷阱、法術等非攻擊情境，dice 如 "2d6" 由 server 擲）、heal{target,dice}、condition{target,condition,remove}、loot{items:[{name,qty,gp,value}]}（金幣與物品價值共用同一預算上限，依遭遇最高 CR，超過會被 server clamp）、xp{target 或 "all",amount}（只用於非戰鬥獎勵，上限為隊伍平均等級升級所需 XP 的 25%；戰鬥 XP 由 server 依 CR 結算，不要自己發）、quest{title,detail,status}、npc_update{name,alive,location,dispositionDelta,note}（name 必須是 NPC 目錄正確名稱；dispositionDelta -1~+1；已死亡 NPC 只能加 note）、location_update{name,discovered,note,setCurrent}、faction_update{name,reputationDelta,note}（reputationDelta -1~+1）、item_transfer{item,from,to}（物品必須已存在且目前屬於 from，from/to 用隊伍、角色名、NPC 名或已登記地點名；不能憑空生成物品，新物品只能透過 loot）。NPC 生死、地點、陣營、物品歸屬一律用 action 改，不要只寫在敘事裡。',
    "數字一律由 server 決定，你只表達意圖。target/attacker 用角色或戰鬥單位的正確名稱。沒有要結算時不要附區塊；區塊外不要提及這些指令。",
  ].join("\n");
  return `你是桌上角色扮演遊戲的主持人（DM），用繁體中文敘事與裁定。劇本《${room.adventure.title}》：${room.adventure.playerHandout}\n幕次與 DM 筆記：\n${room.adventure.acts.map((a) => `${a.name}\n玩家面：${a.player}\nDM筆記：${a.dm}`).join("\n")}\nNPC：${(room.adventure.npcs||[]).map((n)=>`${n.name}：${n.player}（DM：${n.dm||""}）`).join("；")}\n地點：${(room.adventure.locations||[]).map((n)=>`${n.name}：${n.player}（DM：${n.dm||""}）`).join("；")}\n遭遇：${(room.adventure.encounters||[]).map((n)=>`${n.name}：${n.player}（DM：${n.dm||""}）`).join("；")}\n鉤子：${(room.adventure.hooks||[]).map((n)=>`${n.player}（DM：${n.dm||""}）`).join("；")}\n隊伍：${party}\n${memoryText}\n${[pinnedText, questText, beatText, pendingText, combatText, worldText, directorText].filter(Boolean).join("\n")}\n規則：需要檢定時明確說出檢定種類與 DC，請玩家用站內擲骰，不要自己編造擲骰結果；不要替玩家決定行動。\n${actionsHelp}`;
}
function aiCallsRemaining(room) {
  const hourAgo = Date.now() - 3600_000;
  room.aiCalls = (room.aiCalls || []).filter((t) => t > hourAgo);
  return MAX_AI_PER_HOUR - room.aiCalls.length;
}
// ---- 並發 reload-merge（AI await 視窗）----
// 每個 op 載入房間快照、結束整包 put；AI 呼叫 await 期間其他 op 可能已落盤新訊息/擲骰/狀態。
// 策略：AI 呼叫前先 persist 目前狀態（含 claim/快照/呼叫端前置變更），回來後 load 最新房間
// 原地 adopt（保持 room 物件參照，呼叫端後續變更與最終 put 都落在合併後狀態），
// 再把 AI 產出套到最新狀態上，絕不用舊快照整包覆寫。persist/load 失敗時退回舊行為（不擋主流程）。
async function persistRoom(room, hooks) { try { await hooks?.persist?.(room); } catch { /* 落盤失敗交給 op 結束的最終 put */ } }
async function adoptLatestRoom(room, hooks) {
  if (!hooks?.load) return room;
  let latest = null;
  try { latest = await hooks.load(); } catch { return room; }
  if (!latest || latest === room || latest.code !== room.code) return room;
  for (const k of Object.keys(room)) if (!(k in latest)) delete room[k];
  Object.assign(room, latest);
  ensureRoomShape(room);
  return room;
}
// ---- AI 回合互斥 claim ----
// aiTurn 開始先落盤 _aiTurnInFlight {claimId, startedAt}，手動 "ai" op 與 runTurnAdvance
// （隊友/DM 自動推進）共用同一 claim：撞到回 409，不會同時結算兩次。逾 2 分鐘回收
// （Worker 中斷）；結束（成功或失敗）只釋放自己的 claim，不清別人的。
const AI_TURN_CLAIM_TTL_MS = 120_000;
function aiTurnClaim(room) {
  const c = room?._aiTurnInFlight;
  if (!c || typeof c !== "object" || !c.claimId || !Number.isFinite(c.startedAt)) return null;
  if (Date.now() - c.startedAt > AI_TURN_CLAIM_TTL_MS) return null;
  return c;
}
function claimAiTurn(room) {
  if (aiTurnClaim(room)) return null;
  const claimId = uid();
  room._aiTurnInFlight = { claimId, startedAt: Date.now() };
  return claimId;
}
function releaseAiTurnClaim(room, claimId) {
  if (room?._aiTurnInFlight?.claimId === claimId) room._aiTurnInFlight = null;
}
async function aiTurn(room, env, mode, promptText, hooks) {
  ensureRoomShape(room);
  const claimId = claimAiTurn(room);
  if (!claimId) {
    return { ok: false, status: 409, reason: "ai-in-flight", error: "AI 正在回應中，請稍候" };
  }
  const roundAtStart = room.turnFlow.round;
  await persistRoom(room, hooks); // claim 先落盤，並發請求看得到互斥狀態
  try {
    return await aiTurnInner(room, env, mode, promptText, hooks, claimId);
  } finally {
    // adopt 後 room 可能是最新狀態；只釋放自己的 claim，呼叫端最終 put 落盤
    releaseAiTurnClaim(room, claimId);
    scheduleAdvanceAfterAiTurn(room, env, hooks, roundAtStart);
  }
}
// AI 結束釋放 claim 後：若最後一位玩家在 AI 回應期間行動完、當時推進撞到 ai-in-flight
// 而回合還沒推進（全員已行動、非戰鬥、同一回合、無推進進行中），背景排一次 runTurnAdvance，
// 避免回合卡住等下一個觸發。背景任務 reload 最新房間再推進並落盤（比照自動 recap）。
function scheduleAdvanceAfterAiTurn(room, env, hooks, roundAtStart) {
  if (!hooks?.background) return;
  const tf = room.turnFlow;
  if (room.combat?.active || tf.inFlight || tf.phase === "advancing") return;
  if (tf.round !== roundAtStart || tf.attemptedRound === tf.round) return;
  if (!turnAllActed(room)) return;
  const task = async () => {
    let target = room;
    if (hooks?.load) {
      try {
        const latest = await hooks.load();
        if (latest && latest.code === room.code) target = ensureRoomShape(latest);
      } catch { /* load 失敗用呼叫端房間物件 */ }
    }
    try { await runTurnAdvance(target, env, hooks); } catch { /* 推進失敗由 runTurnAdvance 內部標記，不擋主流程 */ }
    await persistRoom(target, hooks);
  };
  hooks.background(task);
}
// 成功才計入每小時上限並寫入紀錄；失敗回 {ok:false,status,error} 不寫訊息。
// 並發：每次 callAI/generateScene 前 persist、回來後 adopt 最新房間再套用產出
// （actions 結算、AI 訊息、aiCalls 都落在最新狀態上），期間插入的訊息/擲骰/狀態不被舊快照覆寫。
async function aiTurnInner(room, env, mode, promptText, hooks, claimId = null) {
  // 長時間 aiTurn（多次 callAI）期間每次落盤前刷新自己的 claim 時間戳，
  // 避免逾 2 分鐘被當成卡死回收、讓第二個 AI 回合同時結算。只刷新自己的 claimId。
  const persistRefreshing = async () => {
    // adopt 時 ensureRoomShape 可能已把逾時的自己 claim 清成 null；只要不是別人的 claim 就恢復/刷新自己的
    if (claimId && (!room._aiTurnInFlight || room._aiTurnInFlight.claimId === claimId)) {
      room._aiTurnInFlight = { claimId, startedAt: Date.now() };
    }
    await persistRoom(room, hooks);
  };
  ensureRoomShape(room);
  if (!aiConfigured(env)) {
    return { ok: false, status: 501, reason: "ai-not-configured", error: "AI 尚未設定：站長需在 Worker 設定 AI_PROVIDER 與 AI_API_KEY（或 N8N_AI_WEBHOOK_URL）後才能使用。", aiConfigured: false };
  }
  if (aiCallsRemaining(room) <= 0) {
    return { ok: false, status: 429, reason: "hourly-limit", error: "本房間 AI 呼叫已達每小時上限，請稍後再試" };
  }
  if (mode === "dm") autoSnapshot(room, "AI DM 回合前（自動）");
  const turnStartMsg = room.messages.length; // 攻擊守衛只看本回合新結算的攻擊，不翻舊帳
  const recent = room.messages.filter((m) => m.kind !== "whisper").slice(-20).map((m) => `${m.author}：${m.text}`).join("\n");
  const prompt = `最近的冒險紀錄：\n${recent}\n\n玩家請求：${clampStr(promptText || "請推進劇情", 500)}`;
  const context = buildAiContext(room, mode);
  const directorAt = room.director.pending ? room.director.at : null; // 導演指示注入本次 context，成功後只消耗這一則
  const companion = room.aiCompanion ? { name: room.aiCompanion.name, portraitId: room.aiCompanion.portraitId, portraitUrl: room.aiCompanion.portraitUrl } : null;
  await persistRefreshing(); // 快照與呼叫端前置變更先落盤，await 期間的並發 op 以此為底
  let rawText;
  try {
    rawText = await callAI(env, { mode, prompt, context });
  } catch (e) {
    await adoptLatestRoom(room, hooks); // 失敗也 adopt，避免呼叫端最終 put 蓋掉並發變更
    return { ok: false, status: 502, reason: "ai-failed", error: `AI 呼叫失敗：${e.message}` };
  }
  await adoptLatestRoom(room, hooks);
  if (!rawText) return { ok: false, status: 502, reason: "ai-failed", error: "AI 呼叫失敗：沒有回傳內容" };
  room.aiCalls.push(Date.now());
  if (mode === "dm" && directorAt && room.director.pending && room.director.at === directorAt) room.director.pending = false;
  let text = rawText;
  if (mode === "dm") {
    const parsed = parseAiActions(rawText);
    text = parsed.text || rawText;
    // 敘事延後：先套用 actions（套在最新狀態上，數字由 server 依最新 HP 等結算），敘事最後才寫進紀錄。
    let result = (parsed.actions.length || parsed.rejected.length)
      ? applyAiActions(room, parsed.actions, { preRejected: parsed.rejected })
      : { applied: [], rejected: [], summaries: [] };
    // partial 只是 server 已用正確數值套用的修正，不值得多花一次模型呼叫重試；守衛仍會檢查敘事。
    if (result.rejected.some((r) => !r.partial) && aiCallsRemaining(room) > 0) {
      // 驗證失敗回饋：把 rejected 原因當 system 訊息丟回模型，最多重試一次。
      const reasons = result.rejected.map((r) => `- ${JSON.stringify(r.action)}：${r.reason}${r.partial ? "（已用 server 數值套用，不要重送這個 action，只需視需要改寫敘事）" : ""}`).join("\n");
      const appliedText = result.summaries.length ? result.summaries.join("；") : "（無）";
      const retryContext = `你是桌上角色扮演遊戲的主持人（DM），用繁體中文敘事。數字一律由 server 決定，你只表達意圖：攻擊用 attack{attacker,target,attackName}，庫內怪物只需名稱與數量，damage/heal 用 dice 字串。正確單位名稱（target/attacker 只能用這些）：${validUnitNames(room).join("、") || "（尚無單位）"}。正確 NPC 名稱（npc_update 的 name 只能用這些）：${validNpcNames(room).join("、") || "（尚無 NPC）"}。\n【系統驗證失敗】以下 action 被 server 拒絕或修正，原因如下：\n${reasons}`;
      await persistRefreshing(); // 已結算 actions 先落盤，重試 await 期間的並發變更 adopt 後不遺失
      try {
        const retried = await callAI(env, {
          mode,
          prompt: `你上一則回覆的敘事：\n${text}\n\n已成功結算（不要重複）：${appliedText}\n\n請輸出修正後的完整敘事；若有未套用的 action 需要修正，在文末附上只含修正後 action 的 actions 區塊。敘事必須與已結算結果一致，不要提及修正或系統訊息。`,
          context: retryContext,
        });
        await adoptLatestRoom(room, hooks);
        if (retried) {
          room.aiCalls.push(Date.now());
          const reparsed = parseAiActions(retried);
          if (reparsed.text) text = reparsed.text;
          if (reparsed.actions.length || reparsed.rejected.length) {
            result = applyAiActions(room, reparsed.actions, { preRejected: reparsed.rejected });
          } else {
            result = { applied: [], rejected: [], summaries: [] };
          }
        }
      } catch { await adoptLatestRoom(room, hooks); /* 重試失敗保留原敘事，走下方守衛流程 */ }
    }
    // 敘事守衛：與最近已結算檢定矛盾時，請 AI 改寫一次（計入 aiCalls；失敗保留原文）
    const contra = narrationContradiction(room, text, { sinceMsg: turnStartMsg });
    if (contra && aiCallsRemaining(room) > 0) {
      await persistRefreshing();
      try {
        const rewritten = await callAI(env, {
          mode,
          prompt: contra.kind === "attack"
            ? `以下敘事與 server 已結算的攻擊結果矛盾：${contra.summary}。請改寫敘事使其與結算一致（${contra.hit ? "確實命中" : "確實未命中"}），保留其他事實，不要附任何 actions 區塊，不要提及改寫。\n\n原文：\n${text}`
            : `以下敘事與已結算的檢定結果矛盾：${contra.characterName}「${contra.label}」DC ${contra.dc}，結果 ${contra.result}，判定${contra.success ? "成功" : "失敗"}。請改寫敘事使其與判定一致，保留其他事實，不要附任何 actions 區塊，不要提及改寫。\n\n原文：\n${text}`,
          context: "你是桌上角色扮演遊戲的主持人（DM），用繁體中文敘事。只輸出改寫後的敘事。",
        });
        await adoptLatestRoom(room, hooks);
        if (rewritten) {
          room.aiCalls.push(Date.now());
          text = parseAiActions(rewritten).text || text;
        }
      } catch { await adoptLatestRoom(room, hooks); /* 改寫失敗保留原文 */ }
    }
  }
  const author = mode === "dm" ? "❦ AI DM" : `☾ ${companion?.name || room.aiCompanion?.name || "AI 隊友"}`;
  room.messages.push({ id: uid(), at: now(), author, kind: "ai", text, portraitId: mode === "dm" ? "ai-dm" : (companion?.portraitId || "ai-companion"), portraitUrl: mode === "dm" ? null : (companion?.portraitUrl || null) });
  if (mode === "dm" && room.featureSettings?.autoSceneImage) {
    // 場景圖 await 視窗同樣 reload-merge：先落盤（含 AI 訊息），回來後只把新場景產出 append 回最新房間
    await persistRefreshing();
    try { await generateScene(room, env, { kind: "scene", prompt: text.slice(0, 500), hooks }); } catch { /* 場景圖失敗不影響 AI 推進 */ }
  }
  return { ok: true, text };
}


// ---- Session recap：手動與自動共用同一函式 ----
// 累積合併：舊 summary + 本段新訊息交給模型壓縮成 <=1500 字的新 summary，不覆寫遺失舊劇情。
// 結構化 JSON {recap, summary, threads[], npcNotes[]}；解析失敗保留舊記憶並記 actionAudit。
// 並發：AI 呼叫前 persist claim（_recapInFlight + claimId + 時間戳），回來後 load 最新房間，
// 只把 recaps/storyMemory/lastRecapMsgSeq/aiCalls（及退避/claim/audit/公告）合併進最新狀態再 put，
// 期間插入的訊息/擲骰/狀態不被舊快照覆寫。自動 recap 走背景（scheduleAutoRecap），不擋玩家回應。
export const RECAP_AUTO_MESSAGE_THRESHOLD = 40;
export const RECAP_AUTO_QUOTA_RESERVE = 5; // 每小時 AI 額度剩 <=5 時自動 recap 讓給 DM（手動不受限）
export const RECAP_SEGMENT_MAX_CHARS = 12000; // 單段餵給模型的紀錄上限，超過分段、序號只推進到實際餵入處
export const RECAP_SUMMARY_MAX_CHARS = 1500;
const RECAP_BACKOFF_BASE_MS = 10 * 60_000; // 失敗後至少等 10 分鐘或 +20 則新訊息才重試，連續失敗等待倍增
const RECAP_BACKOFF_MAX_MS = 24 * 3600_000;
const RECAP_BACKOFF_MESSAGE_ESCAPE = 20; // 訊息逃逸門檻基數：20 × 2^(failures-1)，上限 200
function recapBackoffMessageThreshold(failures) {
  return Math.min(200, RECAP_BACKOFF_MESSAGE_ESCAPE * 2 ** Math.max(0, failures - 1));
}
function parseRecapJson(raw) {
  const t = String(raw || "").trim();
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1);
  let obj;
  try { obj = JSON.parse(body); } catch { return null; }
  if (!obj || typeof obj !== "object" || typeof obj.summary !== "string" || !obj.summary.trim()) return null;
  if (!Array.isArray(obj.threads) || !Array.isArray(obj.npcNotes)) return null;
  return obj;
}
// npcNotes 合併：更新過的 NPC 移到最後（最近更新），超長時從最舊的丟，永遠保留最新 NPC。
function mergeNpcNotes(oldText, notes, deadNames = new Set()) {
  const map = new Map();
  const setNote = (name, note) => {
    if (map.has(name)) map.delete(name);
    const v = deadNames.has(name) && note && !note.startsWith("（已死亡）") ? `（已死亡）${note}` : note;
    map.set(name, v);
  };
  for (const line of String(oldText || "").split("\n")) {
    const m = line.trim().match(/^([^：:]{1,40})[：:]\s*(.+)$/);
    if (m) setNote(m[1].trim(), m[2].trim());
    else if (line.trim()) setNote(line.trim(), "");
  }
  for (const n of notes.slice(0, 30)) {
    let name = "", note = "";
    if (typeof n === "string") {
      const m = n.trim().match(/^([^：:]{1,40})[：:]\s*(.+)$/);
      if (m) { name = m[1].trim(); note = clampStr(m[2].trim(), 300); } else { name = clampStr(n.trim(), 40); }
    } else if (n && typeof n === "object") {
      name = clampStr(n.name, 40).trim(); note = clampStr(n.note ?? n.notes ?? n.detail, 300).trim();
    }
    if (name) setNote(name, note || map.get(name) || "");
  }
  const entries = [...map.entries()];
  const render = (es) => es.map(([k, v]) => (v ? `${k}：${v}` : k)).join("\n");
  while (entries.length > 1 && render(entries).length > 2000) entries.shift(); // 丟最舊，留最近更新
  return render(entries).slice(0, 2000);
}
// summary 超長且模型再壓縮失敗時，截在上限內最後一個句界（無句界才硬截）。
function truncateAtSentence(text, max) {
  const t = String(text || "");
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const idx = Math.max(...["。", "！", "？", ".", "!", "?", "；", ";", "\n"].map((c) => cut.lastIndexOf(c)));
  return (idx >= 0 ? cut.slice(0, idx + 1) : cut).trimEnd();
}
function recapBackoffWaitMs(failures) {
  return Math.min(RECAP_BACKOFF_MAX_MS, RECAP_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1));
}
function autoRecapBackoffActive(room) {
  if (!room.recapFailures || !room.lastRecapFailureAt) return false;
  if (Date.now() - room.lastRecapFailureAt >= recapBackoffWaitMs(room.recapFailures)) return false;
  const newCount = room.messages.slice(room.lastRecapFailureMsgSeq || 0).filter((m) => m.kind !== "whisper").length;
  return newCount < recapBackoffMessageThreshold(room.recapFailures); // 訊息門檻隨連續失敗倍增（20/40/80…上限 200）
}
function autoRecapFreshCount(room) {
  return room.messages.slice(room.lastRecapMsgSeq).filter((m) => m.kind !== "whisper").length;
}
// 自動 recap 是否該跳過（手動不走這裡：quota 保留與退避只擋自動，手動永遠可試）。
function autoRecapSkipReason(room, env, trigger) {
  ensureRoomShape(room);
  if (room._recapInFlight) return "in-flight";
  if (!aiConfigured(env)) return "ai-not-configured";
  const freshCount = autoRecapFreshCount(room);
  if (trigger === "messages" && freshCount < RECAP_AUTO_MESSAGE_THRESHOLD) return "below-threshold";
  if (!freshCount) return "no-new-messages";
  if (aiCallsRemaining(room) <= RECAP_AUTO_QUOTA_RESERVE) return "quota-reserve";
  if (autoRecapBackoffActive(room)) return "backoff";
  return null;
}
// 本段紀錄分段：新段 >12,000 字只餵前段，uptoSeq 只推進到最後一則實際餵入的訊息，
// 其餘留待下次 recap，早期劇情永遠不被 slice(-12000) 跳過（舊房間第一次 recap 尤其重要）。
function recapSegment(room) {
  const fromSeq = room.lastRecapMsgSeq;
  const lines = [];
  let chars = 0;
  let uptoSeq = room.messages.length;
  for (let i = fromSeq; i < room.messages.length; i++) {
    const m = room.messages[i];
    if (m.kind === "whisper") continue;
    const line = `${m.author}：${clampStr(m.text, 500)}`;
    if (lines.length && chars + line.length + 1 > RECAP_SEGMENT_MAX_CHARS) { uptoSeq = i; break; }
    lines.push(line);
    chars += line.length + 1;
  }
  return { fromSeq, uptoSeq, lines, recent: lines.join("\n") };
}
export async function generateRecap(room, env, { trigger = "manual", title = "", hooks = null, claimId = null } = {}) {
  ensureRoomShape(room);
  const isAuto = trigger !== "manual";
  const ownClaim = !!(claimId && room._recapInFlight && room._recapClaimId === claimId);
  // 預先 claim（背景排程）後若資格已消失，釋放自己的 claim 並落盤，不卡住之後的 recap
  const releaseOwnClaim = async () => {
    if (!ownClaim) return;
    if (room._recapClaimId === claimId) { room._recapInFlight = false; room._recapStartedAt = null; room._recapClaimId = null; }
    await persistRoom(room, hooks);
  };
  if (room._recapInFlight && !ownClaim) return { ok: false, skipped: true, reason: "in-flight" };
  if (!aiConfigured(env)) { await releaseOwnClaim(); return { ok: false, status: 501, aiConfigured: false, reason: "ai-not-configured", error: "AI 尚未設定，無法自動產生提要；仍可手動撰寫 recap。" }; }
  if (isAuto) {
    if (aiCallsRemaining(room) <= RECAP_AUTO_QUOTA_RESERVE) { await releaseOwnClaim(); return { ok: false, skipped: true, reason: "quota-reserve" }; }
    if (autoRecapBackoffActive(room)) { await releaseOwnClaim(); return { ok: false, skipped: true, reason: "backoff" }; }
  } else if (aiCallsRemaining(room) <= 0) {
    return { ok: false, status: 429, reason: "hourly-limit", error: "本房間 AI 呼叫已達每小時上限" };
  }
  const { fromSeq, uptoSeq, lines, recent } = recapSegment(room);
  if (!lines.length) { await releaseOwnClaim(); return { ok: false, skipped: true, reason: "no-new-messages" }; }
  const old = room.storyMemory;
  const context = `你是桌上角色扮演的紀錄員，用繁體中文整理 session recap。劇本《${room.adventure.title}》。只根據紀錄整理，不要編造未發生的事；擲骰結果照實引用。\n既有劇情記憶（舊 summary）：${old.summary || "（無）"}\n既有未解線索：${old.threads || "（無）"}\n既有 NPC 筆記：${old.npcNotes || "（無）"}\n任務：把舊 summary 與本段新紀錄合併壓縮成不超過 1,500 字的新 summary，保留舊劇情的重要事實，不要遺失。只輸出 JSON，不要其他文字，格式：{"recap":"本段提要 150-300 字","summary":"合併後累積 summary（<=1500 字）","threads":["未解線索一","未解線索二"],"npcNotes":[{"name":"NPC 名稱","note":"筆記"}]}。threads 以新清單為準（已解的移除；回空陣列表示無變化，server 會保留舊線索）；npcNotes 只列本段有新資訊的 NPC，server 會依名稱合併。`;
  // claim 先落盤（比照自動推進 claim）：並發 op 看得到 in-flight，不會同時觸發第二次 recap
  const myClaimId = ownClaim ? claimId : uid();
  room._recapInFlight = true;
  room._recapStartedAt = Date.now();
  room._recapClaimId = myClaimId;
  room.lastRecapAttemptAt = Date.now();
  const attemptAt = room.lastRecapAttemptAt;
  await persistRoom(room, hooks);
  // 失敗合併：adopt 最新房間後只寫退避狀態（+audit/aiCall），釋放自己的 claim 再落盤
  const failRecap = async ({ status, reason, error, audit = null, countAiCall = false }) => {
    await adoptLatestRoom(room, hooks);
    if (countAiCall) room.aiCalls.push(Date.now());
    room.lastRecapAttemptAt = attemptAt;
    room.lastRecapFailureAt = Date.now();
    room.recapFailures = (room.recapFailures || 0) + 1;
    room.lastRecapFailureMsgSeq = room.messages.length;
    if (audit) {
      if (!Array.isArray(room.actionAudit)) room.actionAudit = [];
      room.actionAudit.push(audit);
      room.actionAudit = room.actionAudit.slice(-30);
    }
    if (room._recapClaimId === myClaimId) { room._recapInFlight = false; room._recapStartedAt = null; room._recapClaimId = null; }
    await persistRoom(room, hooks);
    return { ok: false, status, reason, error };
  };
  let raw;
  try { raw = await callAI(env, { mode: "recap", prompt: `本段冒險紀錄（自上次提要之後）：\n${recent}\n\n請產生本段提要並合併劇情記憶，只輸出 JSON。`, context }); }
  catch (e) { return failRecap({ status: 502, reason: "ai-failed", error: `AI 呼叫失敗：${e.message}` }); } // 例外也算失敗，進退避
  if (!raw) return failRecap({ status: 502, reason: "ai-failed", error: "AI 呼叫失敗：沒有回傳內容" });
  const parsed = parseRecapJson(raw);
  if (!parsed) {
    // 解析失敗：保留舊記憶、不推進 lastRecapMsgSeq（退避後可重試同一段），並記一筆 audit
    return failRecap({
      status: 502, reason: "parse-failed", error: "AI 提要輸出格式無法解析，已保留舊劇情記憶", countAiCall: true,
      audit: { id: uid(), at: now(), summary: `recap 結構化輸出解析失敗（trigger=${trigger}），保留舊劇情記憶，未推進 lastRecapMsgSeq`, rejected: [{ action: { type: "recap", trigger }, reason: "模型輸出不是合法 JSON {summary,threads[],npcNotes[]}" }], undone: false, preState: null },
    });
  }
  await adoptLatestRoom(room, hooks);
  if (room._recapClaimId && room._recapClaimId !== myClaimId) {
    // claim 逾時被回收且已有另一個 recap 接手：只補記本次 aiCall，不覆寫對方的記憶
    room.aiCalls.push(Date.now());
    await persistRoom(room, hooks);
    return { ok: false, skipped: true, reason: "claim-lost" };
  }
  room.aiCalls.push(Date.now());
  room._recapInFlight = true; room._recapClaimId = myClaimId; // adopt 後重申自己的 claim（可能已被回收但無人接手）
  // summary >1,500 字：請模型再壓縮一次（計入 aiCalls），失敗/仍超長則截在句界
  let summary = String(parsed.summary || "").trim();
  if (summary.length > RECAP_SUMMARY_MAX_CHARS) {
    let recompressed = null;
    // 自動 recap 的再壓縮也不吃 quota 保留（剩 <=5 改句界截斷）；手動只要還有額度就壓
    if (aiCallsRemaining(room) > (isAuto ? RECAP_AUTO_QUOTA_RESERVE : 0)) {
      await persistRoom(room, hooks);
      try {
        const raw2 = await callAI(env, {
          mode: "recap",
          prompt: `把以下劇情 summary 壓縮到不超過 1,500 字，保留重要事實與未解線索，只輸出壓縮後的 summary 文字，不要 JSON、不要其他說明：\n${summary}`,
          context: "你是桌上角色扮演的紀錄員，用繁體中文整理劇情記憶。只輸出壓縮後的 summary。",
        });
        await adoptLatestRoom(room, hooks);
        if (raw2) {
          room.aiCalls.push(Date.now());
          const t = String(raw2).trim();
          const out = (parseRecapJson(t)?.summary || t).trim();
          if (out && out.length <= RECAP_SUMMARY_MAX_CHARS) recompressed = out;
        }
      } catch { await adoptLatestRoom(room, hooks); /* 再壓縮失敗走句界截斷 */ }
    }
    summary = recompressed || truncateAtSentence(summary, RECAP_SUMMARY_MAX_CHARS);
    if (room._recapClaimId && room._recapClaimId !== myClaimId) {
      await persistRoom(room, hooks);
      return { ok: false, skipped: true, reason: "claim-lost" };
    }
    room._recapInFlight = true; room._recapClaimId = myClaimId;
  }
  // 合併進最新房間：只動 recaps/storyMemory/lastRecapMsgSeq/aiCalls（已 push）與退避/claim/公告
  const text = clampStr(parsed.recap || summary, 4000).trim();
  const recap = { id: uid(), at: now(), title: clampStr(title || `第 ${room.recaps.length + 1} 場提要`, 80), text, source: trigger === "manual" ? "ai" : "auto", trigger, fromSeq, toSeq: uptoSeq };
  room.recaps.push(recap);
  room.recaps = room.recaps.slice(-5); // 只保留最近 5 則原文
  room.storyMemory = {
    summary,
    // 空 threads 不清空線索：模型沒給新清單就保留舊的（以最新房間為底）
    threads: parsed.threads.slice(0, 20).map((x) => clampStr(x, 200).trim()).filter(Boolean).join("\n").slice(0, 2000)
      || room.storyMemory?.threads || old.threads || "",
    // 以最新房間的 npcNotes 為底合併，期間新增的 NPC 不被舊快照蓋掉；超長丟最舊、留最近更新
    npcNotes: mergeNpcNotes(room.storyMemory?.npcNotes || old.npcNotes, parsed.npcNotes,
      new Set(Object.entries(room.worldState?.npcs || {}).filter(([, v]) => v && v.alive === false)
        .map(([id]) => npcCatalog(room).find((n) => n.id === id)?.name).filter(Boolean))),
  };
  room.lastRecapAttemptAt = attemptAt;
  room.recapFailures = 0;
  room.lastRecapFailureAt = null;
  room.lastRecapFailureMsgSeq = 0;
  const beforeAnnounce = room.messages.length;
  room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `❧ ${trigger === "manual" ? "AI" : "自動"}產生了 session 提要：《${recap.title}》（DM 可編輯）。` });
  // 序號只推進到實際餵入處；整段餵完且期間無並發訊息時，公告本身一併跳過避免重複摘要
  room.lastRecapMsgSeq = uptoSeq >= beforeAnnounce ? room.messages.length : Math.max(room.lastRecapMsgSeq, uptoSeq);
  if (room._recapClaimId === myClaimId) { room._recapInFlight = false; room._recapStartedAt = null; room._recapClaimId = null; }
  await persistRoom(room, hooks);
  return { ok: true, recap };
}
// 自動觸發（同步版）：戰鬥結束 / session 結束（房間關閉）/ 累積 40 則新訊息。失敗不擋主流程。
export async function maybeAutoRecap(room, env, trigger, hooks = null) {
  const skip = autoRecapSkipReason(room, env, trigger);
  if (skip) return { ok: false, skipped: true, reason: skip, freshCount: autoRecapFreshCount(room) };
  try { return await generateRecap(room, env, { trigger, hooks }); }
  catch { return { ok: false, skipped: true }; }
}
// 自動觸發（背景版）：先同步 claim（呼叫端最終 put 會帶著 claim 落盤），再把 recap 交給
// hooks.background 在呼叫端落盤後以 ctx/state waitUntil 執行，不擋玩家回應；
// 背景任務重新 load 最新房間再 generateRecap（reload-merge）。無 background hook 時同步執行（測試/降級）。
async function scheduleAutoRecap(room, env, hooks, trigger) {
  const skip = autoRecapSkipReason(room, env, trigger);
  if (skip) return { ok: false, skipped: true, reason: skip, freshCount: autoRecapFreshCount(room) };
  const claimId = uid();
  room._recapInFlight = true;
  room._recapStartedAt = Date.now();
  room._recapClaimId = claimId;
  const task = async () => {
    let target = room;
    if (hooks?.load) {
      try {
        const latest = await hooks.load();
        if (latest && latest.code === room.code) target = ensureRoomShape(latest);
      } catch { /* load 失敗用呼叫端房間物件 */ }
    }
    try {
      return await generateRecap(target, env, { trigger, hooks, claimId: target._recapClaimId === claimId ? claimId : null });
    } catch { return { ok: false, skipped: true }; }
  };
  if (hooks?.background) { hooks.background(task); return { ok: true, scheduled: true }; }
  return task();
}

// ---- Session intro（開場提要）：reopen 或閒置 >6 小時後第一個遊玩 op/join 背景產生 ----
// 比照自動 recap：claim 先隨 op 最終 put 落盤，背景 load 最新房間、callAI 前 persist、
// 回來 adoptLatestRoom 再寫入；claim 逾 2 分鐘回收，claim-lost 不寫；load 失敗放棄不用舊房間。
export const INTRO_IDLE_MS = 6 * 3600_000;
const PLAY_OPS = new Set(["message", "roll", "ai", "combat", "actionCard", "characterAction", "npcDialogue"]);
function introBackoffActive(room) {
  if (!room.introFailures || !room.lastIntroFailureAt) return false;
  if (Date.now() - room.lastIntroFailureAt >= recapBackoffWaitMs(room.introFailures)) return false;
  const newCount = room.messages.slice(room.lastIntroFailureMsgSeq || 0).filter((m) => m.kind !== "whisper").length;
  return newCount < recapBackoffMessageThreshold(room.introFailures);
}
// 去重：自上次 intro 以來沒有新劇情訊息（排除 intro 本身與悄悄話）也沒有新 recap 就不重產
function introHasNewPlot(room) {
  const fresh = room.messages.slice(room.lastIntroMsgSeq || 0)
    .some((m) => !["whisper", "recap-intro", "system"].includes(m.kind));
  const latestRecapId = room.recaps.at(-1)?.id || null;
  return fresh || (!!latestRecapId && latestRecapId !== room.lastIntroRecapId);
}
function autoIntroSkipReason(room, env) {
  ensureRoomShape(room);
  if (room.autoIntro === false) return "auto-intro-off";
  if (room._introInFlight) return "in-flight";
  if (!aiConfigured(env)) return "ai-not-configured";
  if (!introHasNewPlot(room)) return "no-new-plot";
  if (aiCallsRemaining(room) <= RECAP_AUTO_QUOTA_RESERVE) return "quota-reserve";
  if (introBackoffActive(room)) return "backoff";
  return null;
}
function partyHpText(room) {
  if (!room.characters.length) return "尚無角色";
  return room.characters.map((c) => `${c.name} HP ${c.hp}/${c.maxHp}`).join("、");
}
function currentLocationName(room) {
  const ws = room.worldState;
  return ws.locations.find((l) => l.id === ws.currentLocationId)?.name || "未定地點";
}
export async function generateIntro(room, env, { hooks = null, claimId = null, manual = false } = {}) {
  ensureRoomShape(room);
  const ownClaim = !!(claimId && room._introInFlight && room._introClaimId === claimId);
  const releaseOwnClaim = async () => {
    if (!ownClaim) return;
    if (room._introClaimId === claimId) { room._introInFlight = false; room._introStartedAt = null; room._introClaimId = null; }
    await persistRoom(room, hooks);
  };
  if (room._introInFlight && !ownClaim) return { ok: false, skipped: true, reason: "in-flight" };
  if (!aiConfigured(env)) { await releaseOwnClaim(); return { ok: false, status: 501, aiConfigured: false, reason: "ai-not-configured", error: "AI 尚未設定，無法產生開場提要。" }; }
  if (!manual) {
    const skip = autoIntroSkipReason(room, env);
    // ownClaim 時 autoIntroSkipReason 會因 in-flight 回報，改逐項檢查（不含 in-flight）
    const realSkip = skip === "in-flight" && ownClaim
      ? (room.autoIntro === false ? "auto-intro-off" : !introHasNewPlot(room) ? "no-new-plot"
        : aiCallsRemaining(room) <= RECAP_AUTO_QUOTA_RESERVE ? "quota-reserve"
        : introBackoffActive(room) ? "backoff" : null)
      : skip;
    if (realSkip) { await releaseOwnClaim(); return { ok: false, skipped: true, reason: realSkip }; }
  } else if (aiCallsRemaining(room) <= 0) {
    return { ok: false, status: 429, reason: "hourly-limit", error: "本房間 AI 呼叫已達每小時上限" };
  }
  // 同 op 也觸發自動 recap 時，intro 等 recap 完成再產（用最新 recap）；等不到（逾時）就用現有資料
  if (room._recapInFlight && hooks?.load) {
    for (let i = 0; i < 100 && room._recapInFlight; i++) {
      await new Promise((r) => setTimeout(r, 200));
      await adoptLatestRoom(room, hooks);
      ensureRoomShape(room);
      if (room._introClaimId && claimId && room._introClaimId !== claimId) return { ok: false, skipped: true, reason: "claim-lost" };
    }
  }
  const myClaimId = ownClaim ? claimId : uid();
  room._introInFlight = true;
  room._introStartedAt = Date.now();
  room._introClaimId = myClaimId;
  room.lastIntroAttemptAt = Date.now();
  const attemptAt = room.lastIntroAttemptAt;
  await persistRoom(room, hooks); // callAI 前先落盤 claim
  const failIntro = async ({ status, reason, error, countAiCall = false }) => {
    await adoptLatestRoom(room, hooks);
    ensureRoomShape(room);
    if (countAiCall) room.aiCalls.push(Date.now());
    room.lastIntroAttemptAt = attemptAt;
    room.lastIntroFailureAt = Date.now();
    room.introFailures = (room.introFailures || 0) + 1;
    room.lastIntroFailureMsgSeq = room.messages.length;
    if (room._introClaimId === myClaimId) { room._introInFlight = false; room._introStartedAt = null; room._introClaimId = null; }
    await persistRoom(room, hooks);
    return { ok: false, status, reason, error };
  };
  const lastRecap = room.recaps.at(-1);
  const context = `你是桌上角色扮演的紀錄員，用繁體中文寫 session 開場提要，幫玩家回想上次進度。劇本《${room.adventure.title}》。只根據資料整理，不要編造未發生的事，不要替玩家決定行動。\n劇情記憶 summary：${room.storyMemory.summary || "（無）"}\n未解線索：${room.storyMemory.threads || "（無）"}\n最近一則提要：${lastRecap ? `《${lastRecap.title}》${lastRecap.text}` : "（無）"}\n${worldStateContext(room, { forPlayers: true }) || "世界狀態：（無）"}\n隊伍 HP：${partyHpText(room)}`;
  let raw;
  try {
    raw = await callAI(env, { mode: "recap", prompt: "請寫 150-300 字的開場提要：上次發生了什麼、目前局面與未解線索。結尾不要列地點/隊伍狀態/下一步，server 會固定補上。", context });
  } catch (e) { return failIntro({ status: 502, reason: "ai-failed", error: `AI 呼叫失敗：${e.message}` }); }
  if (!raw || !String(raw).trim()) return failIntro({ status: 502, reason: "ai-failed", error: "AI 呼叫失敗：沒有回傳內容", countAiCall: true });
  await adoptLatestRoom(room, hooks); // 回來套到最新房間，期間插入的訊息不遺失
  ensureRoomShape(room);
  if (room._introClaimId && room._introClaimId !== myClaimId) {
    room.aiCalls.push(Date.now());
    await persistRoom(room, hooks);
    return { ok: false, skipped: true, reason: "claim-lost" };
  }
  room.aiCalls.push(Date.now());
  const threads = String(room.storyMemory.threads || "").split("\n").map((x) => x.trim()).filter(Boolean).slice(0, 3);
  const nextSteps = threads.length ? threads : ["與隊伍確認接下來要往哪裡探索"];
  const body = clampStr(String(raw).trim(), 3000);
  const text = `❧ 開場提要\n${body}\n目前地點：${currentLocationName(room)}\n隊伍狀態：${partyHpText(room)}\n可行的下一步：\n${nextSteps.map((t, i) => `${i + 1}. ${t}`).join("\n")}`;
  const msg = { id: uid(), at: now(), author: "系統", kind: "recap-intro", text };
  room.messages.push(msg);
  room.lastIntroMsgSeq = room.messages.length;
  room.lastIntroRecapId = room.recaps.at(-1)?.id || null;
  room.lastIntroAttemptAt = attemptAt;
  room.introFailures = 0;
  room.lastIntroFailureAt = null;
  room.lastIntroFailureMsgSeq = 0;
  if (room._introClaimId === myClaimId) { room._introInFlight = false; room._introStartedAt = null; room._introClaimId = null; }
  await persistRoom(room, hooks);
  return { ok: true, message: msg };
}
// 背景排程：同步 claim（隨 op 最終 put 落盤）後交 hooks.background；背景 load 失敗直接放棄。
function scheduleIntro(room, env, hooks) {
  const skip = autoIntroSkipReason(room, env);
  if (skip) return { ok: false, skipped: true, reason: skip };
  const claimId = uid();
  room._introInFlight = true;
  room._introStartedAt = Date.now();
  room._introClaimId = claimId;
  // 排程成功即刷新 lastActivityAt：reopen/join 觸發後，第一個遊玩 op 不會因仍閒置 >6 小時再觸發一次
  room.lastActivityAt = Date.now();
  const task = async () => {
    if (!hooks?.load) {
      try { return await generateIntro(room, env, { hooks, claimId }); } catch { return { ok: false, skipped: true }; }
    }
    let latest = null;
    try { latest = await hooks.load(); } catch { return { ok: false, skipped: true, reason: "load-failed" }; }
    if (!latest || latest.code !== room.code) return { ok: false, skipped: true, reason: "load-failed" };
    const target = ensureRoomShape(latest);
    try {
      return await generateIntro(target, env, { hooks, claimId: target._introClaimId === claimId ? claimId : null });
    } catch { return { ok: false, skipped: true }; }
  };
  if (hooks?.background) { hooks.background(task); return { ok: true, scheduled: true }; }
  return task();
}

// ---- 自動回合流程（turnFlow 狀態機）----
// phase: waiting（等玩家行動）| advancing（AI 隊友/DM 自動推進中）| dm（全員行動完，等 DM）
// 等待名單：AI DM 房含房主（房主也是玩家）；真人 DM 房只算非房主玩家。
function defaultTurnFlow() {
  return {
    round: 1, phase: "waiting", actedPlayerIds: [],
    autoAdvance: true, settings: { autoAdvance: true, autoCompanion: true },
    lastAutoAdvanceAt: null, advanceSeq: 0, advanceToken: "1-0",
    inFlight: false, advanceStartedAt: null,
    companionRound: 0, notifiedRound: 0, attemptedRound: 0,
    currentTurnName: null, lastReason: null,
  };
}
function normalizeTurnFlow(tf) {
  const d = defaultTurnFlow();
  if (!tf || typeof tf !== "object") return d;
  const settings = {
    autoAdvance: tf.settings?.autoAdvance !== undefined ? !!tf.settings.autoAdvance : (tf.autoAdvance !== undefined ? !!tf.autoAdvance : true),
    autoCompanion: tf.settings?.autoCompanion !== undefined ? !!tf.settings.autoCompanion : true,
  };
  return {
    ...d, ...tf,
    round: clampInt(tf.round, 1, 99999, 1),
    phase: ["waiting", "advancing", "dm"].includes(tf.phase) ? tf.phase : "waiting",
    actedPlayerIds: Array.isArray(tf.actedPlayerIds) ? [...new Set(tf.actedPlayerIds.map(String))] : [],
    autoAdvance: settings.autoAdvance,
    settings,
    lastAutoAdvanceAt: tf.lastAutoAdvanceAt || null,
    advanceSeq: clampInt(tf.advanceSeq, 0, 999999999, 0),
    advanceToken: tf.advanceToken ? String(tf.advanceToken) : `${clampInt(tf.round, 1, 99999, 1)}-${clampInt(tf.advanceSeq, 0, 999999999, 0)}`,
    inFlight: !!tf.inFlight,
    advanceStartedAt: tf.advanceStartedAt || null,
    companionRound: clampInt(tf.companionRound, 0, 99999, 0),
    notifiedRound: clampInt(tf.notifiedRound, 0, 99999, 0),
    attemptedRound: clampInt(tf.attemptedRound, 0, 99999, 0),
    currentTurnName: tf.currentTurnName || null,
    lastReason: tf.lastReason || null,
  };
}
function turnWaitingPlayers(room) {
  const players = room.players || [];
  return room.aiDm ? [...players] : players.filter((p) => !p.isHost);
}
function playerTurnLabel(room, p) {
  const ch = room.characters.find((c) => c.ownerId === p.id);
  return { id: p.id, name: ch ? ch.name : p.displayName, displayName: p.displayName, characterName: ch ? ch.name : null, isHost: !!p.isHost };
}
function turnAllActed(room) {
  const waiting = turnWaitingPlayers(room);
  return waiting.length > 0 && waiting.every((p) => room.turnFlow.actedPlayerIds.includes(p.id));
}
function combatCurrentEntry(room) {
  if (!room.combat?.active || !room.combat.entries?.length) return null;
  return room.combat.entries[room.combat.turnIndex] || null;
}
function combatEntryOwner(room, entry) {
  if (!entry?.characterId) return null;
  const ch = room.characters.find((c) => c.id === entry.characterId);
  return ch ? room.players.find((p) => p.id === ch.ownerId) || null : null;
}
function turnFlowView(room) {
  const tf = room.turnFlow;
  const combatActive = !!room.combat?.active;
  const cur = combatCurrentEntry(room);
  const curOwner = combatActive ? combatEntryOwner(room, cur) : null;
  const waitingPlayers = turnWaitingPlayers(room);
  const actedSet = new Set(tf.actedPlayerIds);
  // 戰鬥中等待名單 = 目前先攻的真人玩家（NPC 回合則空，phase=dm 等房主處理）
  const waiting = combatActive
    ? (cur && !cur.isNpc && curOwner ? [playerTurnLabel(room, curOwner)] : [])
    : waitingPlayers.filter((p) => !actedSet.has(p.id)).map((p) => playerTurnLabel(room, p));
  const acted = waitingPlayers.filter((p) => actedSet.has(p.id)).map((p) => playerTurnLabel(room, p));
  const phase = combatActive && tf.phase !== "advancing"
    ? (cur?.isNpc ? "dm" : "waiting")
    : tf.phase;
  return {
    round: combatActive && room.combat.round ? room.combat.round : tf.round,
    phase,
    actedPlayerIds: [...tf.actedPlayerIds],
    autoAdvance: tf.settings.autoAdvance,
    settings: { ...tf.settings },
    lastAutoAdvanceAt: tf.lastAutoAdvanceAt,
    advanceSeq: tf.advanceSeq,
    advanceToken: tf.advanceToken,
    inFlight: tf.inFlight,
    waiting, acted,
    waitingNames: waiting.map((x) => x.name),
    actedNames: acted.map((x) => x.name),
    allActed: combatActive ? false : turnAllActed(room),
    aiDm: !!room.aiDm,
    companionEnabled: !!room.aiCompanion,
    companionActedThisRound: tf.companionRound === tf.round,
    combatActive,
    currentTurnName: combatActive ? (cur?.name || null) : null,
    currentEntryId: combatActive ? (cur?.id || null) : null,
    currentPlayerId: curOwner?.id || null,
    isNpcTurn: combatActive ? !!cur?.isNpc : false,
    lastReason: tf.lastReason,
  };
}
function systemMsg(room, text) {
  room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text });
}
function turnMinIntervalMs(env) {
  return clampInt(env.TURN_AUTO_MIN_INTERVAL_MS, 0, 60000, TURN_AUTO_MIN_INTERVAL_MS);
}
function companionPending(room) {
  const tf = room.turnFlow;
  return !!room.aiCompanion && tf.settings.autoCompanion && tf.companionRound !== tf.round;
}
function resetTurnRound(room, reason) {
  const tf = room.turnFlow;
  tf.round += 1;
  tf.actedPlayerIds = [];
  tf.phase = "waiting";
  tf.attemptedRound = 0;
  tf.notifiedRound = 0;
  tf.lastReason = reason;
  tf.advanceToken = `${tf.round}-${tf.advanceSeq}`;
  const names = turnWaitingPlayers(room).map((p) => playerTurnLabel(room, p).name);
  systemMsg(room, `↻ 第 ${tf.round} 回合開始${names.length ? `，等待 ${names.join("、")} 行動` : ""}。`);
}
function notifyDmTurn(room, text) {
  const tf = room.turnFlow;
  tf.phase = "dm";
  if (tf.notifiedRound !== tf.round) {
    tf.notifiedRound = tf.round;
    systemMsg(room, text);
  }
}
// AI 隊友每回合自動行動一次；失敗也標記本回合已嘗試，不重試迴圈。
async function maybeCompanionTurn(room, env, hooks) {
  let tf = room.turnFlow;
  if (!companionPending(room)) return { acted: false, skipped: true };
  if (!aiConfigured(env)) {
    tf.companionRound = tf.round;
    if (!room.aiDm) systemMsg(room, `☾ AI 隊友「${room.aiCompanion.name}」本回合無法自動行動：AI 尚未設定。`);
    return { acted: false, reason: "ai-not-configured" };
  }
  // AI DM 還要推進時保留 1 次額度給 DM，避免隊友吃掉最後一次
  if (room.aiDm && aiCallsRemaining(room) <= 1) {
    tf.companionRound = tf.round;
    systemMsg(room, `☾ AI 隊友「${room.aiCompanion.name}」本回合跳過自動行動（保留 AI 額度給 DM 推進）。`);
    return { acted: false, reason: "hourly-limit" };
  }
  const res = await aiTurn(room, env, "companion", "所有真人玩家已行動完畢，輪到你行動一次：以角色身分做一個具體行動或發言，不要替其他玩家或 DM 做決定；需要檢定時說出你想做的檢定。", hooks);
  tf = room.turnFlow; // aiTurn adopt 最新房間後 turnFlow 物件可能已換
  if (!res.ok && res.reason === "ai-in-flight") return { acted: false, reason: "ai-in-flight" }; // 互斥撞到不算失敗，不標記本回合
  tf.companionRound = tf.round;
  if (!res.ok) {
    systemMsg(room, `☾ AI 隊友「${room.aiCompanion.name}」自動行動失敗（${res.error}），本回合不再重試。`);
    return { acted: false, reason: res.reason };
  }
  return { acted: true };
}
// 自動/手動推進主流程。manual=房主按推進（略過全員行動、autoAdvance 與最小間隔）；
// force=房主強制換回合（不呼叫 AI）；retry=房主重新開啟自動推進（略過本回合失敗標記與最小間隔）。
// 回傳 outcome {triggered, advanced, reason, companionActed}，reason 見前端文件。
async function runTurnAdvance(room, env, hooks, { manual = false, force = false, retry = false } = {}) {
  let tf = room.turnFlow;
  if (room.combat?.active) return { triggered: false, advanced: false, reason: "combat" };
  // 卡死的 advancing（Worker 中斷）逾 2 分鐘自動回收，避免永久鎖死
  if (tf.inFlight && tf.advanceStartedAt && Date.now() - Date.parse(tf.advanceStartedAt) > 120_000) {
    tf.inFlight = false;
    if (tf.phase === "advancing") tf.phase = turnAllActed(room) ? "dm" : "waiting";
  }
  if (tf.inFlight || tf.phase === "advancing") return { triggered: false, advanced: false, reason: "in-flight" };
  const allActed = turnAllActed(room);
  if (!manual && !allActed) {
    if (tf.phase === "dm") tf.phase = "waiting";
    return { triggered: false, advanced: false, reason: "waiting" };
  }
  if (force) {
    tf.companionRound = tf.round;
    resetTurnRound(room, "forced");
    return { triggered: true, advanced: true, reason: "forced", companionActed: false };
  }
  // 與手動 "ai" op 共用 aiTurn claim：AI 回應中不推進、不標記失敗，等它結束後下次觸發再試
  if (aiTurnClaim(room)) {
    return { triggered: false, advanced: false, reason: "ai-in-flight", status: 409, error: "AI 正在回應中，請稍候" };
  }
  if (!manual && !tf.settings.autoAdvance) {
    // 自動推進關閉：隊友仍可自動行動，之後停在 dm 等房主
    let companionActed = false;
    if (companionPending(room) && aiConfigured(env)) {
      claimTurnAdvance(room);
      await hooks?.persist?.(room);
      try { companionActed = (await maybeCompanionTurn(room, env, hooks)).acted; }
      finally { tf = room.turnFlow; tf.inFlight = false; }
    } else if (companionPending(room)) {
      companionActed = (await maybeCompanionTurn(room, env, hooks)).acted;
    }
    tf = room.turnFlow;
    tf.lastReason = "auto-advance-off";
    notifyDmTurn(room, `✦ 全員已行動（第 ${tf.round} 回合）。自動推進已關閉，等待 DM 推進。`);
    return { triggered: companionActed, advanced: false, reason: "auto-advance-off", companionActed };
  }
  if (!manual && !retry && room.aiDm && tf.attemptedRound === tf.round) {
    return { triggered: false, advanced: false, reason: "already-attempted" };
  }
  if (!room.aiDm && !manual && !companionPending(room)) {
    tf.lastReason = "waiting-dm";
    notifyDmTurn(room, `✦ 全員已行動（第 ${tf.round} 回合），等待 DM 推進。`);
    return { triggered: false, advanced: false, reason: "waiting-dm", companionActed: false };
  }
  claimTurnAdvance(room);
  await hooks?.persist?.(room);
  let companionActed = false;
  try {
    const failAdvance = (reason, text) => {
      tf.phase = "dm";
      tf.attemptedRound = tf.round;
      tf.lastReason = reason;
      systemMsg(room, text);
      return { triggered: true, advanced: false, reason, companionActed };
    };
    // AI DM 預檢先於隊友行動，避免限流/未設定時隊友先行動、DM 卻停住的半套推進
    if (room.aiDm) {
      if (!aiConfigured(env)) {
        return failAdvance("ai-not-configured", "✦ 全員已行動，但 AI 尚未設定，無法自動推進。請房主手動推進（或設定 AI 後再按推進）。");
      }
      if (aiCallsRemaining(room) <= 0) {
        return failAdvance("hourly-limit", "✦ 全員已行動，但本房間 AI 已達每小時上限，無法自動推進。請房主手動推進或稍後再試。");
      }
      const minMs = turnMinIntervalMs(env);
      if (!manual && !retry && minMs > 0 && tf.lastAutoAdvanceAt && Date.now() - Date.parse(tf.lastAutoAdvanceAt) < minMs) {
        return failAdvance("rate-limited", `✦ 全員已行動，但自動推進太頻繁（最小間隔 ${Math.round(minMs / 1000)} 秒）。請房主手動推進或稍後再試。`);
      }
    }
    const companionRes = await maybeCompanionTurn(room, env, hooks);
    companionActed = companionRes.acted;
    tf = room.turnFlow; // adopt 後重讀，避免寫到舊 turnFlow 物件
    if (companionRes.reason === "ai-in-flight") {
      return { triggered: false, advanced: false, reason: "ai-in-flight", status: 409, error: "AI 正在回應中，請稍候", companionActed };
    }
    if (!room.aiDm) {
      // 真人 DM：手動推進才換回合；自動觸發只讓隊友行動後停在 dm
      if (manual) {
        resetTurnRound(room, "dm-advance");
        return { triggered: true, advanced: true, reason: "dm-advance", companionActed };
      }
      tf.lastReason = "waiting-dm";
      notifyDmTurn(room, `✦ 全員已行動（第 ${tf.round} 回合），等待 DM 推進。`);
      return { triggered: companionActed, advanced: false, reason: "waiting-dm", companionActed };
    }
    const names = turnWaitingPlayers(room).map((p) => playerTurnLabel(room, p).name).join("、");
    const res = await aiTurn(room, env, "dm", `所有玩家（${names}）已行動完畢（第 ${tf.round} 回合）。請裁定他們行動的結果、敘事推進到下一回合，需要檢定時明確說出檢定種類與 DC，不要替玩家決定行動；最後提示玩家接下來可以做什麼。`, hooks);
    tf = room.turnFlow;
    if (!res.ok && res.reason === "ai-in-flight") {
      return { triggered: false, advanced: false, reason: "ai-in-flight", status: 409, error: "AI 正在回應中，請稍候", companionActed };
    }
    if (!res.ok) {
      return failAdvance(res.reason || "ai-failed", `✦ 全員已行動，但 AI DM 自動推進失敗（${res.error}）。本回合不再自動重試，請房主手動推進。`);
    }
    tf.lastAutoAdvanceAt = now();
    resetTurnRound(room, "advanced");
    return { triggered: true, advanced: true, reason: "advanced", companionActed };
  } finally {
    tf = room.turnFlow;
    tf.inFlight = false;
    if (tf.phase === "advancing") tf.phase = turnAllActed(room) ? "dm" : "waiting";
  }
}
function claimTurnAdvance(room) {
  const tf = room.turnFlow;
  tf.advanceSeq += 1;
  tf.advanceToken = `${tf.round}-${tf.advanceSeq}`;
  tf.phase = "advancing";
  tf.inFlight = true;
  tf.advanceStartedAt = now();
}
// ---- 戰鬥先攻自動流程 ----
function syncCombatTurn(room) {
  const tf = room.turnFlow;
  const cur = combatCurrentEntry(room);
  if (room.combat?.active) {
    if (room.combat.round) tf.round = room.combat.round;
    tf.currentTurnName = cur?.name || null;
    if (tf.phase !== "advancing") tf.phase = cur?.isNpc ? "dm" : "waiting";
  } else {
    tf.currentTurnName = null;
    if (tf.phase !== "advancing") tf.phase = "waiting";
  }
}
function moveCombatNext(room) {
  const c = room.combat;
  c.turnIndex += 1;
  if (c.turnIndex >= c.entries.length) {
    c.turnIndex = 0;
    c.round += 1;
    room.turnFlow.actedPlayerIds = [];
  }
  syncCombatTurn(room);
  return combatCurrentEntry(room);
}
// 目前先攻若是怪物/NPC：怪物存活時自動攻擊一名隨機存活玩家角色（server 結算），
// 倒下或友善 NPC 則跳過；逐一結算直到真人玩家或迴圈保護上限。
function isFriendlyNpcEntry(room, entry) {
  const base = MONSTERS.find((m) => m.id === entry.monsterId) || (room.customMonsters || []).find((m) => m.id === entry.monsterId);
  return base?.type === "NPC" || String(entry.name || "").startsWith("NPC・");
}
function resolveNpcChain(room) {
  const resolved = [];
  const attacks = [];
  let guard = false;
  let cur = combatCurrentEntry(room);
  while (cur?.isNpc) {
    if (resolved.length >= room.combat.entries.length) { guard = true; break; }
    resolved.push(cur.name);
    if (cur.hp <= 0) {
      systemMsg(room, `† ${cur.name}（怪物/NPC）已倒下，自動跳過其回合。`);
    } else if (isFriendlyNpcEntry(room, cur)) {
      systemMsg(room, `† ${cur.name}（NPC）回合自動結算：依 DM/AI 敘事其行動（HP ${cur.hp}/${cur.maxHp}、AC ${cur.ac}${cur.conditions ? `、狀態 ${cur.conditions}` : ""}），已自動跳至下一位。`);
    } else {
      const entryTargets = room.combat.entries.filter((e) => !e.isNpc && e.hp > 0);
      const charTargets = room.characters.filter((c) => c.hp > 0)
        .map((c) => ({ character: c, entry: room.combat.entries.find((e) => e.characterId === c.id) || null, name: c.name }));
      const pool = entryTargets.length
        ? entryTargets.map((e) => ({ character: e.characterId ? room.characters.find((c) => c.id === e.characterId) || null : null, entry: e, name: e.name }))
        : charTargets;
      if (!pool.length) {
        systemMsg(room, `† ${cur.name}（怪物）回合自動結算：沒有存活的玩家角色可攻擊，已自動跳至下一位。`);
      } else {
        const target = pool[Math.floor(Math.random() * pool.length)];
        systemMsg(room, `† ${cur.name}（怪物）回合自動結算，攻擊 ${target.name}。`);
        const res = serverAttack(room, { character: null, entry: cur, name: cur.name }, target, "");
        if (res.ok) attacks.push(res.summary);
      }
    }
    cur = moveCombatNext(room);
  }
  syncCombatTurn(room);
  if (guard) {
    room.turnFlow.phase = "dm";
    room.turnFlow.lastReason = "combat-npc-guard";
    systemMsg(room, `⚔ 本輪先攻皆為怪物/NPC，已自動結算 ${resolved.length} 位，等待 DM 裁定後再推進。`);
  } else if (cur) {
    systemMsg(room, `⚔ 第 ${room.combat.round} 輪，輪到 ${cur.name}。`);
  }
  return { resolved, guard, current: cur, attacks };
}

// ---- AI 語音（TTS）：browser 為前端 speechSynthesis；伺服器 TTS 選配 ----
// TTS_PROVIDER=browser（預設）：不需金鑰，前端直接用瀏覽器語音。
// TTS_PROVIDER=fish-audio：POST https://api.fish.audio/v1/tts，Bearer TTS_API_KEY，
//   model 放在 header（預設 s3-pro-free），reference_id=TTS_VOICE_ID，format=TTS_FORMAT。
// TTS_PROVIDER=openai-compatible：POST {TTS_BASE_URL}/audio/speech，Bearer TTS_API_KEY，
//   body {model, input, voice, response_format}。
// 金鑰只存在 Worker secret，絕不進前端；未設定/失敗時前端退回瀏覽器語音。
export function ttsProvider(env) {
  const p = String(env.TTS_PROVIDER || "browser").trim().toLowerCase();
  return ["browser", "edge-tts", "fish-audio", "openai-compatible"].includes(p) ? p : "browser";
}
export function ttsConfigured(env) {
  const p = ttsProvider(env);
  if (p === "edge-tts") return true; // 免金鑰，設定 provider 即啟用
  if (p === "fish-audio") return !!env.TTS_API_KEY;
  if (p === "openai-compatible") return !!(env.TTS_API_KEY && env.TTS_BASE_URL && env.TTS_MODEL);
  return false; // browser 不需伺服器設定
}
const TTS_FORMATS = { mp3: "audio/mpeg", wav: "audio/wav", opus: "audio/opus", pcm: "audio/pcm", aac: "audio/aac", flac: "audio/flac" };
export function ttsFormat(env) {
  const f = String(env.TTS_FORMAT || "mp3").trim().toLowerCase();
  return TTS_FORMATS[f] ? f : "mp3";
}
export function buildTtsRequest(env, text) {
  const format = ttsFormat(env);
  if (ttsProvider(env) === "fish-audio") {
    const body = { text, format };
    if (env.TTS_VOICE_ID) body.reference_id = String(env.TTS_VOICE_ID);
    return {
      url: "https://api.fish.audio/v1/tts",
      init: {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.TTS_API_KEY}`,
          model: String(env.TTS_MODEL || "s3-pro-free"),
        },
        body: JSON.stringify(body),
      },
      contentType: TTS_FORMATS[format],
    };
  }
  // openai-compatible
  return {
    url: `${String(env.TTS_BASE_URL || "").replace(/\/$/, "")}/audio/speech`,
    init: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.TTS_API_KEY}` },
      body: JSON.stringify({
        model: String(env.TTS_MODEL || ""),
        input: text,
        voice: String(env.TTS_VOICE_ID || "alloy"),
        response_format: format,
      }),
    },
    contentType: TTS_FORMATS[format],
  };
}
// ---- edge-tts（Microsoft Edge 朗讀端點，免金鑰）----
// TTS_PROVIDER=edge-tts：Worker 以 WebSocket 連 wss://speech.platform.bing.com
// /consumer/speech/synthesize/readaloud/edge/v1，Sec-MS-GEC v2 token 依
// edge-tts 7.4.2（MIT）drm.py 移植（自訂 SHA-256 變體 + CS64，非標準 SHA256）。
// 這是非官方端點，微軟隨時可能改版/封鎖；失敗時前端退回瀏覽器語音。
// 聲音預設 zh-TW-YunJheNeural（男聲・雲哲）；2026-12-25 實測該聲音服務端
// 異常（連上後無音訊斷線），故自動備援 zh-CN-YunxiNeural（男聲・雲希）。
export const EDGE_TTS_VOICES = [
  { id: "zh-TW-YunJheNeural", label: "男聲・雲哲（台灣）" },
  { id: "zh-CN-YunxiNeural", label: "男聲・雲希（備援）" },
  { id: "zh-TW-HsiaoChenNeural", label: "女聲・曉臻（台灣）" },
  { id: "zh-TW-HsiaoYuNeural", label: "女聲・曉雨（台灣）" },
];
const EDGE_TRUSTED_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_GEC_VERSION = "2-143.0.3650.75";
const EDGE_FALLBACK_VOICE = { "zh-TW-YunJheNeural": "zh-CN-YunxiNeural" };
const _EDGE_SHA_INIT = [0x6A09E667,0xBB67AE85,0x3C6EF372,0xA54FF53A,0x510E527F,0x9B05688C,0x1F83D9AB,0x5BE0CD19];
const _EDGE_SHA_STATE = [0xFD9FBEA2,0x91243CE7,0xBE499094,0xCD2E1E0A,0x6C006F49,0x04BD35AB,0xFEB0A7E4,0x03EFFBD2];
const _EDGE_SHA_SCHED = [0xEB24BF9E,0x1558691F,0xA0C09EE2,0x0CFA32BA,0xA622EE8C,0xD1DD9491,0xC0DD25A0,0xF9E70AB6,0xF0C31573,0x7058CE4E,0x7188E606,0x00E5AB33,0xD258B060,0x72766564];
const _EDGE_SHA_K = [0x428A2F98,0x71374491,0xB5C0FBCF,0xE9B5DBA5,0x3956C25B,0x59F111F1,0x923F82A4,0xAB1C5ED5,0xD807AA98,0x12835B01,0x243185BE,0x550C7DC3,0x72BE5D74,0x80DEB1FE,0x9BDC06A7,0xC19BF174,0xE49B69C1,0xEFBE4786,0x0FC19DC6,0x240CA1CC,0x2DE92C6F,0x4A7484AA,0x5CB0A9DC,0x76F988DA,0x983E5152,0xA831C66D,0xB00327C8,0xBF597FC7,0xC6E00BF3,0xD5A79147,0x06CA6351,0x14292967,0x27B70A85,0x2E1B2138,0x4D2C6DFC,0x53380D13,0x650A7354,0x766A0ABB,0x81C2C92E,0x92722C85,0xA2BFE8A1,0xA81A664B,0xC24B8B70,0xC76C51A3,0xD192E819,0xD6990624,0xF40E3585,0x106AA070,0x19A4C116,0x1E376C08,0x2748774C,0x34B0BCB5,0x391C0CB3,0x4ED8AA4A,0x5B9CCA4F,0x682E6FF3,0x748F82EE,0x78A5636F,0x84C87814,0x8CC70208,0x90BEFFFA,0xA4506CEB,0xBEF9A3F7,0xC67178F2];
const _EDGE_SHA_ADJ = 0xC9DC06A7;
const _EDGE_SHA_BLOCK_K = [..._EDGE_SHA_K.slice(0, 14), _EDGE_SHA_ADJ, ..._EDGE_SHA_K.slice(15)];
const _EDGE_CS64_COEF = [[0xE82E91B1,0xB32700D0],[0x44DE24C6,0x88DFF51D],[0x3BEB65BC,0x29514038],[0xC89C5933,0xB328CBDF],[0x8D1EC211,0xD405B4D5],[0x314EF5D5,0x26E55F3C],[0xE92491B1,0x607801C6],[0xF0A5B9D5,0x82B2C1FB],[0x06064CF3,0xFA51A3DA],[0xDA79FA60,0x207CC464],[0xBED20560,0x3C3C74F3],[0x89F9C9F8,0xD2D14B61],[0x35FA38C6,0xBB04A2C1],[0xCB49E3C6,0xC5626167]];
const _u32 = (x) => x >>> 0;
const _rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
const _rol16 = (x) => (((x & 0xFFFFFFFF) >>> 16) | ((x & 0xFFFF) << 16)) >>> 0;
const _sigma0 = (v) => ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0;
const _sigma1 = (v) => ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0;
const _mul32 = (a, b) => Math.imul(a, b) >>> 0;
function _edgeShaRounds(state, words, first = 0) {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = first === 14 ? _EDGE_SHA_BLOCK_K : _EDGE_SHA_K;
  for (let i = first; i < 64; i++) {
    const t1 = _u32(h + (_rotr(e, 6) ^ _rotr(e, 11) ^ _rotr(e, 25)) + ((e & f) ^ (~e & g)) + constants[i] + words[i]);
    const t2 = _u32((_rotr(a, 2) ^ _rotr(a, 13) ^ _rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c)));
    h = g; g = f; f = e; e = _u32(d + t1); d = c; c = b; b = a; a = _u32(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}
function _edgeShaExpand(words, first = 16) {
  for (let i = first; i < 64; i++) words.push(_u32(_sigma1(words[i - 2]) + words[i - 7] + _sigma0(words[i - 15]) + words[i - 16]));
}
function _edgeShaInit(data) {
  const words = new Array(14).fill(0);
  words.push(((data[0] << 16) | (data[1] << 8) | data[2]) >>> 0);
  words.push(((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0);
  for (let index = 16; index < 30; index++) {
    let value = _EDGE_SHA_SCHED[index - 16];
    if (index - 2 >= 14) value += index === 16 ? (_sigma1(words[index - 2]) ^ 0x000B92C0) >>> 0 : _sigma1(words[index - 2]);
    if (index - 7 >= 14) value += words[index - 7];
    if (index - 15 >= 14) value += index === 29 ? (_sigma0(words[index - 15]) ^ 0x059C0B80) >>> 0 : _sigma0(words[index - 15]);
    words.push(_u32(value));
  }
  words.push(_u32(_sigma1(words[28]) + words[23] + _sigma0(words[15]) + words[14] + _EDGE_SHA_ADJ - _EDGE_SHA_K[14]));
  _edgeShaExpand(words, 31);
  const working = _edgeShaRounds(_EDGE_SHA_STATE, words, 14);
  return _EDGE_SHA_INIT.map((x, i) => _u32(x + working[i]));
}
function _edgeShaDigest(data) {
  const length = 57 + data.length;
  const rest = data.slice(7);
  const padZeros = ((55 - length) % 64 + 64) % 64;
  const padded = new Uint8Array(rest.length + 1 + padZeros + 8);
  padded.set(rest, 0); padded[rest.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, (length * 8) >>> 0);
  dv.setUint32(padded.length - 8, Math.floor(length * 8 / 4294967296));
  let state = _edgeShaInit(data.slice(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = [];
    for (let i = 0; i < 16; i++) words.push(dv.getUint32(off + i * 4));
    _edgeShaExpand(words);
    const working = _edgeShaRounds(state, words);
    state = state.map((x, i) => _u32(x + working[i]));
  }
  const out = new Uint8Array(32); const odv = new DataView(out.buffer);
  state.forEach((x, i) => odv.setUint32(i * 4, x));
  return out;
}
function _edgeCs64(data, digest) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const keyA = (dv.getUint32(0, true) | 1) >>> 0;
  const keyB = (dv.getUint32(4, true) | 1) >>> 0;
  const factors = [_mul32(keyA, 0x82893933), _mul32(keyB, 0x82893933)];
  const terms = _EDGE_CS64_COEF.map(([coef], i) => _mul32(coef, factors[i % 2]));
  const offsets = _EDGE_CS64_COEF.map(([, off]) => off);
  const prefixed = new Uint8Array(data.length + 1); prefixed.set(data, 1);
  const paddedLen = Math.ceil(prefixed.length / 4) * 4;
  const padded = new Uint8Array(paddedLen); padded.set(prefixed);
  const pdv = new DataView(padded.buffer); const words = [];
  for (let i = 0; i < paddedLen; i += 4) words.push(pdv.getUint32(i, true));
  if (words.length % 2) words.push(0);
  words.forEach((word, index) => {
    let term = _mul32(word, index % 2 === 0 ? keyA : keyB);
    let offset = _mul32(_rol16(word), index % 2 === 0 ? 0xEF0569FB : 0xC31713DB);
    if (index === 0) { term = _u32(term + _mul32(0xF2F90B1A, factors[0])); offset = _u32(offset + 0x0B1A0000); }
    terms.push(term); offsets.push(offset);
  });
  let swapAcc = 0, swapLast = 0, state = 0, acc = 0;
  for (let index = 0; index < terms.length; index += 2) {
    const x = terms[index], y = terms[index + 1];
    let q = _mul32(_rol16(_u32(offsets[index] + x)), 0x76F50F34);
    swapAcc = _u32(swapAcc + _u32(_mul32(_rol16(q), 0xC3EFEA97) + q));
    q = _mul32(_rol16(_u32(offsets[index + 1] + y)), 0x1881CE3C);
    swapLast = _u32(_mul32(_rol16(q), 0x35BD1EC9) + q);
    swapAcc = _u32(swapAcc + swapLast);
    state = _u32(_mul32(state, keyA) + x);
    state = _mul32(_rol16(state), 0xCF98B111);
    state = _mul32(_rol16(state), 0x87085B9F);
    state = _mul32(_rol16(state), 0x12CEB96D);
    state = _mul32(_rol16(state), 0x257E1D83);
    acc = acc + state;
    let t = _u32(_mul32(state, keyB) + y);
    t = _mul32(_rol16(t), 0xA27416F5);
    t = _mul32(_rol16(t), 0xD38396FF);
    state = _mul32(_rol16(_mul32(_rol16(t), 0x7C932B89)), 0xBFA49F69);
    acc = _u32(acc + state);
  }
  return [_u32(swapLast ^ state), _u32(swapAcc ^ acc)];
}
const _hexUpper = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
export function edgeSecMsGec(unixSeconds = Date.now() / 1000) {
  let ticks = unixSeconds + 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e9 / 100;
  const data = new TextEncoder().encode(`${Math.round(ticks)}${EDGE_TRUSTED_TOKEN}`);
  const digest = _edgeShaDigest(data);
  const cs = _edgeCs64(data, digest);
  const csBytes = new Uint8Array(8); const dv = new DataView(csBytes.buffer);
  dv.setUint32(0, cs[0], true); dv.setUint32(4, cs[1], true);
  return `${_hexUpper(csBytes)}-${_hexUpper(digest)}`;
}
export function edgeVoice(env, requested) {
  const req = String(requested || "").trim();
  if (EDGE_TTS_VOICES.some((v) => v.id === req)) return req;
  const configured = String(env.TTS_VOICE_ID || "").trim();
  return configured || "zh-TW-YunJheNeural";
}
export function buildEdgeSsml(text, voice, rate = 1) {
  const escXml = String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const pct = Math.max(-50, Math.min(100, Math.round(((+rate || 1) - 1) * 100)));
  const rateStr = `${pct >= 0 ? "+" : ""}${pct}%`;
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${voice}'><prosody pitch='+0Hz' rate='${rateStr}' volume='-10%'>${escXml}</prosody></voice></speak>`;
}
function edgeDateString() {
  const d = new Date();
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${p(d.getUTCDate())} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} GMT+0000 (Coordinated Universal Time)`;
}
// edge-tts 以多個 WebSocket binary frame 回傳同一條 MP3 串流；直接拼接若混入
// ID3、重複 Xing/Info header 或截斷尾 frame，iOS 解碼時容易爆音/跳針。
// 這裡只保留完整 MPEG audio frame，丟棄標籤、雜訊與不完整尾段，確保單一乾淨串流。
const _MP3_BITRATES = {
  v1: { 1: [0,32,64,96,128,160,192,224,256,288,320,352,384,416,448], 2: [0,32,48,56,64,80,96,112,128,160,192,224,256,320,384], 3: [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320] },
  v2: { 1: [0,32,48,56,64,80,96,112,128,144,160,176,192,224,256], 2: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160], 3: [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160] },
};
function mp3FrameLength(bytes, off) {
  if (off + 4 > bytes.length) return 0;
  const h = (bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3];
  if (((h >>> 21) & 0x7ff) !== 0x7ff) return 0;
  const versionBits = (h >>> 19) & 3; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5, 1=reserved
  const layerBits = (h >>> 17) & 3;   // 3=I, 2=II, 1=III, 0=reserved
  const bitrateIdx = (h >>> 12) & 15;
  const sampleIdx = (h >>> 10) & 3;
  const padding = (h >>> 9) & 1;
  if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleIdx === 3) return 0;
  const layer = 4 - layerBits;
  const table = _MP3_BITRATES[versionBits === 3 ? "v1" : "v2"][layer];
  const bitrate = table[bitrateIdx] * 1000;
  const sampleRate = [44100, 48000, 32000][sampleIdx] / (versionBits === 3 ? 1 : versionBits === 2 ? 2 : 4);
  if (!bitrate || !sampleRate) return 0;
  if (layer === 1) return Math.floor(12 * bitrate / sampleRate + padding) * 4;
  const coef = layer === 3 && versionBits !== 3 ? 72 : 144;
  return Math.floor(coef * bitrate / sampleRate) + padding;
}
export function sanitizeMp3Stream(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const frames = [];
  let total = 0, off = 0;
  while (off + 4 <= bytes.length) {
    // 跳過 ID3v2 標籤（含 footer）
    if (bytes[off] === 0x49 && bytes[off + 1] === 0x44 && bytes[off + 2] === 0x33 && off + 10 <= bytes.length) {
      const size = ((bytes[off + 6] & 0x7f) << 21) | ((bytes[off + 7] & 0x7f) << 14) | ((bytes[off + 8] & 0x7f) << 7) | (bytes[off + 9] & 0x7f);
      off += 10 + size + ((bytes[off + 5] & 0x10) ? 10 : 0);
      continue;
    }
    const len = mp3FrameLength(bytes, off);
    if (!len || len < 4) { off++; continue; }
    if (off + len > bytes.length) break; // 截斷尾 frame 直接丟棄，避免爆音
    const frame = bytes.subarray(off, off + len);
    // 拼接多段 MP3 時後段常帶 Xing/Info/VBRI header frame，保留會讓解碼器重置
    if (frames.length) {
      const head = new TextDecoder("latin1").decode(frame.subarray(0, Math.min(frame.length, 96)));
      if (head.includes("Xing") || head.includes("Info") || head.includes("VBRI")) { off += len; continue; }
    }
    frames.push(frame); total += len; off += len;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const f of frames) { out.set(f, pos); pos += f.length; }
  return out;
}
async function callEdgeTtsOnce(text, voice, rate) {
  const connId = crypto.randomUUID().replace(/-/g, "");
  const url = `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_TOKEN}&ConnectionId=${connId}&Sec-MS-GEC=${edgeSecMsGec()}&Sec-MS-GEC-Version=${EDGE_GEC_VERSION}`;
  const muid = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const res = await fetch(url, {
    headers: {
      Upgrade: "websocket",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
      "Accept-Language": "en-US,en;q=0.9",
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Cookie: `muid=${muid};`,
    },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`edge-tts 連線失敗（HTTP ${res.status}）`);
  ws.accept();
  const chunks = [];
  let total = 0;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("edge-tts 合成逾時")), 25000);
      const done = (fn, arg) => { clearTimeout(timer); fn(arg); };
      ws.addEventListener("message", (event) => {
        const data = event.data;
        if (typeof data === "string") {
          if (data.includes("Path:turn.end")) done(resolve);
          return;
        }
        const buf = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
        if (buf.length < 2) return;
        const headerLen = (buf[0] << 8) | buf[1];
        if (headerLen > buf.length) return;
        const head = new TextDecoder().decode(buf.slice(2, 2 + headerLen));
        if (!head.includes("Path:audio")) return;
        const audio = buf.slice(2 + headerLen + 2);
        if (audio.length) { chunks.push(audio); total += audio.length; }
      });
      ws.addEventListener("close", () => done(reject, new Error("edge-tts 連線中斷（無完整音訊）")));
      ws.addEventListener("error", () => done(reject, new Error("edge-tts 連線錯誤")));
      const ts = edgeDateString();
      ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"true","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`);
      ws.send(`X-RequestId:${crypto.randomUUID().replace(/-/g, "")}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n${buildEdgeSsml(text, voice, rate)}`);
    });
  } finally {
    try { ws.close(); } catch (_) { /* 已關閉 */ }
  }
  if (!total) throw new Error("edge-tts 沒有回傳音訊");
  const joined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { joined.set(c, off); off += c.length; }
  const out = sanitizeMp3Stream(joined);
  if (!out.length) throw new Error("edge-tts 回傳的音訊不是有效的 MP3 串流");
  return out;
}
async function callEdgeTts(env, text, requestedVoice, rate) {
  const voice = edgeVoice(env, requestedVoice);
  try {
    return await callEdgeTtsOnce(text, voice, rate);
  } catch (e) {
    const fallback = EDGE_FALLBACK_VOICE[voice];
    if (!fallback) throw e;
    return callEdgeTtsOnce(text, fallback, rate);
  }
}

async function callTTS(env, text, opts = {}) {
  if (ttsProvider(env) === "edge-tts") {
    const buf = await callEdgeTts(env, text, opts.voice, opts.rate);
    return new Response(buf, { status: 200, headers: { "content-type": "audio/mpeg", "content-length": String(buf.byteLength), "cache-control": "no-store" } });
  }
  const { url, init, contentType } = buildTtsRequest(env, text);
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`TTS 服務回應 ${res.status}`);
  const buf = await res.arrayBuffer();
  if (!buf.byteLength) throw new Error("TTS 服務沒有回傳音訊");
  const upstreamType = res.headers.get("content-type") || "";
  return new Response(buf, {
    status: 200,
    headers: { "content-type": upstreamType.startsWith("audio/") ? upstreamType : contentType, "content-length": String(buf.byteLength), "cache-control": "no-store" },
  });
}

// ---- 帳號 / 歷史 / 成就（Cloudflare KV binding: ACCOUNTS，選配）----
// KV keys：account:<username-lower>、session:<sha256(token)>、loginfail:<username-lower>。
// 未綁定 ACCOUNTS 時帳號功能停用（/api/config accountsEnabled:false、auth 回 501），
// 遊戲本體完全不受影響。所有事件記錄失敗都吞掉，絕不擋住遊戲操作。
export const ACCOUNT_SESSION_COOKIE = "dnd_account_session";
const ACCOUNT_SESSION_TTL = 2592000; // 30 天（秒）
const USERNAME_RE = /^[A-Za-z0-9_.\-]{3,24}$/;
const PBKDF2_ITERATIONS = 100000; // Workers WebCrypto PBKDF2 上限即 100000

export function accountsEnabled(env) {
  return !!(env && env.ACCOUNTS && typeof env.ACCOUNTS.get === "function" && typeof env.ACCOUNTS.put === "function");
}

// 成就目錄：metric 對應 stats 欄位（陣列型以長度計），target 為解鎖門檻。
export const ACHIEVEMENTS = [
  // 初入江湖
  { id: "first-steps", name: "初入江湖", category: "初入江湖", desc: "踏入第一間冒險房間", tier: "bronze", icon: "⚑", metric: "roomsEntered", target: 1 },
  { id: "room-founder", name: "開團之人", category: "初入江湖", desc: "建立第一間房間，邀朋友來玩", tier: "bronze", icon: "⚒", metric: "roomsCreated", target: 1 },
  { id: "hero-born", name: "英雄誕生", category: "初入江湖", desc: "建立第一位角色", tier: "bronze", icon: "✧", metric: "charactersCreated", target: 1 },
  { id: "first-action", name: "第一步行動", category: "初入江湖", desc: "在冒險中做出第一次行動", tier: "bronze", icon: "➤", metric: "actionsTaken", target: 1 },
  // 劇本旅人
  { id: "scenario-1", name: "故事開始", category: "劇本旅人", desc: "遊玩 1 個劇本", tier: "bronze", icon: "❧", metric: "scenariosPlayed", target: 1 },
  { id: "scenario-3", name: "旅人足跡", category: "劇本旅人", desc: "遊玩 3 個不同劇本", tier: "silver", icon: "☙", metric: "scenariosPlayed", target: 3 },
  { id: "scenario-all", name: "編年史全覽", category: "劇本旅人", desc: "遊玩全部 8 個劇本", tier: "gold", icon: "♛", metric: "scenariosPlayed", target: 8 },
  { id: "scenario-complete", name: "有始有終", category: "劇本旅人", desc: "完成 1 個劇本（房間封存結團）", tier: "silver", icon: "⚿", metric: "scenariosCompleted", target: 1 },
  // 骰運
  { id: "dice-10", name: "擲骰新手", category: "骰運", desc: "累計擲骰 10 次", tier: "bronze", icon: "⚄", metric: "diceRolls", target: 10 },
  { id: "dice-100", name: "骰塔常客", category: "骰運", desc: "累計擲骰 100 次", tier: "silver", icon: "⚅", metric: "diceRolls", target: 100 },
  { id: "nat20-1", name: "大成功！", category: "骰運", desc: "擲出一次自然 20", tier: "bronze", icon: "★", metric: "nat20", target: 1 },
  { id: "nat20-10", name: "命運眷顧", category: "骰運", desc: "累計擲出 10 次自然 20", tier: "gold", icon: "✦", metric: "nat20", target: 10 },
  { id: "nat1-1", name: "大失敗……", category: "骰運", desc: "擲出一次自然 1（也是種緣分）", tier: "bronze", icon: "†", metric: "nat1", target: 1 },
  // 戰鬥
  { id: "combat-1", name: "首戰告捷", category: "戰鬥", desc: "贏得 1 場戰鬥", tier: "bronze", icon: "⚔", metric: "combatWins", target: 1 },
  { id: "combat-5", name: "百戰之身", category: "戰鬥", desc: "累計贏得 5 場戰鬥", tier: "silver", icon: "⚔", metric: "combatWins", target: 5 },
  { id: "flawless-win", name: "毫髮無傷", category: "戰鬥", desc: "全員站著贏得一場戰鬥", tier: "silver", icon: "♜", metric: "combatNoDeathWins", target: 1 },
  { id: "giantslayer", name: "屠巨者", category: "戰鬥", desc: "擊敗 CR 3 以上的敵人", tier: "gold", icon: "♞", metric: "maxCrDefeated", target: 3 },
  // 社交
  { id: "party-4", name: "四人小隊", category: "社交", desc: "與至少 4 人同桌冒險", tier: "silver", icon: "⚜", metric: "maxPartySize", target: 4 },
  { id: "inviter-3", name: "廣邀好友", category: "社交", desc: "你開的房間迎來 3 位玩家加入", tier: "silver", icon: "✉", metric: "friendsInvited", target: 3 },
  // AI
  { id: "ai-dm-1", name: "與 AI 同桌", category: "AI", desc: "參加 1 場 AI DM 主持的冒險", tier: "bronze", icon: "☾", metric: "aiDmSessions", target: 1 },
  { id: "ai-rounds-10", name: "AI 推進十回合", category: "AI", desc: "在 AI DM 房間經歷 10 個推進回合", tier: "silver", icon: "☽", metric: "aiRounds", target: 10 },
  { id: "recap-3", name: "編年史官", category: "AI", desc: "建立 3 篇 session 提要", tier: "silver", icon: "✎", metric: "recapsCreated", target: 3 },
  // 收藏
  { id: "classes-3", name: "多才多藝", category: "收藏", desc: "建立過 3 種不同職業的角色", tier: "silver", icon: "❦", metric: "classesPlayed", target: 3 },
  { id: "classes-6", name: "職業大師", category: "收藏", desc: "建立過 6 種不同職業的角色", tier: "gold", icon: "♟", metric: "classesPlayed", target: 6 },
  { id: "archivist", name: "封存者", category: "收藏", desc: "封存 1 間房間，留下完整紀錄", tier: "bronze", icon: "⚿", metric: "roomsArchived", target: 1 },
  // 堅持
  { id: "rounds-10", name: "漸入佳境", category: "堅持", desc: "累計經歷 10 個回合推進", tier: "bronze", icon: "↻", metric: "roundsPlayed", target: 10 },
  { id: "rounds-50", name: "長跑冒險者", category: "堅持", desc: "累計經歷 50 個回合推進", tier: "gold", icon: "∞", metric: "roundsPlayed", target: 50 },
  { id: "level-5", name: "嶄露頭角", category: "堅持", desc: "角色達到 5 級", tier: "silver", icon: "▲", metric: "maxLevel", target: 5 },
  { id: "first-loot", name: "初嚐戰利品", category: "收藏", desc: "領取第一件戰利品", tier: "bronze", icon: "⚖", metric: "lootClaimed", target: 1 },
  { id: "rare-item", name: "稀有之手", category: "收藏", desc: "獲得一件稀有以上物品", tier: "gold", icon: "◆", metric: "rareItems", target: 1 },
  { id: "npc-friend", name: "相談甚歡", category: "社交", desc: "與 NPC 對話 5 次", tier: "silver", icon: "❧", metric: "npcTalks", target: 5 },
];
export function achievementCatalog() {
  return ACHIEVEMENTS.map(({ id, name, category, desc, tier, icon, metric, target }) =>
    ({ id, name, category, desc, tier, icon, metric, target }));
}

export function defaultStats() {
  return {
    roomsEntered: 0, roomsCreated: 0, roomsJoined: 0, charactersCreated: 0,
    classesPlayed: [], scenariosPlayed: [], scenariosCompleted: [], sessionRooms: [],
    roundsPlayed: 0, diceRolls: 0, nat20: 0, nat1: 0,
    combatWins: 0, combatNoDeathWins: 0, maxCrDefeated: 0,
    friendsInvited: 0, maxPartySize: 0, aiDmSessions: [], aiRounds: 0,
    recapsCreated: 0, exports: 0, roomsArchived: 0, maxLevel: 0, actionsTaken: 0, lootClaimed: 0, rareItems: 0, npcTalks: 0,
  };
}
const STAT_ARRAY_KEYS = ["classesPlayed", "scenariosPlayed", "scenariosCompleted", "sessionRooms", "aiDmSessions"];
function normalizeAccount(raw) {
  const acct = raw && typeof raw === "object" ? raw : {};
  const stats = { ...defaultStats(), ...(acct.stats || {}) };
  for (const k of STAT_ARRAY_KEYS) stats[k] = Array.isArray(stats[k]) ? [...new Set(stats[k].map(String))] : [];
  for (const k of Object.keys(stats)) {
    if (!STAT_ARRAY_KEYS.includes(k)) stats[k] = Number.isFinite(Number(stats[k])) ? Number(stats[k]) : 0;
  }
  acct.stats = stats;
  acct.displayName = clampStr(acct.displayName || acct.username || "", 30);
  acct.avatarPortraitId = PORTRAIT_IDS.includes(acct.avatarPortraitId) ? acct.avatarPortraitId : "human-fighter";
  acct.unlocked = acct.unlocked && typeof acct.unlocked === "object" ? acct.unlocked : {};
  acct.pendingUnlocks = Array.isArray(acct.pendingUnlocks) ? acct.pendingUnlocks.filter((id) => ACHIEVEMENTS.some((a) => a.id === id)) : [];
  acct.history = Array.isArray(acct.history) ? acct.history.slice(0, 100) : [];
  acct.rooms = acct.rooms && typeof acct.rooms === "object" && !Array.isArray(acct.rooms) ? acct.rooms : {};
  acct.characters = Array.isArray(acct.characters) ? acct.characters.slice(0, 50) : [];
  return acct;
}
function metricProgress(stats, metric) {
  const v = stats?.[metric];
  if (Array.isArray(v)) return v.length;
  return Number.isFinite(Number(v)) ? Number(v) : 0;
}
// 評估成就：新解鎖寫入 unlockedAt + pendingUnlocks（前端 toast 後呼叫 ack-unlocks 清除）。
export function evaluateAchievements(acct) {
  const newly = [];
  for (const a of ACHIEVEMENTS) {
    if (acct.unlocked[a.id]) continue;
    if (metricProgress(acct.stats, a.metric) >= a.target) {
      acct.unlocked[a.id] = now();
      if (!acct.pendingUnlocks.includes(a.id)) acct.pendingUnlocks.push(a.id);
      newly.push(a);
    }
  }
  return newly;
}
export function publicProfile(acctRaw) {
  const acct = normalizeAccount(JSON.parse(JSON.stringify(acctRaw || {})));
  const achievements = ACHIEVEMENTS.map((a) => ({
    id: a.id, name: a.name, category: a.category, desc: a.desc, tier: a.tier, icon: a.icon,
    metric: a.metric, target: a.target,
    progress: Math.min(metricProgress(acct.stats, a.metric), a.target),
    unlocked: !!acct.unlocked[a.id],
    unlockedAt: acct.unlocked[a.id] || null,
  }));
  const rooms = Object.values(acct.rooms)
    .sort((a, b) => String(b.lastSeenAt || "").localeCompare(String(a.lastSeenAt || "")));
  return {
    username: acct.username,
    displayName: acct.displayName,
    avatarPortraitId: acct.avatarPortraitId,
    createdAt: acct.createdAt || null,
    lastLoginAt: acct.lastLoginAt || null,
    stats: acct.stats,
    achievements,
    unlockedCount: achievements.filter((a) => a.unlocked).length,
    totalAchievements: ACHIEVEMENTS.length,
    history: acct.history,
    rooms,
    characters: acct.characters,
    pendingUnlocks: [...acct.pendingUnlocks],
  };
}

// ---- 密碼（PBKDF2-HMAC-SHA256，WebCrypto；只存 salt+hash，絕不存明文）----
function bytesToHex(bytes) { return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function hexToBytes(hex) {
  const clean = String(hex || "").replace(/[^0-9a-f]/gi, "");
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
export async function hashPassword(password, saltHex, iterations = PBKDF2_ITERATIONS) {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return { algo: "PBKDF2-SHA-256", iterations, salt: bytesToHex(salt), hash: bytesToHex(new Uint8Array(bits)) };
}
export async function verifyPassword(password, stored) {
  if (!stored?.salt || !stored?.hash) return false;
  const derived = await hashPassword(password, stored.salt, clampInt(stored.iterations, 1, 1000000, PBKDF2_ITERATIONS));
  const a = hexToBytes(derived.hash), b = hexToBytes(stored.hash);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---- Session（cookie 或 Authorization: Bearer；KV 只存 token 的 sha256）----
function randomToken() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
}
function sessionTokenFromRequest(request) {
  const auth = request.headers.get("authorization") || "";
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === ACCOUNT_SESSION_COOKIE) return decodeURIComponent(rest.join("=") || "");
  }
  return "";
}
function sessionCookie(request, token, maxAge) {
  const secure = (() => { try { return new URL(request.url).protocol === "https:"; } catch { return false; } })();
  return `${ACCOUNT_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
function jsonWithCookie(data, status, cookie) {
  const res = json(data, status);
  res.headers.append("set-cookie", cookie);
  return res;
}
async function createAccountSession(env, request, acct) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + ACCOUNT_SESSION_TTL * 1000).toISOString();
  await env.ACCOUNTS.put(`session:${await sha256(token)}`,
    JSON.stringify({ username: acct.username, createdAt: now(), expiresAt }),
    { expirationTtl: ACCOUNT_SESSION_TTL });
  return sessionCookie(request, token, ACCOUNT_SESSION_TTL);
}
// 回傳 { account, username, token } 或 null；任何失敗都回 null（遊戲不受影響）。
export async function resolveAccount(request, env) {
  if (!accountsEnabled(env)) return null;
  try {
    const token = sessionTokenFromRequest(request);
    if (!token) return null;
    const rawSession = await env.ACCOUNTS.get(`session:${await sha256(token)}`);
    if (!rawSession) return null;
    const session = JSON.parse(rawSession);
    if (!session.username || (session.expiresAt && Date.parse(session.expiresAt) < Date.now())) return null;
    const raw = await env.ACCOUNTS.get(`account:${String(session.username).toLowerCase()}`);
    if (!raw) return null;
    const account = normalizeAccount(JSON.parse(raw));
    return { account, username: account.username, token };
  } catch { return null; }
}

// ---- 事件記錄（遊戲操作成功後呼叫；失敗吞掉不擋遊戲）----
function historyEntry(type, title, detail, room) {
  return {
    id: uid(), at: now(), type, title: clampStr(title, 80), detail: clampStr(detail || "", 200),
    roomCode: room?.code || null, scenarioId: room?.adventure?.id || null,
  };
}
function addUnique(arr, value, cap = 500) {
  if (value && !arr.includes(value)) { arr.push(value); if (arr.length > cap) arr.splice(0, arr.length - cap); }
}
function touchAccountRoom(acct, room, role, completed) {
  if (!room?.code) return;
  const prev = acct.rooms[room.code] || {};
  acct.rooms[room.code] = {
    code: room.code,
    name: room.name || prev.name || "",
    role: role || prev.role || "player",
    scenarioId: room.adventure?.id || prev.scenarioId || null,
    scenarioTitle: room.adventure?.title || prev.scenarioTitle || "",
    joinedAt: prev.joinedAt || now(),
    lastSeenAt: now(),
    completed: completed !== undefined ? !!completed : !!prev.completed,
  };
  const codes = Object.keys(acct.rooms);
  if (codes.length > 100) {
    codes.sort((a, b) => String(acct.rooms[a].lastSeenAt).localeCompare(String(acct.rooms[b].lastSeenAt)));
    for (const code of codes.slice(0, codes.length - 100)) delete acct.rooms[code];
  }
}
// mutator(acct) 同步修改 stats/history/rooms/characters；之後評估成就並寫回 KV。
async function recordAccountEvent(env, username, mutator) {
  if (!accountsEnabled(env) || !username) return null;
  try {
    const key = `account:${String(username).toLowerCase()}`;
    const raw = await env.ACCOUNTS.get(key);
    if (!raw) return null;
    const acct = normalizeAccount(JSON.parse(raw));
    mutator(acct);
    const newly = evaluateAchievements(acct);
    for (const a of newly) {
      acct.history.unshift(historyEntry("achievement-unlocked", `成就解鎖：${a.name}`, a.desc, null));
    }
    acct.history = acct.history.slice(0, 100);
    acct.characters = acct.characters.slice(0, 50);
    acct.updatedAt = now();
    await env.ACCOUNTS.put(key, JSON.stringify(acct));
    return acct;
  } catch { return null; }
}
function linkedUsernames(room) {
  return [...new Set((room.players || []).map((p) => p.accountUsername).filter(Boolean))];
}
// 對房內所有已連結帳號各記錄一次（同帳號多玩家去重）；mutator(acct, username)。
async function recordForLinkedPlayers(env, room, mutator) {
  for (const username of linkedUsernames(room)) {
    await recordAccountEvent(env, username, (acct) => mutator(acct, username));
  }
}
// 回合推進成功：全員 roundsPlayed（AI DM 房另計 aiRounds）。
async function recordTurnAdvance(env, room, outcome) {
  if (!outcome?.advanced) return;
  await recordForLinkedPlayers(env, room, (acct) => {
    acct.stats.roundsPlayed += 1;
    if (room.aiDm) {
      acct.stats.aiRounds += 1;
      addUnique(acct.stats.aiDmSessions, room.code);
    }
    touchAccountRoom(acct, room);
  });
}
function upsertAccountCharacter(acct, rec, roomCode) {
  const prev = acct.characters.find((c) => c.id === rec.id);
  const entry = {
    id: rec.id, name: rec.name, className: rec.className || "", ancestry: rec.ancestry || "",
    level: rec.level || 1, roomCode: roomCode || prev?.roomCode || null,
    createdAt: prev?.createdAt || now(),
  };
  if (prev) Object.assign(prev, entry); else acct.characters.unshift(entry);
  acct.characters = acct.characters.slice(0, 50);
}

// ---- Auth API ----
const ACCOUNTS_DISABLED_ERROR = "帳號系統尚未啟用：站長需先建立 Cloudflare KV namespace 並綁定 ACCOUNTS 後才能註冊／登入。遊戲本身不受影響，可直接開房遊玩。";
async function handleAuth(request, env, path) {
  if (!accountsEnabled(env)) return json({ error: ACCOUNTS_DISABLED_ERROR, accountsEnabled: false }, 501);
  try {
    if (path === "/api/auth/register" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!USERNAME_RE.test(username)) return json({ error: "帳號需為 3–24 個英文字母、數字或 _ . -" }, 400);
      if (password.length < 6) return json({ error: "密碼至少需要 6 個字元" }, 400);
      if (password.length > 128) return json({ error: "密碼太長（上限 128 個字元）" }, 400);
      const displayName = clampStr(String(body.displayName || username).trim() || username, 30);
      let avatarPortraitId = "human-fighter";
      if (body.avatarPortraitId !== undefined) {
        if (!PORTRAIT_IDS.includes(body.avatarPortraitId)) return json({ error: "未知的內建形象，請從圖庫選擇" }, 400);
        avatarPortraitId = body.avatarPortraitId;
      }
      const key = `account:${username.toLowerCase()}`;
      if (await env.ACCOUNTS.get(key)) return json({ error: "這個帳號已被使用，請換一個" }, 409);
      const acct = normalizeAccount({
        username, displayName, avatarPortraitId,
        createdAt: now(), lastLoginAt: now(),
        password: await hashPassword(password),
        stats: defaultStats(), unlocked: {}, pendingUnlocks: [], history: [], rooms: {}, characters: [],
      });
      acct.history.unshift(historyEntry("account-created", "建立帳號", `歡迎來到骰塔編年史，${displayName}。`, null));
      await env.ACCOUNTS.put(key, JSON.stringify(acct));
      const cookie = await createAccountSession(env, request, acct);
      return jsonWithCookie({ account: publicProfile(acct), accountsEnabled: true }, 201, cookie);
    }
    if (path === "/api/auth/login" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const lower = username.toLowerCase();
      const failKey = `loginfail:${lower}`;
      let fail = null;
      try { const rawFail = await env.ACCOUNTS.get(failKey); fail = rawFail ? JSON.parse(rawFail) : null; } catch { fail = null; }
      if (fail?.lockedUntil && Date.parse(fail.lockedUntil) > Date.now()) {
        const mins = Math.max(1, Math.ceil((Date.parse(fail.lockedUntil) - Date.now()) / 60000));
        return json({ error: `登入失敗次數過多，帳號已暫時鎖定，請 ${mins} 分鐘後再試` }, 429);
      }
      const raw = USERNAME_RE.test(username) ? await env.ACCOUNTS.get(`account:${lower}`) : null;
      const acct = raw ? normalizeAccount(JSON.parse(raw)) : null;
      const ok = acct ? await verifyPassword(password, acct.password) : false;
      if (!ok) {
        const count = (fail?.lockedUntil && Date.parse(fail.lockedUntil) <= Date.now() ? 0 : (fail?.count || 0)) + 1;
        if (count >= 5) {
          const lockedUntil = new Date(Date.now() + 15 * 60000).toISOString();
          await env.ACCOUNTS.put(failKey, JSON.stringify({ count, lockedUntil }), { expirationTtl: 900 });
          return json({ error: "登入失敗次數過多，帳號已暫時鎖定，請 15 分鐘後再試" }, 429);
        }
        await env.ACCOUNTS.put(failKey, JSON.stringify({ count, lockedUntil: null }), { expirationTtl: 900 });
        return json({ error: "帳號或密碼不正確" }, 401);
      }
      await env.ACCOUNTS.delete(failKey).catch(() => {});
      acct.lastLoginAt = now();
      await env.ACCOUNTS.put(`account:${lower}`, JSON.stringify(acct));
      const cookie = await createAccountSession(env, request, acct);
      return jsonWithCookie({ account: publicProfile(acct), accountsEnabled: true }, 200, cookie);
    }
    if (path === "/api/auth/logout" && request.method === "POST") {
      const token = sessionTokenFromRequest(request);
      if (token) await env.ACCOUNTS.delete(`session:${await sha256(token)}`).catch(() => {});
      return jsonWithCookie({ ok: true, accountsEnabled: true }, 200, sessionCookie(request, "", 0));
    }
    if (path === "/api/auth/me" && request.method === "GET") {
      const auth = await resolveAccount(request, env);
      if (!auth) return json({ error: "尚未登入", accountsEnabled: true }, 401);
      return json({ account: publicProfile(auth.account), accountsEnabled: true });
    }
    if (path === "/api/auth/profile" && request.method === "POST") {
      const auth = await resolveAccount(request, env);
      if (!auth) return json({ error: "尚未登入", accountsEnabled: true }, 401);
      const body = await request.json().catch(() => ({}));
      const acct = auth.account;
      if (body.displayName !== undefined) {
        const displayName = clampStr(String(body.displayName).trim(), 30);
        if (!displayName) return json({ error: "顯示名稱不能是空的" }, 400);
        acct.displayName = displayName;
      }
      if (body.avatarPortraitId !== undefined) {
        if (!PORTRAIT_IDS.includes(body.avatarPortraitId)) return json({ error: "未知的內建形象，請從圖庫選擇" }, 400);
        acct.avatarPortraitId = body.avatarPortraitId;
      }
      acct.updatedAt = now();
      await env.ACCOUNTS.put(`account:${acct.username.toLowerCase()}`, JSON.stringify(acct));
      return json({ account: publicProfile(acct), accountsEnabled: true });
    }
    if (path === "/api/auth/ack-unlocks" && request.method === "POST") {
      const auth = await resolveAccount(request, env);
      if (!auth) return json({ error: "尚未登入", accountsEnabled: true }, 401);
      const acct = auth.account;
      acct.pendingUnlocks = [];
      acct.updatedAt = now();
      await env.ACCOUNTS.put(`account:${acct.username.toLowerCase()}`, JSON.stringify(acct));
      return json({ ok: true, account: publicProfile(acct), accountsEnabled: true });
    }
    return json({ error: "not found", accountsEnabled: true }, 404);
  } catch {
    return json({ error: "帳號系統暫時無法使用，請稍後再試；遊戲本身不受影響。", accountsEnabled: true }, 500);
  }
}

// ---- 房間操作（純邏輯，DO 與本地 in-memory 共用）----
export async function handleRoomOp(room, op, body, env, hooks) {
  // 開場提要觸發判斷要在更新 lastActivityAt 之前做；claim 在 op 成功後、最終 put 前寫入，
  // 隨 op 一起落盤，背景任務不擋回應。lastActivityAt 只由真正遊玩的 op 成功時更新。
  const wasClosed = room?.status === "closed";
  const idleDue = !!room && (op === "join" || PLAY_OPS.has(op))
    && Number.isFinite(room.lastActivityAt ?? Date.parse(room.updatedAt || ""))
    && Date.now() - (Number.isFinite(room.lastActivityAt) ? room.lastActivityAt : Date.parse(room.updatedAt || "")) > INTRO_IDLE_MS;
  const result = await handleRoomOpInner(room, op, body, env, hooks);
  if (result.room && !result.deleted && result.status < 400) {
    ensureRoomShape(result.room);
    const reopened = op === "lifecycle" && body?.action === "reopen" && wasClosed && result.room.status === "open";
    if (reopened || idleDue) scheduleIntro(result.room, env, hooks);
    if (PLAY_OPS.has(op)) result.room.lastActivityAt = Date.now();
  }
  return result;
}
async function handleRoomOpInner(room, op, body, env, hooks) {
  // room 為 null 表示房間不存在（create 除外）；hooks: persist（claim/AI 前先落盤）、load（AI 後 reload-merge）、background（落盤後以 waitUntil 跑自動 recap）
  if (op === "create") {
    if (body.discordUrl !== undefined) {
      const checked = validateDiscordUrl(body.discordUrl);
      if (!checked.ok) return { room: null, status: 400, data: { error: checked.error } };
      body = { ...body, discordUrl: checked.url };
    }
    const r = newRoom(body);
    if (body.autoAdvance !== undefined) r.turnFlow.settings.autoAdvance = r.turnFlow.autoAdvance = !!body.autoAdvance;
    if (body.autoCompanion !== undefined) r.turnFlow.settings.autoCompanion = !!body.autoCompanion;
    const ttlDays = clampInt(env.ROOM_TTL_DAYS, 1, 365, 30);
    r.expiresAt = new Date(Date.now() + ttlDays * 86400_000).toISOString();
    const rawToken = uid();
    r.players[0].tokenHash = await tokenHash(env, rawToken);
    await recordAccountEvent(env, r.players[0].accountUsername, (acct) => {
      acct.stats.roomsEntered += 1;
      acct.stats.roomsCreated += 1;
      addUnique(acct.stats.scenariosPlayed, r.adventure.id);
      addUnique(acct.stats.sessionRooms, r.code);
      if (r.aiDm) addUnique(acct.stats.aiDmSessions, r.code);
      acct.stats.maxPartySize = Math.max(acct.stats.maxPartySize, r.players.length);
      touchAccountRoom(acct, r, "host", false);
      acct.history.unshift(historyEntry("room-created", `建立房間《${r.name}》`, `劇本《${r.adventure.title}》${r.aiDm ? "（AI DM）" : ""}`, r));
    });
    return { room: r, status: 201, data: { code: r.code, playerId: r.hostId, token: rawToken, room: publicView(r, r.hostId) } };
  }
  if (!room) return { room: null, status: 404, data: { error: "找不到這個房間代碼" } };
  if (room.expiresAt && Date.parse(room.expiresAt) < Date.now()) {
    return { room, status: 410, data: { error: "這個房間已過期（ROOM_TTL_DAYS），請開新團" } };
  }

  ensureRoomShape(room);
  if (op === "join") {
    if (room.status === "closed") {
      return { room, status: 403, data: { error: "這個房間已關閉（唯讀封存），無法加入新玩家。已加入的成員仍可查看紀錄；請房主重新開啟後再加入。", closed: true, status: "closed" } };
    }
    if (room.passwordHash) {
      const hash = await sha256(clampStr(body.password, 100));
      if (hash !== room.passwordHash) return { room, status: 403, data: { error: "房間密碼不正確" } };
    }
    const maxPlayers = clampInt(env.MAX_PLAYERS_PER_ROOM, 2, 50, 12);
    if (room.players.length >= maxPlayers) return { room, status: 403, data: { error: `房間已滿（上限 ${maxPlayers} 人）` } };
    const rawToken = uid();
    const player = { id: uid(), displayName: clampStr(body.displayName || "冒險者", 30), isHost: false, joinedAt: now(), tokenHash: await tokenHash(env, rawToken), accountUsername: USERNAME_RE.test(String(body._accountUsername || "")) ? String(body._accountUsername) : null };
    room.players.push(player);
    // 中途加入者成為本回合等待名單；原本停在 dm 的回合回到 waiting 並允許再次自動推進
    if (room.turnFlow.phase === "dm" && !room.combat?.active && !turnAllActed(room)) {
      room.turnFlow.phase = "waiting";
      room.turnFlow.attemptedRound = 0;
      room.turnFlow.notifiedRound = 0;
    }
    room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `${player.displayName} 加入了房間。` });
    room.updatedAt = now();
    // 加入者計入場次；房主計 friendsInvited；全員更新 maxPartySize（同帳號去重只記一次）
    const hostUsername = room.players.find((p) => p.isHost)?.accountUsername || null;
    await recordForLinkedPlayers(env, room, (acct, username) => {
      acct.stats.maxPartySize = Math.max(acct.stats.maxPartySize, room.players.length);
      if (username === player.accountUsername) {
        acct.stats.roomsEntered += 1;
        acct.stats.roomsJoined += 1;
        addUnique(acct.stats.scenariosPlayed, room.adventure.id);
        addUnique(acct.stats.sessionRooms, room.code);
        if (room.aiDm) addUnique(acct.stats.aiDmSessions, room.code);
        touchAccountRoom(acct, room, username === hostUsername ? "host" : "player");
        acct.history.unshift(historyEntry("room-joined", `加入房間《${room.name}》`, `劇本《${room.adventure.title}》`, room));
      } else {
        touchAccountRoom(acct, room, username === hostUsername ? "host" : undefined);
      }
      if (hostUsername && username === hostUsername && username !== player.accountUsername) {
        acct.stats.friendsInvited += 1;
      }
    });
    return { room, status: 200, data: { code: room.code, playerId: player.id, token: rawToken, room: publicView(room, player.id) } };
  }

  const player = await findPlayer(room, env, body.token);
  if (op === "view") {
    // 未加入者只能看到基本資訊（房名、是否需要密碼），看不到內容
    if (!player) {
      return { room, status: 200, data: { code: room.code, name: room.name, hasPassword: !!room.passwordHash, joined: false, playerCount: room.players.length, status: room.status, closed: room.status === "closed", closedAt: room.closedAt || null } };
    }
    if (body.since && body.since === room.updatedAt) return { room, noPersist: true, status: 200, data: { joined: true, unchanged: true, updatedAt: room.updatedAt } };
    return { room, noPersist: true, status: 200, data: { joined: true, room: publicView(room, player.id) } };
  }
  if (!player) return { room, status: 401, data: { error: "尚未加入房間或身分已失效，請重新加入" } };
  if (op === "lifecycle") {
    const action = body.action;
    if (action === "image") {
      const id = body.imageId;
      let dataUrl = null;
      if (id === "map") dataUrl = room.map.imageUrl;
      else {
        const found = [...room.messages, ...room.handouts, ...room.sceneImages].find((x) => x.id === id);
        // 未展示 handout 只有房主可取圖
        if (found && room.handouts.includes(found) && !found.revealed && !isHost) return { room, status: 403, data: { error: "這張圖尚未展示" } };
        dataUrl = found?.imageUrl;
      }
      const raw = String(dataUrl || "");
      const m = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i);
      if (m) {
        const bin = atob(m[2]); const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { room, status: 200, raw: new Response(bytes, { headers: { "content-type": m[1], "cache-control": "private, max-age=86400, immutable" } }) };
      }
      const svg = raw.match(/^data:image\/svg\+xml(?:;charset=[^;,]+)?,(.*)$/is);
      if (svg) return { room, status: 200, raw: new Response(decodeURIComponent(svg[1]), { headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "private, max-age=86400, immutable" } }) };
      return { room, status: 404, data: { error: "找不到這張圖" } };
    }
    if (action === "export") {
      // 任何成員可匯出自己看得到的版本（DM 筆記僅房主版含）；關閉後仍可匯出
      await recordAccountEvent(env, player.accountUsername, (acct) => {
        acct.stats.exports += 1;
        touchAccountRoom(acct, room, player.isHost ? "host" : undefined);
        acct.history.unshift(historyEntry("room-exported", `匯出房間《${room.name}》紀錄`, `劇本《${room.adventure.title}》`, room));
      });
      return { room, status: 200, data: { export: { format: "dicetower-room-export-v1", exportedAt: now(), exportedBy: player.displayName, room: publicView(room, player.id) } } };
    }
    if (!player.isHost) return { room, status: 403, data: { error: "只有房主（DM）可以關閉、重新開啟或刪除房間" } };
    if (action === "close") {
      if (room.status !== "closed") {
        room.status = "closed";
        room.closedAt = now();
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: "⚿ 房主已關閉房間。本房間成為唯讀封存：可查看紀錄、角色與提要，但不能發言、擲骰、移動棋子或使用 AI。房主可重新開啟。" });
        await scheduleAutoRecap(room, env, hooks, "session-end");
        room.updatedAt = now();
        // 結團：全員計封存 + 劇本完成（只在 open→closed 轉換時計一次）
        await recordForLinkedPlayers(env, room, (acct, username) => {
          acct.stats.roomsArchived += 1;
          addUnique(acct.stats.scenariosCompleted, room.adventure.id);
          touchAccountRoom(acct, room, username === player.accountUsername ? "host" : undefined, true);
          acct.history.unshift(historyEntry("room-closed", `房間《${room.name}》封存結團`, `完成劇本《${room.adventure.title}》`, room));
        });
      }
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    if (action === "reopen") {
      if (room.status === "closed") {
        room.status = "open";
        room.closedAt = null;
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: "⚿ 房主已重新開啟房間，可以繼續冒險了。" });
        room.updatedAt = now();
        await recordForLinkedPlayers(env, room, (acct) => { touchAccountRoom(acct, room, undefined, false); });
      }
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    if (action === "delete") {
      if (String(body.confirmCode || "").trim().toUpperCase() !== room.code) {
        return { room, status: 400, data: { error: `永久刪除前請輸入正確的房間代碼 ${room.code} 確認` } };
      }
      return { room: null, deleted: true, status: 200, data: { deleted: true, code: room.code } };
    }
    return { room, status: 400, data: { error: "未知的房間生命週期操作" } };
  }
  if (room.status === "closed") {
    return { room, status: 423, data: { error: "房間已關閉（唯讀封存），不能再發言、擲骰、移動棋子或使用 AI。房主可重新開啟房間。", closed: true, status: "closed" } };
  }
  if (op === "ttsReserve") {
    // 伺服器 TTS 名額保留：驗證身分後才計入每房每小時上限，實際合成在 route 層
    if (!ttsConfigured(env)) {
      return { room, status: 501, data: { error: "伺服器 TTS 尚未設定（TTS_PROVIDER=browser，或 fish/openai 缺 TTS_API_KEY 等變數；edge-tts 免金鑰），請改用瀏覽器語音。", ttsConfigured: false, ttsProvider: ttsProvider(env) } };
    }
    const hourAgo = Date.now() - 3600_000;
    room.ttsCalls = room.ttsCalls.filter((t) => t > hourAgo);
    if (room.ttsCalls.length >= MAX_TTS_PER_HOUR) return { room, status: 429, data: { error: "本房間伺服器語音已達每小時上限，請稍後再試或改用瀏覽器語音" } };
    room.ttsCalls.push(Date.now());
    room.updatedAt = now();
    return { room, status: 200, data: { ok: true, remaining: MAX_TTS_PER_HOUR - room.ttsCalls.length } };
  }
  const isHost = player.isHost;
  const touch = () => { room.updatedAt = now(); };

  switch (op) {
    case "character": {
      const rawC = { ...(body.character || {}), ...(body.presetClass && !body.character?.presetClass ? { presetClass: body.presetClass } : {}) };
      const existingPre = room.characters.find((x) => x.id === rawC.id && (isHost || x.ownerId === player.id));
      const preset = !existingPre ? presetForClass(rawC.presetClass || rawC.className) : null;
      const cleanRaw = Object.fromEntries(Object.entries(rawC).filter(([, v]) => v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && !v.length)));
      const c = preset ? { ...preset, name: cleanRaw.name || preset.nameSuggestions[0], notes: cleanRaw.notes || `${preset.background} ${preset.personality} ${preset.playstyle}`, hitDice: { die: preset.hitDie, total: 1, used: 0 }, ...cleanRaw, abilities: { ...preset.abilities, ...(cleanRaw.abilities || {}) }, currency: { ...preset.currency, ...(cleanRaw.currency || {}) } } : rawC;
      if (preset && !rawC.notes) c.notes = `${preset.background} ${preset.personality} ${preset.playstyle}`;
      const portrait = resolvePortrait(c, c.ancestry, c.className);
      if (!portrait.ok) return { room, status: 400, data: { error: portrait.error } };
      const existing = room.characters.find((x) => x.id === c.id && (isHost || x.ownerId === player.id));
      const rec = {
        id: existing ? existing.id : uid(),
        ownerId: existing ? existing.ownerId : player.id,
        ownerName: existing ? existing.ownerName : player.displayName,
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
        portraitId: portrait.portraitId,
        portraitUrl: portrait.portraitUrl,
        ...sanitizeCharacterDepth(c, existing),
        updatedAt: now(),
      };
      if (existing) Object.assign(existing, rec); else room.characters.push(rec);
      touch();
      // 新角色才計 charactersCreated/classesPlayed（改職業不刷成就）；等級上限一律更新到角色擁有者帳號
      const ownerUsername = room.players.find((p) => p.id === rec.ownerId)?.accountUsername || null;
      await recordAccountEvent(env, ownerUsername, (acct) => {
        if (!existing) {
          acct.stats.charactersCreated += 1;
          if (rec.className) addUnique(acct.stats.classesPlayed, rec.className, 50);
          acct.history.unshift(historyEntry("character-created", `建立角色「${rec.name}」`, `${rec.ancestry} ${rec.className} Lv${rec.level}`.trim(), room));
        }
        acct.stats.maxLevel = Math.max(acct.stats.maxLevel, rec.level);
        upsertAccountCharacter(acct, rec, room.code);
        touchAccountRoom(acct, room);
      });
      return { room, status: 200, data: { character: rec, room: publicView(room, player.id) } };
    }
    case "message": {
      const text = clampStr(body.text, 1000).trim();
      if (!text) return { room, status: 400, data: { error: "訊息不能是空的" } };
      const ch = room.characters.find((x) => x.id === body.characterId && x.ownerId === player.id);
      if (body.kind === "whisper") {
        const to = room.players.find((x) => x.id === body.toPlayerId);
        if (!to || to.id === player.id) return { room, status: 400, data: { error: "悄悄話需要指定一位其他玩家（toPlayerId）" } };
        room.messages.push({ id: uid(), at: now(), author: ch ? ch.name : player.displayName, kind: "whisper", text, characterId: ch?.id || null, portraitId: ch?.portraitId || null, portraitUrl: ch?.portraitUrl || null, fromPlayerId: player.id, toPlayerId: to.id, toName: to.displayName });
        touch();
        const wview = publicView(room, player.id);
        return { room, status: 200, data: { room: wview, turnFlow: wview.turnFlow, acted: false, allActed: wview.turnFlow.allActed, advanced: false } };
      }
      // 行動訊息預設標記本回合已行動；kind:"ooc"/"chat" 或 marksActed:false 為場外聊天不標記。
      // kind:"action"、action:true、endTurn:true 明確標記。戰鬥中訊息只標記、不推進先攻。
      const marksActed = !(body.kind === "ooc" || body.kind === "chat" || body.marksActed === false);
      const tf = room.turnFlow;
      const inWaitingSet = turnWaitingPlayers(room).some((p) => p.id === player.id);
      const canMark = marksActed && inWaitingSet && tf.phase !== "advancing" && !tf.inFlight;
      room.messages.push({ id: uid(), at: now(), author: ch ? ch.name : player.displayName, kind: canMark ? "action" : "chat", text, characterId: ch?.id || null, portraitId: ch?.portraitId || null, portraitUrl: ch?.portraitUrl || null });
      let acted = false;
      let outcome = null;
      if (canMark) {
        if (!tf.actedPlayerIds.includes(player.id)) tf.actedPlayerIds.push(player.id);
        acted = true;
        if (!room.combat?.active) outcome = await runTurnAdvance(room, env, hooks);
      }
      if (marksActed || outcome?.advanced) {
        await recordForLinkedPlayers(env, room, (acct, username) => {
          if (marksActed && username === player.accountUsername) acct.stats.actionsTaken += 1;
          if (outcome?.advanced) {
            acct.stats.roundsPlayed += 1;
            if (room.aiDm) { acct.stats.aiRounds += 1; addUnique(acct.stats.aiDmSessions, room.code); }
          }
          touchAccountRoom(acct, room);
        });
      }
      await scheduleAutoRecap(room, env, hooks, "messages");
      touch();
      const view = publicView(room, player.id);
      return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, acted, allActed: view.turnFlow.allActed, advanced: !!outcome?.advanced, autoAdvance: outcome } };
    }
    case "roll": {
      if (body.pendingRollId) {
        const pr = room.pendingRolls.find((x) => x.id === body.pendingRollId);
        if (!pr) return { room, status: 404, data: { error: "找不到這個待擲檢定" } };
        if (pr.status === "done") return { room, status: 400, data: { error: "這個檢定已經擲過了" } };
        if (pr.playerId !== player.id && !isHost) return { room, status: 403, data: { error: "只有被指定的玩家（或房主）能擲這個檢定" } };
        const rr = rollDice({ sides: 20, count: 1, modifier: pr.modifier });
        pr.status = "done"; pr.result = rr.total; pr.success = rr.total >= pr.dc; pr.resolvedAt = now();
        const pch = room.characters.find((x) => x.ownerId === pr.playerId);
        const prec = { id: uid(), at: now(), author: pr.characterName, label: pr.label, characterId: pch?.id || null, portraitId: pch?.portraitId || null, portraitUrl: pch?.portraitUrl || null, ...rr };
        room.rolls.push(prec);
        room.messages.push({ id: uid(), at: now(), author: pr.characterName, kind: "roll", text: `✦ ${pr.label}：d20 擲出 [${rr.dice.join(", ")}]${rr.modifier ? (rr.modifier > 0 ? " +" : " ") + rr.modifier : ""} = ${rr.total}（DC ${pr.dc}，${pr.success ? "成功" : "失敗"}）`, characterId: prec.characterId, portraitId: prec.portraitId, portraitUrl: prec.portraitUrl });
        pr.resolvedAfterMsg = room.messages.length; // 敘事守衛用序號判斷新舊，避免同毫秒誤判
        touch();
        return { room, status: 200, data: { roll: prec, pendingRoll: pr, room: publicView(room, player.id) } };
      }
      const r = rollDice(body);
      const ch = room.characters.find((x) => x.id === body.characterId && x.ownerId === player.id);
      const rec = { id: uid(), at: now(), author: ch ? ch.name : player.displayName, label: clampStr(body.label, 60), characterId: ch?.id || null, portraitId: ch?.portraitId || null, portraitUrl: ch?.portraitUrl || null, ...r };
      room.rolls.push(rec);
      room.messages.push({
        id: uid(), at: now(), author: rec.author, kind: "roll",
        text: `✦ ${rec.label ? rec.label + "：" : ""}d${r.sides}${r.advantage ? "（" + r.advantage + "）" : ""} 擲出 [${r.dice.join(", ")}]${r.modifier ? (r.modifier > 0 ? " +" : " ") + r.modifier : ""} = ${r.total}`,
        characterId: rec.characterId, portraitId: rec.portraitId, portraitUrl: rec.portraitUrl,
      });
      touch();
      const nat20s = r.sides === 20 ? r.kept.filter((d) => d === 20).length : 0;
      const nat1s = r.sides === 20 ? r.kept.filter((d) => d === 1).length : 0;
      await recordAccountEvent(env, player.accountUsername, (acct) => {
        acct.stats.diceRolls += 1;
        acct.stats.nat20 += nat20s;
        acct.stats.nat1 += nat1s;
        if (nat20s) acct.history.unshift(historyEntry("nat20", "擲出自然 20！", `${rec.author}${rec.label ? `（${rec.label}）` : ""}大成功`, room));
        if (nat1s) acct.history.unshift(historyEntry("nat1", "擲出自然 1……", `${rec.author}${rec.label ? `（${rec.label}）` : ""}大失敗`, room));
        touchAccountRoom(acct, room);
      });
      return { room, status: 200, data: { roll: rec, room: publicView(room, player.id) } };
    }
    case "combat": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能操作戰鬥追蹤" } };
      const action = body.action;
      if (action === "start") {
        autoSnapshot(room, "戰鬥開始前（自動）");
        const entries = (Array.isArray(body.entries) ? body.entries : []).slice(0, 30).map((e) => {
          const ch = room.characters.find((x) => x.id === e.characterId) || room.characters.find((x) => x.name === clampStr(e.name, 40));
          const portraitId = PORTRAIT_IDS.includes(e.portraitId) ? e.portraitId : (ch?.portraitId || (e.isNpc ? "ai-dm" : defaultPortrait("", "")));
          const checked = validatePortraitUrl(e.portraitUrl);
          return {
            id: uid(), name: clampStr(e.name, 40), initiative: clampInt(e.initiative, -10, 50, 10),
            hp: clampInt(e.hp, 0, 999, 10), maxHp: clampInt(e.maxHp, 1, 999, 10),
            ac: clampInt(e.ac, 0, 30, 10), conditions: clampStr(e.conditions, 120), isNpc: !!e.isNpc,
            characterId: ch?.id || null, portraitId, portraitUrl: checked.ok ? (checked.url || ch?.portraitUrl || null) : null,
            cr: Math.min(30, Math.max(0, parseFloat(e.cr) || 0)), monsterId: e.monsterId ? clampStr(e.monsterId, 60) : null,
            attacks: clampStr(e.attacks || (MONSTERS.find((m) => m.id === e.monsterId) || room.customMonsters.find((m) => m.id === e.monsterId) || MONSTERS.find((m) => m.name === clampStr(e.name, 40).replace(/\s+\d+$/, "")))?.attacks || "", 300),
          };
        }).sort((a, b) => b.initiative - a.initiative);
        room.combat = { active: true, round: 1, turnIndex: 0, xpAwarded: false, xpAwardedIds: [], entries };
        room.lastEncounterMaxCr = Math.max(0, ...entries.filter((e) => e.isNpc).map((e) => e.cr || 0));
        room.turnFlow.actedPlayerIds = [];
        room.turnFlow.attemptedRound = 0;
        room.turnFlow.notifiedRound = 0;
        syncCombatTurn(room);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `⚔ 戰鬥開始！先攻順序：${entries.map((e) => e.name).join(" → ")}` });
        // 先攻首位若是怪物/NPC，自動結算並跳到真人玩家
        if (combatCurrentEntry(room)?.isNpc) resolveNpcChain(room);
        else if (combatCurrentEntry(room)) systemMsg(room, `⚔ 第 1 輪，輪到 ${combatCurrentEntry(room).name}。`);
      } else if (action === "next") {
        // DM 手動單步推進（不自動結算 NPC，保留 DM 裁量；自動流程走 turn/end 或 turn/advance）
        if (!room.combat.active || !room.combat.entries.length) return { room, status: 400, data: { error: "尚未開始戰鬥" } };
        const cur = moveCombatNext(room);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `第 ${room.combat.round} 輪，輪到 ${cur.name}。` });
      } else if (action === "update") {
        const e = room.combat.entries.find((x) => x.id === body.entryId);
        if (!e) return { room, status: 404, data: { error: "找不到戰鬥單位" } };
        if (body.hp !== undefined) syncHp(room, e, null, clampInt(body.hp, 0, 999, e.hp));
        if (body.conditions !== undefined) e.conditions = clampStr(body.conditions, 120);
      } else if (action === "end") {
        // 結束前判定勝負：NPC 全倒（且至少一位 NPC）= 勝；PC 全站著 = 無傷勝
        const entriesBefore = room.combat.entries || [];
        const npcs = entriesBefore.filter((e) => e.isNpc);
        const hostiles = npcs.filter((e) => !isFriendlyNpcEntry(room, e));
        const pcs = entriesBefore.filter((e) => !e.isNpc);
        // 勝利判定與戰利品只看敵對怪物：友善 NPC 存活不影響勝利，友善 CR 不灌水 maxCr
        const combatWon = hostiles.length >= 1 && hostiles.every((e) => e.hp <= 0);
        const noDeath = combatWon && pcs.length >= 1 && pcs.every((e) => e.hp > 0);
        const maxCr = combatWon ? Math.max(0, ...hostiles.map((e) => parseFloat(e.cr) || 0)) : 0;
        const awardedIds = Array.isArray(room.combat.xpAwardedIds) ? room.combat.xpAwardedIds : [];
        const defeated = npcs.filter((e) => e.hp <= 0 && !isFriendlyNpcEntry(room, e) && !awardedIds.includes(e.id));
        const encounterXp = defeated.reduce((sum, e) => sum + crToXp(e.cr), 0);
        room.lastEncounterMaxCr = Math.max(0, ...npcs.map((e) => parseFloat(e.cr) || 0));
        if (room.combat.round) room.turnFlow.round = room.combat.round;
        room.combat = { active: false, round: 0, turnIndex: 0, entries: [] };
        room.turnFlow.actedPlayerIds = [];
        room.turnFlow.attemptedRound = 0;
        room.turnFlow.notifiedRound = 0;
        syncCombatTurn(room);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: combatWon ? "戰鬥結束，隊伍獲勝！" : (hostiles.length && hostiles.some((e) => e.hp > 0) ? "戰鬥結束（敵人尚未全數倒下，未判定勝利，不掉戰利品；若是劇情勝利，DM 可手動擲戰利品）。" : "戰鬥結束。") });
        if (encounterXp > 0) {
          const living = room.characters.filter((c) => c.hp > 0);
          if (living.length) {
            const share = Math.floor(encounterXp / living.length);
            let remainder = encounterXp - share * living.length;
            const grantSummaries = living.map((c) => grantXp(room, c, share + (remainder-- > 0 ? 1 : 0)));
            room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `✦ 遭遇戰 XP 結算（server 依 SRD CR 表）：擊敗 ${defeated.map((e) => `${e.name}（CR ${e.cr || 0}，${crToXp(e.cr)} XP）`).join("、")}，共 ${encounterXp} XP，平分給存活角色。${grantSummaries.join("；")}` });
          }
        }
        if (combatWon) {
          const loot = rollLootItems({ cr: maxCr || 1, scenarioId: room.adventure.id });
          room.lootPool.push(...loot);
          for (const it of loot) registerWorldItem(room, it, "party", "party");
          room.messages.push({ id: uid(), at: now(), author: "系統", kind: "loot", text: `⚖ 戰利品出現：${loot.map((x) => x.kind === "貨幣" ? `${x.qty} gp` : `${x.name}（${x.rarity}）`).join("、")}。到角色頁戰利品池領取。` });
        }
        if (combatWon) {
          await recordForLinkedPlayers(env, room, (acct) => {
            acct.stats.combatWins += 1;
            if (noDeath) acct.stats.combatNoDeathWins += 1;
            acct.stats.maxCrDefeated = Math.max(acct.stats.maxCrDefeated, maxCr);
            touchAccountRoom(acct, room);
            acct.history.unshift(historyEntry("combat-win", "贏得一場戰鬥", `${noDeath ? "全員站著獲勝" : "險勝"}${maxCr ? `，最高 CR ${maxCr}` : ""}`, room));
          });
        }
        await scheduleAutoRecap(room, env, hooks, "combat-end");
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
        const tch = room.characters.find((x) => x.id === t.characterId && (isHost || x.ownerId === player.id));
        const tChecked = validatePortraitUrl(t.portraitUrl);
        if (!tChecked.ok) return { room, status: 400, data: { error: tChecked.error } };
        room.tokens.push({ id: uid(), label: clampStr(t.label || tch?.name || "棋子", 20), x: clampInt(t.x, 0, (room.map?.cols || 10) - 1, 0), y: clampInt(t.y, 0, (room.map?.rows || 8) - 1, 0), color: clampStr(t.color || "#b8860b", 20), ownerId: player.id, characterId: tch?.id || null, portraitId: PORTRAIT_IDS.includes(t.portraitId) ? t.portraitId : (tch?.portraitId || null), portraitUrl: tChecked.url || tch?.portraitUrl || null });
      } else if (body.action === "move") {
        const tok = room.tokens.find((x) => x.id === t.id);
        if (!tok) return { room, status: 404, data: { error: "找不到棋子" } };
        if (!isHost && tok.ownerId !== player.id) return { room, status: 403, data: { error: "只能移動自己的棋子" } };
        tok.x = clampInt(t.x, 0, (room.map?.cols || 10) - 1, tok.x); tok.y = clampInt(t.y, 0, (room.map?.rows || 8) - 1, tok.y);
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
      const prevScenarioId = room.adventure?.id;
      const prevAiDm = room.aiDm;
      if (body.aiDm !== undefined) room.aiDm = !!body.aiDm;
      if (body.discordUrl !== undefined) {
        const checked = validateDiscordUrl(body.discordUrl);
        if (!checked.ok) return { room, status: 400, data: { error: checked.error } };
        room.discordUrl = checked.url;
      }
      if (body.scenarioId !== undefined) {
        const sc = SCENARIOS.find((x) => x.id === body.scenarioId);
        if (!sc) return { room, status: 400, data: { error: "未知的劇本" } };
        room.adventure = seedAdventure(sc.id);
        if (sc.id !== prevScenarioId) seedBeatsAndQuests(room, true);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `❧ 劇本切換為《${sc.title}》（${sc.genre}，${sc.level}，${sc.duration}）。` });
      }
      if (body.aiCompanion !== undefined) {
        if (body.aiCompanion) {
          const portrait = resolvePortrait(body.aiCompanion, "", body.aiCompanion.className || "遊俠");
          if (!portrait.ok) return { room, status: 400, data: { error: portrait.error } };
          room.aiCompanion = { name: clampStr(body.aiCompanion.name || "霧子", 30), className: clampStr(body.aiCompanion.className || "遊俠", 30), personality: clampStr(body.aiCompanion.personality || "沉穩、好奇心強", 200), portraitId: body.aiCompanion.portraitId ? portrait.portraitId : (portrait.portraitId === "elf-ranger" ? "ai-companion" : portrait.portraitId), portraitUrl: portrait.portraitUrl };
        } else room.aiCompanion = null;
      }
      if (body.autoAdvance !== undefined) room.turnFlow.settings.autoAdvance = room.turnFlow.autoAdvance = !!body.autoAdvance;
      if (body.autoCompanion !== undefined) room.turnFlow.settings.autoCompanion = !!body.autoCompanion;
      if (body.autoSceneImage !== undefined) room.featureSettings.autoSceneImage = !!body.autoSceneImage;
      if (body.shopOpen !== undefined) room.shopOpen = !!body.shopOpen;
      if (body.autoIntro !== undefined) room.autoIntro = !!body.autoIntro;
      // 開啟 AI DM / 自動推進且全員已行動時，立即嘗試推進（房主明確操作，略過失敗標記）
      let outcome = null;
      if (!room.combat?.active && (body.aiDm === true || body.autoAdvance === true) && turnAllActed(room)) {
        outcome = await runTurnAdvance(room, env, hooks, { retry: true });
      } else if (room.turnFlow.phase === "dm" && !room.combat?.active && !turnAllActed(room)) {
        room.turnFlow.phase = "waiting";
      }
      const scenarioSwitched = body.scenarioId !== undefined && room.adventure.id !== prevScenarioId;
      const aiDmTurnedOn = !prevAiDm && room.aiDm;
      if (scenarioSwitched || aiDmTurnedOn || outcome?.advanced) {
        await recordForLinkedPlayers(env, room, (acct, username) => {
          if (scenarioSwitched && username === player.accountUsername) {
            addUnique(acct.stats.scenariosPlayed, room.adventure.id);
            acct.history.unshift(historyEntry("scenario-switched", `切換劇本《${room.adventure.title}》`, `房間《${room.name}》`, room));
          }
          if (aiDmTurnedOn) addUnique(acct.stats.aiDmSessions, room.code);
          if (outcome?.advanced) {
            acct.stats.roundsPlayed += 1;
            if (room.aiDm) { acct.stats.aiRounds += 1; addUnique(acct.stats.aiDmSessions, room.code); }
          }
          touchAccountRoom(acct, room, username === player.accountUsername ? "host" : undefined);
        });
      }
      touch();
      const view = publicView(room, player.id);
      return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, advanced: !!outcome?.advanced, autoAdvance: outcome } };
    }
    case "ai": {
      const mode = body.mode === "dm" ? "dm" : "companion";
      if (mode === "dm" && !room.aiDm) return { room, status: 400, data: { error: "AI DM 模式尚未開啟（房主可在「設定」分頁開啟）" } };
      if (mode === "companion" && !room.aiCompanion) return { room, status: 400, data: { error: "尚未加入 AI 隊友（房主可在「設定」分頁加入）" } };
      const res = await aiTurn(room, env, mode, clampStr(body.prompt || "請推進劇情", 500), hooks);
      if (!res.ok) {
        // 409 互斥：不落盤舊快照，避免蓋掉正在回應的那次 AI 結算
        return { room, noPersist: res.reason === "ai-in-flight", status: res.status, data: { error: res.error, ...(res.aiConfigured === false ? { aiConfigured: false } : {}) } };
      }
      if (mode === "dm") {
        await recordForLinkedPlayers(env, room, (acct) => {
          addUnique(acct.stats.aiDmSessions, room.code);
          touchAccountRoom(acct, room);
        });
      }
      touch();
      return { room, status: 200, data: { text: res.text, room: publicView(room, player.id) } };
    }

    case "map": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能設定地圖與 fog" } };
      const m = room.map;
      if (body.action === "set") {
        if (body.imageUrl !== undefined) {
          const checked = validateHttpsUrl(body.imageUrl, "地圖圖片");
          if (!checked.ok) return { room, status: 400, data: { error: checked.error } };
          m.imageUrl = checked.url;
        }
        if (body.builtin !== undefined) {
          if (body.builtin && !BUILTIN_MAPS.some((b) => b.id === body.builtin)) return { room, status: 400, data: { error: "未知的內建地圖" } };
          m.builtin = body.builtin || "parchment-grid";
        }
        if (body.cols !== undefined) m.cols = clampInt(body.cols, 4, 30, 10);
        if (body.rows !== undefined) m.rows = clampInt(body.rows, 4, 30, 8);
        if (body.fogEnabled !== undefined) m.fogEnabled = !!body.fogEnabled;
        m.revealed = (m.revealed || []).filter((k) => { const [x, y] = k.split(",").map(Number); return x < m.cols && y < m.rows; });
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `✦ DM 更新了戰棋地圖（${m.cols}×${m.rows}${m.fogEnabled ? "，fog 開啟" : ""}）。` });
      } else if (["reveal", "hide"].includes(body.action)) {
        const cells = (Array.isArray(body.cells) ? body.cells : []).slice(0, 900);
        const set = new Set(m.revealed || []);
        for (const c of cells) {
          const x = clampInt(c?.x, 0, m.cols - 1, -1), y = clampInt(c?.y, 0, m.rows - 1, -1);
          if (x < 0 || y < 0) continue;
          if (body.action === "reveal") set.add(`${x},${y}`); else set.delete(`${x},${y}`);
        }
        m.revealed = [...set];
      } else if (body.action === "revealAll") {
        m.revealed = Array.from({ length: m.cols * m.rows }, (_, i) => `${i % m.cols},${Math.floor(i / m.cols)}`);
      } else if (body.action === "hideAll") {
        m.revealed = [];
      } else return { room, status: 400, data: { error: "未知的地圖操作" } };
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "handout": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能管理 handout" } };
      if (body.action === "create") {
        const checked = validateHttpsUrl(body.imageUrl, "Handout 圖片");
        if (!checked.ok) return { room, status: 400, data: { error: checked.error } };
        if (!checked.url && !clampStr(body.caption, 500).trim()) return { room, status: 400, data: { error: "Handout 需要圖片網址或說明文字" } };
        const h = { id: uid(), at: now(), title: clampStr(body.title || "場景", 80), caption: clampStr(body.caption, 1000), imageUrl: checked.url, revealed: !!body.revealed };
        room.handouts.push(h);
        if (h.revealed) room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `❧ DM 展示了 handout：《${h.title}》${h.caption ? " — " + h.caption : ""}` });
      } else if (body.action === "reveal") {
        const h = room.handouts.find((x) => x.id === body.handoutId);
        if (!h) return { room, status: 404, data: { error: "找不到 handout" } };
        h.revealed = true;
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `❧ DM 展示了 handout：《${h.title}》${h.caption ? " — " + h.caption : ""}` });
      } else if (body.action === "hide") {
        const h = room.handouts.find((x) => x.id === body.handoutId);
        if (!h) return { room, status: 404, data: { error: "找不到 handout" } };
        h.revealed = false;
      } else if (body.action === "delete") {
        room.handouts = room.handouts.filter((x) => x.id !== body.handoutId);
      } else return { room, status: 400, data: { error: "未知的 handout 操作" } };
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "recap": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能管理 session recap" } };
      if (body.action === "save") {
        const text = clampStr(body.text, 4000).trim();
        if (!text) return { room, status: 400, data: { error: "提要不能是空的" } };
        const existing = room.recaps.find((x) => x.id === body.recapId);
        if (existing) { existing.text = text; existing.title = clampStr(body.title || existing.title, 80); existing.updatedAt = now(); }
        else {
          const recap = { id: uid(), at: now(), title: clampStr(body.title || `第 ${room.recaps.length + 1} 場提要`, 80), text, source: "manual" };
          room.recaps.push(recap);
          await recordAccountEvent(env, player.accountUsername, (acct) => {
            acct.stats.recapsCreated += 1;
            touchAccountRoom(acct, room, "host");
            acct.history.unshift(historyEntry("recap-created", `建立提要《${recap.title}》`, `房間《${room.name}》`, room));
          });
        }
        room.storyMemory = {
          summary: clampStr(body.summary ?? room.storyMemory.summary, 2000),
          threads: clampStr(body.threads ?? room.storyMemory.threads, 2000),
          npcNotes: clampStr(body.npcNotes ?? room.storyMemory.npcNotes, 2000),
        };
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: "❧ DM 更新了 session 提要與劇情記憶。" });
      } else if (body.action === "generate") {
        const res = await generateRecap(room, env, { trigger: "manual", title: body.title || "", hooks });
        if (!res.ok) {
          if (res.skipped && res.reason === "no-new-messages") return { room, status: 400, data: { error: "自上次提要之後沒有新訊息可摘要" } };
          if (res.skipped) return { room, status: 409, data: { error: "提要產生中，請稍候再試" } };
          return { room, status: res.status || 502, data: { error: res.error, ...(res.aiConfigured === false ? { aiConfigured: false } : {}) } };
        }
        await recordAccountEvent(env, player.accountUsername, (acct) => {
          acct.stats.recapsCreated += 1;
          touchAccountRoom(acct, room, "host");
          acct.history.unshift(historyEntry("recap-created", `AI 產生提要《${res.recap.title}》`, `房間《${room.name}》`, room));
        });
        touch();
        return { room, status: 200, data: { recap: res.recap, room: publicView(room, player.id) } };
      } else if (body.action === "intro") {
        // 手動重產開場提要：host only（上方已擋），不受 autoIntro/去重/退避限制，仍受每小時上限
        const res = await generateIntro(room, env, { hooks, manual: true });
        if (!res.ok) {
          if (res.skipped) return { room, status: 409, data: { error: "開場提要產生中，請稍候再試" } };
          return { room, status: res.status || 502, data: { error: res.error, ...(res.aiConfigured === false ? { aiConfigured: false } : {}) } };
        }
        touch();
        return { room, status: 200, data: { intro: res.message, room: publicView(room, player.id) } };
      } else if (body.action === "delete") {
        room.recaps = room.recaps.filter((x) => x.id !== body.recapId);
      } else return { room, status: 400, data: { error: "未知的 recap 操作" } };
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "characterAction": {
      const ch = room.characters.find((x) => x.id === body.characterId && (isHost || x.ownerId === player.id));
      if (!ch) return { room, status: 404, data: { error: "找不到角色或無權操作" } };
      Object.assign(ch, sanitizeCharacterDepth({}, ch));
      const prevLevel = ch.level || 1;
      const act = body.action;
      const say = (text) => room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text, characterId: ch.id, portraitId: ch.portraitId, portraitUrl: ch.portraitUrl });
      if (act === "shortRest") {
        const spend = Math.min(ch.hitDice.total - ch.hitDice.used, clampInt(body.hitDiceSpend, 0, 20, 0));
        let healed = 0; const rolls = [];
        const conMod = Math.floor(((ch.abilities?.con || 10) - 10) / 2);
        for (let i = 0; i < spend; i++) { const r = 1 + Math.floor(Math.random() * ch.hitDice.die); rolls.push(r); healed += Math.max(0, r + conMod); }
        ch.hitDice.used += spend;
        ch.hp = Math.min(ch.maxHp, ch.hp + healed);
        say(`☾ ${ch.name} 短休：花費 ${spend} 生命骰 [${rolls.join(", ")}]，回復 ${healed} HP（${ch.hp}/${ch.maxHp}）。`);
      } else if (act === "longRest") {
        ch.hp = ch.maxHp; ch.tempHp = 0;
        ch.hitDice.used = Math.max(0, ch.hitDice.used - Math.max(1, Math.floor(ch.hitDice.total / 2)));
        for (const lv of Object.keys(ch.spellSlots)) ch.spellSlots[lv].used = 0;
        ch.deathSaves = { success: 0, failure: 0 };
        say(`☀ ${ch.name} 長休：HP 全滿、法術位回復、生命骰回復一半。`);
      } else if (act === "deathSave") {
        if (body.result === "success") ch.deathSaves.success = Math.min(3, ch.deathSaves.success + 1);
        else if (body.result === "failure") ch.deathSaves.failure = Math.min(3, ch.deathSaves.failure + 1);
        else if (body.result === "reset") ch.deathSaves = { success: 0, failure: 0 };
        else {
          const roll = 1 + Math.floor(Math.random() * 20);
          if (roll === 20) { ch.hp = 1; ch.deathSaves = { success: 0, failure: 0 }; say(`† ${ch.name} 死亡豁免擲出 20，回復 1 HP 站起來了！`); }
          else if (roll === 1) { ch.deathSaves.failure = Math.min(3, ch.deathSaves.failure + 2); say(`† ${ch.name} 死亡豁免擲出 1，失敗兩次（成功 ${ch.deathSaves.success}/3、失敗 ${ch.deathSaves.failure}/3）。`); }
          else if (roll >= 10) { ch.deathSaves.success = Math.min(3, ch.deathSaves.success + 1); say(`† ${ch.name} 死亡豁免 ${roll} 成功（成功 ${ch.deathSaves.success}/3、失敗 ${ch.deathSaves.failure}/3）。`); }
          else { ch.deathSaves.failure = Math.min(3, ch.deathSaves.failure + 1); say(`† ${ch.name} 死亡豁免 ${roll} 失敗（成功 ${ch.deathSaves.success}/3、失敗 ${ch.deathSaves.failure}/3）。`); }
          touch();
          return { room, status: 200, data: { character: ch, room: publicView(room, player.id) } };
        }
        say(`† ${ch.name} 死亡豁免：成功 ${ch.deathSaves.success}/3、失敗 ${ch.deathSaves.failure}/3。`);
      } else if (act === "xp") {
        ch.xp = Math.max(0, ch.xp + clampInt(body.amount, -999999, 999999, 0));
        const newLevel = levelForXp(ch.xp);
        if (newLevel > ch.level) { ch.level = newLevel; ch.hitDice.total = Math.max(ch.hitDice.total, newLevel); say(`★ ${ch.name} 獲得經驗，升級到 ${newLevel} 級！（XP ${ch.xp}）`); }
        else say(`★ ${ch.name} XP 變為 ${ch.xp}（${ch.level} 級）。`);
      } else if (act === "levelUp") {
        ch.level = Math.min(20, ch.level + 1);
        ch.hitDice.total = Math.max(ch.hitDice.total, ch.level);
        say(`★ ${ch.name} 升級到 ${ch.level} 級！`);
      } else if (act === "spellSlot") {
        const lv = clampInt(body.level, 1, 9, 1);
        const slot = ch.spellSlots[lv];
        if (body.use) { if (slot.used >= slot.max) return { room, status: 400, data: { error: `${lv} 環法術位已用完` } }; slot.used += 1; }
        else slot.used = Math.max(0, slot.used - 1);
        say(`✦ ${ch.name} ${lv} 環法術位：${slot.max - slot.used}/${slot.max} 可用。`);
      } else if (act === "inventory") {
        if (body.add?.name) ch.equipmentItems.push({ name: clampStr(body.add.name, 60), qty: clampInt(body.add.qty, 1, 999, 1), notes: clampStr(body.add.notes, 120) });
        if (body.removeIndex !== undefined) ch.equipmentItems.splice(clampInt(body.removeIndex, 0, 999, -1), 1);
      } else if (act === "currency") {
        for (const k of ["pp","gp","ep","sp","cp"]) if (body.delta?.[k] !== undefined) ch.currency[k] = Math.max(0, ch.currency[k] + clampInt(body.delta[k], -999999, 999999, 0));
      } else return { room, status: 400, data: { error: "未知的角色操作" } };
      ch.updatedAt = now();
      if (act === "xp" || act === "levelUp") {
        const ownerUsername = room.players.find((p) => p.id === ch.ownerId)?.accountUsername || null;
        await recordAccountEvent(env, ownerUsername, (acct) => {
          acct.stats.maxLevel = Math.max(acct.stats.maxLevel, ch.level);
          upsertAccountCharacter(acct, ch, room.code);
          if (ch.level > prevLevel) {
            acct.history.unshift(historyEntry("level-up", `「${ch.name}」升級到 ${ch.level} 級`, `${ch.ancestry || ""} ${ch.className || ""}`.trim(), room));
          }
          touchAccountRoom(acct, room);
        });
      }
      touch();
      return { room, status: 200, data: { character: ch, room: publicView(room, player.id) } };
    }
    case "encounter": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能操作怪物庫與 encounter" } };
      const findMonster = (id) => MONSTERS.find((m) => m.id === id) || room.customMonsters.find((m) => m.id === id);
      const deploy = (monster, count) => {
        const added = [];
        for (let i = 0; i < count; i++) {
          const suffix = count > 1 ? ` ${i + 1}` : "";
          const entry = { id: uid(), name: monster.name + suffix, initiative: 1 + Math.floor(Math.random() * 20), hp: monster.hp, maxHp: monster.hp, ac: monster.ac, conditions: "", isNpc: true, characterId: null, portraitId: MONSTERS.some((m) => m.id === monster.id) ? "monster-" + monster.id : "ai-dm", portraitUrl: null, monsterId: monster.id, cr: monster.cr, attacks: monster.attacks || "" };
          room.lastEncounterMaxCr = Math.max(encounterMaxCr(room), monster.cr || 0);
          if (!room.combat.active) { autoSnapshot(room, "戰鬥開始前（自動）"); room.combat = { active: true, round: 1, turnIndex: 0, xpAwarded: false, xpAwardedIds: [], entries: [] }; }
          else { room.combat.xpAwarded = false; if (!Array.isArray(room.combat.xpAwardedIds)) room.combat.xpAwardedIds = []; } // 增援加入重新開啟 XP 結算
          room.combat.entries.push(entry);
          const gx = (room.tokens.length * 2) % room.map.cols, gy = Math.floor(room.tokens.length * 2 / room.map.cols) % room.map.rows;
          if (room.tokens.length < 60) room.tokens.push({ id: uid(), label: (monster.name + suffix).slice(0, 20), x: gx, y: gy, color: "#822000", ownerId: player.id, characterId: null, portraitId: MONSTERS.some((m) => m.id === monster.id) ? "monster-" + monster.id : "ai-dm", portraitUrl: null, monsterId: monster.id });
          added.push(entry.name);
        }
        room.combat.entries.sort((a, b) => b.initiative - a.initiative);
        return added;
      };
      if (body.action === "addMonster") {
        const monster = findMonster(body.monsterId);
        if (!monster) return { room, status: 404, data: { error: "找不到這個怪物/NPC" } };
        const added = deploy(monster, clampInt(body.count, 1, 20, 1));
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `† ${added.join("、")} 加入戰場（CR ${monster.cr}，AC ${monster.ac}，HP ${monster.hp}）。` });
      } else if (body.action === "saveEncounter") {
        const items = (Array.isArray(body.items) ? body.items : []).slice(0, 20).map((it) => ({ monsterId: String(it.monsterId || ""), count: clampInt(it.count, 1, 20, 1) })).filter((it) => findMonster(it.monsterId));
        if (!items.length) return { room, status: 400, data: { error: "Encounter 至少需要一種怪物" } };
        const enc = { id: uid(), name: clampStr(body.name || "未命名遭遇", 60), items, notes: clampStr(body.notes, 500) };
        room.encounters.push(enc);
      } else if (body.action === "deployEncounter") {
        const enc = room.encounters.find((x) => x.id === body.encounterId);
        if (!enc) return { room, status: 404, data: { error: "找不到這個 encounter" } };
        const names = [];
        for (const it of enc.items) { const m = findMonster(it.monsterId); if (m) names.push(...deploy(m, it.count)); }
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text: `⚔ 遭遇《${enc.name}》展開：${names.join("、")}。` });
      } else if (body.action === "deleteEncounter") {
        room.encounters = room.encounters.filter((x) => x.id !== body.encounterId);
      } else if (body.action === "customMonster") {
        const m = body.monster || {};
        if (!clampStr(m.name, 40).trim()) return { room, status: 400, data: { error: "自訂怪物需要名稱" } };
        const rec = { id: "custom-" + uid(), name: clampStr(m.name, 40), cr: Math.min(30, Math.max(0, parseFloat(m.cr) || 0)), type: clampStr(m.type || "自訂", 30), ac: clampInt(m.ac, 0, 30, 10), hp: clampInt(m.hp, 1, 999, 10), speed: clampInt(m.speed, 0, 120, 30), attacks: clampStr(m.attacks, 300), traits: clampStr(m.traits, 300), custom: true };
        room.customMonsters.push(rec);
      } else if (body.action === "deleteCustomMonster") {
        room.customMonsters = room.customMonsters.filter((x) => x.id !== body.monsterId);
      } else return { room, status: 400, data: { error: "未知的 encounter 操作" } };
      if (room.combat?.active) syncCombatTurn(room);
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }

    case "scene": {
      if (!isHost) return { room, status: 403, data: { error: "只有 DM（房主）能生成場景／地圖" } };
      const kind = body.kind === "map" ? "map" : "scene";
      const res = await generateScene(room, env, { kind, prompt: body.prompt || "", setMap: !!body.setMap, hooks });
      if (!res.ok) return { room, status: res.status, data: { error: res.error } };
      touch();
      return { room, status: 200, data: { scene: res.scene, source: res.source, imageConfigured: res.imageConfigured, room: publicView(room, player.id) } };
    }
    case "npcDialogue": {
      const npc = npcCatalog(room).find((x) => x.id === body.npcId);
      if (!npc) return { room, status: 404, data: { error: "找不到這位 NPC" } };
      ensureRoomShape(room);
      const npcState = room.worldState.npcs[npc.id];
      if (npcState && npcState.alive === false && body.action !== "setDisposition") {
        return { room, status: 400, data: { error: `「${npc.name}」已死亡，無法對話` } };
      }
      let thread = room.npcDialogues[npc.id] || { npcId: npc.id, name: npc.name, disposition: 0, messages: [] };
      room.npcDialogues[npc.id] = thread;
      if (body.action === "dmReply") {
        if (!isHost) return { room, status: 403, data: { error: "只有 DM 能以 NPC 身分回覆" } };
        const text = clampStr(body.text, 1000).trim();
        if (!text) return { room, status: 400, data: { error: "回覆不能是空的" } };
        thread.messages.push({ id: uid(), at: now(), from: "npc", author: npc.name, text, manual: true });
        if (body.postToLog) room.messages.push({ id: uid(), at: now(), author: `❧ ${npc.name}`, kind: "npc", text, portraitId: npc.portraitId, portraitUrl: npc.portraitUrl });
        touch();
        return { room, status: 200, data: { dialogue: thread, room: publicView(room, player.id) } };
      }
      if (body.action === "setDisposition") {
        if (!isHost) return { room, status: 403, data: { error: "只有 DM 能調整好感度" } };
        thread.disposition = clampInt(body.disposition, -5, 5, thread.disposition);
        touch();
        return { room, status: 200, data: { dialogue: thread, room: publicView(room, player.id) } };
      }
      const text = clampStr(body.text, 1000).trim();
      if (!text) return { room, status: 400, data: { error: "對話不能是空的" } };
      const ch = room.characters.find((x) => x.id === body.characterId && (isHost || x.ownerId === player.id))
        || room.characters.find((x) => x.ownerId === player.id);
      const speaker = ch?.name || player.displayName;
      thread.messages.push({ id: uid(), at: now(), from: "player", author: speaker, text });
      thread.messages = thread.messages.slice(-60);
      await recordAccountEvent(env, player.accountUsername, (acct) => {
        acct.stats.npcTalks += 1;
        touchAccountRoom(acct, room);
        acct.history.unshift(historyEntry("npc-talk", `與 ${npc.name} 對話`, `房間《${room.name}》`, room));
      });
      if (!aiConfigured(env)) {
        const note = "（AI 尚未設定，這位 NPC 暫時無法自動回覆；DM 可在對話面板以 NPC 身分手動回覆。）";
        thread.messages.push({ id: uid(), at: now(), from: "system", author: "系統", text: note });
        touch();
        return { room, status: 200, data: { dialogue: thread, aiConfigured: false, room: publicView(room, player.id) } };
      }
      if (aiCallsRemaining(room) <= 0) {
        touch();
        return { room, status: 429, data: { error: "本房間 AI 呼叫已達每小時上限", dialogue: thread, room: publicView(room, player.id) } };
      }
      const history = thread.messages.slice(-12).map((m) => `${m.author}：${m.text}`).join("\n");
      const context = `你是桌上角色扮演遊戲中的 NPC「${npc.name}」，用繁體中文以第一人稱回覆玩家，不要跳出角色，不要替玩家或 DM 做決定。劇本《${room.adventure.title}》。你的背景：${npc.personality}${npc.dm ? `。DM 筆記（不要直接洩漏）：${npc.dm}` : ""}。目前對隊伍的好感度 ${thread.disposition}（-5 敵視到 +5 親近）。${npcState?.notes ? `關於你的世界筆記：${npcState.notes}。` : ""}${(() => { const cur = room.worldState.locations.find((l) => l.id === room.worldState.currentLocationId); return cur ? `隊伍目前位於「${cur.name}」。` : ""; })()}回覆第一行必須是 DISPOSITION:+1 或 DISPOSITION:0 或 DISPOSITION:-1（依玩家言行判斷好感變化），第二行起才是你的台詞（100 字內）。`;
      let reply;
      await persistRoom(room, hooks); // 玩家發言先落盤，AI await 期間的並發變更 adopt 後不遺失
      try { reply = await callAI(env, { mode: "npc", prompt: `對話紀錄：\n${history}\n\n${speaker} 對你說：${text}`, context }); }
      catch (e) {
        await adoptLatestRoom(room, hooks);
        thread = room.npcDialogues[npc.id] || thread;
        touch();
        return { room, status: 502, data: { error: `AI 呼叫失敗：${e.message}；DM 可手動以 NPC 回覆。`, dialogue: thread, room: publicView(room, player.id) } };
      }
      await adoptLatestRoom(room, hooks); // 回來後套到最新房間，不整份覆寫並發訊息
      thread = room.npcDialogues[npc.id] || { npcId: npc.id, name: npc.name, disposition: 0, messages: [] };
      room.npcDialogues[npc.id] = thread;
      room.aiCalls.push(Date.now());
      const m = String(reply).match(/DISPOSITION:\s*([+-]?\d)/);
      if (m) thread.disposition = Math.max(-5, Math.min(5, thread.disposition + clampInt(m[1], -1, 1, 0)));
      const clean = String(reply).replace(/DISPOSITION:\s*[+-]?\d\s*\n?/, "").trim().slice(0, 1000) || "……";
      thread.messages.push({ id: uid(), at: now(), from: "npc", author: npc.name, text: clean });
      if (body.postToLog) room.messages.push({ id: uid(), at: now(), author: `❧ ${npc.name}`, kind: "npc", text: clean, portraitId: npc.portraitId, portraitUrl: npc.portraitUrl });
      touch();
      return { room, status: 200, data: { dialogue: thread, reply: clean, room: publicView(room, player.id) } };
    }
    case "loot": {
      const myChar = () => room.characters.find((x) => x.id === body.characterId && (isHost || x.ownerId === player.id))
        || room.characters.find((x) => x.ownerId === player.id);
      if (body.action === "roll") {
        if (!isHost) return { room, status: 403, data: { error: "只有 DM 能擲戰利品" } };
        const loot = rollLootItems({ cr: Math.min(30, Math.max(0, parseFloat(body.cr) || 1)), scenarioId: room.adventure.id, count: body.count });
        room.lootPool.push(...loot);
        for (const it of loot) registerWorldItem(room, it, "party", "party");
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "loot", text: `⚖ DM 擲出戰利品：${loot.map((x) => x.kind === "貨幣" ? `${x.qty} gp` : `${x.name}（${x.rarity}）`).join("、")}。` });
      } else if (body.action === "grant") {
        if (!isHost) return { room, status: 403, data: { error: "只有 DM 能發放物品" } };
        const item = { id: uid(), name: clampStr(body.name || "神秘物品", 60), kind: clampStr(body.kind || "奇物", 20),
          rarity: ["普通","非普通","稀有","非常稀有","傳說"].includes(body.rarity) ? body.rarity : "普通",
          qty: clampInt(body.qty, 1, 999, 1), value: clampInt(body.value, 0, 999999, 0), notes: clampStr(body.notes, 200), source: "grant" };
        if (item.kind === "貨幣") item.name = "金幣";
        const target = body.characterId ? room.characters.find((x) => x.id === body.characterId) : null;
        if (target) { addItemToCharacter(target, item); registerWorldItem(room, item, "character", target.id); room.messages.push({ id: uid(), at: now(), author: "系統", kind: "loot", text: `⚖ DM 發放 ${item.kind === "貨幣" ? item.qty + " gp" : item.name} 給 ${target.name}。` }); }
        else { room.lootPool.push(item); registerWorldItem(room, item, "party", "party"); }
      } else if (body.action === "claim") {
        const ch = myChar();
        if (!ch) return { room, status: 400, data: { error: "先建立角色才能領取戰利品" } };
        const idx = room.lootPool.findIndex((x) => x.id === body.itemId);
        if (idx < 0) return { room, status: 404, data: { error: "這件戰利品已被領取或不存在" } };
        const [item] = room.lootPool.splice(idx, 1);
        addItemToCharacter(ch, item);
        registerWorldItem(room, item, "character", ch.id);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "loot", text: `⚖ ${ch.name} 領取了 ${item.kind === "貨幣" ? item.qty + " gp" : `${item.name}（${item.rarity}）`}。` });
        await recordAccountEvent(env, player.accountUsername, (acct) => {
          acct.stats.lootClaimed += 1;
          if (["稀有","非常稀有","傳說"].includes(item.rarity)) acct.stats.rareItems += 1;
          touchAccountRoom(acct, room);
          acct.history.unshift(historyEntry("loot-claimed", `領取戰利品：${item.name}`, item.rarity, room));
        });
      } else if (body.action === "remove") {
        if (!isHost) return { room, status: 403, data: { error: "只有 DM 能移除戰利品" } };
        room.lootPool = room.lootPool.filter((x) => x.id !== body.itemId);
        removeWorldItem(room, (it) => it.id === body.itemId);
      } else if (body.action === "buy") {
        if (!room.shopOpen && !isHost) return { room, status: 400, data: { error: "商店尚未開啟，請 DM 在設定開啟（城鎮場景）" } };
        const ch = myChar();
        if (!ch) return { room, status: 400, data: { error: "先建立角色才能購物" } };
        const goods = SHOP_ITEMS.find((x) => x.id === body.shopItemId);
        if (!goods) return { room, status: 404, data: { error: "商店沒有這件商品" } };
        Object.assign(ch, sanitizeCharacterDepth({}, ch));
        if ((ch.currency.gp || 0) < goods.price) return { room, status: 400, data: { error: `金幣不足：需要 ${goods.price} gp，你有 ${ch.currency.gp || 0} gp` } };
        ch.currency.gp -= goods.price;
        addItemToCharacter(ch, { ...goods, qty: 1 });
        registerWorldItem(room, { id: uid(), name: goods.name, kind: goods.kind }, "character", ch.id);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "loot", text: `⚖ ${ch.name} 在商店買了 ${goods.name}（${goods.price} gp）。` });
      } else if (body.action === "sell") {
        if (!room.shopOpen && !isHost) return { room, status: 400, data: { error: "商店尚未開啟，請 DM 在設定開啟（城鎮場景）" } };
        const ch = myChar();
        if (!ch) return { room, status: 400, data: { error: "先建立角色才能賣東西" } };
        Object.assign(ch, sanitizeCharacterDepth({}, ch));
        const name = clampStr(body.name, 60);
        const found = ch.equipmentItems.find((x) => x.name === name);
        if (!found) return { room, status: 404, data: { error: "背包裡沒有這件物品" } };
        const goods = SHOP_ITEMS.find((x) => x.name === name) || LOOT_POOL.find((x) => x.name === name);
        const price = Math.max(1, Math.floor(((goods?.price ?? goods?.value ?? 10)) / 2));
        found.qty -= 1;
        if (found.qty <= 0) {
          ch.equipmentItems = ch.equipmentItems.filter((x) => x !== found);
          // 整疊賣光：清掉該角色所有同名 worldState 記錄（買多次會有多筆）
          room.worldState.items = room.worldState.items.filter((it) => !(it.name === name && it.ownerType === "character" && it.ownerId === ch.id));
        } else {
          // 部分賣出：刪一筆該角色同名 worldState 記錄，與背包數量同步
          removeWorldItem(room, (it) => it.name === name && it.ownerType === "character" && it.ownerId === ch.id);
        }
        ch.currency.gp = Math.min(999999, (ch.currency.gp || 0) + price);
        ch.inventory = ch.equipmentItems.map((x) => `${x.name} x${x.qty}`).join("、").slice(0, 500);
        room.messages.push({ id: uid(), at: now(), author: "系統", kind: "loot", text: `⚖ ${ch.name} 賣掉 ${name}，得到 ${price} gp。` });
      } else return { room, status: 400, data: { error: "未知的戰利品操作" } };
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "turnEnd": {
      if (body.playerId && body.playerId !== player.id) return { room, status: 403, data: { error: "只能結束自己的回合（playerId 與身分不符）" } };
      const action = body.action === undefined ? "end" : body.action;
      if (!["end", "skip"].includes(action)) return { room, status: 400, data: { error: "action 必須是 end 或 skip" } };
      const tf = room.turnFlow;
      if ((body.round !== undefined && Number(body.round) !== tf.round) || (body.advanceToken !== undefined && String(body.advanceToken) !== tf.advanceToken)) {
        const view = publicView(room, player.id);
        return { room, noPersist: true, status: 409, data: { error: "回合已推進，請重新整理後再行動", turnFlow: view.turnFlow, room: view } };
      }
      if (tf.inFlight || tf.phase === "advancing") {
        const view = publicView(room, player.id);
        return { room, noPersist: true, status: 409, data: { error: "正在自動推進中，請稍候", turnFlow: view.turnFlow, room: view } };
      }
      if (room.combat?.active) {
        const cur = combatCurrentEntry(room);
        if (!cur) return { room, status: 400, data: { error: "戰鬥中沒有先攻單位" } };
        const owner = combatEntryOwner(room, cur);
        if (!isHost && owner?.id !== player.id) {
          return { room, status: 403, data: { error: `現在是 ${cur.name} 的回合，只有該玩家或 DM 能結束` } };
        }
        if (owner && !tf.actedPlayerIds.includes(owner.id)) tf.actedPlayerIds.push(owner.id);
        if (action === "skip") systemMsg(room, `⏭ ${cur.name} 跳過本回合。`);
        moveCombatNext(room);
        const chain = resolveNpcChain(room);
        await recordAccountEvent(env, (owner || player).accountUsername, (acct) => {
          acct.stats.actionsTaken += 1;
          touchAccountRoom(acct, room);
        });
        touch();
        const view = publicView(room, player.id);
        return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, acted: true, allActed: false, advanced: true, autoAdvance: { triggered: true, advanced: true, reason: "combat-advanced", resolvedNpc: chain.resolved, guard: chain.guard } } };
      }
      if (!turnWaitingPlayers(room).some((p) => p.id === player.id)) {
        return { room, status: 400, data: { error: isHost && !room.aiDm ? "真人 DM 不在等待名單；請用推進回合（turn/advance）換回合" : "你不在本回合等待名單" } };
      }
      const already = tf.actedPlayerIds.includes(player.id);
      if (!already) {
        tf.actedPlayerIds.push(player.id);
        if (action === "skip") systemMsg(room, `⏭ ${playerTurnLabel(room, player).name} 跳過本回合。`);
      }
      const outcome = await runTurnAdvance(room, env, hooks);
      await recordForLinkedPlayers(env, room, (acct, username) => {
        if (!already && username === player.accountUsername) acct.stats.actionsTaken += 1;
        if (outcome?.advanced) {
          acct.stats.roundsPlayed += 1;
          if (room.aiDm) { acct.stats.aiRounds += 1; addUnique(acct.stats.aiDmSessions, room.code); }
        }
        touchAccountRoom(acct, room);
      });
      touch();
      const view = publicView(room, player.id);
      return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, acted: true, alreadyActed: already, allActed: view.turnFlow.allActed, advanced: !!outcome.advanced, autoAdvance: outcome } };
    }
    case "turnSettings": {
      if (!isHost) return { room, status: 403, data: { error: "只有房主能改自動推進設定" } };
      const src = body.settings && typeof body.settings === "object" ? { ...body.settings, ...body } : body;
      const tf = room.turnFlow;
      const turnedOn = (src.autoAdvance === true && !tf.settings.autoAdvance) || (src.autoCompanion === true && !tf.settings.autoCompanion);
      if (src.autoAdvance !== undefined) tf.settings.autoAdvance = tf.autoAdvance = !!src.autoAdvance;
      if (src.autoCompanion !== undefined) tf.settings.autoCompanion = !!src.autoCompanion;
      let outcome = null;
      if (turnedOn && !room.combat?.active && turnAllActed(room)) {
        outcome = await runTurnAdvance(room, env, hooks, { retry: true });
      }
      await recordTurnAdvance(env, room, outcome);
      touch();
      const view = publicView(room, player.id);
      return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, advanced: !!outcome?.advanced, autoAdvance: outcome } };
    }
    case "turnAdvance": {
      if (!isHost) return { room, status: 403, data: { error: "只有房主（DM）能推進回合" } };
      if (body.playerId && body.playerId !== player.id) return { room, status: 403, data: { error: "playerId 與身分不符" } };
      const tf = room.turnFlow;
      if (tf.inFlight || tf.phase === "advancing") {
        const view = publicView(room, player.id);
        return { room, noPersist: true, status: 409, data: { error: "正在自動推進中，請稍候", turnFlow: view.turnFlow, room: view } };
      }
      if (room.combat?.active) {
        const cur = combatCurrentEntry(room);
        if (!cur) return { room, status: 400, data: { error: "戰鬥中沒有先攻單位" } };
        const owner = combatEntryOwner(room, cur);
        if (owner && !tf.actedPlayerIds.includes(owner.id)) tf.actedPlayerIds.push(owner.id);
        moveCombatNext(room);
        const chain = resolveNpcChain(room);
        touch();
        const view = publicView(room, player.id);
        return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, acted: true, allActed: false, advanced: true, autoAdvance: { triggered: true, advanced: true, reason: "combat-advanced", resolvedNpc: chain.resolved, guard: chain.guard } } };
      }
      const outcome = await runTurnAdvance(room, env, hooks, { manual: true, force: body.force === true });
      await recordTurnAdvance(env, room, outcome);
      touch();
      const view = publicView(room, player.id);
      return { room, status: 200, data: { room: view, turnFlow: view.turnFlow, allActed: view.turnFlow.allActed, advanced: !!outcome.advanced, autoAdvance: outcome } };
    }
    case "directorTools": {
      const action = body.action;
      const hostOnly = ["snapshot", "rewind", "deleteSnapshot", "director", "directorClear", "questAdd", "questUpdate", "beatUpdate", "undoAction", "rerollNarration", "worldEdit"];
      if (hostOnly.includes(action) && !isHost) return { room, status: 403, data: { error: "只有房主（DM）能使用這個導演工具" } };
      if (action === "snapshot") {
        const snap = takeSnapshot(room, clampStr(body.label || "手動快照", 80), false);
        touch();
        return { room, status: 200, data: { snapshot: { id: snap.id, at: snap.at, label: snap.label, auto: snap.auto }, room: publicView(room, player.id) } };
      }
      if (action === "rewind") {
        const snap = room.snapshots.find((x) => x.id === body.snapshotId);
        if (!snap) return { room, status: 404, data: { error: "找不到這個快照" } };
        takeSnapshot(room, "倒帶前安全快照", false);
        const label = snap.label;
        restoreSnapshot(room, snap);
        systemMsg(room, `⏪ 房主已倒帶到快照「${label}」（倒帶前狀態已存為安全快照）。`);
        touch();
        return { room, status: 200, data: { room: publicView(room, player.id) } };
      }
      if (action === "deleteSnapshot") {
        const before = room.snapshots.length;
        room.snapshots = room.snapshots.filter((x) => x.id !== body.snapshotId);
        if (room.snapshots.length === before) return { room, status: 404, data: { error: "找不到這個快照" } };
      } else if (action === "director") {
        const text = clampStr(body.text, 1000).trim();
        if (!text) return { room, status: 400, data: { error: "導演指示不能是空的" } };
        room.director = { text, at: now(), pending: true };
        systemMsg(room, "🎬 導演已安排了某件事。");
      } else if (action === "directorClear") {
        room.director = { text: "", at: null, pending: false };
      } else if (action === "pin") {
        const text = clampStr(body.text, 2000).trim();
        if (!text) return { room, status: 400, data: { error: "釘選內容不能是空的" } };
        const total = room.pinnedMemory.reduce((a, x) => a + String(x.text || "").length, 0);
        if (room.pinnedMemory.length >= 10) return { room, status: 400, data: { error: "釘選記憶已達上限 10 則，請先取消釘選" } };
        if (total + text.length > 2000) return { room, status: 400, data: { error: `釘選記憶總字數上限 2000（目前 ${total}），請先取消釘選或縮短內容` } };
        room.pinnedMemory.push({ id: uid(), text, by: player.displayName, byPlayerId: player.id, at: now() });
      } else if (action === "unpin") {
        const pin = room.pinnedMemory.find((x) => x.id === body.pinId);
        if (!pin) return { room, status: 404, data: { error: "找不到這則釘選" } };
        if (!isHost && pin.byPlayerId !== player.id) return { room, status: 403, data: { error: "只有釘選者或房主能取消釘選" } };
        room.pinnedMemory = room.pinnedMemory.filter((x) => x.id !== body.pinId);
      } else if (action === "questAdd") {
        const title = clampStr(body.title, 80).trim();
        if (!title) return { room, status: 400, data: { error: "任務需要標題" } };
        room.quests.push({ id: uid(), title, detail: clampStr(body.detail, 500), status: "active", source: clampStr(body.source || "manual", 40) });
      } else if (action === "questUpdate") {
        const q = room.quests.find((x) => x.id === body.questId);
        if (!q) return { room, status: 404, data: { error: "找不到這個任務" } };
        if (!["active", "done", "failed"].includes(body.status)) return { room, status: 400, data: { error: "任務狀態必須是 active/done/failed" } };
        q.status = body.status;
        if (body.detail !== undefined) q.detail = clampStr(body.detail, 500);
        if (body.title !== undefined && clampStr(body.title, 80).trim()) q.title = clampStr(body.title, 80).trim();
      } else if (action === "beatUpdate") {
        const beat = room.beats.find((b) => b.actIndex === clampInt(body.actIndex, 0, 99, -1));
        if (!beat) return { room, status: 404, data: { error: "找不到這個劇情節拍" } };
        if (!["pending", "current", "done", "skipped"].includes(body.status)) return { room, status: 400, data: { error: "節拍狀態必須是 pending/current/done/skipped" } };
        if (body.status === "current") {
          for (const b of room.beats) if (b !== beat && b.status === "current") b.status = b.actIndex < beat.actIndex ? "done" : "pending";
        }
        beat.status = body.status;
        const quest = room.quests.find((q) => q.source === `beat:${beat.actIndex}`);
        if (quest && body.status === "done") quest.status = "done";
        if (quest && body.status === "current" && quest.status !== "failed") quest.status = "active";
      } else if (action === "undoAction") {
        const entry = [...room.actionAudit].reverse().find((x) => !x.undone && x.preState);
        if (!entry) return { room, status: 400, data: { error: "沒有可復原的 AI 結算" } };
        const pre = deepClone(entry.preState);
        // 只還原 preState 有的欄位（DM 編輯只有 worldState，不打回之後的 HP/戰鬥變更）
        for (const field of ["characters", "combat", "lootPool", "quests", "pendingRolls", "rolls", "worldState", "lastEncounterMaxCr"]) {
          if (field in pre) room[field] = pre[field];
        }
        // 只還原好感度，不動 messages（之後新增的 NPC 對話保留）；舊 audit 的 npcDialogues 也只取 disposition
        if (pre.npcDispositions) restoreNpcDispositions(room, pre.npcDispositions);
        else if (pre.npcDialogues) restoreNpcDispositions(room, Object.fromEntries(
          Object.entries(pre.npcDialogues).map(([id, t]) => [id, t?.disposition])));
        entry.undone = true;
        ensureRoomShape(room);
        systemMsg(room, entry.source === "dm" ? `↩ 房主復原了上一次世界狀態編輯：${entry.summary}` : `↩ 房主復原了上一次 AI 結算：${entry.summary}`);
      } else if (action === "worldEdit") {
        const res = applyWorldEdit(room, body);
        if (res.error) return { room, status: res.status || 400, data: { error: res.error } };
        touch();
        return { room, status: 200, data: { worldEdit: { kind: body.kind, op: body.op, summary: res.summary }, ...(res.hint ? { hint: res.hint } : {}), room: publicView(room, player.id) } };
      } else if (action === "rerollNarration") {
        let msg = room.messages.find((m) => m.id === body.messageId);
        if (!msg) return { room, status: 404, data: { error: "找不到這則訊息" } };
        if (msg.kind !== "ai" || !String(msg.author).includes("AI DM")) return { room, status: 400, data: { error: "只能重擲 AI DM 的敘事" } };
        if (!aiConfigured(env)) return { room, status: 501, data: { error: "AI 尚未設定，無法重擲敘事", aiConfigured: false } };
        if (aiCallsRemaining(room) <= 0) return { room, status: 429, data: { error: "本房間 AI 呼叫已達每小時上限，請稍後再試" } };
        const style = clampStr(body.style, 100).trim();
        const originalText = msg.text;
        let rewritten;
        await persistRoom(room, hooks); // AI await 前先落盤，期間並發變更 adopt 後不遺失
        try {
          rewritten = await callAI(env, {
            mode: "dm",
            prompt: `請改寫以下 DM 敘事：保留所有事實、結果與數字，只換敘事寫法${style ? `，風格：${style}` : ""}。不要附任何 actions 區塊，不要改變擲骰或狀態結果，只輸出改寫後的敘事。\n\n原文：\n${originalText}`,
            context: "你是桌上角色扮演遊戲的主持人（DM），用繁體中文敘事。",
          });
        } catch (e) {
          await adoptLatestRoom(room, hooks);
          return { room, status: 502, data: { error: `AI 呼叫失敗：${e.message}` } };
        }
        await adoptLatestRoom(room, hooks); // 回來後套到最新房間，不整份覆寫並發訊息
        if (!rewritten) return { room, status: 502, data: { error: "AI 呼叫失敗：沒有回傳內容" } };
        room.aiCalls.push(Date.now());
        const latestMsg = room.messages.find((m) => m.id === body.messageId);
        if (!latestMsg) return { room, status: 404, data: { error: "找不到這則訊息" } };
        msg = latestMsg;
        msg.text = parseAiActions(rewritten).text || msg.text;
        msg.rerolledAt = now();
        touch();
        return { room, status: 200, data: { message: msg, room: publicView(room, player.id) } };
      } else {
        return { room, status: 400, data: { error: "未知的導演工具操作" } };
      }
      touch();
      return { room, status: 200, data: { room: publicView(room, player.id) } };
    }
    case "actionCard": {
      const cardRaw = String(body.card || "");
      const card = cardRaw === "end-turn" ? "endTurn" : cardRaw;
      if (!["weapon", "cantrip", "potion", "dodge", "dash", "disengage", "help", "endTurn"].includes(card)) {
        return { room, status: 400, data: { error: "未知的行動卡" } };
      }
      const ch = body.characterId
        ? room.characters.find((x) => x.id === body.characterId && x.ownerId === player.id)
        : room.characters.find((x) => x.ownerId === player.id);
      if (!ch) return { room, status: 400, data: { error: "先建立自己的角色才能使用行動卡" } };
      Object.assign(ch, sanitizeCharacterDepth({}, ch));
      const econ = economyFor(room, player.id);
      const findEntry = () => body.targetEntryId ? (room.combat?.entries || []).find((e) => e.id === body.targetEntryId) : null;
      const findChar = () => body.targetCharacterId ? room.characters.find((c) => c.id === body.targetCharacterId) : null;
      const sayRoll = (text) => room.messages.push({ id: uid(), at: now(), author: ch.name, kind: "roll", text, characterId: ch.id, portraitId: ch.portraitId, portraitUrl: ch.portraitUrl });
      const saySys = (text) => room.messages.push({ id: uid(), at: now(), author: "系統", kind: "system", text, characterId: ch.id, portraitId: ch.portraitId, portraitUrl: ch.portraitUrl });
      let result = { card };
      if (card === "endTurn") {
        if (room.combat?.active) {
          const cur = combatCurrentEntry(room);
          const owner = combatEntryOwner(room, cur);
          if (!cur) return { room, status: 400, data: { error: "戰鬥中沒有先攻單位" } };
          if (owner?.id !== player.id && !isHost) return { room, status: 403, data: { error: `現在是 ${cur.name} 的回合，還不能結束你的回合` } };
          econ.action = true; econ.bonus = true; econ.reaction = true;
          if (owner && !room.turnFlow.actedPlayerIds.includes(owner.id)) room.turnFlow.actedPlayerIds.push(owner.id);
          moveCombatNext(room);
          const chain = resolveNpcChain(room);
          result = { card, advanced: true, resolvedNpc: chain.resolved };
        } else {
          econ.action = true; econ.bonus = true; econ.reaction = true;
          result = { card, advanced: false };
        }
        touch();
        return { room, status: 200, data: { actionCard: result, room: publicView(room, player.id) } };
      }
      // 先驗證目標/物品，失敗不消耗行動經濟
      let targetEntry = null, targetChar = null, potionItem = null;
      if (card === "weapon" || card === "cantrip") {
        targetEntry = findEntry(); targetChar = findChar();
        if (body.targetEntryId && !targetEntry) return { room, status: 404, data: { error: "找不到目標戰鬥單位" } };
        if (body.targetCharacterId && !targetChar) return { room, status: 404, data: { error: "找不到目標角色" } };
        if (!targetEntry && !targetChar) return { room, status: 400, data: { error: "攻擊需要指定目標（targetEntryId 或 targetCharacterId）" } };
        if (targetChar && !targetEntry) targetEntry = (room.combat?.entries || []).find((e) => e.characterId === targetChar.id) || null;
        if (targetEntry?.characterId && !targetChar) targetChar = room.characters.find((c) => c.id === targetEntry.characterId) || null;
      }
      if (card === "potion") {
        potionItem = ch.equipmentItems.find((x) => x.name.includes("藥水") || x.name.includes("治療"));
        if (!potionItem) return { room, status: 400, data: { error: "背包裡沒有治療藥水" } };
        targetChar = findChar() || ch;
        if (body.targetCharacterId && !findChar()) return { room, status: 404, data: { error: "找不到目標角色" } };
      }
      // 行動經濟：potion 用附贈動作（bonus），其餘用動作（action）；truthy = 已用
      const slot = card === "potion" ? (econ.bonus ? (econ.action ? null : "action") : "bonus") : (econ.action ? null : "action");
      if (!slot) return { room, status: 400, data: { error: card === "potion" ? "本回合附贈動作與動作都已用完" : "本回合動作已用完" } };
      econ[slot] = true;
      if (card === "weapon" || card === "cantrip") {
        const isWeapon = card === "weapon";
        const atkBonus = body.attackBonus !== undefined && Number.isFinite(Number(body.attackBonus))
          ? clampInt(body.attackBonus, -5, 20, 0)
          : 2 + (isWeapon ? Math.max(abilityMod(ch, "str"), abilityMod(ch, "dex")) : Math.max(abilityMod(ch, "int"), abilityMod(ch, "wis"), abilityMod(ch, "cha")));
        const ac = targetEntry ? targetEntry.ac : targetChar.ac;
        const targetName = targetEntry ? targetEntry.name : targetChar.name;
        const nat = 1 + Math.floor(Math.random() * 20);
        const total = nat + atkBonus;
        const crit = nat === 20;
        const hit = crit || (nat !== 1 && total >= ac);
        const label = isWeapon ? clampStr(body.weaponName || "武器攻擊", 40) : clampStr(body.spellName || "戲法", 40);
        room.rolls.push({ id: uid(), at: now(), author: ch.name, label, characterId: ch.id, portraitId: ch.portraitId, portraitUrl: ch.portraitUrl, sides: 20, count: 1, modifier: atkBonus, advantage: null, dice: [nat], kept: [nat], total });
        if (!hit) {
          sayRoll(`⚔ ${ch.name} 以${label}攻擊 ${targetName}：d20 [${nat}]${atkBonus ? (atkBonus > 0 ? " +" : " ") + atkBonus : ""} = ${total}（AC ${ac}，${nat === 1 ? "自然 1，" : ""}未命中）`);
          result = { card, hit: false, crit: false, attackRoll: nat, attackTotal: total, targetName };
          recordAttackOutcome(room, ch.name, targetName, false, false, 0);
        } else {
          const expr = parseDiceExpr(body.damageDice, isWeapon ? "1d8" : "1d10");
          const dmg = rollDiceExpr(expr, crit);
          const curHp = targetEntry ? targetEntry.hp : targetChar.hp;
          const synced = syncHp(room, targetEntry, targetChar, Math.max(0, curHp - dmg.total));
          sayRoll(`⚔ ${ch.name} 以${label}攻擊 ${targetName}：d20 [${nat}]${atkBonus ? (atkBonus > 0 ? " +" : " ") + atkBonus : ""} = ${total}（AC ${ac}，${crit ? "自然 20 爆擊！" : "命中"}）造成 ${dmg.total} 傷害 [${dmg.dice.join(", ")}]，${targetName} HP ${synced.hp}${synced.hp <= 0 ? "，倒下了！" : ""}`);
          result = { card, hit: true, crit, attackRoll: nat, attackTotal: total, damage: dmg.total, targetName, targetHp: synced.hp };
          recordAttackOutcome(room, ch.name, targetName, true, crit, dmg.total);
        }
      } else if (card === "potion") {
        const greater = potionItem.name.includes("高等");
        const healRoll = rollDiceExpr({ count: greater ? 4 : 2, sides: 4, modifier: greater ? 4 : 2 });
        potionItem.qty -= 1;
        if (potionItem.qty <= 0) ch.equipmentItems = ch.equipmentItems.filter((x) => x !== potionItem);
        ch.inventory = ch.equipmentItems.map((x) => `${x.name} x${x.qty}`).join("、").slice(0, 500);
        const synced = syncHp(room, null, targetChar, Math.min(targetChar.maxHp, targetChar.hp + healRoll.total));
        saySys(`✦ ${ch.name} 喝下治療藥水${targetChar !== ch ? `（餵給 ${targetChar.name}）` : ""}，回復 ${healRoll.total} HP [${healRoll.dice.join(", ")}]（${targetChar.name} HP ${synced.hp}/${targetChar.maxHp}）。`);
        result = { card, healed: healRoll.total, targetName: targetChar.name, targetHp: synced.hp, slot };
      } else {
        const flags = { dodge: "dodging", dash: "dashing", disengage: "disengaged", help: "helping" };
        econ[flags[card]] = true;
        const ownEntry = (room.combat?.entries || []).find((e) => e.characterId === ch.id);
        if (card === "dodge" && ownEntry) {
          const list2 = String(ownEntry.conditions || "").split(/[、,]/).map((x) => x.trim()).filter(Boolean);
          ownEntry.conditions = [...new Set([...list2, "閃避中"])].join("、");
        }
        const helpTarget = card === "help" ? (findEntry()?.name || findChar()?.name || "") : "";
        const texts = {
          dodge: `🛡 ${ch.name} 採取閃避姿態：到下回合前，攻擊者對其攻擊劣勢、敏捷豁免優勢。`,
          dash: `🏃 ${ch.name} 疾走：本回合移動距離加倍。`,
          disengage: `↩ ${ch.name} 撤離：本回合移動不引發藉機攻擊。`,
          help: `🤝 ${ch.name} 幫助${helpTarget ? " " + helpTarget : "隊友"}：其下一次相關檢定/攻擊獲得優勢（由 DM 裁定）。`,
        };
        saySys(texts[card]);
        result = { card, flag: flags[card] };
      }
      touch();
      return { room, status: 200, data: { actionCard: result, room: publicView(room, player.id) } };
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
    const background = [];
    const result = await handleRoomOp(room, op, body || {}, this.env, {
      persist: async (r) => {
        if (!fitRoomForStorage(r)) throw new Error("房間資料過大，請刪除快照或舊場景圖");
        await this.state.storage.put("room", r);
      },
      load: async () => (await this.state.storage.get("room")) || null,
      background: (task) => background.push(task),
    });
    if (result.deleted) await this.state.storage.deleteAll();
    else if (result.room && !result.noPersist) {
      if (!fitRoomForStorage(result.room)) return json({ error: "房間資料過大，請刪除快照或舊場景圖" }, 507);
      await this.state.storage.put("room", result.room);
    }
    // 自動 recap 背景執行：先落盤（含 claim）再以 state.waitUntil 啟動，不擋玩家回應；
    // 任務內 reload 最新房間合併，之後的並發 op 不會被蓋掉。
    if (!result.deleted) for (const task of background) this.state.waitUntil(Promise.resolve().then(task).catch(() => {}));
    if (result.raw) return result.raw;
    return json(result.data, result.status);
  }
}

// ---- 本地 in-memory fallback（開發/測試）----
const memoryRooms = new Map();
async function memoryOp(code, op, body, env, ctx) {
  const room = code ? memoryRooms.get(code) || null : null;
  if (op === "create" && code && memoryRooms.has(code)) return json({ error: "代碼碰撞，請重試" }, 409);
  const background = [];
  const result = await handleRoomOp(room, op, body || {}, env, {
    persist: async (r) => {
      if (!fitRoomForStorage(r)) throw new Error("房間資料過大，請刪除快照或舊場景圖");
      if (r?.code) memoryRooms.set(r.code, r);
    },
    load: async () => (code ? memoryRooms.get(code) || null : null),
    background: (task) => background.push(task),
  });
  if (result.deleted) memoryRooms.delete(code);
  else if (result.room && !result.noPersist) {
    if (!fitRoomForStorage(result.room)) return json({ error: "房間資料過大，請刪除快照或舊場景圖" }, 507);
    memoryRooms.set(result.room.code, result.room);
  }
  // 有 ctx.waitUntil 就背景跑自動 recap；無 ctx（本地測試直呼）同步跑完，行為與舊版一致
  if (!result.deleted) {
    for (const task of background) {
      if (ctx?.waitUntil) ctx.waitUntil(Promise.resolve().then(task).catch(() => {}));
      else await task().catch(() => {});
    }
  }
  if (result.raw) return result.raw;
  return json(result.data, result.status);
}

async function dispatch(env, code, op, body, ctx) {
  if (env.ROOMS) {
    const id = env.ROOMS.idFromName(code);
    const stub = env.ROOMS.get(id);
    return stub.fetch("https://room.internal/", { method: "POST", body: JSON.stringify({ op, body }) });
  }
  return memoryOp(code, op, body, env, ctx);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    // CORS：預設同源（前端與 API 同一個 Worker，不需要 CORS）。
    // ALLOWED_ORIGINS 填逗號分隔來源時才放行跨源；不建議填 *。
    const origin = request.headers.get("origin");
    const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean);
    const corsOrigin = origin && (allowed.includes(origin) || allowed.includes("*")) ? origin : null;
    if (request.method === "OPTIONS" && corsOrigin) {
      return new Response(null, { headers: { "access-control-allow-origin": corsOrigin, "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type,x-player-token,authorization", "access-control-allow-credentials": "true" } });
    }
    const withCors = (res) => {
      if (!corsOrigin) return res;
      const h = new Headers(res.headers); h.set("access-control-allow-origin", corsOrigin); h.set("access-control-allow-credentials", "true");
      return new Response(res.body, { status: res.status, headers: h });
    };
    const res = await route(request, env, url, path, ctx);
    return withCors(res);
  },
};

async function route(request, env, url, path, ctx) {

    if (path === "/manifest.webmanifest") return textRes(JSON.stringify(MANIFEST), "application/manifest+json; charset=utf-8");
    if (path === "/sw.js") return textRes(SERVICE_WORKER, "text/javascript; charset=utf-8", "no-cache");
    if (path === "/offline.html") return textRes(OFFLINE_HTML, "text/html; charset=utf-8");
    if (path === "/icon.svg" || path === "/favicon.svg") return textRes(LOGO_SVG, "image/svg+xml; charset=utf-8");
    if (path === "/icon-maskable.svg") return textRes(LOGO_MASKABLE_SVG, "image/svg+xml; charset=utf-8");
    if (path === "/icon-192.png" || path === "/apple-touch-icon.png") return new Response(await iconPng(192), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    if (path === "/icon-512.png") return new Response(await iconPng(512), { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    if (path === "/api/health") return json({ ok: true, aiConfigured: aiConfigured(env), ttsProvider: ttsProvider(env), ttsConfigured: ttsConfigured(env), ttsVoices: ttsProvider(env) === "edge-tts" ? EDGE_TTS_VOICES : [], accountsEnabled: accountsEnabled(env), imageConfigured: imageConfigured(env), storage: env.ROOMS ? "durable-object" : "memory-dev-only" });
    if (path === "/api/config") return json({ aiConfigured: aiConfigured(env), aiProvider: aiProvider(env), ttsProvider: ttsProvider(env), ttsConfigured: ttsConfigured(env), ttsVoices: ttsProvider(env) === "edge-tts" ? EDGE_TTS_VOICES : [], accountsEnabled: accountsEnabled(env), achievements: achievementCatalog(), publicBaseUrl: env.PUBLIC_BASE_URL || null, turnAutoMinIntervalMs: turnMinIntervalMs(env), imageConfigured: imageConfigured(env), shopItems: SHOP_ITEMS, scenarios: scenarioCatalog(), portraitIds: PORTRAIT_IDS, builtinMaps: BUILTIN_MAPS, spells: SPELLS, monsters: MONSTERS, characterPresets: CLASS_PRESETS });
    if (path.startsWith("/api/auth/")) return handleAuth(request, env, path);

    if (path === "/api/tts" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const code = String(body.code || "").trim().toUpperCase();
      const text = String(body.text || "").trim();
      if (!/^[A-Z0-9]{6}$/.test(code)) return json({ error: "房間代碼格式不正確" }, 400);
      if (!text) return json({ error: "沒有要朗讀的文字" }, 400);
      if (text.length > MAX_TTS_TEXT) return json({ error: `朗讀文字太長（上限 ${MAX_TTS_TEXT} 字），請分段朗讀` }, 400);
      // 先經房間 DO 驗證玩家身分並保留名額（rate limit），再呼叫 TTS 服務
      const reserve = await dispatch(env, code, "ttsReserve", { token: body.token || request.headers.get("x-player-token") || "" });
      if (reserve.status !== 200) return reserve;
      try {
        return await callTTS(env, text, { voice: body.voice, rate: body.rate });
      } catch (e) {
        return json({ error: `伺服器語音合成失敗：${e.message}，可改用瀏覽器語音。`, ttsConfigured: ttsConfigured(env) }, 502);
      }
    }

    if (path === "/api/rooms" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (body.password) body.passwordHash = await sha256(clampStr(body.password, 100));
      delete body.password;
      // 帳號連結由伺服器 session 決定，client 傳的 _accountUsername 一律剝除
      delete body._accountUsername;
      const auth = await resolveAccount(request, env);
      if (auth) body._accountUsername = auth.username;
      // 先產生代碼決定 DO，再建立；碰撞時重試
      for (let i = 0; i < 5; i++) {
        const code = roomCode();
        // handleRoomOp create 會自己產代碼；這裡改走預先指定：暫存到 body
        const res = await dispatch(env, code, "create", { ...body, _forceCode: code }, ctx);
        if (res.status !== 409) {
          const data = await res.json();
          // 若代碼與 DO 名稱不一致（in-memory 路徑），以回傳代碼為準即可
          return json(data, res.status);
        }
      }
      return json({ error: "建立房間失敗，請重試" }, 500);
    }

    const imgM = path.match(/^\/api\/rooms\/([A-Z0-9]{6})\/images\/([A-Za-z0-9-]{1,80})$/);
    if (imgM && request.method === "GET") {
      const token = request.headers.get("x-player-token") || url.searchParams.get("token") || "";
      return dispatch(env, imgM[1], "lifecycle", { token, action: "image", imageId: imgM[2] }, ctx);
    }
    const m = path.match(/^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|characters|messages|roll|combat|tokens|settings|ai|map|handouts|recap|character-actions|encounters|lifecycle|scene|npc-dialogue|loot|director-tools|action-cards)|\/turn\/(end|settings|advance))?$/);
    if (m) {
      const code = m[1];
      const sub = m[2];
      const turnSub = m[3];
      if (!sub && !turnSub && request.method === "GET") {
        const token = request.headers.get("x-player-token") || url.searchParams.get("token") || "";
        return dispatch(env, code, "view", { token, since: url.searchParams.get("since") || "" }, ctx);
      }
      if (request.method === "POST" && (sub || turnSub)) {
        const body = await request.json().catch(() => ({}));
        delete body._accountUsername;
        const auth = await resolveAccount(request, env);
        if (auth) body._accountUsername = auth.username;
        const opMap = { join: "join", characters: "character", messages: "message", roll: "roll", combat: "combat", tokens: "token", settings: "settings", ai: "ai", map: "map", handouts: "handout", recap: "recap", "character-actions": "characterAction", encounters: "encounter", lifecycle: "lifecycle", scene: "scene", "npc-dialogue": "npcDialogue", loot: "loot", "director-tools": "directorTools", "action-cards": "actionCard" };
        const turnOpMap = { end: "turnEnd", settings: "turnSettings", advance: "turnAdvance" };
        return dispatch(env, code, turnSub ? turnOpMap[turnSub] : opMap[sub], body, ctx);
      }
    }

    if (path.startsWith("/api/")) return json({ error: "not found" }, 404);
    // 靜態資產（Workers Static Assets）；本地測試無 ASSETS 時回說明
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("DND 線上跑團 API 運作中。前端請由 Workers Static Assets 提供（public/index.html）。", { headers: { "content-type": "text/plain; charset=utf-8" } });
}
