# 骰塔編年史 Chronicle of the Dice Tower（公網版）

站名取「骰塔」呼應 d20 與塔樓意象、「編年史」呼應冒險紀錄與規則書敘事；英文副標 Chronicle of the Dice Tower。未使用官方商標作為站名，僅以「D&D 風格線上跑團」作描述。Worker 部署名稱仍為 `dnd-table`（wrangler.toml 的 `name`），改名會變成新的 Worker 與網址，故保留不動。

貼連結給朋友就能加入的線上桌上角色扮演站：開房間 → 複製邀請連結（`?room=代碼`）→ 朋友輸入顯示名稱（與房間密碼，若有）直接進團，不需要任何帳號。

功能：新手一鍵建角（12 職業完整預設範本，SRD 5.1 相容，進階欄位收合自訂）、共享冒險紀錄／聊天、擲骰 d4–d100（優勢／劣勢／修正值，公開紀錄）、先攻／回合／HP／狀態追蹤、10×8 戰棋棋子、DM 工具、AI 隊友與 AI DM 模式。同步方式為每 3 秒輪詢。

劇本（開團時選擇，DM 可在「設定」分頁切換，DM 筆記僅房主可見且預設收合）：共八本原創短團——《霧汐港與沉鐘》《沉日王陵與九道影門》《空湖莊園的第十三位客人》《雲鯨背上的午夜拍賣會》《霜落北境與不熄的爐火》《翠蔓神殿與會說話的雨》《齒輪城與停擺的一分鐘》《妖精嘉年華與遺失的笑聲》。每本皆三幕，含玩家手冊、NPC、地點、遭遇與劇情鉤子，並有專屬原創油畫插圖（劇本卡、劇本頁頁首）與專屬主題配色：左右滑動輪播預覽（預覽卡只有主題＋插圖，置中大卡、鄰卡露出縮小變暗、snap、圓點／箭頭／方向鍵、視差動效）；點卡片彈出詳情 sheet（大圖＋完整內容），首頁在彈窗內填開團表單（團名預填、房主名、真人／AI DM、密碼、可選 Discord 連結）按「建立房間」開始，設定切換在彈窗確認、進房全團同步、DM 切換劇本即時換色。

角色形象：20 張內建原創油畫風肖像（18 角色＋AI 隊友＋AI DM，512px WebP 懶載入）可於建角時選擇，未選依職業自動配圖；怪物／NPC 庫 26 種各有專屬油畫肖像，顯示於怪物卡、戰棋與先攻表；6 張內建戰棋地圖為油畫風俯視戰棋圖（懶載入，CSS 羊皮紙為佔位）。也可貼自訂 https 圖片網址（後端驗證協定與格式）。形象顯示於角色卡、戰棋、冒險紀錄與先攻表。

架構：單一 Cloudflare Worker（`src/worker.js`）+ Workers Static Assets（`public/index.html`，同源）+ Durable Object `ROOMS`（每房一個 DO，SQLite-backed storage 存房間狀態）+ Cloudflare KV `ACCOUNTS`（選填，登入／玩家歷程／成就；未綁定時遊戲照常，帳號功能停用）。不需要 D1。

設計：經典奇幻規則書版式——羊皮紙頁面（噪點、污漬暈染、老化邊緣）、酒紅＋金箔、襯線標題與首字下沉（illuminated initial）、章節裝飾線與 ❦ 角飾、火漆印章徽章、stat block 角色卡（錐形紅線）、雙欄規則速查、規則書式表格、墨線戰棋地圖；圖案皆為原創（d20／交叉劍蝕刻 SVG、油畫劇本插圖、角色與怪物肖像、戰棋地圖）；介面圖示統一用規則書蝕刻符號（❦✦☾♪⚿⚔），不用彩色 emoji，未使用官方標誌、美術或非 SRD 文字。

## 環境變數清單（在 Worker 後端新增）

位置：Cloudflare Dashboard → Workers & Pages → 選你的 Worker → Settings → **Variables and Secrets**（secret 與 plain var 都在這裡新增，secret 選 Encrypt）／ **Bindings**（ROOMS binding；用 wrangler.toml 部署時會自動建立，不需手動加）。

