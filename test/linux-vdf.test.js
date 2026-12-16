'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVdf, getKeyCI } = require('../linux/vdf');

test('linux vdf: parses the current libraryfolders.vdf format', () => {
  const text = `"libraryfolders"
{
	"0"
	{
		"path"		"/home/deck/.local/share/Steam"
		"label"		""
		"apps"
		{
			"228980"		"123"
		}
	}
	"1"
	{
		"path"		"/run/media/mmcblk0p1"
		"label"		"SD"
		"apps"
		{
			"213610"		"5918406522"
		}
	}
}`;
  const parsed = parseVdf(text);
  assert.equal(parsed.libraryfolders['1'].path, '/run/media/mmcblk0p1');
  assert.deepEqual(Object.keys(parsed.libraryfolders['1'].apps), ['213610']);
  assert.equal(parsed.libraryfolders['0'].label, '');
});

test('linux vdf: parses the legacy LibraryFolders format', () => {
  const parsed = parseVdf('"LibraryFolders"\n{\n\t"TimeNextStatsReport"\t\t"1"\n\t"1"\t\t"/mnt/games/SteamLibrary"\n}\n');
  assert.equal(getKeyCI(parsed, 'libraryfolders')['1'], '/mnt/games/SteamLibrary');
});

test('linux vdf: handles escapes, comments, conditionals and bare tokens', () => {
  const parsed = parseVdf('// comment\n"root" { "a\\\\b" "x\\"y" bare value [$WIN32] "n" "line\\nbreak" }');
  assert.equal(parsed.root['a\\b'], 'x"y');
  assert.equal(parsed.root.bare, 'value');
  assert.equal(parsed.root.n, 'line\nbreak');
});

test('linux vdf: tolerates truncated or garbage input without throwing', () => {
  assert.deepEqual(parseVdf(''), {});
  assert.deepEqual(parseVdf(null), {});
  const parsed = parseVdf('"AppState"\n{\n\t"installdir"\t\t"Sonic Adventure 2"\n\t"incomplete');
  assert.equal(parsed.AppState.installdir, 'Sonic Adventure 2');
  assert.doesNotThrow(() => parseVdf('}}}{{{ "a" '));
});

test('linux vdf: strips a UTF-8 BOM', () => {
  const parsed = parseVdf('﻿"AppState" { "appid" "213610" }');
  assert.equal(parsed.AppState.appid, '213610');
});

test('linux vdf: getKeyCI looks keys up case-insensitively', () => {
  const obj = { InstallDir: 'X' };
  assert.equal(getKeyCI(obj, 'installdir'), 'X');
  assert.equal(getKeyCI(obj, 'missing'), undefined);
  assert.equal(getKeyCI(null, 'a'), undefined);
});
