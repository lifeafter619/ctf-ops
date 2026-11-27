'use strict';
const path = require('node:path');

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function clipText(text, max) {
  if (text.length <= max) return text;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  // A single oversized grapheme falls back to code units without splitting a surrogate pair.
  return end ? text.slice(0, end) : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

function sanitizeFileName(n) {
  let s = path.basename(String(n || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  s = clipText(s.replace(/^[.\s]+|[.\s]+$/g, '').toWellFormed(), 120).replace(/[.\s]+$/g, '');
  return s || 'file';
}

module.exports = { clipText, sanitizeFileName };
