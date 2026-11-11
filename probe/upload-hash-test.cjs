const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
test('browser fallback SHA-256 matches native hashing at padding and chunk boundaries', () => {
  const file = path.join(__dirname, '../upload-hash.js');
  assert.ok(fs.existsSync(file), 'bounded browser hash worker must exist');
  const { sha256 } = require(file);
  for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 8388608]) {
    const bytes = crypto.randomBytes(size);
    assert.equal(sha256(bytes), crypto.createHash('sha256').update(bytes).digest('hex'), 'size ' + size);
  }
});
