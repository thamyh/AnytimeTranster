# 系統架構與量測方法

這份文件說明「隨傳」的架構、協定、安全設計與實驗數據的量測方式,寫報告的 Materials and Methods 時可以直接引用。
內容涵蓋三個階段:第一階段(配對、文字、連線狀態、驗證碼、實驗紀錄)、第二階段(檔案傳輸、斷點續傳)、第三階段(多人房間、斷線自動重連、隱私模式、應用層端對端加密)。實際開發順序是一 → 三 → 二,所以檔案傳輸直接建立在第三階段的重連與加密機制之上。

## 1. 系統架構

```mermaid
flowchart LR
  subgraph A[裝置 A:房主]
    UA[瀏覽器<br/>HTML/JS]
  end
  subgraph B[裝置 B]
    UB[瀏覽器<br/>HTML/JS]
  end
  subgraph C[裝置 C]
    UC[瀏覽器<br/>HTML/JS]
  end
  SIG[信令伺服器<br/>Node.js + ws<br/>HTTPS / WSS]
  STUN[STUN 伺服器<br/>公開服務]
  TURN[TURN 伺服器<br/>coturn / 雲端服務]

  UA <-- WSS:配對、SDP、ICE candidate --> SIG
  UB <-- WSS --> SIG
  UC <-- WSS --> SIG
  UA -. 查詢對外位址 .-> STUN
  UA <== DataChannel(DTLS + 應用層 AES-GCM)<br/>① P2P 直連 ==> UB
  UA <==> UC
  UB <==> UC
  UB <-. ② 直連失敗或隱私模式時經 TURN 轉送 .-> TURN
  TURN <-.-> UC
```

| 元件 | 實作 | 角色 |
|---|---|---|
| 前端網頁 | 原生 HTML / CSS / JavaScript(ES Modules),不需建置 | 介面、WebRTC 連線、端對端加密、自動重連、實驗紀錄 |
| 信令伺服器 | Node.js + Express(靜態檔案、API)+ `ws`(WebSocket) | 建立房間、配對碼、房主同意、成員管理、斷線重新加入、轉送 SDP 與 ICE candidate |
| STUN | 預設 `stun.l.google.com:19302`、`stun.cloudflare.com:3478` | 讓裝置得知自己在 NAT 外的位址(server-reflexive candidate) |
| TURN | coturn(TURN REST API 時效帳密)或固定帳密的 TURN 服務 | P2P 失敗時轉送資料(relay candidate);隱私模式下所有連線都經過它 |

**多人房間採 mesh 架構**:房間裡每一對裝置各自建立一條 WebRTC 連線(n 台裝置共 n(n−1)/2 條),訊息由送出端直接傳給每一台,不經過伺服器或其他成員轉送。房間上限預設 6 台(`ROOM_MAX_MEMBERS`),因為 mesh 的連線數隨人數平方成長。

**伺服器不經手任何傳輸內容**:文字與檔案只走 DataChannel。信令伺服器只轉送 SDP 與 ICE candidate,而且會用白名單過濾欄位(`sanitizeSignal`),其他欄位一律丟棄。

## 2. 配對與連線建立流程

```mermaid
sequenceDiagram
  autonumber
  participant A as 裝置 A(房主)
  participant S as 信令伺服器
  participant B as 裝置 B(加入者)
  A->>S: create
  S-->>A: joined(memberId, token, seq=0)
  S-->>A: room-created(8 碼配對碼,300 秒有效)
  Note over A: 顯示配對碼與 QR Code<br/>(網址 /#join=配對碼)
  B->>S: join(配對碼)
  alt 配對碼錯誤或過期
    S-->>B: join-error(剩餘嘗試次數)
  else 配對碼正確
    S-->>A: join-request(B 的裝置描述)
    S-->>B: join-pending
    A->>S: approve
    S-->>A: member-joined(B)
    S-->>B: joined(memberId, token, seq=1, 成員列表, iceServers)
  end
  Note over A,B: 兩邊開始計時 setup_ms
  A->>S: signal(to=B, SDP offer)
  S->>B: signal(from=A, SDP offer)
  B->>S: signal(to=A, SDP answer)
  S->>A: signal(from=B, SDP answer)
  par Trickle ICE
    A->>S: signal(candidate)…
    S->>B: signal(candidate)…
  and
    B->>S: signal(candidate)…
    S->>A: signal(candidate)…
  end
  A-->B: ICE 連通性檢查 → DTLS 握手 → SCTP 建立
  Note over A,B: DataChannel open:停止計時 setup_ms<br/>交換 hello(名字、網路類型、情境、ECDH 公鑰)<br/>推導加密金鑰、算出 6 位數房間驗證碼
```

- 每個成員有一個加入順序 `seq`(房主 = 0)。**兩台裝置之間由 `seq` 較小的一方當 offerer**,所以新加入的裝置一律是 answerer,由房間裡的每個舊成員各自對它發 offer。
- 每條連線有兩條 DataChannel,都以 `negotiated: true` 在兩邊各自建立,不需要等 `ondatachannel`:控制通道 `ctrl`(`id: 0`,JSON)與檔案通道 `file`(`id: 1`,二進位)。分成兩條是為了讓大檔案的資料不會塞住文字、ping 與控制訊息(SCTP 的不同 stream 互不阻擋)。
- ICE 採 trickle:每找到一個 candidate 就立即送出,不用等全部收集完。
- TURN 帳密放在 `joined` / `resumed` 訊息裡,**房主同意後才發給加入的裝置**,沒有公開 API 可以取得,避免 TURN 額度被陌生人盜用。
- 配對碼在有效期間(預設 5 分鐘)內可以讓多台裝置加入,但**每一台都要房主個別同意**;房間滿了配對碼立即作廢。房主可以隨時按「邀請裝置」重新產生。

### 斷線自動重連

斷線分成兩層,分開處理:

| 斷掉的是什麼 | 偵測方式 | 處理 |
|---|---|---|
| 信令 WebSocket(手機切網路、切到背景) | WebSocket `close`;或客戶端每 15 秒 ping 一次,40 秒沒收到任何訊息就判定斷線 | 以退避時間(0.3、1、2、4、8、10 秒…)重連 WebSocket,送 `resume`(房間 ID、成員 ID、token)回到原本的房間。**已建立的 P2P 連線不受影響**,繼續傳訊息 |
| P2P 連線(ICE 斷線、網路切換) | `connectionState` 變成 `failed`;或變成 `disconnected` 後 5 秒仍未恢復;或 DataChannel 被關閉 | 建立**新的** RTCPeerConnection 重新協商(見下) |
| 整個網頁(重新整理) | — | 網頁把 `{roomId, memberId, token}` 存在 `sessionStorage`,重新載入後送 `resume(fresh=true)` 回到房間;伺服器把該成員的 `epoch` 加 1,其他成員看到 epoch 變大,就知道要和它重建連線 |

P2P 重連的規則:

- **只有 offerer 主動重建**;answerer 發現斷線時,經信令送 `{restart: true}` 請 offerer 重建。兩邊同時發現時,offerer 會忽略 3 秒內重複的請求。
- 每次重建都是**全新的 RTCPeerConnection**,而不是 ICE restart。理由:各瀏覽器行為一致、舊的 DataChannel 一定被關掉(不會半死不活)、每次嘗試都對應 CSV 裡一筆紀錄。
- 每個信令都帶 `gen`(「送出者的 epoch.接收者的 epoch」)與 `pc`(第幾條 RTCPeerConnection),過期的信令直接丟棄,避免舊連線的 candidate 混進新連線。
- 重試間隔:0、1.5、3、6、10、15 秒(之後每 15 秒)。從沒連上過的話,最多試 3 次就放棄;連上過又斷線的話,最多持續嘗試 3 分鐘。放棄後畫面顯示「重試」按鈕。
- 對方的信令也斷了(伺服器通知 `member-offline`)時先等待,對方回來(`member-online`)後立刻重建。成員離線超過 `MEMBER_GRACE_SECONDS`(預設 120 秒)才會被伺服器移出房間。
- **沒送達的訊息會接著送**:每則文字訊息在收到對方的 `ack` 之前都留在送出端的佇列裡;重連成功、雙方重新交換 `hello` 之後,佇列裡的訊息自動重送。接收端用訊息 ID 去除重複,重複的訊息只回 `ack`、不再顯示。
- 整個網頁共用同一張 DTLS 憑證(`RTCPeerConnection.generateCertificate`)與同一組 ECDH 金鑰,所以**重連後驗證碼不變**,使用者不用重新核對。對方重新整理網頁(憑證與金鑰都換新)時驗證碼才會改變,畫面會要求重新核對。
- **傳到一半的檔案從中斷的地方接續**:斷線時傳輸暫停;重連、雙方重新交換 `hello` 之後,傳送端重新送出 `file-offer`,接收端回覆「已收到的區塊數」,傳送端從那裡接著送(見第 4 節「檔案傳輸」)。

