#!/usr/bin/env node
/**
 * Prepares the static folder that Cloudflare serves (public/):
 * writes public/office.html = src/OfficeView.html with its WebSocket address
 * made origin-relative. The original file is never modified.
 */
const fs = require('fs');
const path = require('path');
const { patchOffice } = require('../src/core/office-patch');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'src', 'OfficeView.html'), 'utf8');
fs.mkdirSync(path.join(root, 'public'), { recursive: true });
fs.writeFileSync(path.join(root, 'public', 'office.html'), patchOffice(html));
console.log('public/office.html written');