> **重要：plain vars 只在 Dashboard 設定，不要寫進 wrangler.toml 的 `[vars]`。** wrangler 部署預設會用 wrangler.toml 的 `[vars]` 覆寫 Dashboard 設定（曾把 MartLLM 的 `AI_BASE_URL`／`AI_MODEL` 蓋回 OpenAI 預設，導致 AI API 401）。本專案 wrangler.toml 已移除 `[vars]` 並設定 `keep_vars = true`，Dashboard 變數會在每次 Git 自動部署後保留。未設定的選填變數由程式預設值接手（`AI_PROVIDER=openai-compatible`、`TTS_PROVIDER=browser`、`MAX_PLAYERS_PER_ROOM=12`、`ROOM_TTL_DAYS=30`、`AI_MAX_TOKENS=800`、`AI_TEMPERATURE=0.8`、`TTS_FORMAT=mp3`）。
>
> **MartLLM 範例**：`AI_PROVIDER=openai-compatible`、`AI_BASE_URL=https://api.martllm.com/v1`、`AI_MODEL=deepseek/deepseek-v4-flash`（模型要填完整 id，不能只填 `deepseek`），`AI_API_KEY` 用 MartLLM 的 `mart_` 開頭金鑰（secret，Encrypt）。

| 名稱 | 類型 | 必填 | 範例值格式 | 說明 |
|---|---|---|---|---|
| `AI_API_KEY` | Secret | AI_PROVIDER=openai-compatible 時必填 | MartLLM 為 `mart_...`（你的金鑰，不要貼到任何公開處） | OpenAI-compatible API 金鑰，只存在 Worker 後端 |
| `SESSION_SECRET` | Secret | 必填 | 一串隨機字串，例如用密碼管理器產生 32 字元 | 玩家 token 雜湊與 n8n webhook 驗證（X-AI-Secret header）用；改了會讓所有人需重新加入房間 |
| `AI_PROVIDER` | Plain var | 選填（預設 `openai-compatible`） | `openai-compatible` 或 `n8n-webhook` | AI 來源切換 |
| `AI_BASE_URL` | Plain var | openai-compatible 時必填 | `https://api.martllm.com/v1` | OpenAI-compatible base URL（MartLLM 填此值；OpenAI 官方填 `https://api.openai.com/v1`） |
| `AI_MODEL` | Plain var | openai-compatible 時必填 | `deepseek/deepseek-v4-flash` | 模型完整 id，依服務商而定（MartLLM 要帶廠商前綴） |
| `N8N_AI_WEBHOOK_URL` | Plain var | AI_PROVIDER=n8n-webhook 時必填，否則留空 | `https://n8n.finrod.xyz/webhook/xxxx` | Worker 會 POST `{mode, prompt, context}` 並帶 `X-AI-Secret: SESSION_SECRET`，n8n 回 `{text}` |
| `PUBLIC_BASE_URL` | Plain var | 選填（部署後填） | `https://dnd-table.<你的子網域>.workers.dev` | 站台最終網址 |
| `ALLOWED_ORIGINS` | Plain var | 選填 | 留空（同源，建議）；跨源時填 `https://example.com,https://foo.com` | 不建議填 `*` |
| `MAX_PLAYERS_PER_ROOM` | Plain var | 選填 | `12` | 每房人數上限 |
| `ROOM_TTL_DAYS` | Plain var | 選填 | `30` | 房間存活天數，過期回 410 請開新團 |
| `AI_MAX_TOKENS` | Plain var | 選填 | `800` | AI 回應 token 上限（openai-compatible） |
| `AI_TEMPERATURE` | Plain var | 選填 | `0.8` | AI 溫度 0–2（openai-compatible） |
| `TTS_PROVIDER` | Plain var | 選填（預設 `browser`） | `browser`、`edge-tts`、`fish-audio` 或 `openai-compatible` | AI DM／隊友朗讀來源；`browser` 用玩家瀏覽器語音，不需金鑰 |
| `TTS_API_KEY` | Secret | fish-audio / openai-compatible 時必填（edge-tts 免金鑰） | 你的 TTS 金鑰（不要貼到任何公開處） | 伺服器 TTS 金鑰，只存在 Worker 後端，絕不進前端 |
| `TTS_BASE_URL` | Plain var | TTS_PROVIDER=openai-compatible 時必填 | `https://api.openai.com/v1` | Worker 會 POST `{TTS_BASE_URL}/audio/speech` |
| `TTS_MODEL` | Plain var | openai-compatible 時必填；fish-audio 選填 | fish-audio：`s3-pro-free`（預設）或 `s3-pro`；openai-compatible 依服務商 | fish-audio 以 `model` header 傳送 |
| `TTS_VOICE_ID` | Plain var | 選填 | edge-tts 填聲音 id（預設 `zh-TW-YunJheNeural` 男聲雲哲；玩家也可在設定頁選）；fish-audio 填 reference_id；openai-compatible 填 voice 名稱（預設 `alloy`） | 不填用服務預設聲音 |
| `IMAGE_PROVIDER` | Plain var | 選填 | `openai-compatible` | AI 場景圖／戰棋地圖生成；未設定時用程序生成 SVG 並誠實標示非 AI |
| `IMAGE_BASE_URL` | Plain var | IMAGE_PROVIDER 設定時必填 | `https://api.martllm.com/v1`（推薦）或其他相容端點 | MartLLM 文字生圖 POST `/images/generations`、edit 模型 POST `/images/edits` |
| `IMAGE_MODEL` | Plain var | IMAGE_PROVIDER 設定時必填 | `google/nano-banana-3`（推薦，文字生圖） | `google/nano-banana-3-edit` 是圖生圖，必須房間已有目前場景／地圖原圖；場景 16:9、地圖 4:3、解析度 1K |
| `IMAGE_API_KEY` | Secret | 非 MartLLM 時必填；MartLLM 選填 | 你的圖片 API 金鑰 | `IMAGE_BASE_URL` 為 MartLLM 且未設此值時，自動沿用既有 `AI_API_KEY`；只存在 Worker 後端，絕不進前端 |
| `TTS_FORMAT` | Plain var | 選填（預設 `mp3`） | `mp3`、`wav`、`opus` | 伺服器 TTS 音訊格式 |
| `ROOMS` | Binding（Durable Object） | 必填 | class `RoomDO` | 房間狀態儲存；wrangler.toml 已宣告，部署自動建立。Dashboard 手動加：Settings → Bindings → Add → Durable Object，Variable name `ROOMS`、class `RoomDO` |
| `ASSETS` | Binding（Static Assets） | 必填 | — | 前端靜態檔；wrangler.toml 已宣告，部署自動建立，不需手動加 |
| `ACCOUNTS` | Binding（KV namespace） | 選填（登入功能） | namespace `dnd-table-accounts` | 帳號／歷程／成就儲存。**必須把既有 namespace id 寫進 wrangler.toml 的 `[[kv_namespaces]]`**（已寫入）：wrangler.toml 是部署 source of truth，`keep_vars=true` 只保留 Dashboard plain vars、不保留未寫在設定檔的 bindings；只寫 binding 不寫 id 會觸發 automatic provisioning 另外建立新 namespace，不是既有的那個。Dashboard 手動綁定後，務必同步 id 到 wrangler.toml，Git 部署才會綁回同一個 namespace |

