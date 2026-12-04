# HowardNas Portal

HowardNas Portal（`howardnas-portal`，版本 `1.0.0`）是一個面向 NAS 與家庭網路的管理入口。首頁集中顯示主機與 Docker 狀態，也提供書籤、區網工具、Home Assistant 遙控、台中共好社宅查詢及帳號權限管理。

## 功能與頁面

| 頁面 | 功能 |
| --- | --- |
| [首頁與 NAS 儀表板](public/index.html) | 顯示 CPU、記憶體、磁碟、網路速率與溫度。依 Compose 專案分組顯示 Docker 容器及其 CPU、記憶體和網路速率，並提供啟動、停止與重啟。另有分組書籤、Ping、Wake-on-LAN、ARP 裝置清單，以及透過 SSH 關閉已授權的 Windows 主機。 |
| [Docker 日誌](public/docker-logs.html) | 以單一容器或 Compose 專案檢視日誌，支援關鍵字篩選與自動捲動。後端每次向 Docker 查詢最近 200 行，包含 stdout、stderr 與時間戳記。 |
| [Dyson 風扇](public/dyson.html) | 透過 Home Assistant 顯示與操控 Dyson 裝置，並呈現空氣品質指標及 PM2.5、PM10 趨勢。頁面以即時輪詢累積趨勢資料。 |
| [電視遙控](public/tv-remote.html) | 從 Home Assistant 取得 `remote.*` 實體，提供電源、方向、音量、媒體按鍵、文字輸入及開啟串流服務等操作。實際支援項目取決於電視整合。 |
| [台中共好社宅](public/social-housing.html) | 查詢待領包裹與當月租金，顯示領取條碼、繳費資料、轉帳 QR Code 與繳費單 PDF。查詢進度透過 SSE 更新。住戶標籤與領取條碼由設定提供，經身分與社宅權限檢查後由後端傳給頁面。 |
| [帳號與權限](public/admin.html) | 管理 Cloudflare Access 群組中的電子郵件名單，以及 Portal 內的暱稱、可見頁籤、功能讀寫權限、書籤與 Wake-on-LAN 裝置的可見範圍。 |

## 架構與資料流

```mermaid
flowchart LR
    Browser["瀏覽器：Vue 3 多頁介面"] --> Access["Cloudflare Access"]
    Access --> App["Node.js / Express：頁面與 API"]
    App --> Files["data/：JSON 與 SSH 金鑰"]
    App --> Host["NAS：系統指標、ARP、Ping"]
    App --> Docker["Docker Engine"]
    App --> LAN["區網裝置：WoL / SSH"]
    App --> HA["Home Assistant REST API"]
    App --> Housing["共好社宅服務"]
    App --> CF["Cloudflare Access 群組 API"]
```

- [`server.js`](server.js) 是 CommonJS 單體入口，負責靜態檔案、API、權限判斷、資料讀寫及外部整合。前端各頁直接載入 CDN 套件，使用同源 `fetch()` 呼叫 JSON API，無須額外編譯。[`portal-header.js`](public/portal-header.js) 提供共用導覽、身分顯示與溫度更新。
- Docker 背景工作每 3 秒嘗試更新容器清單與統計資料，並在記憶體中保留快照。首頁分開輪詢系統指標、Docker 清單與 WoL 裝置狀態。網路速率由採樣值計算。
- 社宅查詢由後端維護上游 Cookie 和登入狀態，並透過 `EventSource` 向瀏覽器傳送包裹及帳單查詢進度。帳單月份使用 `Asia/Taipei` 時區判定。
- Cloudflare Access 提供入口身分。Portal 從請求的電子郵件標頭識別帳號，並依本機權限資料決定部分 API 與頁籤的可用範圍。瀏覽器透過 `localStorage` 暫存介面用身分資料、Docker 排序及選用的電視。

### 主要 API

