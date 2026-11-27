/**
 * A raw control character in a source file is invisible in every editor and
 * every diff, and it silently breaks the regex it lands in.
 *
 * This has happened twice. A tool wrote `\b` into a pattern as a literal
 * backspace byte (0x08), so `/^tender value\x08/` stopped matching the label
 * "tender value" that POWERGRID actually prints — the money disappeared from
 * 160 tenders and the file looked completely correct on screen. The earlier
 * instance hit four patterns at once.
 *
 * The fix is to make the bytes visible to the test suite instead. A control
 * character that is genuinely wanted inside a string (GeM's text layer carries
 * 0x01 and 0x13) must be written as an escape sequence — `\u0001` — which is
 * plain ASCII in the file and therefore passes.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const SRC = path.resolve(import.meta.dirname, '..', 'src');
// Tab, newline and carriage return are the only control characters a source
// file has any business containing.
const FORBIDDEN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

function jsFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return jsFiles(full);
    return full.endsWith('.js') ? [full] : [];
  });
}

test('no source file contains a raw control character', () => {
  const offenders = [];
  for (const file of jsFiles(SRC)) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      const m = line.match(FORBIDDEN);
      if (!m) return;
      const code = `0x${m[0].charCodeAt(0).toString(16).padStart(2, '0')}`;
      offenders.push(`${path.relative(SRC, file)}:${i + 1} contains ${code} — write it as an escape sequence`);
    });
  }
  assert.deepEqual(offenders, [], `\n${offenders.join('\n')}\n`);
});
