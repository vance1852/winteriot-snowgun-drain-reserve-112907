import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadPlant, loadOrder, normalize, yieldBand } from '../src/model.mjs';

const raw = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const ext = JSON.parse(await readFile('fixtures/workshop/plant.json', 'utf8'));

test('归一化保留夹具事实并展开冷窗产雪表', () => {
  const plant = normalize(raw, ext);
  assert.equal(plant.guns.length, 3);
  assert.deepEqual(plant.trunks.H.gears.map(g => g.flow), [4, 7]);
  assert.equal(plant.windows.length, 2);
  assert.deepEqual(yieldBand(plant, 'U', 'W2'), { lo: 0.9, hi: 1.1 });
  // 未知冷窗回退到枪自带产雪带
  assert.deepEqual(yieldBand(plant, 'U', null), { lo: 1.1, hi: 1.4 });
});

test('缺少扩展资料时仍能按 records 单一产雪带工作', () => {
  const plant = normalize(raw);
  assert.deepEqual(plant.trunks.H.gears, [{ id: '默认档', flow: 7 }]);
  assert.deepEqual(yieldBand(plant, 'L'), { lo: 1.0, hi: 1.2 });
});

test('资料校验拒绝非法区间与未知引用', () => {
  const bad = structuredClone(raw);
  bad.guns[0].yield = [2, 1];
  assert.throws(() => normalize(bad), /yield/);
  const bad2 = structuredClone(raw);
  bad2.guns[0].trunk = 'X';
  assert.throws(() => normalize(bad2, ext), /未知主管/);
});

test('loadPlant 仍经过 SHA-256 清单核对', async () => {
  const plant = await loadPlant('fixtures/workshop');
  assert.equal(plant.source.guns[0].id, 'U');
});

test('工单读取：缺省待补量取枪 need，未知段被拒', async () => {
  const plant = normalize(raw, ext);
  const order = await loadOrder(plant, 'fixtures/workshop/orders/wo-1.json',
    f => readFile(f, 'utf8').then(JSON.parse));
  assert.equal(order.segments.U, 17);
  assert.equal(order.segments.L, 22);
  await assert.rejects(
    loadOrder(plant, null, async () => ({ id: 'x', segments: { Z: 1 } })),
    /未知喷枪段/,
  );
});