AI 未設定時，站內 AI 按鈕會誠實顯示「AI 尚未設定」，其他功能照常。AI 呼叫每房每小時上限 30 次（防濫用）；公開站建議開房時設定房間密碼。

## AI 語音朗讀（AI DM 能說話）

- **瀏覽器語音（預設，免設定）**：AI DM 與 AI 隊友的訊息旁有「♪ 朗讀」按鈕，用玩家瀏覽器的 speechSynthesis 朗讀，優先挑繁體中文聲音；每位玩家可在「設定」分頁語音區按「♪ 測試聲音」確認有聲音，再開啟「新的 AI 訊息自動朗讀」，並選聲音、語速、音調，設定只存在自己裝置（localStorage）。自動朗讀需玩家親手開啟一次以解鎖 iOS 語音（有聲 utterance 解鎖、短句分段、resume 保活與 watchdog 防假死），不會一進房就亂唸歷史訊息。
- **edge-tts（免金鑰男聲旁白，推薦）**：Dashboard 只需設 `TTS_PROVIDER=edge-tts`，不需任何金鑰。Worker 以 WebSocket 連 Microsoft Edge 朗讀端點合成，預設男聲 `zh-TW-YunJheNeural`（雲哲），玩家可在「設定」分頁選男聲雲哲／男聲雲希／女聲曉臻／女聲曉雨。注意：這是非官方端點，微軟可能改版或封鎖，失敗時前端自動退回瀏覽器語音。播放端走 Web Audio 防爆音管線（decode 後 fade in/out、compressor/limiter、0.85 gain，自動朗讀佇列序列化不重疊），伺服器只回傳清理過的單一 MP3 串流（去 ID3/重複 Xing header/截斷尾 frame）；2026-12-25 實測雲哲聲音服務端異常，程式會自動備援男聲雲希（`zh-CN-YunxiNeural`）。
- **伺服器 TTS（選配高品質）**：把 `TTS_PROVIDER` 設為 `fish-audio`（POST `https://api.fish.audio/v1/tts`，Bearer `TTS_API_KEY`，`model` header，`reference_id=TTS_VOICE_ID`）或 `openai-compatible`（POST `{TTS_BASE_URL}/audio/speech`），並填 `TTS_API_KEY` secret。前端會優先用伺服器語音，失敗或未設定時誠實提示並退回瀏覽器語音。
- `POST /api/tts` 需要房間代碼與玩家 token（未加入者不能用），單次文字上限 1000 字（前端自動分段），每房每小時上限 60 次防濫用。