### 房主離開

房主離開房間時,房主身分交給目前在線、最早加入的成員(`host-changed`),新房主會收到配對碼與還在等待的加入要求。所有人都離開後房間才關閉。

## 3. 信令協定(WebSocket,JSON)

| 方向 | type | 欄位 | 說明 |
|---|---|---|---|
| S→C | `welcome` | clientId, codeLength, codeTtlSec | 連線建立 |
| C→S | `create` | device, name | 建立房間(若已在房間會先離開)。`name` 是使用者取的名字(最多 20 字,伺服器會去掉控制字元與雙向文字控制字元) |
| S→C | `joined` | roomId, sessionId, memberId, token, seq, epoch, hostId, maxMembers, members[], iceServers, turnConfigured | 進入房間(建立房間,或加入要求被同意)。`token` 只給本人 |
| S→C | `room-created` | code, expiresAt, ttlSec | 新配對碼(只送給房主) |
| C→S | `refresh-code` | — | 房主重新產生配對碼,舊的作廢 |
| S→C | `code-expired` | reason | 配對碼過期(`timeout`)或房間已滿(`room_full`) |
| C→S | `join` | code, device, name | 用配對碼加入 |
| S→C | `join-pending` | hostDevice, hostName | 等房主同意 |
| S→C | `join-error` | reason, remainingAttempts / retryAfterSec | `invalid_or_expired`、`too_many_attempts`、`room_busy`(同時等待的要求超過 3 個)、`room_full` |
| S→C | `join-request` | peerId, device, name | 通知房主有人要加入(對話框顯示名字與裝置) |
| C→S | `approve` / `reject` | peerId | 房主決定(只有房主可以) |
| C→S | `cancel-join` | — | 加入者取消 |
| S→C | `join-cancelled` | peerId, reason | 通知房主:加入者取消或逾時(90 秒) |
| S→C | `join-rejected` | reason | `host_rejected`、`timeout`、`room_full`、`room_closed` |
| S→C | `member-joined` | member{memberId, name, device, seq, epoch, online} | 有新成員 |
| S→C | `member-offline` / `member-online` | memberId / member | 成員的信令斷線 / 回來(epoch 變大代表對方重新整理了網頁) |
| S→C | `member-left` | memberId, reason | `left`(主動離開)、`timeout`(離線超過保留時間) |
| S→C | `host-changed` | hostId | 房主離開,身分轉移 |
| C↔S | `signal` | to / from, data: `{gen, pc, sdp}`、`{gen, pc, candidate}` 或 `{gen, restart: true}` | 依成員 ID 轉送;只有同房間的成員之間可以互送 |
| C→S | `resume` | roomId, memberId, token, fresh, device, name | 斷線後回到房間;`fresh=true` 表示網頁重新整理過 |
| S→C | `resumed` | 同 `joined`(不含 token)+ fresh | 回到房間成功 |
| S→C | `resume-failed` | reason | `invalid`(房間或成員不存在、token 錯誤)、`too_many_attempts`、`replaced`(同一個成員在另一個分頁回來了) |
| C→S | `leave` | — | 離開房間 |
| C↔S | `ping` / `pong` | ts | 客戶端的保活檢查 |
| S→C | `error` | reason | 例如 `rate_limited`、`not_host`、`not_in_room`、`peer_offline` |

伺服器每 30 秒送 WebSocket ping,沒有回應的連線會被關閉。每條連線的訊息速率以 token bucket 限制(容量 60、每秒補 20)。

## 4. DataChannel 應用層協定

控制通道 `ctrl`(可靠、有序)上傳送 JSON:

| t | 欄位 | 說明 |
|---|---|---|
| `hello` | v, device, name, network, scenario, privacy, ek, cert | 每次連線打開後交換。`ek` 是 ECDH P-256 公鑰(base64,不支援時為 null),`privacy` 表示對方是否啟用隱私模式,`cert` 表示對方整個網頁共用同一張 DTLS 憑證(房間驗證碼的前提,見第 6 節)。畫面上的名字以對方在 `hello` 裡自己送的為準(經 DTLS 保護),不用伺服器轉來的 |
| `enc` | iv, ct | 加密後的訊息(見第 6 節)。解密後的內容是下面的 `text` |
| `text` | id, body, ts | 文字訊息(UTF-8 上限 60 KB)。雙方都支援加密時一律包在 `enc` 裡;收到明文 `text` 會被拒收 |
| `ack` | id | 收到文字後回覆,送出端以此計算送達時間,並把訊息移出重送佇列 |
| `ping` / `pong` | ts | 每 2 秒一次,量應用層 RTT |
| `bye` | reason | 主動中斷(離開房間、驗證碼不符)。收到 `sas_mismatch` 的 bye 時雙方都不會自動重連 |
| `file-*` | 見下方 | 檔案的控制訊息。和 `text` 一樣,雙方都支援加密時一律包在 `enc` 裡,收到明文會被拒收 |

收到的文字一律以 `textContent` 放進畫面(不使用 `innerHTML`);只有 `http:` / `https:` 網址會變成連結,並加上 `rel="noopener noreferrer"`。

### 檔案傳輸(第二階段)

**控制訊息**(在 `ctrl` 通道上,和文字訊息走同一個加密與排序機制):

| t | 方向 | 欄位 | 說明 |
|---|---|---|---|
| `file-offer` | 傳送 → 接收 | id, name, size, mime, chunk, resume | 詢問要不要接收。`id` 為 64-bit 隨機數;`chunk` 是區塊大小;`resume` 表示這是斷線後的重新詢問 |
| `file-accept` | 接收 → 傳送 | id, have | 同意接收,請從第 `have` 個區塊開始送。第一次為 0;續傳時是已收到的區塊數 |
| `file-reject` | 接收 → 傳送 | id, reason? | 拒絕。`reason` 為 `busy`(同時等待詢問的檔案太多)或 `too_large` 時是自動拒絕 |
| `file-progress` | 接收 → 傳送 | id, have | 每 250 ms 回報一次收到幾個區塊,傳送端用來顯示進度 |
| `file-done` | 接收 → 傳送 | id | 全部收齊 |
| `file-cancel` | 雙向 | id | 取消;收到一半的資料立即丟棄 |

**資料 frame**(在 `file` 通道上,一則 DataChannel 訊息 = 一個區塊):

```
 0      1               9              13
+------+---------------+---------------+-----------------------------------+
| flag | 傳輸 id (8 B) | 區塊編號 (4 B) | 資料                               |
+------+---------------+---------------+-----------------------------------+
flag = 1:明文;flag = 2:加密,資料 = IV (12 B) + AES-256-GCM 密文(含 16 B 驗證標籤)
加密時 AAD = 方向 AAD(見第 6 節)+ 前 13 bytes 的 header
```

```mermaid
sequenceDiagram
  autonumber
  participant A as 傳送端
  participant B as 接收端
  A->>B: file-offer(id, 檔名, 大小, 類型, 區塊大小)
  Note over B: 顯示檔案資訊,等使用者按「接受」<br/>(按下之前不傳任何資料)
  B->>A: file-accept(have = 0)
  loop 每個區塊(file 通道)
    A->>B: frame(id, 第 i 塊, 加密資料)
    Note over A: bufferedAmount > 4 MB 時暫停,<br/>等 bufferedamountlow(< 1 MB)
  end
  B-->>A: file-progress(have)…
  Note over A,B: 斷線 → 兩邊暫停(paused)<br/>Link 重建、重新交換 hello
  A->>B: file-offer(同一個 id, resume = true)
  B->>A: file-accept(have = 已收到的區塊數)
  loop 剩下的區塊
    A->>B: frame(id, 第 have 塊起…)
  end
  B->>A: file-done
```

