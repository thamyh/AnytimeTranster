---
theme: default
title: 隨傳 — 打開同一個網頁,裝置之間直接互傳
info: 網際網路應用研究 期末報告(約 10 分鐘)
author: 報告人
colorSchema: light
aspectRatio: 16/9
canvasWidth: 980
fonts:
  sans: Geist, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei"
  mono: Geist Mono
  provider: none
transition: fade
drawings:
  persist: false
layout: default
class: cover
---

<div class="cover-grid">
<div>
  <div class="mark"><img src="/icon.svg" alt="" />網際網路應用研究 · 期末報告</div>
  <h1 class="cover-title">隨傳</h1>
  <p class="cover-sub">打開同一個網頁,裝置之間直接互傳<br />不用安裝、不用登入,內容不經過伺服器</p>
  <dl class="cover-meta">
    <dt>技術</dt><dd>WebRTC DataChannel · STUN / TURN · Node.js 信令伺服器</dd>
    <dt>報告人</dt><dd>＿＿＿＿＿＿</dd>
  </dl>
</div>
<div class="phone"><img src="/screens/phone-home.png" alt="隨傳的手機首頁" /></div>
</div>

<!--
[約 0:20]
大家好,我報告的專題叫「隨傳」。

它是一個網頁:兩台裝置打開同一個網址,輸入配對碼,就能直接互傳文字和檔案。不用安裝 App、不用登入帳號,而且內容不會經過伺服器。

右邊是手機打開的首頁。接下來大概十分鐘,我會講它怎麼做、怎麼確保安全,以及接下來要怎麼用實驗驗證。
-->

---

# 把手機的檔案傳到筆電,現在多半要繞一圈雲端

<div class="cols cols-2">
<div>
  <h2>常見做法的問題</h2>
  <div class="ledger rows" style="margin-bottom:18px">
    <div><h3>傳給自己的 LINE、Email</h3><p class="small muted" style="margin:0">內容經過第三方伺服器,常被壓縮、有大小限制</p></div>
    <div><h3>AirDrop、Quick Share</h3><p class="small muted" style="margin:0">綁定作業系統;蘋果和 Windows 之間就傳不了</p></div>
    <div><h3>雲端硬碟、隨身碟</h3><p class="small muted" style="margin:0">要登入或要帶東西,傳一個小檔也很麻煩</p></div>
  </div>
  <p style="margin:0"><strong>目標:</strong>打開網頁就能傳,內容只在裝置之間走;<br />一邊 Wi-Fi、一邊 4G/5G 也要連得上。</p>
</div>
<div>
  <h2>三個研究問題</h2>
  <div class="ledger rows">
    <div><p class="label">RQ1 · 連得上嗎</p><p style="margin:2px 0 0">在不同的網路組合下,裝置之間<strong>直連的成功率</strong>有多少?什麼時候一定要靠 TURN 轉送?</p></div>
    <div><p class="label">RQ2 · 斷了能接上嗎</p><p style="margin:2px 0 0">切換網路或短暫斷線後,<strong>多久能恢復</strong>?傳到一半的檔案能不能接著傳?</p></div>
    <div><p class="label">RQ3 · 能不能信任</p><p style="margin:2px 0 0">不信任伺服器的前提下,使用者怎麼<strong>確認沒有被中間人攔截</strong>?</p></div>
  </div>
</div>
</div>

<!--
[約 0:50]
先講動機。現在要把手機裡的檔案傳到筆電,很多人會傳給自己的 LINE 或寄 Email。這樣內容會經過別人的伺服器,照片還常被壓縮。AirDrop 很方便,但只限蘋果;Windows 和 iPhone 之間就傳不了。

所以我的目標是:打開同一個網頁就能傳,內容只在裝置之間直接傳,而且一邊用 Wi-Fi、一邊用行動網路也要連得上。

做這個系統的同時,我想回答三個問題:
第一,不同網路之下直連到底成功率多少,什麼時候一定需要 TURN 轉送伺服器;
第二,網路切換或斷線之後,多久能恢復,檔案能不能續傳;
第三,如果不信任伺服器,使用者要怎麼確定沒有被中間人攔截。
-->

---

# 伺服器只負責介紹,內容走裝置之間的直連

