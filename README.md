# 隨傳:跨裝置網頁傳輸工具

不用安裝、不用登入的網頁工具。裝置打開同一個網頁並完成配對後,就能互傳文字、網址與檔案;一個房間最多 6 台。
傳輸走 **WebRTC DataChannel**:先嘗試 P2P 直連,失敗時改由 **TURN** 轉送;配對與連線資訊交換由 **WebSocket 信令伺服器** 負責。
斷線會自動重連,沒送達的訊息會接著送,傳到一半的檔案從中斷的地方接續;支援的環境下內容另外做端對端加密,伺服器讀不到。

> 「網際網路應用研究」期末專題。架構、協定、安全設計與數據量測方式寫在 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),可以直接拿來寫報告的 Materials and Methods;
> 與 PairDrop、ShareDrop 等同類網頁工具的比較見[第 10 節](docs/ARCHITECTURE.md#10-與現有網頁傳輸工具的比較相關研究)。

## 開發進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 一(MVP) | 建立房間、配對碼 + QR Code、房主同意、文字 / 網址互傳、直連 / 轉送狀態、短驗證碼、實驗紀錄與 CSV 匯出 | ✅ 完成 |
| 二 | 檔案傳送(分段、流量控制)、進度條與即時速度、接收前確認、斷線後從中斷處續傳、逐區塊端對端加密 | ✅ 完成,待測試 |
| 三 | 斷線自動重連(未送達的訊息自動重送)、隱私模式(強制 TURN)、應用層端對端加密、多人房間 | ✅ 完成,待測試 |
| 之後補強 | 使用者名字(訊息、檔案標示是誰傳的)、房間驗證碼(n 台裝置每人只核對一次) | ✅ 完成,待測試 |

實際開發順序是一 → 三 → 二,所以第二階段直接用上了第三階段的重連與加密機制。

## 在本機執行

需要 Node.js 20.12 以上(開發時使用 22)。

```powershell
npm install
```

```powershell
npm start
```

啟動後終端機會印出網址,例如:

```
  本機:      http://localhost:3000
  區域網路:  http://172.16.8.93:3000
  TURN:      未設定:P2P 直連失敗時無法改走轉送
```

開發時可以用 `npm run dev`(改程式後自動重啟),`npm test` 執行單元測試。

設定值放在 `.env`(複製 [.env.example](.env.example) 再修改),沒有 `.env` 也能用預設值執行。

## 怎麼測試

### 1. 同一台電腦(最快)

開兩個瀏覽器分頁到 `http://localhost:3000`:

1. 分頁 A 在「你的名字」輸入名字(例如「小華」),按「建立房間」,畫面出現 8 碼配對碼(例如 `ZY8U-9RWM`)、QR Code 和倒數計時。名字會記在這台裝置上,下次不用再輸入。
2. 分頁 B 輸入另一個名字(例如「小明」),在「加入房間」輸入配對碼。
3. 分頁 A 跳出「有裝置要求加入」,顯示「小明」和裝置類型,按「同意」。
4. 兩邊都顯示「直連 · 區域網路」,下方的「房間驗證碼」是同一組 6 位數。對照後按「大家都相同」。
5. 互傳文字;貼上網址(例如 `https://www.wikipedia.org`)時,對方會看到可點的連結與「開啟連結」按鈕。
6. 按輸入框左邊的迴紋針選檔案(或直接把檔案拖曳到畫面上),對方按「接受」後開始傳送,完成後按「儲存檔案」。

> 同一台電腦的兩個分頁共用同一份實驗紀錄,看到的是兩邊加起來的紀錄。真正做實驗時每台裝置各自匯出。
> 名字也是同一台電腦共用的(存在 `localStorage`),所以開第二個分頁時要先把名字改掉;用無痕視窗開第二個分頁就不會互相影響。
>
> 用 `http://localhost:3000/?debug` 開啟時,可以在瀏覽器主控台(F12)用 `__suichuan.dropP2P()`、`__suichuan.dropSignaling()` 模擬斷線,觀察自動重連;傳檔途中呼叫 `__suichuan.dropP2P()` 可以測試斷點續傳。

### 2. 電腦 + 手機,同一個 Wi-Fi

1. 電腦執行 `npm start`,用 `http://localhost:3000` 開啟並建立房間。
2. 從 localhost 開啟時,QR Code 會自動改用終端機印出的「區域網路」網址,手機相機掃描即可加入。
3. 第一次執行時 Windows 可能跳出防火牆詢問,請允許 Node.js 在「私人網路」上通訊。

> 區域網路用的是 HTTP(不是 HTTPS)。WebRTC 在 HTTP 下仍可運作,程式也為此準備了不需要安全環境的替代做法(例如純 JS 的 SHA-256),但正式使用請用 HTTPS。
> **應用層端對端加密需要 HTTPS**(瀏覽器只在安全環境提供 Web Crypto)。用 `http://區網IP` 開啟的那一台會顯示「只有 DTLS 加密」,這是預期的行為;要測加密請用下面的 HTTPS 網址。

### 3. 不同網路(例如電腦用 Wi-Fi、手機用 4G/5G)

手機不在同一個區域網路,需要一個 **HTTPS 的公開網址**。兩種做法:

- **Cloudflare 快速通道**(不用部署,適合先測)。第一次使用前先安裝 cloudflared(不需要 Cloudflare 帳號):

  ```powershell
  winget install --id Cloudflare.cloudflared
  ```

  之後每次都用這個指令取代 `npm start`:

  ```powershell
  npm run tunnel
  ```

  它會先建立通道、再啟動伺服器,最後印出 `https://xxxx.trycloudflare.com` 對外網址。這台電腦照樣開 `http://localhost:3000` 建立房間,QR Code 會自動改用對外網址;其他裝置不論在哪個網路,掃 QR Code 或直接開對外網址即可。兩邊都是 HTTPS(或 localhost),所以端對端加密也會啟用。

  這個模式會自動做好兩項安全設定:伺服器只接受本機連線(外面只能經過通道進來,區網 IP 不能直接連),並從 Cloudflare 加上的標頭讀出真實 IP,讓猜錯次數依 IP 分開計算。網址每次啟動都不一樣;按 Ctrl+C 會同時關閉伺服器與通道,網址隨即失效。剛裝完 cloudflared 時,已經開著的終端機還找不到它,`npm run tunnel` 會自己到安裝位置找,不必重開。

  > 信令經過 Cloudflare 會多一段來回時間,這段時間會算進「連線建立時間」,寫報告時請註明是用通道測的。檔案和訊息仍然是裝置之間直接傳,不經過 Cloudflare。安全性的分析見 [docs/ARCHITECTURE.md 第 6 節](docs/ARCHITECTURE.md#6-安全設計)。

- **部署到 Render**:見下方「部署」。

⚠️ **跨網路時很可能需要 TURN。** 開發時在這台電腦的網路(172.16.x.x)上實測,對兩個不同的 STUN 伺服器,同一個本機位址被對應到**兩個不同的對外 IP**。這代表 NAT 的對應會因目的地而改變(行為類似 Symmetric NAT),而手機的 4G/5G 通常也在電信商的 CGNAT 後面。兩邊都是這種 NAT 時,P2P 打洞通常會失敗。沒有設定 TURN 的話,畫面會顯示「連線失敗」,並說明原因。這個現象本身就可以寫進報告的 Discussion。

### 第二階段怎麼測試(檔案)

**基本流程**

1. 連線後,按迴紋針選一個或多個檔案;也可以拖曳到畫面上,或在輸入框貼上截圖。
2. 接收端出現檔案卡片(檔名、大小、類型)與「接受 / 拒絕」。**按下接受之前不會傳任何資料**。
3. 傳送中兩邊都會顯示進度條、已傳大小、即時速度(最近 2 秒平均)與預估剩餘時間。
4. 完成後顯示平均速度與耗時;接收端按「儲存檔案」下載。圖片(PNG / JPEG / GIF / WebP)會直接顯示預覽。
5. 多人房間裡送出檔案時,每一台都會各自詢問,送出端的卡片會分別列出每一台的進度。

**斷點續傳**

- 傳大檔案(例如 200 MB 以上)時把手機從 Wi-Fi 切到 4G/5G。兩邊顯示「連線中斷,恢復後從中斷處接續」,重新連上後自動從中斷的區塊繼續,完成時顯示「中途斷線 N 次,已自動接續」。
- 同一台電腦測試:用 `?debug` 開啟,傳檔途中在主控台執行 `__suichuan.dropP2P()`。
- 接收端重新整理網頁:收到一半的資料會遺失,傳送端會重新詢問一次,從頭傳。傳送端重新整理網頁:檔案已不在記憶體中,接收端顯示失敗(瀏覽器不允許網頁保留你選的檔案)。

**其他情況**

- 接收端按「拒絕」:傳送端顯示「對方拒絕接收」。
- 任一邊在傳送中按「取消」:另一邊顯示「對方已取消」,收到一半的資料會被丟掉。
- 雙方都有端對端加密時,每個區塊都個別加密;區塊被竄改、調換順序或對方改送未加密的資料,接收端都會停止並發出安全警告。

### 第三階段怎麼測試

**多人房間**

1. 分頁 A 建立房間,分頁 B 加入並同意。
2. A 按「邀請裝置」,用同一個配對碼(或重新產生)讓分頁 C 加入,A 同意。
3. 每個分頁都會列出另外兩台(名字、裝置類型、連線狀態)。C 加入後,**房間驗證碼**的數字會改變,畫面提示「請大家重新核對」。
4. **整個房間只有一組驗證碼**:三台顯示同一組 6 位數,一個人唸出來、其他人看自己的畫面,各自按「大家都相同」即可(每個人只核對一次,不用和每一台各核對一次)。
5. 任一台送出的訊息會傳給其他所有裝置,送出端顯示「已送達全部 2 台」;收到的訊息和檔案會標示是誰傳的。

**斷線自動重連**

- 手機連上後,關掉 Wi-Fi 改用 4G/5G(或反過來)。成員列會顯示「斷線,重新連線中…」,恢復後訊息區出現「重新連線成功(中斷 N 秒)」。
- 在斷線期間送出訊息:狀態會是「等待連線恢復後自動送出」,恢復後自動送達。
- 重新整理網頁:會自動回到原本的房間(重新整理前的訊息不會保留,但對方沒收到的訊息會補送)。
- 關掉分頁:其他人會看到「對方離線,等待回來…」,超過 2 分鐘(`MEMBER_GRACE_SECONDS`)才會被移出房間。

**隱私模式**(需要先設定 TURN)

1. 在「連線與實驗設定」勾選「隱私模式」。沒有設定 TURN 時這個選項是灰色的。
2. 連線後成員列會顯示「轉送(TURN relay)」,對方的成員列顯示「對方使用隱私模式」。
3. 在對方的 Chrome 開 `chrome://webrtc-internals`,可以確認收到的 candidate 都是 TURN 伺服器的位址,沒有你的區網或公網 IP。
4. 連線中切換隱私模式,所有連線會重建並改走新的設定。

**端對端加密**(用 HTTPS 或 localhost 開啟)

- 成員列顯示「🔒 端對端加密(ECDH + AES-256-GCM)」;房間驗證碼的說明會寫「涵蓋每台裝置的 DTLS 憑證、加密金鑰與名字」。
- 一台用 HTTPS、另一台用 `http://區網IP` 時,這一對會顯示「對方的網頁不支援應用層加密,只有 WebRTC 內建的 DTLS 加密」。

### 檢查清單

- [ ] 建立房間後,配對碼、QR Code、倒數計時正常顯示;5 分鐘後配對碼失效,按「重新產生」可換新的
- [ ] 輸入錯誤的配對碼時會顯示剩餘次數;同一個 IP 猜錯 10 次後被暫時封鎖
- [ ] 沒填名字時不能建立或加入房間;掃 QR Code 進來但還沒有名字時,配對碼已填好,輸入名字後按「加入」
- [ ] 加入者必須等房主按「同意」才會連線;房主的對話框顯示加入者的名字;房主按「拒絕」時,加入者會看到被拒絕
- [ ] 每台裝置的房間驗證碼相同,按「大家都相同」後顯示「已核對」
- [ ] 文字與網址可以互傳,網址可以直接點開,送出的訊息會顯示「已送達 · N ms」
- [ ] 連線狀態正確顯示「直連 · 區域網路」、「直連 · NAT 穿透」或「轉送(TURN relay)」
- [ ] 任一邊按「離開房間」,其他人會看到「… 離開了房間」;房主離開時,房主身分會交給下一台
- [ ] 「實驗紀錄」頁看得到紀錄,可以匯出 CSV,用 Excel 開啟時中文不會變亂碼
- [ ] 送出檔案後,接收端要按「接受」才開始傳;按「拒絕」時傳送端看得到
- [ ] 傳送中兩邊都有進度條與即時速度;完成後接收端可以下載,檔案內容與原檔相同
- [ ] 傳檔途中斷線(切換網路或 `__suichuan.dropP2P()`),重連後從中斷處接續,而不是從頭開始
- [ ] 實驗紀錄裡有「檔案 · 送出 / 收到」的紀錄,含大小、耗時與速度
- [ ] 三台裝置可以同時在一個房間,三台的房間驗證碼相同,群發訊息全部送達;收到的訊息與檔案標示傳送者的名字
- [ ] 有新裝置加入時房間驗證碼改變並提示重新核對;有裝置離開時維持「已核對」
- [ ] 切換網路或重新整理網頁後會自動重連,斷線期間送出的訊息最後有送達
- [ ] 按「有人不同」後,這台中斷所有連線並離開房間,其他人收到警告,而且不會自動重連
- [ ] (有 TURN 時)隱私模式下連線方式顯示「轉送」,對方看不到自己的 IP
- [ ] (HTTPS 下)成員列顯示端對端加密

## 部署(Render)

1. 把專案推到 GitHub。
2. Render → **New → Blueprint**,選這個 repo([render.yaml](render.yaml) 已經寫好設定);或 **New → Web Service**,Build Command 填 `npm install`、Start Command 填 `npm start`。
3. 環境變數至少設定 `TRUST_PROXY=1`、`FORCE_HTTPS=true`,再加上 TURN 設定(見下一節)。
4. Render 會提供 `https://<名稱>.onrender.com`,HTTPS / WSS 自動就緒。

注意:Render 免費方案閒置約 15 分鐘會休眠,下一次開啟要等約一分鐘喚醒。做實驗前先開一次網頁把它叫醒,休眠喚醒的時間不要算進連線建立時間。

Railway、Fly.io 或雲端 VM 也可以部署,條件一樣:Node.js、支援 WebSocket、前面有 HTTPS。

## 設定 TURN

TURN 讓 P2P 失敗的連線改由伺服器轉送。資料仍是 DTLS 加密,TURN 伺服器只看得到加密後的封包。

TURN 只在直連失敗時才會用到:瀏覽器會同時測試所有路徑,優先選直連,直連成功時資料完全不經過 TURN(原理見 [docs/ARCHITECTURE.md 第 5 節](docs/ARCHITECTURE.md#5-連線方式的判定))。真的走 TURN 時,多出來的延遲主要看**伺服器離使用者多遠**,所以請把 TURN 架在台灣或鄰近地區,例如 Google Cloud 的台灣機房(asia-east1)。

### 方式一:自架 coturn(建議,流量數據最完整)

在有公網 IP 的 Linux VM 上(例如 Ubuntu):

```bash
sudo apt install coturn
```

`/etc/turnserver.conf` 範例:

```ini
listening-port=3478
tls-listening-port=5349
fingerprint
use-auth-secret
static-auth-secret=換成一長串隨機字串
realm=turn.example.com
# 雲端 VM 通常要寫「公網IP/內網IP」
external-ip=203.0.113.10/10.0.0.4
min-port=49152
max-port=65535
no-cli
no-multicast-peers
# 不准轉送到內網位址,避免 TURN 被拿來攻擊內網
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
# 用 TLS(turns:)時需要憑證,例如 Let's Encrypt
cert=/etc/letsencrypt/live/turn.example.com/fullchain.pem
pkey=/etc/letsencrypt/live/turn.example.com/privkey.pem
log-file=/var/log/turnserver.log
```

防火牆開放 `3478/udp`、`3478/tcp`、`5349/tcp`、`49152-65535/udp`。然後在信令伺服器設定:

```ini
TURN_URLS=turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:5349?transport=tcp
TURN_SECRET=與 static-auth-secret 相同的字串
```

伺服器會在每次配對時產生**有時效**的 TURN 帳密(TURN REST API 格式),帳密外洩也只能用一段時間。
coturn 在每個 session 結束時會在 log 寫出 `usage:` 一行(rp/rb/sp/sb = 收送的封包數與位元組數),可以當作「伺服器實際流量」的數據來源。

`turns:`(TCP 443 或 5349 上的 TLS)在擋 UDP 的校園網路特別有用,實驗時可以比較 UDP 與 TLS 轉送的差異。

### 方式二:現成的 TURN 服務

有些 TURN 服務提供免費額度(例如 Metered、Cloudflare Realtime TURN,實際額度與條款以官網為準)。拿到固定帳密後設定:

```ini
TURN_URLS=turn:...,turns:...
TURN_USERNAME=...
TURN_CREDENTIAL=...
```

不論哪一種,TURN 帳密都只在**房主按下同意之後**才透過 WebSocket 傳給加入的裝置,沒有公開的 API 可以直接取得。

設定 TURN 之後,「隱私模式」才能使用:勾選後所有連線都強制經 TURN 轉送(`iceTransportPolicy: 'relay'`),其他裝置看不到你的 IP。這也可以拿來做「強制轉送」的對照實驗(見 [docs/ARCHITECTURE.md 第 8 節](docs/ARCHITECTURE.md#8-實驗數據的量測方式))。

## 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `PORT` / `HOST` | `3000` / `0.0.0.0` | 監聽位址 |
| `PUBLIC_URL` | — | 用 localhost 開啟時,QR Code 改用這個網址 |
| `TRUST_PROXY` | `0` | 前面有幾層反向代理(Render、Railway、Cloudflare Tunnel 設 `1`) |
| `FORCE_HTTPS` | `false` | HTTP 轉 HTTPS、WebSocket 只接受 WSS、加上 HSTS |
| `ALLOWED_ORIGINS` | — | 額外允許的網頁來源;預設只接受同網域 |
| `HTTPS_KEY_FILE` / `HTTPS_CERT_FILE` | — | 本機直接開 HTTPS(例如 mkcert 憑證) |
| `STUN_URLS` | Google、Cloudflare 的公開 STUN | 逗號分隔 |
| `TURN_URLS` | — | 逗號分隔 |
| `TURN_SECRET` / `TURN_TTL_SECONDS` | — / `3600` | coturn 時效帳密 |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | — | 固定帳密 |
| `CODE_TTL_SECONDS` | `300` | 配對碼有效時間 |
| `JOIN_MAX_FAILURES` / `JOIN_FAILURE_WINDOW_SECONDS` | `10` / `600` | 每個 IP 在時間窗內可以猜錯幾次(重連 token 猜錯也算) |
| `ROOM_MAX_MEMBERS` | `6` | 一個房間最多幾台裝置(2–10,mesh 架構,連線數隨人數平方成長) |
| `MEMBER_GRACE_SECONDS` | `120` | 成員斷線或重新整理網頁後,在房間裡保留多久等它回來 |
| `CLOUDFLARED_PATH` | — | `npm run tunnel` 找不到 cloudflared 時,指定 `cloudflared.exe` 的完整路徑 |

## 實驗紀錄

右上角「實驗紀錄」:

1. 連線前,每台裝置先選「我的網路」(家用 Wi-Fi、校園 Wi-Fi、4G、5G…)與「測試情境」(S1–S4,對應報告裡的測試表)。
2. 每次連線嘗試(包括自動重連)、每則文字、每個檔案都會自動記錄。紀錄只存在該裝置的瀏覽器(localStorage),**不會上傳,也不含傳送的內容(檔名也不記錄)**。
3. 測完後在**每台裝置**各按「匯出 CSV」。用 `session_id` 加上 `member_id` / `peer_id` 對出同一對連線。

第三階段新增的欄位:`attempt`(第幾次嘗試)、`is_reconnect`、`reconnect_trigger`(重連原因)、`outage_ms`(使用者感受到的中斷時間)、`room_size`、`privacy_mode` / `remote_privacy`、`e2e`、`retries`(訊息重送次數)。頁面上的統計會分開顯示「首次連線」與「自動重連」的成功率,以及重連的平均中斷時間。

第二階段(檔案,`event = file`):`payload_bytes`(檔案大小)、`duration_ms`(第一個區塊到完成)、`avg_speed_mbps`、`outage_ms`(傳輸期間斷線的總時間)、`retries`(斷線後接續的次數)、`wait_ms`(詢問到對方按接受)、`chunk_bytes`(區塊大小)、`max_stall_ms`(傳輸中最長多久沒有進度)。頁面上多了「檔案 成功 / 失敗」與「檔案平均速度」;被拒絕、被取消的不算失敗。

0.5.0 新增 `sas_scope`:核對的是 `room`(房間驗證碼)還是 `pair`(一對一的備援做法)。使用者取的名字**不會**寫進紀錄。

CSV 每一欄的定義與量測方式見 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#8-實驗數據的量測方式)。

## 專案結構

```
server/
  index.js        HTTP 伺服器、WebSocket 升級、安全標頭、/api/*
  signaling.js    房間 / 配對碼 / 同意流程 / 猜錯限制 / 信令轉送(純邏輯,可單元測試)
  ice.js          產生 STUN / TURN 設定(含 coturn 時效帳密)
  config.js       讀取環境變數
public/
  index.html      單頁介面
  css/app.css     樣式(淺色 / 深色;介面不上色,顏色只用在連線狀態與傳輸進度)
  fonts/          Geist、Geist Mono 字型(自行託管,SIL OFL 授權見 OFL.txt;中文用系統字型)
  js/main.js      畫面流程、房間狀態、信令重連
  js/signaling.js WebSocket 客戶端(含保活檢查)
  js/link.js      與另一台裝置的連線:重試 / 重連、金鑰交換、驗證碼、重送佇列
  js/transfer.js  檔案傳輸:分段、流量控制、接收前確認、斷點續傳、逐區塊加密
  js/peer.js      一條 RTCPeerConnection + 兩條 DataChannel(控制 / 檔案,含隱私模式過濾)
  js/e2e.js       應用層端對端加密(ECDH + HKDF + AES-GCM)
  js/stats.js     getStats():判斷直連 / 轉送、RTT、位元組數
  js/sas.js       由 DTLS fingerprint、加密公鑰與名字算出房間驗證碼(一對一的備援做法也在這裡)
  js/sha256.js    純 JS SHA-256(HTTP 環境用)
  js/metrics.js   實驗紀錄、CSV 匯出
  js/settings.js  實驗設定(網路類型、測試情境、隱私模式)
scripts/
  tunnel.js       npm run tunnel:建立 Cloudflare 快速通道並以只聽本機的模式啟動伺服器
test/             node:test 單元測試
slides/           期末報告簡報(Slidev,約 10 分鐘,含講者備註;cd slides 後 npm install、npm run dev)
docs/ARCHITECTURE.md
```

## 已知限制

- 多人房間採 mesh:每台裝置要和其他每一台各建一條連線,人數上限預設 6 台。
- 關掉分頁和重新整理網頁在瀏覽器裡無法區分,所以關掉分頁後,其他人要等 2 分鐘才會看到「離開了房間」(按「離開房間」則是立即)。
- 重新整理網頁後,之前的訊息不會保留在畫面上(沒送達的會補送)。
- 手機切到背景時,瀏覽器可能暫停網頁;回到前景後才會開始重連。
- 應用層端對端加密需要 HTTPS 或 localhost;用 `http://區網IP` 開啟時只有 WebRTC 內建的 DTLS 加密。
- 隱私模式需要 TURN,而且只對「其他裝置」隱藏 IP;信令與 TURN 伺服器仍看得到連線來源。
- 接收中的檔案放在瀏覽器記憶體(Blob)裡,收齊後才能儲存,所以單檔上限 2 GB;手機記憶體較小,建議 500 MB 以內。
- 斷點續傳只在「網頁沒有重新整理」的情況下有效:傳送端重新整理後就讀不到原本選的檔案(瀏覽器的限制),接收端重新整理後收到一半的資料也會遺失。
- 不支援直接傳資料夾,請先壓縮成 zip。
- 同一條連線上的檔案一次傳一個(依序排隊),每個檔案的速度紀錄才不會互相干擾。
- 開發時在同一台電腦的兩個分頁測試觀察到:新建立的連線一開始就大量送資料時,偶爾會停頓幾秒才恢復全速(瀏覽器內建 SCTP 的壅塞控制在掉封包後恢復得很慢;縮小緩衝區或區塊都沒有改善,16 KB 區塊反而整體更慢)。這段時間會反映在 `max_stall_ms` 欄位,實驗時可以觀察真實網路上是否也有。
- LINE、Facebook 等 App 內建瀏覽器對 WebRTC 支援不完整,掃 QR Code 後如果連不上,請改用 Chrome / Safari 開啟(畫面上也會提示)。
- 文字單則上限 60 KB;更長的內容請存成檔案傳送。