**設計重點**:

- **接收前確認**:接收端收到 `file-offer` 只會顯示檔名、大小、類型與「接受 / 拒絕」;按下接受、送出 `file-accept` 之後,傳送端才開始讀檔與傳送。多人房間裡每一台各自詢問、各自傳送(每一對裝置一個 `FileSession`)。
- **區塊大小**:由 `RTCSctpTransport.maxMessageSize`(SCTP 單則訊息上限,已考慮對方的上限)決定:`min(64 KB, ⌊(上限 − 13 − 28) / 1 KB⌋ × 1 KB)`;不知道上限時用 16 KB。Chrome 與 Firefox 都是 64 KB。區塊大小在第一次詢問時決定,續傳時不變。開發時比較過 16 KB 區塊,在同一台電腦上整體速度約只有 64 KB 的一半到三分之一。
- **流量控制**:`send()` 不會阻擋,資料會先堆在瀏覽器的傳送緩衝區(`bufferedAmount`)。緩衝超過 4 MB 就暫停讀檔,等 `bufferedamountlow` 事件(門檻 1 MB)再繼續,另有 1 秒的保險計時器。這樣記憶體用量固定,也避免瀏覽器因緩衝過大關閉通道。檔案以 1 MB 為單位從磁碟讀入(`Blob.slice().arrayBuffer()`)。
- **一次傳一個**:同一條連線上的多個檔案依序排隊,所以每個檔案量到的速度是獨佔通道時的速度。
- **斷點續傳**:接收端只接受「剛好是下一個」的區塊(編號小於已收到數量的視為重送,直接丟棄;跳號時請傳送端從缺的地方重送),所以收到的資料一定從 0 開始連續。斷線時傳輸進入 `paused`;重連後傳送端對每個沒完成的檔案重送 `file-offer`,接收端認得這個 id,直接回 `file-accept { have }`,不用再按一次接受。已經結束的傳輸(完成、拒絕、取消)收到重複的 `file-offer` 時回覆對應的結果。斷線期間按的「取消」會在重連後補送通知;接收端在重連後 15 秒內沒等到對方接續,判定失敗。
- **網頁重新整理**:傳送端重新整理後,瀏覽器不再允許網頁讀取使用者之前選的檔案,接收端的檔案判定失敗(`sender_reloaded`)。接收端重新整理後,收到一半的資料隨網頁消失;傳送端偵測到對方的 epoch 變大(第 2 節),把檔案重設為新的詢問,從頭傳送。
- **接收端的儲存**:收到的區塊每 8 MB 合併成一個 `Blob`(瀏覽器可以把大的 Blob 放到磁碟),收齊後組成完整檔案,以 `application/octet-stream` 型別產生下載連結。因此單檔上限為 2 GB。
- **進度與速度**:接收端的進度 = 已收到的位元組;傳送端的進度 = 已離開傳送緩衝區的位元組(`已送出 − bufferedAmount`,且不小於接收端回報的量)。即時速度為最近 2 秒的平均,預估剩餘時間 = 剩餘位元組 / 即時速度。

## 5. 連線方式的判定

每 2 秒呼叫一次 `RTCPeerConnection.getStats()`:

1. 找 `type === 'transport'` 的統計,取 `selectedCandidatePairId`,得到正在使用的 candidate pair。(Firefox 沒有這個欄位,改找 `candidate-pair.selected === true`。)
2. 由 pair 的 `localCandidateId` / `remoteCandidateId` 找到兩端 candidate 的 `candidateType`。
3. 判定:

| 本機 / 對方 candidate | 顯示 | CSV `connection_type` |
|---|---|---|
| 任一方為 `relay` | 轉送(TURN relay) | `relay` |
| 兩方皆為 `host` | 直連 · 區域網路 | `direct` |
| 其他(`srflx`、`prflx` 組合) | 直連 · NAT 穿透 | `direct` |

本機 candidate 的 `protocol`(udp / tcp)與 `relayProtocol`(到 TURN 伺服器使用 udp / tcp / tls)也一併記錄。

### 直連優先、TURN 備援(ICE 的路徑選擇)

本系統沒有自己寫「先試直連,失敗再改 TURN」的邏輯,而是交給瀏覽器內建的 ICE(Interactive Connectivity Establishment,RFC 8445)處理:

1. **平行收集候選位址**:建立連線時,同時收集三類 candidate:本機位址(`host`)、經 STUN 查到的對外位址(`srflx`)、向 TURN 申請的轉送位址(`relay`)。每收集到一個就立刻經信令送給對方(trickle ICE)。
2. **平行測試**:雙方把自己與對方的 candidate 兩兩配對,同時送出 STUN 檢查封包,測試哪些組合能通。
3. **依優先順序選擇**:每個 candidate 依類型有優先值。RFC 8445 建議的 type preference 為 host 126、prflx 110、srflx 100、relay 0,所以多條路徑都能通時會選直連;只有所有直連組合都失敗,才會選中含 `relay` 的組合。

因此:

- **直連成功時**,資料完全不經過 TURN,沒有額外延遲,也不消耗 TURN 的資料流量。TURN 只會收到申請轉送位址時的少量控制封包。
- **直連失敗時**,不需要「等確定失敗後才開始連 TURN」:relay 候選從一開始就平行準備好,可以馬上接手,不會多出偵測失敗的等待時間。
- **不是永久的**:每次連線(包括每次自動重連)都重新跑一次 ICE,這次走 relay 不影響下次。同一次連線中如果網路改變(例如手機從 4G 切到 Wi-Fi),瀏覽器也可能改選更好的路徑,次數記錄在 `path_changes`。
- **走 relay 增加的延遲主要取決於 TURN 伺服器的位置**:資料路徑從 A→B 變成 A→TURN→B。TURN 架在台灣或鄰近地區時,增加的 RTT 較小;放在遠地(例如美國)時,跨洋來回可能增加上百毫秒。實驗時應記錄 TURN 伺服器所在的地區。

**隱私模式**會把 `iceTransportPolicy` 設成 `'relay'`:瀏覽器只收集 `relay` candidate,不收集也不送出 `host` / `srflx`,所以一定經過 TURN。這也是第 8 節「條件 C:強制 TURN」的實驗方式。

## 6. 安全設計

| 需求 | 實作 |
|---|---|
| 信令使用 HTTPS / WSS | 正式環境設 `FORCE_HTTPS=true`:HTTP 請求 308 轉址到 HTTPS、拒絕非 WSS 的 WebSocket 升級、送出 HSTS。前端依頁面協定自動選 `wss://`。 |
| 配對碼夠長且隨機 | 8 個字元,字元集 31 個(排除容易看錯的 0/O、1/I/L),以 `crypto.randomInt`(CSPRNG)產生。空間 31⁸ ≈ 8.5×10¹¹,約 39.6 bits。 |
| 幾分鐘後自動失效 | 預設 300 秒。有效期間內可以讓多台裝置加入(每台都要房主同意);房間滿了立即作廢;房主可以隨時重新產生,舊的立刻作廢。 |
| 限制猜錯次數 | 每個 IP 在 10 分鐘內最多猜錯 10 次,超過後即使猜對也拒絕,並告知多久後可以再試。錯誤訊息不區分「不存在」與「已過期」。重連用的 token 猜錯也計入同一個限制。 |
| 新裝置加入要房主同意 | 輸入正確配對碼只會進入 `pending`;房主看到對方的名字與裝置描述後按同意,伺服器才把它加入房間、轉送信令並發放 ICE 設定。90 秒沒回應自動拒絕。 |
| 防中間人(短驗證碼) | 見下方說明。整個房間只有一組「房間驗證碼」,n 台裝置每個人只要核對一次。 |
| 使用者名字 | 建立 / 加入房間前必須輸入,存在該裝置的 `localStorage`。前後端用相同規則清理:去掉控制字元、雙向文字控制字元(U+202E 等可以讓文字反過來顯示,用來假冒別人)與零寬空白,最多 20 字。名字一律以 `textContent` 顯示;**不寫進實驗紀錄**。 |
| 伺服器不儲存傳輸內容 | 內容只走 DataChannel(DTLS + 應用層加密);信令只轉送 SDP / candidate 白名單欄位,存在記憶體中,房間結束即刪除;實驗紀錄只存在使用者瀏覽器。 |
| 斷線重連的身分 | 進入房間時伺服器發給該成員一個 192-bit 隨機 token(只給本人,存在該分頁的 `sessionStorage`),重連時以常數時間比對。關掉分頁後 token 就消失。 |
| 隱私模式 | 見下方說明。 |
| 應用層端對端加密 | 見下方說明。 |
| 其他 | CSP(只允許同源腳本)、`X-Content-Type-Options`、`Referrer-Policy: no-referrer`、WebSocket Origin 檢查、訊息大小上限 64 KB、TURN 時效帳密。 |