## 本地開發與測試

```bash
node test/local-test.mjs   # 雙人模擬：開團/加入/建角/擲骰/戰鬥/棋子/AI mock/四劇本隱私/形象驗證
npm install                # 安裝 wrangler（devDependency）
npx wrangler dev           # 本地跑 Worker + 前端 + DO
```

本地若沒有 DO binding，Worker 會退回 in-memory（僅供開發，重啟即消失）；正式部署務必綁 `ROOMS`。

## 部署

### 路線 A：GitHub + Cloudflare Workers Builds（建議，之後 push 自動部署）
1. Finrod 先在 GitHub 建一個空的 public repo（建議名：`dnd-table`）。Muse 的 GitHub App 無法建 repo，這步要自己來。
2. 把本目錄推上 repo（全部是文字檔，約 56 KB）。
3. Cloudflare Dashboard → Workers & Pages → Create → Workers → Connect to Git，選該 repo，build command 留空、deploy command `npx wrangler deploy`。
4. 在 Worker Settings → Variables and Secrets 填上表變數（secrets 選 Encrypt）。
5. 部署完成後把 `PUBLIC_BASE_URL` 填成實際網址。

### 路線 B：本機 wrangler 直接部署
```bash
npm install
npx wrangler login
npx wrangler secret put AI_API_KEY
npx wrangler secret put SESSION_SECRET
npx wrangler secret put TTS_API_KEY   # 只有要用伺服器 TTS 時
npx wrangler deploy
```
Plain vars 一律在 Dashboard 設定（wrangler.toml 故意不放 `[vars]`，並以 `keep_vars = true` 保留 Dashboard 設定）；不要把變數寫回 wrangler.toml，否則部署會覆寫 Dashboard 的 AI/TTS 設定。

### 路線 C：由 Muse 經 Cloudflare connector API 部署
Bundle 小（worker 24 KB + 前端 22 KB，gzip 後各約 9 KB），在 connector 128 KB 參數上限內，可直接上傳，不需切塊。但 Durable Object migration、static assets、secrets 設定各需獨立 API 呼叫，每次可能跳 approval；secrets 仍建議 Finrod 自己在 Dashboard 填，不要經聊天傳遞。

## 授權說明

規則速查依 System Reference Document 5.1（SRD 5.1）撰寫，SRD 5.1 以 Creative Commons Attribution 4.0 International（CC-BY 4.0）授權釋出。本站八個劇本、劇本插圖、logo、霧鰻等生物與角色形象皆為原創內容，未使用非 SRD 的版權文字、怪物或設定。

## Top 5 功能（2026-12-24）

1. **地圖圖片 + fog 手動揭露**：DM 可貼 https 地圖圖或選 6 種內建原創底圖，調整格數（4–30），開啟 fog 後以揭露模式點格揭露/遮蔽；玩家只看得到已揭露區與自己的棋子（伺服器端過濾未揭露區棋子）。注意：地圖圖片本身是外連 URL，玩家若直接開啟圖片連結可看到全圖，fog 是桌面揭露工具而非圖片加密。
2. **Session recap + 劇情記憶**：DM 可 AI 產生提要（沿用 AI_PROVIDER 設定）或手動撰寫/編輯；劇情記憶、未解線索、NPC 筆記自動注入 AI DM/隊友 context。AI 未設定時手動 recap 照常可用。
3. **Handout/場景圖**：DM 建立草稿或直接展示圖片+說明給全團，玩家可放大查看，歷史留存；草稿僅 DM 可見。
4. **角色卡深度**：法術位（1–9 環）、已知/已準備法術（SRD 速選）、裝備清單、貨幣、XP/升級、生命骰、短休/長休、死亡豁免、臨時 HP。玩家操作自己的角色，DM 可調整任何角色。
5. **怪物/NPC 庫 + Encounter builder**：26 種 SRD 怪物/NPC（CC-BY 4.0 精簡 stat block），依 CR/類型搜尋篩選，一鍵上圖入先攻（自動擲先攻、帶 HP/AC），可組 encounter 儲存/展開，並建立自訂怪物/NPC。

