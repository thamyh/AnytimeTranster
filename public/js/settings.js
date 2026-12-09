// 實驗設定:每台裝置自己選「我目前的網路」與「測試情境」,會寫進每一筆紀錄。
// privacy:隱私模式(強制只走 TURN 轉送),也是實驗變因之一,寫進 privacy_mode 欄位。

export const NETWORK_OPTIONS = [
  ['', '未設定'],
  ['wifi-home', '家用 Wi-Fi'],
  ['wifi-campus', '校園 Wi-Fi'],
  ['wired-campus', '校園有線網路'],
  ['wifi-other', '其他 Wi-Fi(公共 / 手機熱點)'],
  ['cellular-4g', '行動網路 4G'],
  ['cellular-5g', '行動網路 5G'],
  ['wired-other', '其他有線網路'],
];

export const SCENARIO_OPTIONS = [
  ['', '未設定'],
  ['S1-same-wifi', 'S1 同一個 Wi-Fi ↔ 同一個 Wi-Fi'],
  ['S2-home-wifi-cellular', 'S2 家裡 Wi-Fi ↔ 手機 4G/5G'],
  ['S3-campus-cellular', 'S3 校園網路 ↔ 手機 4G/5G'],
  ['S4-cellular-cellular', 'S4 手機 4G/5G ↔ 手機 4G/5G'],
  ['other', '其他'],
];

const KEY = 'suichuan.settings.v1';

export function getSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { network: String(s.network || ''), scenario: String(s.scenario || ''), privacy: s.privacy === true };
  } catch {
    return { network: '', scenario: '', privacy: false };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // 私密瀏覽等情況可能無法寫入
  }
}

export function labelOf(options, value) {
  return options.find(([v]) => v === value)?.[1] ?? value;
}
