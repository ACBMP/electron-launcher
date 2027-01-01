'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mergeIni} = require('../lib/ini');

test('nothing new leaves the file byte for byte', () => {
	const mine = '[a]\r\nX = 5 \r\n\r\n';
	assert.deepEqual(mergeIni(mine, '[A]\nx=1\n'), {text: mine, added: []});
});

test('adds keys to their section, in the file\'s line endings', () => {
	const {text, added} = mergeIni('[A]\r\nX=5\r\n\r\n[B]\r\nY=6', '[A]\nX=1\nNew=2\n[B]\nY=1\n; help\nZ=3\n');
	assert.equal(text, '[A]\r\nX=5\r\nNew=2\r\n\r\n[B]\r\nY=6\r\n; help\r\nZ=3\r\n');
	assert.deepEqual(added, ['A.New', 'B.Z']);
});

test('an option the player commented out stays off', () => {
	const mine = '[A]\n;X=5\n';
	assert.equal(mergeIni(mine, '[A]\nX=1\n').text, mine);
});

test('the same key in another section is a different setting', () => {
	assert.equal(mergeIni('[A]\nEnabled=false\n', '[A]\nEnabled=true\n[B]\nEnabled=true\n').text,
		'[A]\nEnabled=false\n\n[B]\nEnabled=true\n');
});

test('an empty file gets everything', () => {
	assert.equal(mergeIni('', '; about A\n[A]\nX=1\n').text, '; about A\n[A]\nX=1\n');
});