語音不自建：DM 可在「設定」分頁填 Discord 語音邀請連結（僅接受 discord.gg/discord.com https），全團在頂欄看到「♪ Discord」按鈕。

## 房間關閉／封存／刪除

- **關閉房間**：只有房主（DM）可在「設定」分頁按「⚿ 關閉房間」（會先跳確認）。關閉後房間成為**唯讀封存**：已加入成員仍可查看冒險紀錄、角色、提要與 handout，但不能發言、擲骰、移動棋子、改角色或使用 AI／伺服器 TTS（後端回 423）；新玩家無法加入，開啟邀請連結會看到「已關閉・唯讀封存」徽章與說明。精簡頂欄與加入畫面都會顯示已關閉徽章。
- **重新開啟**：房主在「設定」分頁按「⚿ 重新開啟房間」即可恢復，成員可繼續跑團、新玩家可再加入。
- **匯出 JSON**：任何成員可在「設定」分頁按「↓ 匯出房間 JSON」下載備份（房主版含 DM 筆記，玩家版不含）；關閉後仍可匯出，建議關閉／刪除前先匯出。
- **永久刪除**：只有房主可刪，必須在確認框輸入正確的房間代碼；刪除後 Durable Object 儲存資料清除（`storage.deleteAll()`），房間代碼回 404，無法復原。


## 操作流程版面與自動推進（UX）

底部八分頁：桌面／角色／戰鬥／劇本／規則／說明／個人／設定。**所有設定集中在「設定」分頁**（邀請連結、Discord、AI DM／AI 隊友開關、全員行動後自動推進、AI 隊友自動行動、語音朗讀、劇本切換、地圖／fog、DM handout／提要管理、匯出／關閉／重開／刪除）；遊戲頁只出現當下需要的按鈕。

桌面（遊戲頁）是固定三段式，不用滑上滑下：上方回合狀態列（第幾回合、⏳等待中／✓已行動名牌、目前回合、自動推進狀態），中間訊息河道（保留捲動位置與「有新訊息」pill），下方固定行動 dock（輸入＋「行動送出」＝本回合已行動、「場外聊天」切換不標記、可收合擲骰、情境按鈕：結束行動／跳過、DM 推進、戰鬥結束回合、HP 未滿時短休；手動請 AI 收合為備援）。**全員都行動完，DM 自己繼續推進**：AI 隊友先自動行動一次，AI DM 自動裁定換回合（真人 DM 房停在等 DM 按「推進回合」）；自動推進失敗會在狀態列／dock 說明原因（AI 未設定／每小時上限／太頻繁），房主可手動推進或強制換回合。戰鬥中行動訊息不換先攻，按「結束回合」換下一位，怪物／NPC 回合自動結算跳過。桌面寬螢幕為雙欄（河道＋側欄隊伍／地圖／handout／提要）。

