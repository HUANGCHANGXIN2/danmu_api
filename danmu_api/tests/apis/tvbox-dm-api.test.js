import test from 'node:test';
import assert from 'node:assert/strict';
import { splitSeason, buildMatchFileName } from '../../apis/tvbox-dm-api.js';

test('splitSeason extracts trailing season markers', () => {
  assert.deepEqual(splitSeason('凡人修仙传'), { title: '凡人修仙传', season: null });
  assert.deepEqual(splitSeason('凡人修仙传 第二季'), { title: '凡人修仙传', season: 2 });
  assert.deepEqual(splitSeason('鬼灭之刃第3季'), { title: '鬼灭之刃', season: 3 });
  assert.deepEqual(splitSeason('某剧 第十二季'), { title: '某剧', season: 12 });
  assert.deepEqual(splitSeason('Rick and Morty Season 7'), { title: 'Rick and Morty', season: 7 });
  assert.deepEqual(splitSeason('Show S02'), { title: 'Show', season: 2 });
  assert.deepEqual(splitSeason('第一季'), { title: '第一季', season: null });
});

test('buildMatchFileName produces upstream-parsable names', () => {
  assert.equal(buildMatchFileName('凡人修仙传', '2020', 1, 3), '凡人修仙传.2020.S01E03');
  assert.equal(buildMatchFileName('凡人修仙传', '', 2, 12), '凡人修仙传.S02E12');
  assert.equal(buildMatchFileName('海贼王', 'abc', 1, 1100), '海贼王.S01E1100');
});