**暴力猜測的成功機率**:攻擊者在配對碼有效的 5 分鐘內,每個 IP 最多試 10 次,猜中某一個房間的機率約 10 / 8.5×10¹¹ ≈ 1.2×10⁻¹¹;即使同時有 1,000 個房間,也只有約 1.2×10⁻⁸。就算猜中,房主還必須按同意才會連線。

**短驗證碼(SAS)的原理**:WebRTC 的 DataChannel 一定經過 DTLS 加密,SDP 裡的 `a=fingerprint` 是該裝置 DTLS 憑證的 SHA-256 雜湊,瀏覽器在握手時會檢查對方憑證是否符合。兩台裝置各自計算

```
兩邊都支援應用層加密時:
SAS = SHA-256("suichuan-sas-v2|" + sort(兩邊的 DTLS fingerprint) + "|" + sort(兩邊的 ECDH 公鑰)) 的前 32 bits mod 10⁶
否則:
SAS = SHA-256("suichuan-sas-v1|" + sort(兩邊的 DTLS fingerprint)) 的前 32 bits mod 10⁶
```

如果信令伺服器(或任何中間人)替換了 SDP,A 會看到 (A, M₁)、B 會看到 (M₂, B),兩邊的 6 位數幾乎不可能相同。v2 把加密公鑰也算進去,所以中間人就算想在 DataChannel 裡替換公鑰,兩邊的數字也會不同。使用者對照畫面上的數字,即可確認 DTLS 的另一端與加密金鑰都確實屬於對方。

**房間驗證碼(多人房間)**:上面的做法是「每一對裝置一組數字」,n 台裝置的房間有 n(n−1)/2 組,每個人要和其他 n−1 台各核對一次,6 台時每人要對 5 次、全部共 15 次。房間驗證碼把它改成**整個房間只有一組數字**。每台裝置把「自己」與「每一台已連上的裝置」各寫成一筆,排序後一起雜湊:

```
每一筆 = DTLS fingerprint | ECDH 公鑰(沒有時為 -)| 名字
自己那筆:自己的憑證指紋、自己的公鑰、自己的名字
其他裝置:這條連線實際看到的對方指紋(對方 SDP,DTLS 握手時瀏覽器驗證過)、對方在 hello 裡送來的公鑰與名字
房間驗證碼 = SHA-256("suichuan-room-sas-v1\n" + sort(所有筆).join("\n")) 的前 32 bits mod 10⁶
```

為什麼一組數字就夠:每台裝置整個網頁共用同一張 DTLS 憑證與同一組 ECDH 金鑰,所以「B 的指紋」對 A、C、D 來說都是同一個值,而 B 自己那筆一定是真的 B。如果 A–B 之間被中間人換掉,A 那份清單裡的「B」是攻擊者的 M₁,而 B 自己的清單裡是真的 B,兩台算出的數字就不同。攻擊者若把 B 對所有人都換成同一個 M₁,其他人之間會一致,但 B 自己仍然不同。歸納起來:**只要有任何一條連線被換掉,至少有一台裝置的數字和其他人不同**。因此「所有人的數字都相同」就代表沒有任何一條連線被攔截。核對時只要一個人唸出數字,其他人各自看自己的畫面,每個人只需要核對一次。名字也算進去,所以伺服器就算把某台的名字改掉,也會讓數字不一致。

| 情況 | 房間驗證碼的處理 |
|---|---|
| 有新裝置加入 | 清單多一筆,數字改變;畫面提示「請大家重新核對」(新裝置一定要有人核對過) |
| 有裝置離開 | 清單是原本已核對過的子集合,維持「已核對」 |
| 斷線重連 | 憑證與金鑰不變,數字不變 |
| 有人重新整理網頁 | 那台的憑證與金鑰換新,數字改變,需要重新核對 |
| 有裝置還在連線中 | 先顯示目前的數字,但不請大家核對,等連線完成(數字會再變一次) |
| 某一對連線失敗、或有裝置離線 | 不算在這組數字裡,畫面註明哪幾台沒有包含 |
| 有人按「有人不同」 | 該裝置中斷所有連線並離開房間(送出 `sas_mismatch` 的 `bye`,雙方都不會自動重連);其他人收到警告,之前的核對全部作廢 |
| 有任何一台無法共用 DTLS 憑證(瀏覽器不支援 `generateCertificate`,`hello` 的 `cert` 為 false) | 退回「每一對一組」的做法 |

紀錄中的 `sas_result` 欄位記錄使用者是否按了「大家都相同」(房間裡每一條連線都記為 `match`),`sas_scope` 記錄核對的是 `room`(房間驗證碼)還是 `pair`(一對一的備援做法)。

**房間驗證碼的取捨**:數字不同時,只知道「某處」被攔截,不知道是哪一條連線,所以處理方式是整個房間重新配對,而不是只斷掉其中一條。另外,房間驗證碼要求每個人都和同一組數字比對;如果有人沒有核對,就沒有涵蓋到他看到的那幾條連線,這點和一對一的做法相同。

**已知限制**:6 位數只有 10⁶ 種。主動的中間人可以在知道其中三個 fingerprint 後,不斷產生新憑證,直到碰撞出相同的 6 位數(期望約 10⁶ 次)。ZRTP 等協定用「先承諾雜湊、再揭露」(hash commitment)來防止這種攻擊。本原型沒有實作 commitment;20 秒的單次連線逾時讓這種即時暴力搜尋比較困難,但不能完全排除。這一點可以在報告中討論。

**應用層端對端加密**:

| 項目 | 做法 |
|---|---|
| 金鑰交換 | 每個網頁載入時以 Web Crypto 產生一組 ECDH P-256 金鑰(私鑰設為不可匯出),公鑰放在 `hello` 裡交換 |
| 金鑰推導 | ECDH 共享秘密 → HKDF-SHA-256(salt = 排序後的雙方公鑰,info 含送出者公鑰)→ 兩把 AES-256-GCM 金鑰,兩個方向各一把 |
| 加密 | 每則訊息隨機 96-bit IV;AAD = `suichuan-e2e-v1|sessionId|送出者 ID>接收者 ID`,訊息無法被搬到別的房間、別的方向,或反射回送出者 |
| 驗證 | 雙方公鑰算進驗證碼(上面的 v2) |
| 檔案區塊 | 每個區塊個別加密,隨機 IV;AAD 除了上面的方向資訊,還包含 frame header(傳輸 id + 區塊編號),所以區塊被調換順序、搬到別的檔案或 header 被竄改,解密都會失敗。接收端解密失敗時停止接收、通知對方取消,並在畫面上發出安全警告 |
| 降級防護 | 雙方都支援時,收到明文 `text`、明文 `file-*` 控制訊息或明文檔案區塊一律拒收;原本有加密、之後的 `hello` 卻沒有公鑰時,直接中斷連線 |
| 限制 | Web Crypto 只在**安全環境**(HTTPS 或 localhost)可用。用 `http://區網IP` 開啟時這一層會停用,畫面會標示「只有 DTLS 加密」;只要其中一方不支援,這一對就退回只有 DTLS |

為什麼 DTLS 已經加密了還要這一層:DTLS 的金鑰協商靠 SDP 裡的 fingerprint,而 SDP 由信令伺服器轉送。如果信令伺服器本身不可信(被入侵、或營運者有意監聽),它可以替換 fingerprint 成為中間人。應用層加密的金鑰雖然也在 DataChannel 裡交換,但公鑰被算進驗證碼,所以只要使用者核對過驗證碼,即使 DTLS 被中間人終結,內容仍然只有真正的對方解得開。另一個好處是將來若加入經伺服器轉送的備援通道(例如 WebSocket fallback),伺服器同樣讀不到內容。

