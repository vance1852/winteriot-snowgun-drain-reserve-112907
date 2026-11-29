import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("主管不足以并喷，停泵和低点实清空之间存在窗口。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.guns[0].rate+records.guns[1].rate>records.trunks.H.max);
  assert.ok(records.events[1].at<records.events[4].at);
});
