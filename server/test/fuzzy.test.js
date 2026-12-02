import test from 'node:test';
import assert from 'node:assert/strict';
import { fuzzyMatches, editDistance } from '../src/services/fuzzy.js';

test('finds products despite common typos', () => {
  assert.ok(fuzzyMatches('Oversized Black Hoodies Streetwear', 'hodie'));
  assert.ok(fuzzyMatches('Oversized Black Hoodies', 'hoddies'));
  assert.ok(fuzzyMatches('Cargo Pants', 'cargoo'));
  assert.ok(fuzzyMatches('Oversized Black T-Shirt', 'oversiezd blak'));
  assert.ok(fuzzyMatches('Graphic Tee', 'graphik'));
});
test('does not match unrelated words or very short typos', () => {
  assert.ok(!fuzzyMatches('Oversized Black Hoodies', 'jacket'));
  assert.ok(!fuzzyMatches('Graphic Tee', 'see'));
  assert.ok(!fuzzyMatches('Cargo Pants', 'zzzz'));
  assert.ok(!fuzzyMatches('Cargo Pants', ''));
});
test('every typed word must match', () => {
  assert.ok(!fuzzyMatches('Black Hoodie', 'hodie white'));
  assert.ok(fuzzyMatches('Black Hoodie', 'hodie blak'));
});
test('edit distance gives up early beyond the limit', () => {
  assert.equal(editDistance('kitten', 'sitting', 1), 2);
  assert.equal(editDistance('abc', 'abc', 1), 0);
});
