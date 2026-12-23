# Jev Gate

**繁體中文** · [English](README.en.md)

**幫 AI 助手少讀雜訊，用治理過的雲端判斷處理分類。**

寫程式時，AI 常會讀到大段日誌、搜尋結果和工具輸出。
Jev Gate 會判斷哪些內容與眼前工作有關，減少送進對話的無關文字。
它也能替 Claude Code、Codex 提供任務分類和審查建議。

## 它能幫你做什麼？

| 你遇到的情況 | Jev Gate 做的事 |
|---|---|
| 工具回傳一大串日誌 | 在支援的環境中，保留相關段落，裁掉雜訊 |
| 對話越來越長 | 在支援的環境中縮短工具紀錄，留下的內容維持原文 |
| 想分配任務、檢查是否完成 | 提供分類與審查意見；完成判斷仍要看實際執行證據 |

例如，你要找一個錯誤，工具卻回傳幾百行重複訊息。
Jev Gate 的目標是留下錯誤線索，讓 AI 少讀那些重複內容。
它可能判錯，所以不能把它的意見當成操作授權。

本專案目前不使用本機模型；所有判斷都先脫敏，再走雲端 cascade。

## 對話太長時怎麼壓縮？

在 Claude Code 裡，對話用到 context 的 60%，或達到 200K token，哪個先到就自動壓縮：

1. JEV 先刪舊的工具紀錄，對話文字原樣保留。
2. 省不到 30%、上次壓完還剩超過 60K token，或 JEV 出錯時，改用 Claude Code 內建的摘要壓縮。

這個「先刪工具紀錄、晚一點才摘要」的組合，依據的是 JetBrains Research 的論文 [The Complexity Trap](https://arxiv.org/abs/2508.21433)（arXiv 2508.21433）。論文發現只刪舊工具輸出，效果和 LLM 摘要差不多，成本少一半；兩者混用，成本比只刪再少 7%，比只摘要少 11%。門檻與實測數字見 [ADR 0004](docs/adr/0004-jev-then-builtin-reset.md)。

## JEV cascade 怎麼路由？

所有判斷請求都依序走同一條雲端路徑：

1. 先做秘密值遮罩與 PII 脫敏。
2. Zen Jev 免費層。
3. OpenRouter 帳號 1。
4. OpenRouter 帳號 2。
5. 免費池。

本機 cascade daemon 只是共用的 HTTP 入口與快取，不在本機推論。舊的
`x-jev-mode: laya-only` 請求不再路由到任何模型，會直接收到 503
`LOCAL_ONLY_UNAVAILABLE`；不在雲端呼叫端白名單的遠端呼叫端也一樣。

## 使用前先知道

- **費用：**Zen 免費層不可用時，OpenRouter 呼叫可能計費；這不是全免費模式。
- **隱私：**送出雲端前會先做秘密值遮罩與 PII 脫敏；脫敏閘道失敗時不送原文。
- **可用性：**雲端路徑全部失敗時，呼叫端依各自設計 fail-open 或回退，不會改用本機模型。

## 怎麼開始？

你需要 Node.js 22 或 24，以及已設定的 JEV 金鑰。

```sh
git clone https://github.com/royalskynet/jev-gate-mcp.git
cd jev-gate-mcp
npm install
```

接著依你使用的工具設定：

- **Claude Code：**看[連接步驟](docs/zh-TW/README.md#claude-code-接線)。若要啟用裁剪與壓縮，另看[插件安裝](docs/REFERENCE.zh-TW.md#安裝)。
- **Codex：**看[連接步驟](docs/zh-TW/README.md#codex-直接適配)。Codex 與 Claude Code 的可用功能不同。
- **已經裝過：**更新你實際使用的那份專案或插件，再重啟對應的 MCP／工作階段。MCP 就是讓 AI 助手連接這套工具的橋梁。

雲端路由與進階設定見[技術參考](docs/REFERENCE.zh-TW.md#cloud-routing)。

## 想看細節？

| 想找什麼 | 從這裡開始 |
|---|---|
| 各工具支援哪些功能、怎麼設定 | [連接指南](docs/zh-TW/README.md) |
| 模型分工、資料留存、進階設定 | [技術參考](docs/REFERENCE.zh-TW.md) |
| MCP 接口與開發方式 | [Gateway 文件](gateway/README.md) |
| 做過哪些測試、遇過哪些問題 | [開發日誌](docs/DEVLOG.md) |
| 回報問題或查看進度 | [GitHub Issues](https://github.com/royalskynet/jev-gate-mcp/issues) |