**隱私模式**:一般模式下,ICE 會把本機的區網 IP(`host`)與公網 IP(`srflx`)送給對方,對方從 `chrome://webrtc-internals` 等工具就看得到。隱私模式把 `iceTransportPolicy` 設成 `'relay'`,瀏覽器只產生 TURN 的 relay candidate;程式另外再過濾一次 candidate 與 SDP,確保不送出非 relay 的位址。對方看到的只有 TURN 伺服器的位址。限制:

- 必須有 TURN 伺服器;伺服器沒設定 TURN 時,這個選項會停用。
- 隱藏的是「對其他裝置」的 IP。信令伺服器與 TURN 伺服器的營運者仍然看得到使用者的 IP(這是網路連線本身的限制)。
- 只影響自己送出的 candidate:對方沒開隱私模式時,自己仍然會看到對方的位址。
- 所有資料都經 TURN 轉送,延遲與 TURN 流量都會增加。

**關於 TURN 與加密**:TURN 轉送的是 DTLS 加密後的封包(其中的內容又經過應用層加密),TURN 伺服器讀不到內容。

**經 Cloudflare 快速通道對外(`npm run tunnel`)**:伺服器仍在本機執行,`cloudflared` 由本機主動連出到 Cloudflare,路由器不需要開放任何連接埠,外部只碰得到這一個網頁服務(`public/` 的靜態檔、三個唯讀 `/api`、`/ws` 信令)。Cloudflare 在邊緣終結 TLS,所以看得到信令內容(配對碼、SDP 裡的 IP 與 DTLS fingerprint),但 DataChannel 的內容不經過它;若它竄改 fingerprint,兩邊的驗證碼會不一致(下一段的限制除外)。這個模式自動設定:

- `HOST=127.0.0.1`:只接受本機連線。區網裝置無法繞過通道直接連線,也就無法自己填 `X-Forwarded-For` 冒充別的 IP;
- `TRUST_PROXY=1`:取 `X-Forwarded-For` 的最後一段(Cloudflare 看到的連線來源)當作使用者 IP,猜錯次數才會依 IP 分開計算。沒有這個設定時,所有經過通道的連線都來自 `127.0.0.1`,有人亂猜 10 次就會把所有人一起鎖住;
- `PUBLIC_URL=通道網址`:QR Code 用這個網址,WebSocket 的 Origin 檢查也接受它。

網址每次啟動隨機產生,關閉後即失效。

**網頁版端對端加密的根本限制**:加密與計算驗證碼的程式(`e2e.js`、`sas.js` 等)是伺服器在每次開啟網頁時送給瀏覽器的。如果伺服器被入侵,或替它處理 HTTPS 的反向代理 / CDN(例如 Cloudflare)被惡意控制,攻擊者可以直接換掉網頁程式,在加密之前就把內容送走,或讓畫面顯示假的驗證碼。驗證碼擋不住這種攻擊,因為它也是由同一份被換掉的程式計算的。這是所有網頁版端對端加密工具(包括 PairDrop、ShareDrop)共同的限制。安裝式 App 的程式由使用者事先安裝、更新經過簽章,才沒有這個問題。可能的緩解方式有:由瀏覽器擴充功能比對網頁程式的雜湊(例如 WhatsApp Web 的 Code Verify),或改成可安裝的 App。本原型都沒有實作。這一點可以在報告中討論。

**收到的檔案**:對方傳來的檔名與類型都不可信任,所以

- 檔名去掉控制字元與**雙向文字控制字元**(例如 U+202E 可以把 `gpj.exe` 顯示成看起來像 `exe.jpg`),換掉路徑分隔符號與 Windows 不允許的字元,去掉開頭的 `.`,限制 200 字;
- 下載用的 Blob 一律是 `application/octet-stream`,檔案只會被下載,不會被瀏覽器當成網頁或指令碼開啟;
- 只有 PNG / JPEG / GIF / WebP / AVIF / BMP 會以 `<img>` 顯示預覽(不含可以帶指令碼的 SVG),CSP 只允許 `blob:` 圖片;
- 檔案大小上限 2 GB、同時等待詢問的檔案最多 20 個,超過時自動拒絕;收到的區塊長度與檔案大小不符時中止。

## 7. 程式結構

| 檔案 | 職責 |
|---|---|
| `server/signaling.js` | `SignalingHub`:房間與成員、配對碼、同意流程、猜錯限制、重連 token、房主轉移、信令轉送。與網路層無關,可以單元測試。 |
| `server/index.js` | HTTP / HTTPS 伺服器、WebSocket 升級(Origin、HTTPS 檢查)、心跳、安全標頭、`/api/config`、`/api/qr`、`/api/health` |
| `server/ice.js` | 依設定產生 `iceServers`,含 coturn TURN REST API 時效帳密(HMAC-SHA1) |
| `scripts/tunnel.js` | `npm run tunnel`:啟動 `cloudflared` 快速通道、取得對外網址,再以 `HOST=127.0.0.1`、`TRUST_PROXY=1`、`PUBLIC_URL=通道網址` 啟動伺服器 |
| `public/js/signaling.js` | WebSocket 客戶端,含保活檢查(15 秒 ping、40 秒無回應判定斷線) |
| `public/js/link.js` | `Link`:與另一台裝置之間的連線。負責連線嘗試、斷線偵測與重建、`hello` 與金鑰交換、驗證碼、重送佇列與去重複 |
| `public/js/transfer.js` | `FileSession`:一條 Link 上的檔案收送。詢問 / 接受、分段、流量控制、逐區塊加密、斷點續傳、速度量測、檔名清理 |
| `public/js/peer.js` | `PeerSession`:一條 RTCPeerConnection 與兩條 DataChannel(控制、檔案)、trickle ICE、隱私模式的 candidate 過濾、定期讀取 stats |
| `public/js/e2e.js` | 應用層端對端加密(ECDH P-256、HKDF-SHA-256、AES-256-GCM) |
| `public/js/stats.js` | 從 `getStats()` 找出被選中的 candidate pair |
| `public/js/sas.js` | 房間驗證碼與一對一驗證碼(`crypto.subtle`;非安全環境改用 `sha256.js`) |
| `public/js/metrics.js` | 實驗紀錄(localStorage)、CSV 匯出、`SessionRecorder` |
| `public/js/main.js` | 畫面流程、房間狀態、信令重連 |

## 8. 實驗數據的量測方式

每台裝置各自記錄,一筆紀錄一列。`event` 欄位區分種類:

- `connection`:**每一次連線嘗試**(每一條 RTCPeerConnection)一筆。多人房間中,每一對裝置分開記錄;同一對裝置的第一次嘗試 `attempt = 1`,之後的重試或重連遞增。連線建立後寫入,之後每 10 秒與結束時更新。
- `text`:每則文字訊息。送出端在收到每一台的 `ack` 時各寫一筆(`direction=send`),接收端每則一筆(`direction=receive`)。
- `file`:每個檔案、每個方向一筆。傳送端在對方回報收齊(`file-done`)時寫入,接收端在收齊最後一個區塊時寫入;中途失敗或被取消時寫一筆 `success=0`。**不記錄檔名**。

