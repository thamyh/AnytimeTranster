---
theme: default
title: 隨傳 — 打開同一個網頁,裝置之間直接互傳
info: 網際網路應用研究 期末報告(精簡版,約 10 分鐘;詳細版見 slides-full.md)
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
  <p class="cover-sub">打開同一個網頁,裝置之間直接互傳</p>
</div>
<div class="phone"><img src="/screens/phone-home.png" alt="隨傳的手機首頁" /></div>
</div>

<!--
[約 0:20]
大家好,我的專題叫「隨傳」。它的功能主要就是讓手機和電腦互傳資料。我會想做這東西是因為,我手機被啞鈴砸過,藍牙被砸壞了。
-->

---

# 傳檔案,不該繞一圈雲端

<div class="big3 tall">
  <div><p class="word">免安裝</p><p class="muted">打開網頁就能用</p></div>
  <div><p class="word">免登入</p><p class="muted">不用帳號</p></div>
  <div><p class="word">不經伺服器</p><p class="muted">內容只在裝置之間傳</p></div>
</div>

<!--
[約 0:25]
所以現在要把手機的檔案傳到筆電,會要傳給自己的 LINE 或丟雲端,內容會經過別人的伺服器,照片還會被壓縮。

我的目標是三個:免安裝、免登入、內容不經過伺服器。不同設備不同網路也可以傳。
-->

---

# 三個研究問題

<div class="big3 tall rq">
  <div><p class="label">問題 1</p><p class="word">連得上嗎?</p><p class="muted">不同網路之間,<br />裝置能不能直接連線</p></div>
  <div><p class="label">問題 2</p><p class="word">接得回來嗎?</p><p class="muted">斷線後多久恢復,<br />檔案能不能接著傳</p></div>
  <div><p class="label">問題 3</p><p class="word">有沒有被攔截?</p><p class="muted">不信任伺服器時,<br />怎麼確認沒有中間人</p></div>
</div>

<!--
[約 0:20]
我想回答三個問題:不同網路之下,裝置之間能不能直接連上?斷線之後多久能恢復、檔案能不能接著傳?如果不信任伺服器,怎麼確定沒有被中間人攔截?
-->

---

# 伺服器只負責介紹,內容直接傳

<div class="lanes simple">
  <div class="dev" style="grid-row:1 / 4; grid-column:1"><span class="ic-phone"></span>手機</div>
  <div class="dev" style="grid-row:1 / 4; grid-column:3"><span class="ic-laptop"></span>筆電</div>

  <div class="lane sig" style="grid-row:1; grid-column:2"><span class="node">信令伺服器<small>交換連線資訊,不碰內容</small></span></div>
  <div class="lane p2p" style="grid-row:2; grid-column:2"><span class="node ink">直接連線<small>檔案和訊息走這條</small></span></div>
  <div class="lane relay" style="grid-row:3; grid-column:2"><span class="node warn">TURN 轉送<small>直連失敗才用,只看得到密文</small></span></div>
</div>

<!--
[約 0:45]
架構很簡單,兩台裝置之間有三條路。

最上面是信令伺服器,用 Node.js 寫的。它只負責「介紹」:處理配對碼,幫兩邊交換連線需要的資訊(SDP、ICE 候選位址)。檔案和訊息完全不經過它。

中間是真正傳內容的路:WebRTC 的 DataChannel 直連。

最下面是備援:直連打不通時,改由 TURN 伺服器轉送。它轉送的是加密後的封包,看不到內容。
-->

---

# 三步就連上

<div class="flow3">
  <figure>
    <div class="phone" style="width:150px"><img src="/screens/phone-host.png" alt="配對碼與 QR Code" /></div>
    <figcaption><b>1</b>輸入配對碼或掃 QR Code</figcaption>
  </figure>
  <figure>
    <img class="shot" src="/screens/approve-dialog.png" alt="房主的同意視窗" style="width:250px" />
    <figcaption><b>2</b>房主按「同意」才放行</figcaption>
  </figure>
  <figure>
    <div class="phone" style="width:150px"><img src="/screens/phone-room-verified.png" alt="房間驗證碼" /></div>
    <figcaption><b>3</b>大家對同一組數字</figcaption>
  </figure>