<div class="lanes">
  <div class="dev" style="grid-row:1 / 4; grid-column:1"><span class="ic-phone"></span>手機 A</div>
  <div class="dev" style="grid-row:1 / 4; grid-column:3"><span class="ic-laptop"></span>筆電 B</div>

  <div class="lane sig" style="grid-row:1; grid-column:2"><span class="node">信令伺服器<small>Node.js + WebSocket</small></span></div>
  <div class="desc" style="grid-row:1"><strong>只傳「怎麼連」</strong>:配對碼、房主同意、SDP、ICE 候選位址。不碰檔案與訊息,房間結束就刪除。</div>

  <div class="lane p2p" style="grid-row:2; grid-column:2"><span class="node ink">DataChannel 直連<small>DTLS + 應用層加密</small></span></div>
  <div class="desc" style="grid-row:2"><strong>內容只走這條。</strong>連線前先問 STUN「我的對外位址是什麼」,ICE 再挑出打得通的組合。</div>

  <div class="lane relay" style="grid-row:3; grid-column:2"><span class="node warn">TURN 轉送<small>直連失敗時才用</small></span></div>
  <div class="desc" style="grid-row:3"><strong>備援路徑。</strong>TURN 轉送的是加密後的封包,看不到內容。</div>
</div>

<p class="small muted" style="margin-top:20px">3 台以上:每一對裝置各建一條連線(mesh),n 台共 n(n−1)/2 條;一個房間最多 6 台,也就是 15 條。</p>

<!--
[約 0:50]
這是整體架構。左右兩邊是兩台裝置,中間是它們之間的三種路徑。

第一條是信令伺服器,用 Node.js 和 WebSocket 寫的。它只負責「介紹」:處理配對碼、讓房主同意,然後幫兩邊交換連線需要的資訊,也就是 SDP 和 ICE 候選位址。檔案和訊息完全不經過它。

第二條是真正傳內容的路:WebRTC 的 DataChannel 直連。連線前,瀏覽器會先問 STUN 伺服器自己的對外 IP 是什麼,ICE 再去測試哪一組位址打得通。

第三條是備援:如果直連打不通,就改由 TURN 伺服器轉送。TURN 轉送的是加密後的封包,所以它也看不到內容。

三台以上的時候,每一對裝置各建一條連線,也就是 mesh。最多 6 台,共 15 條連線。
-->

---

# 配對碼加上房主同意,才會開始建立連線

<div class="cols cols-shot center-y">
<div>
<ol class="steps">
  <li>房主建立房間,伺服器發出 <strong>8 碼配對碼</strong>與 QR Code,5 分鐘後失效</li>
  <li>另一台裝置輸入配對碼,或直接用相機掃 QR Code</li>
  <li class="is-gate">房主看到對方的名字與裝置,<strong>按「同意」</strong>才放行</li>
  <li>伺服器轉交 SDP offer / answer 與 ICE 候選位址</li>
  <li>ICE 測試各組位址,選出打得通的路徑</li>
  <li>DataChannel 開通 → 交換加密公鑰 → 畫面顯示房間驗證碼</li>
</ol>
<p class="small muted" style="margin:6px 0 0 40px">第 3 步之前,伺服器不會把任何連線資訊交給對方。</p>
</div>
<div class="pair-shots">
  <figure>
    <div class="phone" style="width:156px"><img src="/screens/phone-host.png" alt="手機上的配對碼與 QR Code" /></div>
    <figcaption class="caption">① 房主的配對碼</figcaption>
  </figure>
  <figure>
    <img class="shot" src="/screens/approve-dialog.png" alt="房主畫面上的同意視窗" style="width:220px" />
    <figcaption class="caption">③ 有人要加入,房主決定</figcaption>
  </figure>
</div>
</div>

<!--
[約 0:45]
配對流程有六步。

房主按「建立房間」,伺服器發一組 8 碼的配對碼和 QR Code,五分鐘後失效,就是右邊手機畫面這個。另一台輸入配對碼或直接掃 QR Code。

重點在第三步:輸入正確的配對碼還不夠,房主會看到「有裝置要求加入」,顯示對方的名字和裝置,房主按同意才會放行。在這之前,伺服器不會把任何連線資訊交給對方。

之後伺服器幫兩邊交換 SDP 和 ICE 候選位址,ICE 找到能通的路徑,DataChannel 就打開了。打開後兩邊交換加密公鑰,畫面上出現房間驗證碼,這個等一下會講。
-->

---

# 直連優先,打不通才交給 TURN 轉送

