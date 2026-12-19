// ===================== EDIT HERE =====================
// Donation settings (shared by the browser extension and VS Code — keep both copies identical).
const CONDUIT_SUPPORT = {
  promptpayId: '', // set your PromptPay ID to show the support QR
  promptpayName: '',
  gumroadUrl: '',
  kofiUrl: '',
  contactUrl: 'https://t.me/lowcode',
};
// =====================================================

(function (root) {
  // CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) as used by EMVCo / Thai QR
  function crc16(s) {
    let crc = 0xffff;
    for (let i = 0; i < s.length; i++) {
      crc ^= s.charCodeAt(i) << 8;
      for (let j = 0; j < 8; j++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc.toString(16).toUpperCase().padStart(4, '0');
  }
  const f = (id, v) => id + String(v.length).padStart(2, '0') + v;

  // Thai QR (PromptPay) payload. id: phone / national ID / e-wallet. amount: optional THB number.
  function promptpayPayload(id, amount) {
    const t = String(id || '').replace(/[^0-9]/g, '');
    let target;
    if (t.length >= 15) target = f('03', t); // e-wallet
    else if (t.length >= 13) target = f('02', t); // national ID / tax ID
    else target = f('01', ('0000000000000' + t.replace(/^0/, '66')).slice(-13)); // phone -> 0066xxxxxxxxx
    // tags in ascending order (same as bank-issued Thai QR): 00 01 29 53 [54] 58 63
    let p = f('00', '01') + f('01', amount ? '12' : '11') + f('29', f('00', 'A000000677010111') + target) + f('53', '764');
    if (amount) p += f('54', Number(amount).toFixed(2));
    p += f('58', 'TH') + '6304';
    return p + crc16(p);
  }

  function qrSvg(text) {
    if (typeof qrcode === 'undefined') return '';
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }

  const api = { config: CONDUIT_SUPPORT, promptpayPayload, qrSvg };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.ConduitSupport = api;
})(typeof window !== 'undefined' ? window : globalThis);
