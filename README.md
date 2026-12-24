# DND 線上跑團（公網版）

貼連結給朋友就能加入的線上桌上角色扮演站：開房間 → 複製邀請連結（`?room=代碼`）→ 朋友輸入顯示名稱（與房間密碼，若有）直接進團，不需要任何帳號。

功能：建角（SRD 5.1 相容）、共享冒險紀錄／聊天、擲骰 d4–d100（優勢／劣勢／修正值，公開紀錄）、先攻／回合／HP／狀態追蹤、10×8 戰棋棋子、DM 工具、原創短團《霧汐港與沉鐘》三幕（DM 筆記僅房主可見）、AI 隊友與 AI DM 模式。同步方式為每 3 秒輪詢。

架構：單一 Cloudflare Worker（`src/worker.js`）+ Workers Static Assets（`public/index.html`，同源）+ Durable Object `ROOMS`（每房一個 DO，SQLite-backed storage 存房間狀態）。不需要 D1、不需要 KV。

設計：經典奇幻規則書版式——羊皮紙頁面、酒紅＋金箔、襯線標題與首字下沉、stat block 角色卡（錐形紅線）、雙欄規則速查、規則書式表格、墨線戰棋地圖；圖案皆為原創 CSS/SVG（d20、交叉劍），未使用官方標誌、美術或非 SRD 文字。

## 環境變數清單（在 Worker 後端新增）

位置：Cloudflare Dashboard → Workers & Pages → 選你的 Worker → Settings → **Variables and Secrets**（secret 與 plain var 都在這裡新增，secret 選 Encrypt）／ **Bindings**（ROOMS binding；用 wrangler.toml 部署時會自動建立，不需手動加）。

| 名稱 | 類型 | 必填 | 範例值格式 | 說明 |
|---|---|---|---|---|
| `AI_API_KEY` | Secret | AI_PROVIDER=openai-compatible 時必填 | `sk-...`（你的金鑰，不要貼到任何公開處） | OpenAI-compatible API 金鑰，只存在 Worker 後端 |
| `SESSION_SECRET` | Secret | 必填 | 一串隨機字串，例如用密碼管理器產生 32 字元 | 玩家 token 雜湊與 n8n webhook 驗證（X-AI-Secret header）用；改了會讓所有人需重新加入房間 |
| `AI_PROVIDER` | Plain var | 必填 | `openai-compatible` 或 `n8n-webhook` | AI 來源切換 |
| `AI_BASE_URL` | Plain var | openai-compatible 時必填 | `https://api.openai.com/v1` | OpenAI-compatible base URL（MartLLM 等相容服務填其 base） |
| `AI_MODEL` | Plain var | openai-compatible 時必填 | `gpt-4o-mini` | 模型名稱，依服務商而定 |
| `N8N_AI_WEBHOOK_URL` | Plain var | AI_PROVIDER=n8n-webhook 時必填，否則留空 | `https://n8n.finrod.xyz/webhook/xxxx` | Worker 會 POST `{mode, prompt, context}` 並帶 `X-AI-Secret: SESSION_SECRET`，n8n 回 `{text}` |
| `PUBLIC_BASE_URL` | Plain var | 選填（部署後填） | `https://dnd-table.<你的子網域>.workers.dev` | 站台最終網址 |
| `ALLOWED_ORIGINS` | Plain var | 選填 | 留空（同源，建議）；跨源時填 `https://example.com,https://foo.com` | 不建議填 `*` |
| `MAX_PLAYERS_PER_ROOM` | Plain var | 選填 | `12` | 每房人數上限 |
| `ROOM_TTL_DAYS` | Plain var | 選填 | `30` | 房間存活天數，過期回 410 請開新團 |
| `AI_MAX_TOKENS` | Plain var | 選填 | `800` | AI 回應 token 上限（openai-compatible） |
| `AI_TEMPERATURE` | Plain var | 選填 | `0.8` | AI 溫度 0–2（openai-compatible） |
| `ROOMS` | Binding（Durable Object） | 必填 | class `RoomDO` | 房間狀態儲存；wrangler.toml 已宣告，部署自動建立。Dashboard 手動加：Settings → Bindings → Add → Durable Object，Variable name `ROOMS`、class `RoomDO` |
| `ASSETS` | Binding（Static Assets） | 必填 | — | 前端靜態檔；wrangler.toml 已宣告，部署自動建立，不需手動加 |

AI 未設定時，站內 AI 按鈕會誠實顯示「AI 尚未設定」，其他功能照常。AI 呼叫每房每小時上限 30 次（防濫用）；公開站建議開房時設定房間密碼。

## 本地開發與測試

```bash
node test/local-test.mjs   # 雙人模擬：開團/加入/建角/擲骰/戰鬥/棋子/AI 兩種 provider mock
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
npx wrangler deploy
```
Plain vars 已寫在 wrangler.toml 的 `[vars]`，部署前依需要修改（尤其 `AI_PROVIDER`／`AI_MODEL`／`N8N_AI_WEBHOOK_URL`）。

### 路線 C：由 Muse 經 Cloudflare connector API 部署
Bundle 小（worker 24 KB + 前端 22 KB，gzip 後各約 9 KB），在 connector 128 KB 參數上限內，可直接上傳，不需切塊。但 Durable Object migration、static assets、secrets 設定各需獨立 API 呼叫，每次可能跳 approval；secrets 仍建議 Finrod 自己在 Dashboard 填，不要經聊天傳遞。

## 授權說明

規則速查依 System Reference Document 5.1（SRD 5.1）撰寫，SRD 5.1 以 Creative Commons Attribution 4.0 International（CC-BY 4.0）授權釋出。劇本《霧汐港與沉鐘》與霧鰻等生物為原創內容，未使用非 SRD 的版權文字、怪物或設定。