| 路徑 | 用途 |
| --- | --- |
| `GET /api/auth/me`、`GET /api/metrics` | 目前身分與功能權限、NAS 系統指標 |
| `GET /api/docker/list`、`GET /api/docker/logs/:id`、`POST /api/docker/action` | Docker 清單、日誌與容器操作 |
| `GET/POST /api/bookmarks`、`GET/POST /api/wol/list`、`/api/tools/*` | 書籤、裝置清單、Ping、ARP、喚醒與 SSH 工具 |
| `/api/dyson/*`、`/api/tv/*` | 代理 Home Assistant 的裝置狀態、歷史資料及控制操作 |
| `GET /api/social-housing/package-stream`、`GET /api/social-housing/rent-stream`、`GET /api/social-housing/pdf-slip` | 包裹與租金進度串流、繳費單 PDF |
| `GET /api/social-housing/profile` | 取得住戶顯示標籤與領取條碼資料，需具社宅權限 |
| `/api/admin/accounts`、`PUT /api/admin/permissions` | Cloudflare Access 群組名單與本機權限管理 |

### 持久化

| 路徑 | 用途 |
| --- | --- |
| `data/bookmarks.json` | 入口書籤與分組 |
| `data/wol_devices.json` | 裝置名稱、MAC 與 IP |
| `data/permissions.json` | 帳號、暱稱、可見頁籤及功能權限 |
| `data/ssh/` | 用於 Windows 遠端關機的 Ed25519 金鑰對，啟動時如缺少便嘗試建立 |
| `data/tv_devices.json` | 啟動時仍會初始化的舊資料檔。目前電視清單來自 Home Assistant。 |

目前未使用資料庫。設定採同步 JSON 讀寫，部分更新會覆寫整份檔案，適合以單一實例運行。備份或遷移時應保留 `data/`，並以保護憑證的方式保存其中的 SSH 私鑰。

## 套件與執行環境

後端套件版本以下列 [`package-lock.json`](package-lock.json) 為準。宣告的相容範圍、啟動指令與 Node.js 需求可見 [`package.json`](package.json)。

| 用途 | 後端套件與鎖定版本 |
| --- | --- |
| HTTP 伺服器、靜態檔案與跨來源設定 | Express 4.22.3、cors 2.8.6 |
| 本機環境設定 | dotenv 16.6.1 |
| NAS 指標與 Docker Engine | systeminformation 5.33.19、dockerode 4.0.12 |
| 區網探測與電源喚醒 | ping 0.4.4、wake_on_lan 1.0.0 |
| 社宅 HTTP 請求與 Cookie | axios 1.21.0、axios-cookiejar-support 5.0.5、tough-cookie 5.1.2 |
| 社宅驗證碼辨識、影像及帳單 PDF 處理 | ddddocr-node 2.3.0、sharp 0.33.5、pdf-parse 1.1.4 |
| 開發時自動重啟 | nodemon 3.1.14（開發依賴） |

瀏覽器從 CDN 載入 Vue 3、Tailwind CSS、Lucide、Chart.js，以及社宅頁面的 JsBarcode 3.11.5 和 qrcode-generator 1.4.4。部分 CDN URL 只指定主版本或使用 `latest`。瀏覽器需能連到這些 CDN，前端資源才能完整載入。

## 本機執行

專案宣告支援 Node.js 18 以上，需搭配 npm。若尚未取得原始碼，請先複製 GitHub 倉庫。

```sh
git clone https://github.com/howardwch1951/HowardNas-Portal.git
cd HowardNas-Portal
```

將 [`.env.example`](.env.example) 複製為 `.env` 並填寫必要設定，再於專案根目錄執行下列指令。

```sh
npm ci
npm start
```

首頁為 `http://localhost:3000/`。開發時可執行 `npm run dev`。伺服器會監聽 `0.0.0.0:3000`，本機開發時應以防火牆限制其他主機連入。首次啟動時會在可寫入的 `data/` 建立缺少的資料檔。

此專案目錄現有的 `node_modules` 包含 Linux 版 `sharp`，在 Windows x64 驗證啟動時無法載入。請在實際執行的作業系統上使用 `npm ci` 安裝該平台的原生依賴。

| 設定 | 說明 |
| --- | --- |
| `SUPER_ADMIN_EMAIL`、`SUPER_ADMIN_NICKNAME` | 必填的超級管理員電子郵件，以及選填的暱稱。 |
| `DEV_EMAIL` | 本機開發身分。一般 API 缺少 Cloudflare 身分標頭且未填寫此值時，現行行為會使用超級管理員。若要在本機查看社宅領取條碼，請設定具社宅權限的開發身分，並使用 `http://127.0.0.1:3000/`。 |
| `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_GROUP_ID` | Cloudflare Access 群組管理的權杖、帳戶及群組設定。 |
| `HA_URL`、`HA_TOKEN` | Home Assistant 根網址與存取權杖。 |
| `HOUSING_USER`、`HOUSING_PASSWORD`、`HOUSING_*` | 社宅帳密、住戶識別、領取條碼、查詢路徑與選填的帳單備援設定。完整鍵名見 `.env.example`。 |
| `DEFAULT_PORTAINER_URL`、`DEFAULT_DSM_URL`、`DEFAULT_WOL_MAC`、`DEFAULT_WOL_IP` | 選填的首次啟動書籤與 WoL 裝置資料。 |
| `PORT` | Compose 有宣告此環境變數，但 `server.js` 目前固定使用 3000。 |

