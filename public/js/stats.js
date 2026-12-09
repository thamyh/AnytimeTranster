/**
 * 從 RTCPeerConnection.getStats() 找出「被選中的 candidate pair」,
 * 判斷這條連線是直連(host / srflx / prflx)還是透過 TURN 轉送(relay)。
 *
 * 規格:https://www.w3.org/TR/webrtc-stats/
 *   - transport.selectedCandidatePairId → 目前使用中的 candidate-pair
 *   - candidate-pair.currentRoundTripTime → ICE consent check 量到的 RTT(秒)
 *   - candidate-pair.bytesSent / bytesReceived → 這條路徑上的酬載位元組數
 *     (不含 IP/UDP/TURN 標頭與 ICE 檢查封包)
 *   - local-candidate.relayProtocol → 本機到 TURN 伺服器用 udp / tcp / tls
 */
export async function readSelectedPath(pc) {
  const report = await pc.getStats();
  let pair = null;

  report.forEach((s) => {
    if (!pair && s.type === 'transport' && s.selectedCandidatePairId) {
      pair = report.get(s.selectedCandidatePairId) || null;
    }
  });

  // Firefox 沒有 transport.selectedCandidatePairId,改看 candidate-pair.selected
  if (!pair) {
    report.forEach((s) => {
      if (s.type !== 'candidate-pair') return;
      if (s.selected === true) pair = s;
      else if (!pair && s.nominated && s.state === 'succeeded') pair = s;
    });
  }
  if (!pair) return null;

  const local = report.get(pair.localCandidateId) || {};
  const remote = report.get(pair.remoteCandidateId) || {};

  let rttMs = null;
  if (Number.isFinite(pair.currentRoundTripTime)) rttMs = pair.currentRoundTripTime * 1000;
  else if (pair.responsesReceived > 0 && Number.isFinite(pair.totalRoundTripTime)) {
    rttMs = (pair.totalRoundTripTime / pair.responsesReceived) * 1000;
  }

  const localType = local.candidateType || 'unknown';
  const remoteType = remote.candidateType || 'unknown';

  return {
    pairId: pair.id,
    localType,
    remoteType,
    protocol: String(local.protocol || '').toLowerCase(),
    relayProtocol: String(local.relayProtocol || '').toLowerCase(),
    isRelay: localType === 'relay' || remoteType === 'relay',
    rttMs,
    bytesSent: Number.isFinite(pair.bytesSent) ? pair.bytesSent : null,
    bytesReceived: Number.isFinite(pair.bytesReceived) ? pair.bytesReceived : null,
    availableOutgoingBitrate: Number.isFinite(pair.availableOutgoingBitrate) ? pair.availableOutgoingBitrate : null,
  };
}

/** 給人看的連線方式說明 */
export function describePath(info) {
  if (!info) return { kind: 'pending', label: '判斷連線路徑中…' };
  if (info.isRelay) return { kind: 'relay', label: '轉送(TURN relay)' };
  if (info.localType === 'host' && info.remoteType === 'host') return { kind: 'direct', label: '直連 · 區域網路' };
  return { kind: 'direct', label: '直連 · NAT 穿透' };
}