<table>
  <thead>
    <tr><th style="width:14%">候選類型</th><th>位址從哪裡來</th><th class="r" style="width:13%">優先權</th><th style="width:26%">畫面上顯示</th></tr>
  </thead>
  <tbody>
    <tr><td class="mono">host</td><td>裝置自己的網卡,也就是區網 IP</td><td class="r mono">126</td><td><span class="pill pos">直連 · 區域網路</span></td></tr>
    <tr><td class="mono">srflx</td><td>STUN 看到的對外 IP:port,靠 NAT 打洞連進來</td><td class="r mono">100</td><td><span class="pill pos">直連 · NAT 穿透</span></td></tr>
    <tr><td class="mono">relay</td><td>TURN 伺服器分配的轉送位址</td><td class="r mono">0</td><td><span class="pill warn">轉送(TURN relay)</span></td></tr>
  </tbody>
</table>

<div class="cols cols-2" style="margin-top:22px">
  <div class="panel">
    <h3>ICE 怎麼選</h3>
    <p class="small" style="margin:0">兩邊把所有候選位址配對、同時測試,依優先權選最好的一組。relay 的優先權是 0,<strong>只有直連全部失敗時才會被選中</strong>。</p>
  </div>
  <div class="panel">
    <h3>隱私模式</h3>
    <p class="small" style="margin:0">設定 <code>iceTransportPolicy: 'relay'</code>,只產生 relay 候選,其他裝置看不到你的 IP。代價是延遲變高、佔用 TURN 流量。</p>
  </div>
</div>

<p class="tiny muted" style="margin-top:14px">優先權為 RFC 8445 建議的 type preference;另有 prflx(連線途中才發現的位址)為 110。</p>

<!--
[約 0:50]
ICE 會收集三種候選位址。

host 是裝置自己網卡上的區網 IP,同一個 Wi-Fi 時就用它。
srflx 是 STUN 看到的對外位址,不同網路時靠 NAT 打洞連進來。
relay 是 TURN 伺服器上的轉送位址。

ICE 會把兩邊所有位址配對、同時測試,依優先權挑最好的。relay 的優先權是 0,所以只有直連全部失敗時才會用 TURN,這就是「直連優先、TURN 備援」。右邊那欄是網頁上實際顯示的標籤,使用者可以看到自己現在走哪一種。

另外有一個隱私模式:把 iceTransportPolicy 設成 relay,只走 TURN,其他裝置就看不到你的 IP,代價是延遲比較高。這個模式也剛好可以當作實驗裡「強制轉送」的對照組。
-->

---

# 三層防護:配對碼猜不到、內容看不到、金鑰換不掉

<div class="ledger cols-3" style="grid-template-columns:repeat(3,1fr)">
  <div>
    <h2>猜不到</h2>
    <p class="label">5 分鐘內猜中某個房間的機率</p>
    <p class="figure sm">≈ 1.2×10⁻¹¹</p>
    <ul class="small">
      <li>8 碼、31 種字元,約 39.6 bits</li>
      <li>5 分鐘失效</li>
      <li>同一個 IP 10 分鐘內最多猜錯 10 次</li>
      <li>猜中了,房主還要按同意</li>
    </ul>
  </div>
  <div>
    <h2>看不到</h2>
    <p class="label">加密層數</p>
    <p class="figure sm">2 層</p>
    <ul class="small">
      <li>WebRTC 本身的 DTLS</li>
      <li>應用層:ECDH P-256 → HKDF-SHA-256 → AES-256-GCM,每個方向一把金鑰</li>
      <li>每個檔案區塊各自加密</li>
      <li>收到明文一律拒收,防止降級</li>
    </ul>
  </div>
  <div>
    <h2>換不掉</h2>
    <p class="label">整個房間核對的數字</p>
    <p class="figure sm">6 位數 × 1 組</p>
    <ul class="small">
      <li>DTLS 指紋 + 加密公鑰 + 名字一起雜湊</li>
      <li>任何一條連線被中間人換掉,至少一台的數字會不同</li>
      <li>伺服器偷改名字也會被發現</li>
    </ul>
  </div>
</div>

<p class="small muted" style="margin-top:16px">為什麼 DTLS 之外還要一層:DTLS 的指紋放在 SDP 裡,而 SDP 由信令伺服器轉送。伺服器若不可信,它可以換掉指紋當中間人。</p>

