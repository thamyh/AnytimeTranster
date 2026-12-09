<template>
  <!-- 放在每一頁的上層(global-bottom 會被投影片的底色蓋住);封面不顯示 -->
  <footer v-if="$page !== 1" class="deck-foot">
    <span>隨傳 · 網際網路應用研究 期末報告</span>
    <span class="num">{{ $page }} / {{ $nav.total }}</span>
  </footer>
</template>