| 欄位 | 意義與量測方式 |
|---|---|
| `record_id` | 紀錄編號(隨機) |
| `timestamp` / `local_time` | 寫入時間(UTC ISO 8601 / 裝置當地時間) |
| `session_id` | 伺服器在建立房間時產生;**同一個房間裡所有裝置的紀錄有相同的 session_id** |
| `member_id` / `peer_id` | 自己與對方在房間裡的成員 ID(前 8 碼)。兩台裝置的 CSV 合併時,用 `session_id` + 這兩欄對出同一對連線(A 的 `member_id` = B 的 `peer_id`) |
| `role` | 寫入當下自己是 `host`(房主)或 `guest` |
| `room_size` | 這次嘗試開始時房間裡的裝置數(含自己) |
| `scenario` | 使用者選的測試情境(S1–S4) |
| `local_network` / `remote_network` | 自己與對方選的網路類型(對方的值經由 `hello` 取得) |
| `local_device` / `remote_device` | 由 User-Agent 推得的「系統 · 瀏覽器」(使用者取的名字不記錄) |
| `connection_type` | `direct` 或 `relay`;以**連線建立後第一次** `getStats()` 的 candidate pair 判定(見第 5 節) |
| `local_candidate` / `remote_candidate` | 被選中的 candidate 類型:`host` / `srflx` / `prflx` / `relay` |
| `transport_protocol` | 本機 candidate 的協定(udp / tcp) |
| `relay_protocol` | 走 TURN 時,本機到 TURN 伺服器的協定(udp / tcp / tls) |
| `candidates_gathered` | 到連線結束前本機收集到的各類 candidate 數量,例如 `host:1 srflx:2 prflx:0 relay:2`。可用來判斷 STUN / TURN 是否可達。**注意**:同一個區域網路的測試中,host 路徑幾十毫秒內就連上,srflx 有時來不及出現或沒被收集到 |
| `setup_ms` | 第一次嘗試:從房主同意加入(雙方建立 Link)到 DataChannel `open`。包含經信令伺服器交換 SDP(約 2 次 WebSocket 來回)、ICE 收集與連通性檢查、DTLS 握手、SCTP 建立,**不含**等房主按同意的時間。之後的嘗試:從重建連線開始(offerer)或收到新的 offer(answerer)到 `open`。以 `performance.now()` 量測 |
| `attempt` | 同一對裝置的第幾次連線嘗試 |
| `is_reconnect` | 1 = 這對裝置之前已經連上過,這次是斷線後的重連;0 = 第一次連線(或第一次連線失敗後的重試) |
| `reconnect_trigger` | 這次嘗試的起因:`ice_failed`、`disconnected`(斷線 5 秒未恢復)、`channel_closed`、`peer_reloaded`(對方重新整理網頁)、`peer_request` / `peer_rebuild`(對方要求重建)、`peer_back`(對方的信令回來了)、`signaling_back`、`privacy_change`、`timeout`、`manual` |
| `outage_ms` | `connection`:只有重連才有,從**偵測到斷線**到重新打通的時間,也就是使用者實際感受到的中斷時間。`disconnected` 的情況從第一次變成 `disconnected` 開始算。`file`:傳輸期間因斷線暫停的總時間(沒斷過為空值) |
| `ice_rtt_ms` | `candidate-pair.currentRoundTripTime`(ICE consent check 的 RTT)每 2 秒取樣的平均。Firefox 不提供,會是空值 |
| `app_rtt_ms` | DataChannel 上 `ping` → `pong` 每 2 秒一次的平均;包含 SCTP / DTLS 與 JavaScript 處理時間,通常略大於 ICE RTT。文字紀錄中則是送出當下最近一次的值 |
| `payload_bytes` | 文字的 UTF-8 位元組數;檔案大小。都是加密前的明文大小 |
| `duration_ms` | `connection`:DataChannel open 到結束的連線時長;`text`(送出端):第一次送出到收到 `ack` 的時間,正常情況約等於一個 RTT 加上處理(與加解密)時間,斷線期間送出的訊息會包含中斷的時間;`file`:傳送端從送出第一個區塊到收到 `file-done`,接收端從收到第一個區塊到收齊。**包含**中途斷線的時間(另見 `outage_ms`),**不含**等對方按接受的時間(見 `wait_ms`) |
| `retries` | `text`(送出端):重連後重送的次數,0 = 一次送達;`file`:斷線後從中斷處接續的次數(加上對方重新整理網頁後從頭重傳的次數) |
| `avg_speed_mbps` | `file`:`payload_bytes × 8 / duration_ms / 1000`(Mbit/s,以明文大小計算,不含 frame header、加密與 SCTP / DTLS 的額外負擔)。扣掉斷線時間的實際傳輸速度可以用 `payload_bytes × 8 / (duration_ms − outage_ms) / 1000` 計算 |
| `wait_ms` | `file`:從詢問(傳送端送出 / 接收端收到 `file-offer`)到對方按下接受。是使用者的反應時間,不算傳輸效能 |
| `chunk_bytes` | `file`:這次傳輸的區塊大小(見第 4 節) |
| `max_stall_ms` | `file`:傳輸中最長多久沒有任何進度(不含斷線暫停的時間;重連後到第一個區塊送出 / 到達的等待會算進來)。傳送端以「離開傳送緩衝區的位元組」判斷,接收端以區塊到達判斷,所以兩邊數值可能不同 |
| `success` | 1 / 0。`connection` 失敗時 `failure_reason` 為 `timeout`(20 秒內沒連上)、`ice_failed`、`channel_closed`、`no_offer` 等;`text` 失敗為 `undelivered:原因`(對方離開房間前一直沒送達);`file` 失敗為 `rejected`、`cancelled_local` / `cancelled_remote`、`link_closed:原因`(傳到一半連線結束)、`sender_reloaded`、`no_resume`、`decrypt_failed`、`read_error` 等 |
| `end_reason` | 連線結束原因:`local_left`、`peer_left`、`channel_closed`、`ice_failed`、`disconnected`、`peer_reloaded`、`sas_mismatch`、`page_closed` 等 |
| `disconnect_count` | 這次嘗試期間 `connectionState` 變成 `disconnected` 的次數(網路切換、短暫中斷) |
| `path_changes` | 這次嘗試期間被選中的 candidate pair 類型改變的次數 |
| `sas_result` | `match`(使用者確認驗證碼相同)/ `mismatch` / `unchecked` |
| `sas_scope` | 使用者核對的是哪一種驗證碼:`room`(房間驗證碼,一組數字涵蓋整個房間)/ `pair`(一對一的備援做法)/ 空值(還沒核對)。0.5.0 新增 |
| `bytes_sent` / `bytes_received` | 被選中 candidate pair 的 `bytesSent` / `bytesReceived`:**酬載**位元組,不含 IP / UDP / TURN 標頭與 ICE 檢查封包 |
| `relay_bytes` | 走 relay 時 = `bytes_sent + bytes_received`,否則 0。這是**客戶端看到**經過 TURN 的流量。只有一邊走 relay 時,TURN 伺服器網卡的進+出流量約為 2 × `relay_bytes`(另加標頭);兩邊都走 relay 時會更多。精確的伺服器流量請以 coturn log 的 `usage:` 為準 |
| `turn_configured` | 這次連線時伺服器是否有提供 TURN(1 / 0) |
| `privacy_mode` / `remote_privacy` | 自己 / 對方是否啟用隱私模式(強制 relay) |
| `e2e` | 這一對是否啟用應用層端對端加密(1 / 0;空值代表還沒交換完 `hello`) |
| `browser_net_api` | Network Information API:`type=`(只有 Android Chrome 提供 wifi / cellular)、`eff=`(**依頻寬估計的等級**,桌機用 Wi-Fi 也可能是 `4g`,不代表真的是 4G) |
| `app_version` | 程式版本(第三階段為 `0.3.0-phase3`,加入檔案後為 `0.4.0-phase2`,加入名字與房間驗證碼後為 `0.5.0`) |

**被中止的嘗試**:如果一次嘗試還沒連上,就因為對方剛好離線、對方重新整理網頁、自己離開房間、或被較新的嘗試取代而結束,仍然會寫一筆 `success=0` 的紀錄(`failure_reason` 為 `peer_offline`、`peer_reloaded`、`replaced` 等),但「實驗紀錄」頁面的統計不把它們算成失敗(清單見 `metrics.js` 的 `ABORT_REASONS`)。用 CSV 分析時也建議排除這些原因。檔案也一樣:被拒絕、被取消、對方重新整理網頁,或因為上述原因結束連線(例如 `link_closed:local_left`)的,不算傳輸失敗(見 `isFileAbort`)。頁面上的「檔案平均速度」是所有成功檔案的「總位元組 / 總時間」,大檔案的權重較大。

### 建議的實驗步驟

