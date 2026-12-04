# Git 自動安全檢查、屏蔽與推送規範

當使用者要求「commit」、「推送」或「push 到 GitHub」時，請依序執行以下流程：

## 1. 變更掃描與敏感資訊偵測
執行 `git status` 與 `git diff`（包含未追蹤的新檔案），掃描是否有以下內容：
- 憑證與金鑰：API Token、Password、Secret、Private Key（如 SSH 金鑰）、Webhook URL、Authorization Header。
- 個人與環境隱私：Email、手機、真實姓名、住戶戶號與標籤、匯款帳號、內網真實 IP / MAC、Cloudflare Account/Group ID。
- 不應追蹤的檔案：`.env`（不含 `.env.example`）、`data/` 目錄、`node_modules/`、系統暫存檔。

## 2. 發現敏感資訊時的「自動屏蔽」規則
若偵測到上述內容，**請先自動進行安全處理，並詳細記錄處理清單**：
1. **敏感檔案**：將檔案路徑加入 `.gitignore`；若已被 Git 追蹤，執行 `git rm --cached` 移出版本控制，保留本機檔案不刪除。
2. **程式碼 / Docker 設定內的機密**（如 `server.js`、`docker-compose.yml`）：
   - 勿直接替換為 `***`（避免破壞功能）。
   - 將其改寫為讀取環境變數（`process.env.變數名稱` 或 `${變數名稱}`），並將原真實值寫入本機 `.env`（若尚未存在）、將變數鍵名補入 `.env.example`。
3. **註解、文件或前端寫死的個資 / 範例**（如 `README.md`、`public/*.html`）：
   - 直接替換為無意義佔位符（如 `<REDACTED>`、`<UNIT_ID>`、`<ADMIN_EMAIL>`）。
   - 若前端畫面需要顯示真實戶號或標籤，改為向後端 API / 環境變數取得，不可寫死在 HTML。

## 3. 二次檢查（不可省略）
屏蔽完成後，請執行：
- `node -c server.js`（及任何被修改的 `.js` 檔）確認語法沒有改壞。
- 重新檢查修改後的 `git diff` 與待提交檔案，確認**完全沒有殘留任何真實 Token、密碼或個資**。

## 4. 回報與推送
- 在回覆中清楚條列「**本次自動屏蔽 / 移出追蹤的項目、位置與處理方式**」，讓使用者知道修改了什麼。
- 根據最終確認安全的 `git diff`，用**繁體中文**與 Conventional Commits 格式（如 `feat:`、`fix:`、`refactor:`、`chore:`）產生標題與條列式變更說明。
- **執行動作**：
  - 【預設安全模式】顯示上述屏蔽明細與預計使用的 Commit 說明後，**暫停並詢問使用者「確認無誤即可推送？」**，待使用者同意後再執行 `git add`、`git commit` 與 `git push`。
  - （註：若希望改為全自動，可將上一句改為：確認二次檢查零殘留且語法無誤後，直接執行 `git add`、`git commit` 與 `git push`，並回報結果；若無法安全自動抽離，仍須中止並詢問使用者。）