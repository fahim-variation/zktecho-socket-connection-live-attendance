#!/usr/bin/env node
/**
 * WCAG 2.x contrast check of the dashboard's colour tokens, read straight from
 * public/styles.css (so the check can never drift from the real palette).
 * Text pairs need 4.5:1; UI/graphic pairs (focus ring, chart bars, control
 * borders) need 3:1.   npm run check:contrast
 */
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');

function block(selector) {
  const i = css.indexOf(selector + ' {');
  if (i < 0) throw new Error('block not found: ' + selector);
  const body = css.slice(css.indexOf('{', i) + 1, css.indexOf('}', i));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
}
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// the prefers-color-scheme block must mirror the explicit dark block exactly
const mediaStart = css.indexOf('@media (prefers-color-scheme: dark)');
const media = Object.fromEntries([...css.slice(mediaStart, css.indexOf('@media', mediaStart + 10) > 0 ? css.indexOf('}\n}', mediaStart) : css.length)
  .matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => [m[1], m[2]]));
const explicitDark = block(':root[data-theme="dark"]');
const drift = Object.keys(explicitDark).filter((k) => media[k] && media[k] !== explicitDark[k]);
if (drift.length) { console.error('System-dark block differs from data-theme=dark for:', drift.join(', ')); process.exit(1); }

const themes = { light: block(':root'), dark: block(':root[data-theme="dark"]') };

// [foreground token, background token, minimum ratio, what it is]
const PAIRS = [
  ['text', 'bg', 4.5, 'body text on page'], ['text', 'surface', 4.5, 'body text on card'],
  ['text-2', 'surface', 4.5, 'secondary text on card'], ['text-3', 'surface', 4.5, 'muted text on card'],
  ['text-3', 'bg', 4.5, 'muted text on page'], ['text-2', 'surface-2', 4.5, 'secondary text on tinted area'],
  ['accent-text', 'surface', 4.5, 'link / accent text'], ['on-accent', 'accent', 4.5, 'primary button label'],
  ['ok-text', 'ok-bg', 4.5, 'status tag: success'], ['warn-text', 'warn-bg', 4.5, 'status tag: warning'],
  ['err-text', 'err-bg', 4.5, 'status tag: error'], ['info-text', 'info-bg', 4.5, 'status tag: info'],
  ['neutral-text', 'neutral-bg', 4.5, 'status tag: neutral'],
  ['err-text', 'surface', 4.5, 'error text on card'], ['ok-text', 'surface', 4.5, 'success text on card'],
  ['focus', 'surface', 3, 'focus ring on card'], ['focus', 'bg', 3, 'focus ring on page'],
  ['bar', 'surface', 3, 'chart bars on card'], ['bar-peak', 'surface', 3, 'chart highlighted bar'],
  ['control-border', 'surface', 3, 'input / button border'],
  ['dot-ok', 'surface', 3, 'status dot online'], ['dot-bad', 'surface', 3, 'status dot offline/error'],
];

let fails = 0;
for (const [name, t] of Object.entries(themes)) {
  console.log(`\n${name.toUpperCase()}`);
  for (const [fg, bg, min, what] of PAIRS) {
    if (!t[fg] || !t[bg]) { console.log(`  ?  missing token ${!t[fg] ? fg : bg}`); fails++; continue; }
    const r = ratio(t[fg], t[bg]);
    const ok = r >= min;
    if (!ok) fails++;
    console.log(`  ${ok ? '✓' : '✗'} ${r.toFixed(2).padStart(5)}:1  (need ${min})  ${what}   ${t[fg]} on ${t[bg]}`);
  }
}
console.log(fails ? `\n${fails} pair(s) below target` : '\nAll pairs meet their target in both themes');
process.exit(fails ? 1 : 0);