<!--
[約 0:50]
安全設計可以濃縮成三句話。

第一,猜不到。配對碼 8 碼、31 種字元,大約 39.6 bits;五分鐘就失效;同一個 IP 十分鐘只能猜錯十次。算下來五分鐘內猜中某個房間的機率大約 10 的負 11 次方。就算猜中了,房主還是要按同意。

第二,看不到。WebRTC 本來就有 DTLS 加密,我再加一層應用層加密:用 ECDH 交換金鑰,HKDF 推導,AES-256-GCM 加密,每個方向一把金鑰,每個檔案區塊都各自加密。收到沒加密的資料一律拒收,避免被降級。

為什麼 DTLS 還不夠?因為 DTLS 用來驗證對方的指紋寫在 SDP 裡,而 SDP 是伺服器轉送的。伺服器如果不可信,就能換掉指紋當中間人。

所以第三層是換不掉:把指紋、公鑰和名字一起算成一組 6 位數的驗證碼,讓使用者自己核對。下一頁講細節。
-->

---

# 整個房間只要核對一組數字,不必兩兩對照

<div class="cols cols-shot">
<div>
  <div class="ledger" style="grid-template-columns:1fr 1fr; margin-bottom:18px">
    <div>
      <p class="label">一對一驗證碼,6 台裝置</p>
      <p class="figure md">15 <span class="unit">組</span></p>
      <p class="small muted" style="margin:0">每個人要和其他 5 台各對一次</p>
    </div>
    <div style="background:#fcfcfc">
      <p class="label">房間驗證碼,6 台裝置</p>
      <p class="figure md t-pos">1 <span class="unit">組</span></p>
      <p class="small muted" style="margin:0">一個人唸出來,每人核對一次</p>
    </div>
  </div>
  <h3>怎麼算</h3>
  <div class="panel sunken mono tiny" style="padding:12px 14px; margin-bottom:14px; color:var(--ink)">
    每一筆 = DTLS 指紋 | ECDH 公鑰 | 名字(自己一筆 + 每台連上的裝置一筆)<br />
    房間驗證碼 = SHA-256(排序後的所有筆) 的前 32 bits mod 10⁶
  </div>
  <h3>為什麼一組就夠</h3>
  <p class="small" style="margin:0">每台裝置對所有人用同一張憑證、同一把公鑰。若 A–B 被換掉,A 清單裡的「B」是假的,而 B 自己那一筆一定是真的,兩台算出的數字就不同。<strong>所有人的數字都一樣 = 沒有任何一條連線被攔截。</strong></p>
</div>
<div class="phone" style="width:190px"><img src="/screens/phone-room-verified.png" alt="手機上已核對的房間驗證碼" /></div>
</div>

<!--
[約 0:50]
傳統做法是每一對裝置一組驗證碼。6 台裝置就有 15 組,每個人要跟其他 5 台各對一次,實際上不會有人去做。

我改成整個房間只有一組數字。每台裝置把自己和每台連上的裝置各寫成一筆,內容是 DTLS 指紋、加密公鑰和名字,排序後做 SHA-256,取 6 位數。

為什麼一組就夠?因為每台裝置對所有人用同一張憑證和同一把公鑰。如果 A 和 B 之間被中間人換掉,A 清單裡的 B 是假的,但 B 自己那一筆一定是真的,所以兩台算出來的數字一定不同。也就是說,只要大家的數字都一樣,就代表沒有任何一條連線被攔截。

右邊是手機上的畫面,三台核對完會顯示「已核對」;有新裝置加入時數字會改變,要再對一次。
-->

---

# 斷線不必重來:自動重連,檔案從中斷處續傳

<div class="cols cols-2">
<div>
  <h2>連線斷了</h2>
  <div class="ledger rows">
    <div><h3>信令(WebSocket)</h3><p class="small" style="margin:0">每 15 秒 ping,40 秒沒有回應就當作斷線;退避重連後用 token 回到原本的房間。</p></div>
    <div><h3>裝置之間(P2P)</h3><p class="small" style="margin:0">ICE 狀態變成 <code>failed</code>,或 <code>disconnected</code> 超過 5 秒,就重建一條新的 RTCPeerConnection。</p></div>
    <div><h3>還沒送到的訊息</h3><p class="small" style="margin:0">留在重送佇列,連回來後補送;接收端依編號去掉重複。</p></div>
  </div>