1. 兩台裝置打開網頁,在「連線與實驗設定」選好**各自的網路類型**與**同一個測試情境**(兩邊情境不同時畫面會提醒)。
2. 每個情境重複建立連線 N 次(例如 10 次),每次互傳幾則文字、對照驗證碼,再離開房間。
3. 測完後兩台裝置都匯出 CSV,用 `session_id` + `member_id` / `peer_id` 合併。
4. 分析方向:
   - 各情境的 `connection_type` 比例(直連成功率)與 `success` 比例(只看 `attempt = 1`);
   - `setup_ms`、`ice_rtt_ms` 在直連與轉送之間的差異;
   - `candidates_gathered` 中是否有 `srflx`(STUN 可達)與 `relay`(TURN 可達);
   - `disconnect_count` 與網路類型(行動網路)的關係。

### 建議的實驗:連線穩定度與自動重連

用來回答「網路變動時,連線能不能自己恢復、要中斷多久」:

1. 兩台裝置連上後,在手機上依序做:關閉 Wi-Fi(改走 4G/5G)→ 等重連成功 → 打開 Wi-Fi → 開飛航模式 10 秒再關閉。每個動作之間互傳一則文字。
2. 也可以在電腦上重新整理網頁,測「網頁重新整理後回到房間」。
3. 分析 `is_reconnect = 1` 的紀錄:
   - 重連成功率(`success`)與 `reconnect_trigger` 的分布;
   - `outage_ms`(使用者感受到的中斷時間)依觸發原因、網路類型的差異;
   - 重連前後 `connection_type` 是否改變(例如從 Wi-Fi 的直連變成 4G 的轉送);
   - `text` 紀錄中 `retries > 0` 的訊息是否最後都送達(`success = 1`)。

開發時用兩個分頁測得:主動關閉 DataChannel 後的重建約 10–20 ms 完成;分頁導向別的網頁約 10 秒後回來,`outage_ms` ≈ 9.8 秒(幾乎都是離開的時間),期間送出的訊息在回來後自動送達。真實網路切換時,偵測斷線本身就需要數秒(`disconnected` 後再等 5 秒,或等瀏覽器判定 `failed`),實際數值要以實驗為準。

### 建議的實驗:檔案傳輸速度與斷點續傳

用來回答「不同網路情境、直連與轉送,實際能傳多快;傳到一半斷線,能不能接著傳完」:

1. 準備幾個固定大小的測試檔(例如 1 MB、10 MB、100 MB;可以用 `fsutil file createnew test100.bin 104857600` 在 Windows 產生)。小檔案的 `duration_ms` 主要反映延遲,大檔案才反映頻寬,所以至少要有一個 100 MB 以上。
2. 每個情境、每種大小各傳 N 次(例如 5 次),兩邊都匯出 CSV。
3. 條件 B(直連優先)與條件 C(強制 TURN)各做一輪,就能比較同一情境下直連與轉送的速度,以及傳一個檔案 TURN 伺服器多了多少流量(看同一條連線 `connection` 紀錄的 `relay_bytes`,或 coturn 的 `usage:`)。
4. 斷點續傳:傳 200 MB 以上的檔案時切換手機的網路(Wi-Fi ↔ 4G/5G),觀察 `retries`、`outage_ms`,以及最後的 `success`。
5. 分析 `event = file` 的紀錄:
   - `avg_speed_mbps` 依情境、`connection_type`、`payload_bytes` 的分布(箱形圖);
   - 扣掉中斷時間的速度 `payload_bytes × 8 / (duration_ms − outage_ms) / 1000`;
   - `retries > 0` 的檔案是否都 `success = 1`,`outage_ms` 與檔案的 `max_stall_ms` 有多長;
   - `e2e = 1` 與 `e2e = 0`(用 `http://區網IP` 開啟)的速度差異,即應用層加密的成本。

### 建議的實驗條件:比較有無 TURN

同一組情境分成三種條件各測一輪,就能把「純 P2P 能做到什麼」與「TURN 帶來的改善和代價」分開:

| 條件 | 設定方式 | 能回答的問題 |
|---|---|---|
| A 純 P2P | 伺服器不設定 TURN(CSV 中 `turn_configured=0`) | 各情境只靠直連(`host` / `srflx`)的成功率 |
| B 直連優先 + TURN 備援 | 設定 TURN(`turn_configured=1`),即系統的正常模式 | 條件 A 失敗的連線有多少被 TURN 救回;直連成功時,`setup_ms` 是否因為多準備了 relay 候選而改變 |
| C 強制 TURN | 設定 TURN,並在兩台裝置都打開「隱私模式」(`privacy_mode=1`) | 同一情境下直連與轉送在 `setup_ms`、`ice_rtt_ms`、傳輸速度上的差異,以及 TURN 伺服器的流量 |

分析時用 `turn_configured` 區分條件 A / B,用 `privacy_mode` 區分條件 C。條件 B 中 `connection_type=relay` 的比例,就是該情境「需要 TURN 的比例」。

**研究假設(需要由實驗驗證)**:

| 情境 | 條件 A(無 TURN)的預期 | 理由 |
|---|---|---|
| S1 同一個 Wi-Fi | 幾乎都成功(`host`) | 不需要穿越 NAT。但若 Wi-Fi 開啟「用戶隔離」(client / AP isolation,常見於校園與公共 Wi-Fi),同一個 Wi-Fi 的裝置無法互連,可能失敗 |
| S2 家裡 Wi-Fi ↔ 4G/5G | 不一定,可能經 `srflx` 成功 | 家用路由器的 NAT 通常較寬鬆;結果取決於電信商的 NAT 行為 |
| S3 校園網路 ↔ 4G/5G | 失敗率可能偏高 | 開發時觀察到校園網路的位址對應會隨目的地改變(見下一小節),打洞不易成功 |
| S4 4G/5G ↔ 4G/5G | 成功率可能偏低 | 兩端都在電信商的 NAT(CGNAT)之後 |

### 開發時觀察到的現象(可寫進 Discussion)

在開發用的網路(172.16.x.x 私有位址)上,同一個本機 UDP 位址送到 `stun.l.google.com` 與 `stun.cloudflare.com`,得到的 server-reflexive 位址落在**兩個不同的對外 IP**。這表示 NAT 的位址對應會因目的地而改變(Endpoint-Dependent Mapping,行為類似 Symmetric NAT)。在這種 NAT 後面,對方從 STUN 得知的位址不一定能用來連進來,所以 P2P 打洞容易失敗、必須改走 TURN。手機的 4G/5G 通常位於電信商的 CGNAT 之後,情況類似。這可以解釋為什麼「校園網路 ↔ 4G/5G」這類情境需要 TURN。

**新連線一開始的停頓**:在同一台電腦(Windows、Chromium)的兩個分頁之間傳 150 MB,沒有停頓時約 20 MB/s(含應用層加密)。但在**剛建立的連線**上馬上大量傳送時,常在傳了約 3 MB 後停頓 4–6.5 秒,之後恢復全速;傳到一半主動斷線、重連後接續時也一樣。停頓期間傳送端的 `bufferedAmount` 完全不動,接收端每約 415 ms 才收到一個 64 KB 區塊,而接收端的主執行緒沒有忙碌(沒有 long task)。這符合 SCTP 在掉封包後靠重傳逾時(RTO)慢慢恢復的樣子:同一台電腦上往返時間接近 0,慢啟動(slow start)的擁塞視窗成長太快、超出緩衝而掉封包。已經經歷過一次這種停頓的連線,之後再傳就不會停頓(擁塞門檻已經調低)。把應用層緩衝從 4 MB 降到 512 KB 沒有改善;改用 16 KB 區塊整體反而更慢(約 6 MB/s)。這是瀏覽器內建 SCTP 的行為,網頁程式無法直接控制。`max_stall_ms` 欄位就是為了在真實網路上觀察這個現象而加的:同樣的停頓在有實際頻寬瓶頸的網路上是否也會發生、發生時多長。

## 9. 測試

`npm test` 執行 `node:test` 單元測試(39 項):

