'use strict';
/**
 * The Office floor-plan view (src/OfficeView.html) is the user's own page and
 * stays untouched on disk. When it is served, its WebSocket address is made
 * relative to the page that served it (works on :8080 locally AND on the
 * Cloudflare domain) and it forwards the dashboard token if one is saved.
 */
const ORIGINAL = /const url=new URLSearchParams\(location\.search\)\.get\('ws'\)\|\|`[^`]*`;/;

const REPLACEMENT =
  "const url=(()=>{const q=new URLSearchParams(location.search);" +
  "if(q.get('ws'))return q.get('ws');" +
  "let t=q.get('token')||'';if(!t){try{t=localStorage.getItem('bridge-token')||''}catch{}}" +
  "const s=t?'?token='+encodeURIComponent(t):'';" +
  "const p=location.protocol==='https:'?'wss':'ws';" +
  "return location.host?`${p}://${location.host}/ws${s}`:`ws://localhost:8080/ws${s}`})();";

/** @returns {string} the page with the WebSocket address made origin-relative */
function patchOffice(html) {
  if (!ORIGINAL.test(html)) {
    throw new Error('OfficeView.html: WebSocket address line not found — patch not applied');
  }
  return html.replace(ORIGINAL, () => REPLACEMENT);
}

module.exports = { patchOffice };