</div>
<div>
  <h2>檔案傳到一半</h2>
  <ul>
    <li>接收端先按「接受」才開始傳</li>
    <li>切成 64 KB 區塊,每塊各自加密</li>
    <li>流量控制:緩衝超過 4 MB 暫停,低於 1 MB 繼續</li>
    <li>續傳:接收端回報已收到幾塊(<code>have</code>),傳送端從那裡接著送</li>
  </ul>
  <div class="panel ink" style="margin-top:16px">
    <p class="label muted" style="margin:0 0 4px">開發測試 · 同一台電腦</p>
    <p style="margin:0">120 MB 傳到 30% 時關掉 DataChannel → 約 <strong>10&nbsp;ms</strong> 重建 → 接著傳完,<strong>SHA-256 與原檔相同</strong></p>
  </div>
</div>
</div>

<!--
[約 0:50]
這一頁對應第二個研究問題:斷線之後怎麼辦。

重連分兩層。信令這層每 15 秒 ping 一次,40 秒沒回應就當作斷了,然後退避重連,用伺服器發的 token 回到原本的房間。裝置之間這層,ICE 變成 failed,或 disconnected 超過 5 秒,就直接重建一條新的連線。這段期間還沒送到的訊息會留在佇列,連回來再補送,接收端會去重複。

檔案的部分:接收端要先按接受;檔案切成 64 KB 的區塊、每塊各自加密;緩衝超過 4 MB 就暫停,避免把記憶體塞爆。斷線時接收端會回報已經收到幾塊,傳送端從那裡接著傳。

我在開發時測過:120 MB 傳到 30% 時把 DataChannel 關掉,大約 10 毫秒重建,接著傳完,檔案的 SHA-256 和原檔一模一樣。不過這是同一台電腦上的測試,真實網路的恢復時間要靠實驗量。
-->

---

# 實際畫面:筆電一次傳給兩支手機

<div class="cols" style="grid-template-columns:auto auto; justify-content:start; gap:26px; align-items:end">
  <div>
    <img class="shot" src="/screens/laptop-sending.png" alt="筆電同時傳檔給兩台裝置" style="width:560px" />
    <p class="caption">筆電(房主):左邊是成員、連線方式與房間驗證碼,右邊分別顯示傳給兩台的進度。<br />三個瀏覽器視窗在同一台電腦上執行(筆電 1280×800、手機 390×844),速度不代表實際網路。</p>
  </div>
  <div style="width:180px">
    <div class="phone"><img src="/screens/phone-receiving.png" alt="手機接收檔案中" /></div>
    <p class="caption">手機:接收 200 MB 影片中</p>
  </div>
</div>

<!--
[約 0:40,若時間允許可改成現場示範]
這是實際的畫面。左邊是筆電,當房主;它同時把一個 200 MB 的影片傳給兩支手機。左側欄可以看到每台裝置的名字、連線方式,這裡是「直連 · 區域網路」,還有應用層加密的狀態和房間驗證碼。右邊的檔案卡片分別顯示傳給兩台的進度。

右邊是其中一支手機,正在接收。

這些截圖是在同一台電腦上開三個瀏覽器視窗拍的,所以速度數字不代表實際網路。

(現場示範:筆電建立房間 → 手機掃 QR Code → 筆電按同意 → 對驗證碼 → 傳一張照片。)
-->

---

# 實驗設計:3 種連線條件 × 4 種網路情境 <span class="flag">實測前的預期</span>

<table>
  <thead>
    <tr><th style="width:27%">網路情境</th><th style="width:22%">預期直連成功率</th><th>理由</th></tr>
  </thead>
  <tbody>
    <tr><td>S1 同一個 Wi-Fi</td><td><span class="pill pos">幾乎都成功</span></td><td>host 候選就能通;除非基地台開了用戶隔離</td></tr>
    <tr><td>S2 家用 Wi-Fi ↔ 4G/5G</td><td><span class="pill warn">不一定</span></td><td>家用路由器多半能打洞(srflx),要看行動網路那端</td></tr>
    <tr><td>S3 校園網路 ↔ 4G/5G</td><td><span class="pill neg">失敗率可能偏高</span></td><td>校園 NAT 可能依目的地換對外 IP,也可能擋 UDP</td></tr>
    <tr><td>S4 4G/5G ↔ 4G/5G</td><td><span class="pill neg">偏低</span></td><td>兩端都在電信商的 CGNAT 後面</td></tr>
  </tbody>