其他頁面同樣流程優先、主要操作固定可見：首頁加入在上、開團在下、主要按鈕 sticky；角色頁範本卡→名字→下方固定建角／儲存／休息列，進階收合，隊伍在下；戰鬥頁地圖在上、先攻條、當前回合 dock 固定下方，怪物庫與 DM 開戰設定收合抽屜（地圖節點在桌面側欄與戰鬥頁間搬移，同一張圖）；劇本頁插圖＋手冊在上、DM 筆記收合、切換在設定；規則頁搜尋＋sticky 分類 chips；說明頁整輪流程為垂直步驟卡＋八枚油畫徽章圖示（無步驟號碼，手機優先，圖示懶載入）＋ sticky 目錄 chips；底部八分頁圖示統一為油畫金箔徽章（桌面骰塔／角色翼盔／戰鬥雙劍盾／劇本卷軸書／規則天平法典／說明燈籠羅盤／個人披風棋子／設定齒輪鑰匙，28px 圓形，active 金環光暈、非 active 變暗，`public/nav-icons/` 懶載入）。進房後頂欄縮成纖細一條（團名／代碼／回合徽章、Discord、⚙ 設定）；首頁保留完整規則書封面標題；狀態欄主題色與 safe-area 行為不變。UI/UX 盤點優化（2026-12-26）：觸控目標 ≥44px、focus-visible、muted 對比加深、開團／加入欄位驗證與防重送、AI DM 思考中 d20 指示（行動送出／結束行動／手動 AI 期間顯示並鎖定重送）、同名角色以「角色名（玩家名）」區分、個人統計 KV 延遲提示、handout modal Esc／背景關閉／焦點還原、地圖格鍵盤操作、空紀錄與載入骨架。DND 主題動畫（CSS/JS、尊重 prefers-reduced-motion）：擲骰翻滾、nat20 金爆、nat1 暗裂、訊息墨跡浮現（只套新訊息）、分頁羊皮紙翻頁、回合切換橫幅、先攻滑入、HP 受傷震動紅閃／治療綠光、升級金光、成就徽章彈出、header 餘燼、迷霧揭露、戰利品稀有度光暈、按鈕蠟封蓋章、AI 思考旋轉 d20。Service worker 快取版本 v19（`dicetower-shell-v19`，public/sw.js 與 Worker 內嵌一致）。

建角改為職業範本制：戰士、法師、牧師、盜賊、遊俠、聖騎士、野蠻人、吟遊詩人、德魯伊、武僧、術士、邪術師各有一套完整 1 級預設（建議名、種族、最佳化能力值、HP／AC／速度、技能、法術與法術位、裝備、貨幣、形象、背景與新手玩法提示）。玩家只需選職業、確認名字，按「⚔ 一鍵建立並開始」；所有欄位收在「自訂進階設定」摺疊區，熟悉後再改。後端亦支援只送 `presetClass`（加可選名字）建角，範本由 `/api/config` 的 `characterPresets` 提供。

## PWA 安裝

本站可安裝為 App（logo 為原創 d20 塔樓徽記）：Android Chrome 按首頁「✦ 安裝 App」或選單「安裝應用程式」；iPhone Safari 用分享按鈕 →「加入主畫面」。Service worker 只快取 app shell（首頁、manifest、圖示、離線頁），`/api/` 房間資料與 AI 永不快取；離線開啟會顯示離線頁，同步仍需網路。狀態欄配色會隨劇本主題變化（iOS standalone 以 `viewport-fit=cover` + `black-translucent` 讓頁首主題漸層延伸到狀態欄，Android 以動態 `theme-color` 同步）；更新後 iOS 可能需完全關閉 App 再重新開啟才會套用新狀態欄樣式。圖示：`public/icon.svg`、`public/icon-maskable.svg` 為文字檔，192/512/apple-touch PNG 由 Worker 路由（`/icon-192.png`、`/icon-512.png`、`/apple-touch-icon.png`）即時產生，不需提交 binary 檔案。


劇本插圖為原創油畫風奇幻插畫，1200×675 WebP，以 base64 模組懶載入（public/art/）。

## 登入、玩家歷程與成就（KV）

簡單帳號系統（可選，訪客照常玩）：首頁上方帳號卡註冊／登入（帳號 3–24 字元英數與 `_.\-`、密碼至少 6 字元，不需 email）。密碼以 PBKDF2-HMAC-SHA256（100,000 次、隨機 salt）雜湊存 KV，絕不存明文；登入 session 為隨機 token，KV 只存其 SHA-256 雜湊（`session:<hash>`，30 天 TTL），瀏覽器以 HttpOnly cookie 持有（也支援 Authorization Bearer）。登入失敗 5 次鎖定 15 分鐘（KV 計數）。

登入後開團／加入會把玩家與帳號連結（房間內只顯示已連結，不暴露帳號名），伺服器記錄歷程：開團／加入、劇本、角色、擲骰（nat 20／nat 1）、行動、回合、戰鬥勝利與最高 CR、AI DM 場次／回合、提要、匯出、封存。「個人」分頁顯示統計卡、歷程時間軸、房間與角色清單、成就牆（銅／銀／金徽章，未解鎖灰階剪影＋進度條），解鎖時跳 toast 通知。顯示名稱與頭像（內建肖像）可在個人分頁修改。