</div>

<!--
[約 1:00]
使用起來只有三步。

第一步,房主建立房間,畫面出現 8 碼配對碼和 QR Code,五分鐘後失效。另一台輸入配對碼或直接掃 QR Code。

第二步,房主會看到「有裝置要求加入」,顯示對方的名字和裝置,按同意才會放行。在這之前,伺服器不會把任何連線資訊交給對方。

第三步,連上之後畫面會出現一組 6 位數的房間驗證碼。大家看自己的畫面,數字都一樣,就代表沒有被中間人攔截。
-->

---

# 實際畫面:筆電一次傳給兩支手機

<div class="cols" style="grid-template-columns:auto auto; justify-content:center; gap:30px; align-items:end">
  <img class="shot" src="/screens/laptop-sending.png" alt="筆電同時傳檔給兩台裝置" style="width:580px" />
  <div class="phone" style="width:172px"><img src="/screens/phone-receiving.png" alt="手機接收檔案中" /></div>
</div>

<!--
[約 0:30,時間夠的話改成現場示範]
這是操作畫面,在同一台電腦開三個視窗模擬的。左邊筆電當房主,同時把一個 200 MB 的影片傳給兩支手機,可以看到兩條各自的進度;左側顯示每台裝置的連線方式和驗證碼。右邊是正在接收的手機。

另外兩個功能:斷線時會自動重連,傳到一半的檔案會從中斷的地方接著傳。
-->

---

# 實測:15 次成功,全部直接連上

<div class="hero-row compact">
  <p class="figure hero">15 / 16</p>
  <p class="hero-label">次連線成功<br />沒成功的 1 次:對方先離線</p>
</div>

<div class="segbar" role="img" aria-label="15 次直連的路徑:本機位址直連 4 次、一邊經 NAT 3 次、兩邊都經 NAT 8 次">
  <span class="s1" style="flex:4" title="本機位址直連(host ↔ host):4 次">4</span>
  <span class="s2" style="flex:3" title="一邊經 NAT(host ↔ srflx):3 次">3</span>
  <span class="s3" style="flex:8" title="兩邊都經 NAT(srflx ↔ srflx):8 次">8</span>
</div>
<div class="legend">
  <span><i class="s1"></i>本機位址直連 <em>host↔host</em></span>
  <span><i class="s2"></i>一邊經 NAT <em>host↔srflx</em></span>
  <span><i class="s3"></i>兩邊都經 NAT <em>srflx↔srflx</em></span>
</div>

<div class="panel sunken takeaway">
  <p>原本預期「Wi-Fi ↔ 手機網路」要靠轉送 → 實測兩邊都經 NAT 的 <strong>8 次全部直接打通</strong></p>
</div>

<p class="source">筆電端紀錄 · 12/2、12/8 · 情境:學校 Wi-Fi ↔ 手機(1 次家裡 Wi-Fi) · 樣本還少</p>

<!--
[約 1:00]
這是實際的實驗紀錄,來自筆電這一端匯出的 CSV,日期是 12 月 2 日和 12 月 8 日;除了第一筆沒標記、最後一次是家裡 Wi-Fi 對手機,其他都是學校 Wi-Fi 對手機。這段期間還沒有架轉送伺服器,所以只能直連。

一共 16 次連線,15 次成功,全部是直連。沒成功的那 1 次,是對方在連上前就先離線了,不是網路打不通。另外有 2 次自動重連:1 次因為對方已經離線而沒有連上;另 1 次是手機暫時離線又回來,自動接回,斷線期間送出的訊息也在接回後送達。

下面這條是 15 次直連走的路:

- 淺藍 4 次是雙方直接用本機位址連上(host 對 host);
- 中間 3 次是一邊用本機位址、另一邊經過 NAT(host 對 srflx);
- 深藍 8 次是兩邊都經過 NAT 打洞成功(srflx 對 srflx)。

最重要的是深藍這 8 次:我原本預期 Wi-Fi 對手機網路要靠轉送,但實際上 8 次都直接穿透成功了。不過次數還少,也只測了學校和家裡各一個網路、一家電信,還要再多測。
-->

---

# 經過 NAT 延遲較高,但多半 1 秒內連上

<div class="cols cols-2 charts">
  <figure class="hbar" role="img" aria-label="延遲中位數:本機位址直連 37 毫秒、一邊經 NAT 5 毫秒、兩邊都經 NAT 119 毫秒">
    <figcaption>延遲(中位數)</figcaption>
    <div class="row"><span class="name">本機位址直連</span><span class="track"><span class="area"><i class="s1" style="width:30.8%" title="37 ms(4 次)"></i><b>37 ms</b></span></span></div>
    <div class="row"><span class="name">一邊經 NAT</span><span class="track"><span class="area"><i class="s2" style="width:4.4%" title="5 ms(3 次)"></i><b>5 ms</b></span></span></div>
    <div class="row"><span class="name">兩邊都經 NAT</span><span class="track"><span class="area"><i class="s3" style="width:100%" title="119 ms(8 次)"></i><b>119 ms</b></span></span></div>
  </figure>
  <figure class="hbar" role="img" aria-label="建立連線時間中位數:本機位址直連 0.29 秒、一邊經 NAT 0.49 秒、兩邊都經 NAT 0.65 秒">
    <figcaption>建立連線(中位數)</figcaption>
    <div class="row"><span class="name">本機位址直連</span><span class="track"><span class="area"><i class="s1" style="width:44.3%" title="0.29 秒(4 次)"></i><b>0.29 秒</b></span></span></div>
    <div class="row"><span class="name">一邊經 NAT</span><span class="track"><span class="area"><i class="s2" style="width:74.9%" title="0.49 秒(3 次)"></i><b>0.49 秒</b></span></span></div>
    <div class="row"><span class="name">兩邊都經 NAT</span><span class="track"><span class="area"><i class="s3" style="width:100%" title="0.65 秒(8 次)"></i><b>0.65 秒</b></span></span></div>
  </figure>
</div>

<p class="source">三組資料在不同時間、不同網路量測,彼此不直接比快慢</p>

<!--
[約 0:50]
接著比較三種路徑的延遲和建立連線的時間,都是取中位數。

兩邊都經過 NAT 的時候,延遲大約 120 毫秒(82 到 396 毫秒),建立連線約 0.65 秒,都是三種裡面最高的,這也符合手機行動網路的延遲。但重點是:它一樣是直連,不必經過轉送伺服器。建立連線的 15 次裡有 14 次在 1 秒以內,最慢的一次是 1.4 秒。

一邊經 NAT 的延遲只有 5 毫秒,比「本機位址直連」的 37 毫秒還低。這是因為兩組資料是不同時間、不同網路量的:本機位址那 4 次是 12/2 和 12/8 半夜,一邊經 NAT 是 12/8 下午在學校。所以這兩組不能直接比誰快,只能說明每種路徑大概的範圍。
-->

---

# 本機位址直連:523 MB,32 秒

<div class="hero-center">
  <p class="figure hero">131 <span class="unit">Mbps</span></p>
  <p class="hero-label">筆電 → iPhone · 123 MB 也只要 6.8 秒</p>
  <p class="source-inline">跨網路慢很多:手機用行動網路傳給筆電只有 0.4–0.7 Mbps</p>
</div>

<!--
[約 0:30]
傳檔速度方面,本機位址直連的時候,筆電傳一個 523 MB 的檔案給 iPhone 只花了 32 秒,平均每秒 131 Mbps;123 MB 的檔案大約 6.8 秒,146 Mbps。