</table>

<div class="cols" style="grid-template-columns:1.25fr 1fr; gap:22px; margin-top:18px">
  <div class="ledger" style="grid-template-columns:repeat(3,1fr)">
    <div><p class="label">條件 A</p><h3>純 P2P</h3><p class="tiny muted" style="margin:0">不設 TURN,量直連成功率</p></div>
    <div><p class="label">條件 B</p><h3>直連 + TURN 備援</h3><p class="tiny muted" style="margin:0">實際使用的設定,量成功率與建立時間</p></div>
    <div><p class="label">條件 C</p><h3>強制 TURN</h3><p class="tiny muted" style="margin:0">隱私模式,和 B 比延遲、速度</p></div>
  </div>
  <div>
    <p class="label" style="margin-bottom:6px">每次連線自動記錄,可匯出 CSV</p>
    <p class="mono tiny" style="margin:0; line-height:1.9">setup_ms · connection_type · ice_rtt_ms · outage_ms · avg_speed_mbps · max_stall_ms · relay_bytes · sas_scope</p>
    <p class="tiny muted" style="margin:4px 0 0">兩台各自匯出,以 session_id + member_id / peer_id 合併</p>
  </div>
</div>

<!--
[約 0:50]
接下來是實驗設計。這一頁是實測前的預期,下一頁是實際結果。

網路情境有四種。S1 同一個 Wi-Fi,預期幾乎都能直連,除非基地台開了用戶隔離。S2 家裡 Wi-Fi 對手機行動網路,不一定,要看能不能打洞。S3 校園網路對行動網路,我預期失敗率偏高,下一頁會講為什麼。S4 兩支手機都用行動網路,兩邊都在電信商的 CGNAT 後面,預期直連很難。

連線條件有三種:A 完全不用 TURN,用來量純直連的成功率,回答 RQ1;B 是實際使用的設定,直連優先、TURN 備援;C 強制走 TURN,和 B 比延遲和速度。

量測是內建在網頁裡的:每次連線都會記錄建立時間、連線方式、RTT、斷線中斷多久、傳輸速度、最長停頓、TURN 流量,可以直接匯出 CSV。兩台裝置各自匯出,再用 session_id 合併。RQ2 的恢復時間就是看 outage_ms。
-->

---

# 實測:13 次連線成功 12 次,全部直連 <span class="flag neutral">筆電端紀錄 · 12/2、12/8</span>

<table>
  <thead>
    <tr><th>選中的路徑</th><th class="r">次數</th><th class="r">建立連線(中位數)</th><th class="r">ICE RTT(中位數)</th><th class="r">RTT 範圍</th></tr>
  </thead>
  <tbody>
    <tr><td class="mono">host ↔ host</td><td class="r">4</td><td class="r">290 ms</td><td class="r">37 ms</td><td class="r">21–54 ms</td></tr>
    <tr><td class="mono">host ↔ srflx</td><td class="r">3</td><td class="r">489 ms</td><td class="r">5 ms</td><td class="r">5.1–5.5 ms</td></tr>
    <tr><td class="mono">srflx ↔ srflx</td><td class="r">5</td><td class="r">677 ms</td><td class="r">101 ms</td><td class="r">82–151 ms</td></tr>
  </tbody>
</table>

<div class="ledger" style="grid-template-columns:repeat(3,1fr); margin-top:18px">
  <div><h3>和預期不同</h3><p class="small" style="margin:0">S3(學校 Wi-Fi ↔ 手機)原本預期要靠轉送;實測 srflx ↔ srflx <strong>5 次全部穿透成功</strong>。伺服器沒設定 TURN。</p></div>
  <div><h3>傳檔</h3><p class="small" style="margin:0">host ↔ host:523 MB 32 秒(131 Mbps)。跨網路只傳了約 200 KB 的小檔(約 2 Mbps,受延遲影響)。給 Android 的 523 MB 停頓 27 秒後取消。</p></div>
  <div><h3>還不能下結論的</h3><p class="small" style="margin:0">失敗 1 次、重連 1 次都是對方先離線;還沒有斷線恢復時間的資料。樣本少,只有一個學校、一家電信。</p></div>
</div>