- 信令伺服器:建立、加入、同意 / 拒絕、只有房主能同意、多人加入、房間上限、配對碼過期與重新產生、猜錯限制、加入要求逾時、斷線後用 token 回到房間(含 epoch)、token 錯誤計入猜錯限制、離線太久被移出、房主轉移、房間關閉、信令欄位白名單;
- 純 JS SHA-256 與 Node.js `crypto` 結果一致(包含區塊邊界長度);
- SAS:兩邊結果相同,fingerprint 或加密公鑰被替換時不同;
- 端對端加密:雙向加解密、反射、竄改、換房間、中間人金鑰都會失敗;
- 隱私模式的 SDP 過濾;CSV 跳脫與公式注入防護;紀錄摘要的重連統計;coturn 時效帳密;
- 檔案(`test/transfer.test.js`):區塊大小選擇、frame 編解碼、檔名與 MIME 清理、速度計、區塊加密的 AAD 綁定(換區塊編號、換檔案、竄改、反射都會失敗)。另外用假的 DataChannel(有 `bufferedAmount` 與 `bufferedamountlow`)讓兩個 `FileSession` 互傳:10 MB 傳完內容一致且緩衝不超過上限;加密下傳到一半斷線、重連後接續,內容一致且 `retries = 1`;拒絕、傳送中取消、斷線時取消(重連後才通知);對方重新整理網頁(傳送中的重傳、接收中的失敗);竄改區塊與明文降級被拒絕;空檔案;紀錄摘要的檔案統計。

端對端測試:在 Chromium 瀏覽器中以三個分頁完成:

- 三台 mesh 連線(皆為 host/host 直連),端對端加密啟用,群發文字全部送達;
- 名字與房間驗證碼(0.5.0,三個獨立的瀏覽器環境):沒填名字不能建立房間;掃 QR Code 但沒有名字時停在首頁、不送出加入要求;房主的加入要求顯示名字與裝置;兩台、三台時**每台的房間驗證碼都相同**,且不再顯示一對一的驗證碼;第三台加入後數字改變並要求重新核對;訊息、檔案、系統訊息都用名字;紀錄的 `sas_scope = room` 且不含名字;有人按「有人不同」後其他人收到警告、核對狀態作廢;
- 關閉 P2P 資料通道 → 自動重建,驗證碼不變;
- 一台離開網頁 → 其他人顯示「對方離線」、這段時間送出的訊息排入佇列 → 回到網頁後自動回到房間並收到訊息;
- 中斷信令 WebSocket → 自動重連,P2P 不受影響;
- 房主離開 → 房主身分轉移;回報驗證碼不同 → 雙方中斷且不重連;
- 一台用 `http://區網IP`(非安全環境)開啟 → 這一對退回只有 DTLS 加密,v1 驗證碼兩邊一致;
- 檔案(兩個分頁,端對端加密):接收端出現詢問卡片,按接受後才開始傳;120 MB 與 60 MB 的檔案傳到 30% 時關閉 P2P 資料通道 → 連線約 10 ms 內重建、檔案從中斷處接續,收到的檔案大小與 SHA-256 和原檔完全相同,紀錄為「成功(接續 1 次)」;PNG 圖片顯示預覽;主控台與伺服器沒有錯誤。

## 10. 與現有網頁傳輸工具的比較(相關研究)

「免安裝、免登入、跨平台、不同網路也能傳」這幾點相對於 AirDrop、Windows「連結至手機」、LocalSend 等需要特定系統或安裝 App 的工具成立。但**同樣以瀏覽器 + WebRTC 實作的工具已經具備這些特性**,其中最主要的是 PairDrop 與 ShareDrop。因此本專題與它們的差異,不在「能不能用瀏覽器跨網路傳」,而在安全設計、內容是否經過伺服器,以及量測能力。

| | 隨傳(本專題) | PairDrop | ShareDrop |
|---|---|---|---|
| 同網路自動發現 | 沒有,一律用配對碼 | 有 | 有(以相同對外 IP 判斷) |
| 跨網路怎麼連 | 8 碼配對碼 / QR Code,5 分鐘失效,限制猜錯次數;一個房間最多 6 台 | 6 位數碼 / QR Code **永久配對**;另有 5 個字母的臨時「公開房間」 | 舊版用房間網址;現版用 6 位數碼 / QR Code 連結,保持 30 天 |
| 要不要同意 | 每台裝置都要房主同意才加入 | 收檔前要按接受(配對時要不要同意,文件沒寫) | 連結裝置時要確認 |
| 直連失敗時 | 改走 TURN 轉送(需自行架設);斷線自動重連 | 自動經官方 TURN 轉送;自架時可開 WebSocket fallback | **不轉送**,改給上傳連結(檔案存在 LimeWire 3 天) |
| 內容會不會經過伺服器 | 不會(TURN 只轉送加密後的封包) | 走 WebRTC / TURN 時不會;WebSocket fallback 會經過伺服器(是否加密,文件沒寫) | 上傳連結會存在伺服器 |
| 防中間人驗證 | 由所有裝置的 DTLS 指紋與加密公鑰算出一組 6 位數房間驗證碼,大家對照;另有應用層端對端加密 | 沒有。FAQ 寫明仍需「信任 PairDrop 伺服器」,驗證機制列為未來計畫(issue #180) | 沒有 |
| 隱藏 IP | 隱私模式(強制 TURN) | 沒有說明 | 沒有 |
| 能傳什麼 | 文字 / 網址、檔案(可一次多個,每個各自詢問;斷線後從中斷處續傳) | 檔案、多個檔案(打包成 ZIP)、文字 | 檔案 |
| 連線數據 | 連線方式、建立時間、RTT、重連中斷時間、檔案傳輸速度與停頓、TURN 流量,可匯出 CSV | 沒有提供 | 沒有提供給使用者 |
| 其他 | — | PWA、系統分享選單、CLI、Docker 自架 | 已被 LimeWire 收購;GitHub 上的舊版寫明維持現狀;舊版以 Firebase 做信令 |
| 授權 / GitHub 星數 | — | GPL-3.0 / 約 1.2 萬 | MIT / 約 1.08 萬 |

### 本專題的差異點

1. **配對安全可以驗證**:會過期的配對碼、猜錯次數限制、每台裝置都要房主同意,再加上由 DTLS 指紋與加密公鑰算出的房間驗證碼(第 6 節;n 台裝置每人只要核對一次,而不是 n−1 次)。使用者不需要信任信令伺服器;PairDrop 的 FAQ 自承缺少這一塊。
2. **內容完全不經過伺服器,而且多一層加密**:只走 WebRTC DataChannel,TURN 也只能轉送密文;支援的環境下再加一層應用層端對端加密。PairDrop 的 WebSocket fallback 與 ShareDrop 的上傳連結,都會讓內容經過或存放在伺服器。
3. **不做自動發現**:以「相同對外 IP」判斷同一網路(ShareDrop 明寫的做法)在校園這類大量使用者共用對外 IP 的網路中,可能讓陌生人互相看見;反過來,若校園 NAT 對不同目的地使用不同對外 IP(第 8 節的觀察),同一間教室的裝置也可能互相看不到。後者是推測,可另外設計實驗驗證。
4. **內建量測**:每次連線、重連與傳輸都記錄連線方式、建立時間、RTT、中斷時間、TURN 流量並可匯出,可直接用來分析不同網路情境的連線行為與穩定度;另外兩者都沒有提供。

### 本專題的不足

- 功能成熟度較低:沒有永久配對、PWA、系統分享選單;不能直接傳資料夾;接收端要把整個檔案放在記憶體裡(單檔上限 2 GB)。
- PairDrop 自帶 TURN 伺服器,跨網路可直接使用;本專題需要自行架設或申請 TURN。
- 多人房間採 mesh,人數一多,每台裝置的連線數與上傳流量都會增加,不適合大型群組。

### 以 PairDrop 作為對照組

在相同測試情境下使用 PairDrop,並在 Chrome 開啟 `chrome://webrtc-internals`,可以看到它被選中的 candidate pair 類型(host / srflx / relay),與本專題的 `connection_type` 對照。

資料來源(2026-12-02 查閱):[PairDrop GitHub README 與 FAQ](https://github.com/schlagmichdoch/PairDrop)、[ShareDrop GitHub README](https://github.com/szimek/sharedrop)、[sharedrop.io](https://www.sharedrop.io/)。PairDrop 的自架說明頁(docs/host-your-own.md)當天無法讀取;PairDrop 文件沒有說明同網路裝置的發現方式,所以表中沒有寫它的判斷依據。
