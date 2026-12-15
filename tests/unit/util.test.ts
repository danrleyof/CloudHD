import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodePathSegments,
  encodePathSegments,
  formatBytes,
  formatDuration,
  mimeFromName,
  parseSingleRange,
  sanitizeFileName,
} from '../../src/core/util.js';

test('formatBytes uses binary units', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 KiB');
  assert.equal(formatBytes(1024 ** 3), '1.0 GiB');
});

test('formatDuration handles seconds, minutes and hours', () => {
  assert.equal(formatDuration(null), '—');
  assert.equal(formatDuration(0.2), '1 s');
  assert.equal(formatDuration(65), '1 min');
  assert.equal(formatDuration(3 * 3600 + 5 * 60), '3 h 5 min');
});

test('mimeFromName maps common extensions', () => {
  assert.equal(mimeFromName('movie.MKV'), 'video/x-matroska');
  assert.equal(mimeFromName('notes.md'), 'text/markdown; charset=utf-8');
  assert.equal(mimeFromName('unknown.bin'), 'application/octet-stream');
});

test('parseSingleRange accepts the formats a WebDAV client sends', () => {
  assert.deepEqual(parseSingleRange('bytes=0-99', 100), { start: 0, end: 99 });
  assert.deepEqual(parseSingleRange('bytes=40-', 100), { start: 40, end: 99 });
  assert.deepEqual(parseSingleRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseSingleRange('bytes=0-1000', 100), { start: 0, end: 99 });
  assert.equal(parseSingleRange('bytes=100-', 100), null);
  assert.equal(parseSingleRange('bytes=5-2', 100), null);
  assert.equal(parseSingleRange('bytes=0-1,4-5', 100), null);
  assert.equal(parseSingleRange(undefined, 100), null);
});

test('path segments round-trip through percent encoding', () => {
  const segments = ['a b', 'pasta/ção', '100%'];
  const encoded = encodePathSegments(segments);
  assert.equal(encoded, 'a%20b/pasta%2F%C3%A7%C3%A3o/100%25');
  assert.deepEqual(decodePathSegments(`/${encoded}`), segments);
});

test('decodePathSegments tolerates broken escapes', () => {
  assert.deepEqual(decodePathSegments('/a/%E0%A4%A/b'), ['a', '%E0%A4%A', 'b']);
});

test('sanitizeFileName removes separators but keeps readable names', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(sanitizeFileName('a\\b\0c'), 'a_bc');
  assert.equal(sanitizeFileName('   '), 'arquivo');
  assert.equal(sanitizeFileName('relatório final.pdf'), 'relatório final.pdf');
});