<!--
[約 0:50]
這是實際紀錄,來自筆電這端匯出的 CSV。13 次連線 12 次成功,全部是直連;唯一沒成功的那次,以及 1 次自動重連,都是對方先離線,不是網路打不通。這段期間伺服器沒有設定 TURN。

表格依 ICE 選中的候選組合分組。最值得注意的是 srflx 對 srflx:兩邊都在 NAT 後面,5 次都打洞成功,延遲中位數約 100 毫秒,符合行動網路。這和我原本「學校對手機要靠轉送」的預期不同。

host 對 srflx 的延遲只有 5 毫秒,比 host 對 host 的 37 毫秒還低,因為兩組是不同時間、不同網路量的,不能直接比較快慢。

傳檔:本機位址直連時 523 MB 只要 32 秒。跨網路這次只傳了小檔案,不能代表頻寬。另外給 Android 的 523 MB 停頓了 27 秒後被取消,原因還要再查。

限制:樣本少,只有一個學校和一家電信;也還沒有斷線恢復時間的資料,所以 RQ2 還要另外做實驗。
-->

---

# 開發時已經看到兩個會影響結果的現象 <span class="flag neutral">開發環境觀察</span>

<div class="cols cols-2">
  <div class="panel">
    <h2>NAT 會依目的地換對外 IP</h2>
    <p class="label">同一個本機 UDP 位址,問兩台 STUN 得到的對外 IP</p>
    <p class="figure">2 <span class="unit">個不同的 IP</span></p>
    <ul class="small">
      <li>問 <code>stun.l.google.com</code> 和 <code>stun.cloudflare.com</code>,看到的不是同一個 IP</li>
      <li>這是 Endpoint-Dependent Mapping,行為類似對稱型 NAT</li>
      <li>對方拿到的位址不一定連得進來,打洞容易失敗,<strong>只能靠 TURN</strong></li>
      <li>手機行動網路的 CGNAT 情況類似,這就是 S3、S4 的預期依據</li>
    </ul>
  </div>
  <div class="panel">
    <h2>新連線一開始會卡住</h2>
    <p class="label">剛建立的連線傳約 3 MB 後的停頓</p>
    <p class="figure">4–6.5 <span class="unit">秒</span></p>
    <ul class="small">
      <li>沒有停頓時約 20 MB/s;停頓期間每約 415 ms 才收到一個 64 KB 區塊</li>
      <li>緩衝從 4 MB 降到 512 KB 沒有改善;改用 16 KB 區塊反而只剩約 6 MB/s</li>
      <li>推測是瀏覽器內建 SCTP 掉封包後,靠重傳逾時慢慢恢復</li>
      <li>已加入 <code>max_stall_ms</code>,到真實網路上量它是否也會發生</li>
    </ul>
  </div>
</div>

<!--
[約 0:50]
開發的時候我已經觀察到兩個現象,它們會影響實驗結果。

左邊:我在開發用的網路上,用同一個本機 UDP 位址,分別去問 Google 和 Cloudflare 的 STUN 伺服器,結果拿到兩個不同的對外 IP。這代表 NAT 會依照目的地換對外位址,行為類似對稱型 NAT。在這種 NAT 後面,對方從 STUN 拿到的位址不一定連得進來,所以打洞容易失敗,只能靠 TURN。手機的 CGNAT 也類似,這就是我預期 S3、S4 直連率偏低的原因。

右邊:同一台電腦上兩個分頁傳 150 MB,正常約每秒 20 MB,但剛建立的連線傳了大約 3 MB 之後,常會停 4 到 6.5 秒。我試過縮小緩衝、改用小區塊,都沒有用。看起來是瀏覽器內建的 SCTP 在掉封包後靠重傳逾時慢慢恢復,網頁程式沒辦法直接控制。所以我加了 max_stall_ms 這個欄位,到真實網路上量它會不會也發生。
-->

---

# 跟 PairDrop、ShareDrop 比:差在驗證、伺服器與量測

