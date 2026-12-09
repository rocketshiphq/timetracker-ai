import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeQR, qrSvg } from '../js/qr.js';

// Reference matrices produced by the independent "qrcode" (python-qrcode) encoder (byte mode, level M, fixed mask).
const vectors = JSON.parse(readFileSync(new URL('./qr-vectors.json', import.meta.url), 'utf8'));

test('module matrices match the reference encoder', () => {
  for (const v of vectors) {
    const q = encodeQR(v.text, { mask: v.mask });
    assert.equal(q.version, v.version, `version for ${v.text.slice(0, 10)}`);
    const rows = q.modules.map((r) => r.map((m) => (m ? '1' : '0')).join(''));
    assert.deepEqual(rows, v.rows, `matrix ${v.text.slice(0, 10)} mask ${v.mask}`);
  }
});
test('automatic mask choice yields a valid symbol and svg', () => {
  const q = encodeQR('timetracker://connect?token=abc&base=https://x.example');
  assert.ok(q.mask >= 0 && q.mask < 8);
  assert.equal(q.size, q.version * 4 + 17);
  assert.match(qrSvg('hello'), /^<svg /);
  assert.throws(() => encodeQR('z'.repeat(500)), /too long/);
});
