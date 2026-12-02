import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../constants.js';

test('hashText: same text gives the same fingerprint', () => {
  assert.equal(hashText('The forge is cold.'), hashText('The forge is cold.'));
});

test('hashText: a one-character change gives a different fingerprint', () => {
  assert.notEqual(hashText('The forge is cold.'), hashText('The forge is cold!'));
  assert.notEqual(hashText('ab'), hashText('ba'));
});

test('hashText: empty and missing input are handled', () => {
  assert.equal(hashText(''), hashText(null));
  assert.equal(typeof hashText(undefined), 'string');
});