<table>
  <thead>
    <tr><th style="width:18%"></th><th style="width:30%">隨傳(本專題)</th><th>PairDrop</th><th>ShareDrop</th></tr>
  </thead>
  <tbody>
    <tr class="self"><td>防中間人驗證</td><td class="t-pos">房間驗證碼,每人核對一次</td><td>沒有;FAQ 寫明需信任伺服器</td><td>沒有</td></tr>
    <tr><td>內容經過伺服器</td><td class="t-pos">不會;TURN 只轉送密文</td><td>WebSocket 備援時會經過</td><td>上傳連結會存放在伺服器</td></tr>
    <tr><td>直連失敗時</td><td>TURN 轉送(需自架)+ 自動重連</td><td>官方 TURN 轉送</td><td>改給上傳連結</td></tr>
    <tr><td>連線數據</td><td class="t-pos">可匯出 CSV</td><td>沒有</td><td>沒有</td></tr>
    <tr><td>成熟度</td><td class="t-warn">原型:沒有自動發現、PWA、資料夾</td><td>PWA、系統分享選單、CLI</td><td>已被 LimeWire 收購,舊版維持現狀</td></tr>
  </tbody>
</table>

<p class="tiny muted" style="margin-top:12px">資料來源:PairDrop、ShareDrop 的 GitHub README 與 FAQ,2026-12-02 查閱。</p>

<!--
[約 0:40]
同樣用瀏覽器和 WebRTC 做的工具已經有了,最有名的是 PairDrop 和 ShareDrop。所以我的差異不在「能不能用瀏覽器跨網路傳」,而在這三點:

第一,防中間人驗證。兩者都沒有;PairDrop 的 FAQ 直接寫使用者需要信任它的伺服器。
第二,內容會不會經過伺服器。PairDrop 的 WebSocket 備援、ShareDrop 的上傳連結,都會讓內容經過或存在伺服器。隨傳只走 DataChannel,TURN 也只看得到密文。
第三,量測。只有隨傳會記錄連線數據並匯出。

但也要老實說,它們比較成熟:PairDrop 有 PWA、系統分享選單,而且自帶 TURN;我的還是原型,TURN 要自己架。
-->

---

# 系統已經能用;下一步是架好 TURN,上實機量數據

<div class="ledger wrapup">
  <div>
    <h2>已完成</h2>
    <ul>
      <li>8 碼配對 + 房主同意</li>
      <li>最多 6 台 mesh,傳文字、網址、檔案</li>
      <li>兩層加密 + 房間驗證碼</li>
      <li>自動重連、斷點續傳</li>
      <li>內建量測、匯出 CSV</li>
      <li>單元測試 48 項全數通過</li>
    </ul>
  </div>
  <div>
    <h2>限制</h2>
    <ul>
      <li><strong>TURN 還沒部署</strong>:直連打不通時就連不上</li>
      <li>mesh 不適合大群組</li>
      <li>網頁版加密仍要信任伺服器送來的程式碼</li>
      <li>6 位數沒有雜湊承諾,理論上可被暴力碰撞</li>
      <li>接收端把檔案放在記憶體,單檔上限 2&nbsp;GB</li>
    </ul>
  </div>
  <div class="is-next">
    <h2>下一步</h2>
    <ol>
      <li>架設 TURN(coturn)</li>
      <li>跑 S1–S4 × A/B/C 實機實驗</li>
      <li>用 CSV 數據回答 RQ1、RQ2</li>
      <li>同一情境下對照 PairDrop 選中的連線路徑</li>
    </ol>
  </div>
</div>

<!--
[約 0:40]
總結一下。系統功能已經完成:配對、多人房間、文字和檔案、兩層加密、房間驗證碼、自動重連和續傳、內建量測,單元測試 48 項全部通過。

限制也很清楚。最大的是 TURN 還沒部署,所以兩端都打不通的時候目前連不上。另外 mesh 不適合大群組;網頁版的端對端加密,終究要信任伺服器送來的程式碼,這是所有網頁工具共同的限制;6 位數驗證碼沒有做雜湊承諾,理論上主動攻擊者可以暴力碰撞;單檔上限 2 GB。

下一步就是把 TURN 架起來,實際跑四種網路情境乘三種條件,用 CSV 數據回答前兩個研究問題,並在同樣情境下拿 PairDrop 做對照。
-->

---
layout: center
class: text-center
---

<div class="mark" style="justify-content:center; margin-bottom:22px"><img src="/icon.svg" alt="" />隨傳</div>

<h1 style="font-size:46px; margin:0 0 14px">謝謝聆聽,歡迎提問</h1>

<p class="muted" style="margin:0">也可以現場拿手機試:打開網頁 → 掃 QR Code → 對驗證碼</p>

<!--
[約 0:05]
以上是我的報告,謝謝大家,歡迎提問。如果有興趣,也可以現場拿手機試試看。
-->