Docker 功能需要可讀寫的 Docker Engine 連線。程式在 Windows 使用 Docker 具名管道，在 Linux/DSM 使用 `/var/run/docker.sock`。ARP 裝置清單依賴 Linux 的 `/proc/net/arp`。遠端關機需要伺服器端 SSH 用戶端及目標 Windows 的 OpenSSH、金鑰授權。WoL 取決於目標機器是否啟用喚醒，以及區網是否能轉送封包。

## NAS 容器部署

專案含兩種獨立的容器設定：

| 檔案 | 執行方式與差異 |
| --- | --- |
| [`docker-compose.yml`](docker-compose.yml) | 使用 `node:20-alpine` 與 host 網路，按現有 DSM 配置將 `/volume1/docker/web` 掛載至 `/app`、Docker socket 掛載至容器，並以唯讀方式將 `/volume1` 掛載到 `/host_volume1` 供磁碟統計使用。啟動時安裝 `iputils` 與 production npm 套件，並從 `.env` 注入設定。執行前須核對主機路徑及連接埠。 |
| [`Dockerfile`](Dockerfile) | 以 `node:18-bullseye-slim` 建置，裝入 OpenSSH 用戶端與 production npm 套件，複製專案並執行 Node。自行使用映像時可用 `--env-file .env` 注入設定，並規劃 `data/` 持久化、網路及 Docker socket 掛載。 |

依 Compose 內的路徑放置程式，並在 NAS 上備妥環境變數後執行：

```sh
docker compose up -d
docker compose logs -f web
```

Compose 指令未安裝 `openssh-client`，需補齊後才能依賴 SSH 功能。社宅辨識用的 ONNX 原生模組與 `sharp` 也應在目標 NAS 的 CPU 架構及容器基底上做啟動測試；請在該環境安裝依賴，避免沿用其他平台產生的 `node_modules`。

## 維護重點

| 項目 | 現況及影響 |
| --- | --- |
| 驗證與 API 授權 | 身分標頭由外部入口提供，後端未驗證 Cloudflare Access JWT。管理、社宅等部分 API 未各自檢查權限。應限制來源服務只能經受信任的入口連入，並補上統一身分驗證、逐路由授權，以及 SSH 目標驗證。Docker socket 可控制主機容器，應限制其存取範圍。 |
| 憑證與容器建置內容 | 服務憑證與住戶設定由環境提供。`.env` 與 `data/` 已排除於 Git 與 Docker 建置內容之外。部署時應保護本機憑證、SSH 金鑰及備份。 |
| 社宅帳單正確性 | PDF 解析失敗或欄位缺漏時，程式可能使用 `HOUSING_FALLBACK_*` 的設定。付款資訊應以當月原始繳費單為準，程式需明確區分成功解析與備援資料。 |
| 重複路由與測試 | 社宅 `package` 和 `rent` 各有重複的 GET 路由，先註冊且已回應的處理器會遮蔽後續版本。可依實際前端呼叫清理舊處理器，並為權限、SSE、帳單解析與 PDF 下載補上回歸測試。目前未提供 `npm test` 指令。 |
| 模組化與資料一致性 | 外部整合、權限、路由和檔案持久化集中於 `server.js`。可按功能拆成路由與服務，並為 JSON 寫入加入原子替換。Cloudflare 群組與本機權限跨兩個系統更新，需要能辨識並處理部分成功。 |
| 監控值與依賴 | CPU 溫度讀取失敗時會使用固定值，Docker 統計擷取失敗時可能沿用快取。介面若標示資料時間與不可用狀態，可避免將備援值當成即時讀數。固定 CDN 版本也有助於重現部署。 |

套件授權欄位宣告為 ISC。