跨網路的部分就慢很多。筆電傳給手機的兩個 200 KB 小檔案大約 2 Mbps,但檔案太小,主要受延遲影響;反過來,手機用行動網路傳給筆電的三個檔案(0.8 到 3 MB)只有 0.4 到 0.7 Mbps。可能跟手機網路上傳比較慢有關,原因還要再查,也還要用更大的檔案測。
-->

---

# 和 PairDrop、ShareDrop 比:多了驗證和量測

<table class="compare">
  <thead>
    <tr><th></th><th>隨傳</th><th>PairDrop</th><th>ShareDrop</th></tr>
  </thead>
  <tbody>
    <tr><td>防中間人驗證</td><td class="t-pos">✓ 房間驗證碼</td><td class="t-neg">✗ 沒有</td><td class="t-neg">✗ 沒有</td></tr>
    <tr><td>內容不經伺服器</td><td class="t-pos">✓ 只走直連或密文轉送</td><td class="t-warn">△ 開備援時會經過</td><td class="t-warn">△ 上傳連結會存</td></tr>
    <tr><td>連線數據</td><td class="t-pos">✓ 可匯出 CSV</td><td class="t-neg">✗ 沒有</td><td class="t-neg">✗ 沒有</td></tr>
    <tr><td>直連失敗時</td><td class="t-warn">△ TURN 要自己架</td><td class="t-pos">✓ 官方 TURN</td><td class="t-neg">✗ 改給上傳連結</td></tr>
  </tbody>
</table>

<p class="source">資料來源:各專案 GitHub README 與 FAQ,2026-12-02 查閱</p>

<!--
[約 0:40]
同樣用瀏覽器和 WebRTC 做的工具已經有了,最有名的是 PairDrop 和 ShareDrop。所以我的差異不在「能不能用瀏覽器傳」,而在這幾點:

- 防中間人驗證:兩者都沒有;PairDrop 的 FAQ 直接寫使用者需要信任它的伺服器。
- 內容會不會經過伺服器:PairDrop 開了 WebSocket 備援時會經過伺服器,ShareDrop 的上傳連結會存在伺服器上。
- 連線數據:只有隨傳會記錄並匯出。

但也要老實說,PairDrop 比較成熟,而且自帶 TURN;我的 TURN 還要自己架。
-->

---

# 成果與下一步

<div class="cols cols-2 wrap2 mid">
  <div class="panel">
    <h2>做到了</h2>
    <ul>
      <li>最多 6 台互傳文字和檔案</li>
      <li>兩層加密 + 一組驗證碼</li>
      <li>斷線自動重連、檔案續傳</li>
      <li>學校 ↔ 手機實測直連成功</li>
    </ul>
  </div>
  <div class="panel ink">
    <h2>下一步</h2>
    <ul>
      <li>架好 TURN 轉送伺服器</li>
      <li>測兩支手機都用 4G/5G</li>
      <li>在真實網路量重連時間</li>
    </ul>
  </div>
</div>

<!--
[約 0:35]
總結。系統功能已經完成:最多 6 台互傳、兩層加密加驗證碼、自動重連和續傳,而且實測在學校 Wi-Fi 對手機的情境下可以直接連線。

下一步有三件事:

- 第一,架好 TURN,因為兩支手機都用行動網路時,兩邊都在電信商的 CGNAT 後面,很可能打不通;
- 第二,實際去測 4G 對 4G 這個情境;
- 第三,實機紀錄裡目前只有 1 次斷線後成功重連,而且是手機暫時離開又回來,不是換網路,所以「多久能恢復」要再專門做斷線實驗來量。
-->

---
layout: center
class: text-center
---

<div class="mark" style="justify-content:center; margin-bottom:22px"><img src="/icon.svg" alt="" />隨傳</div>

<h1 style="font-size:46px; margin:0">謝謝聆聽,歡迎提問</h1>

<!--
[約 0:05]
以上是我的報告,謝謝大家,歡迎提問。
-->