成就共 31 個、8 類：初入江湖（初入江湖、開團之人、英雄誕生、第一步行動）、劇本旅人（故事開始、旅人足跡 3 本、編年史全覽 8 本、有始有終）、骰運（擲骰新手 10、骰塔常客 100、大成功！nat20、命運眷顧 nat20×10、大失敗……nat1）、戰鬥（首戰告捷、百戰之身 5 勝、毫髮無傷、屠巨者 CR≥3）、社交（四人小隊、廣邀好友 3 人、相談甚歡 NPC 對話 5 次）、AI（與 AI 同桌、AI 推進十回合、編年史官提要 3）、收藏（多才多藝 3 職業、職業大師 6 職業、封存者、初嚐戰利品、稀有之手）、堅持（漸入佳境 10 回合、長跑冒險者 50 回合、嶄露頭角 5 級）。

KV 設定：Finrod 已在 Dashboard 建立 namespace `dnd-table-accounts` 並綁定 `ACCOUNTS`；其 namespace id 已寫入 wrangler.toml（見上表說明），Git 部署會綁回同一個 namespace，不需再貼 id。若要換 namespace：Dashboard → Storage & Databases → KV 建立後，把新 id 同步到 wrangler.toml 再部署。未綁 KV 時 `/api/config` 回 `accountsEnabled:false`、auth 端點回 501，首頁顯示「登入尚未啟用」，遊戲不受影響。


## Top 3：場景生成／NPC 對話／戰利品

- **AI 場景圖／戰棋地圖（MartLLM 推薦設定）**：DM 在「設定 → DM 內容管理」生成場景圖（展示為 handout 並貼進紀錄）或戰棋地圖（自動套用底圖）。Cloudflare Dashboard 只需新增三個 plain vars：`IMAGE_PROVIDER=openai-compatible`、`IMAGE_BASE_URL=https://api.martllm.com/v1`、`IMAGE_MODEL=google/nano-banana-3`；未設 `IMAGE_API_KEY` 時自動沿用既有 MartLLM `AI_API_KEY`，不必複製 key。Worker 以場景 16:9、地圖 4:3、解析度 1K 呼叫 `/images/generations`；MartLLM 回傳的 artifact URL 需 Bearer 才能下載，Worker 會帶同一把 key 下載並轉成大小受限的 data URI 存入房間（data URI 上限約 1.5MB 字元），玩家不需也不會拿到 key。`google/nano-banana-3-edit` 也可用，但它是圖生圖模型：Worker 改打 `/images/edits`，把目前場景／地圖原圖（https 或點陣 data URI）以 `image_url` 送出；沒有可用原圖時誠實說明並改用程序生成圖。MartLLM 頁面 2026-12-25 標示 nano-banana-3 與 -edit 皆約 US$0.0124／張（價格會浮動，失敗不收費以服務商為準）。**未設定或 API 失敗時自動改用依劇本主題的程序生成 SVG**（港灣／王陵／莊園／雲鯨／雪原／叢林／齒輪／嘉年華地形），圖上與說明誠實標示「非 AI 生成」。每房每小時上限 10 次。房主可在設定開啟「AI DM 自動場景圖」（預設關閉省成本），每次 AI DM 推進後自動配圖。
- **NPC 對話**：桌面側欄「NPC 對話」列出劇本登場人物 + NPC 庫（旅店老闆／祭司／衛兵隊長／行商）+ 自訂怪物，含油畫肖像。點選後以角色身分對話，AI 依性格、DM 筆記（不洩漏）與對話記憶回覆，好感度 −5～+5 隨言行變化；台詞可朗讀（edge-tts／瀏覽器語音），可同步貼到冒險紀錄。AI 未設定時誠實提示，DM 可手動以 NPC 回覆並調整好感。
- **戰利品與商店**：戰鬥勝利自動依最高 CR 擲戰利品進隊伍池（金幣、藥水、武器防具、稀有奇物，稀有度普通～傳說）；DM 可手動擲／發放／移除。玩家領取進背包或金幣，計入歷程與成就（初嚐戰利品、稀有之手、相談甚歡）。DM 在設定開啟商店（城鎮場景）後，玩家在角色頁背包區買補給（治療藥水、口糧、卷軸等）或半價賣出物品。
