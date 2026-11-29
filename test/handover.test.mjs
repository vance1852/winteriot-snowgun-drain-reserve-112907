import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadPlant, loadOrder } from '../src/model.mjs';
import { runScenario } from '../src/harness.mjs';
import { buildHandover, endingOptions } from '../src/handover.mjs';
import { whyHeld } from '../src/accounting.mjs';

const plant = await loadPlant('fixtures/workshop');
const order = await loadOrder(plant, 'fixtures/workshop/orders/wo-1.json',
  f => readFile(f, 'utf8').then(JSON.parse));
const scenario = async name =>
  JSON.parse(await readFile(`fixtures/workshop/scenarios/${name}`, 'utf8'));

test('交班包含阻断规则与三分类回传', async () => {
  const { store } = await runScenario(plant, order, await scenario('shift-blocked-gear.json'));
  const pack = buildHandover(store, 7);
  assert.ok(pack.blockers.some(b => b.scope === '主管 H' && /切档|泵档/.test(b.rule)));
  const cats = Object.fromEntries(pack.guns.map(g => [g.gun, g.categoryCn]));
  assert.equal(cats.U, '造在目标段');
  assert.equal(cats.I, '已喷但没有足够产雪证据');
  assert.equal(cats.L, '未喷');
});

test('whyHeld 同时给出供水与放水占用原因', async () => {
  const { store } = await runScenario(plant, order, await scenario('shift-blocked-gear.json'));
  const reasons = whyHeld(store);
  assert.ok(reasons.some(r => r.kind === '放水' && /H0/.test(r.scope)));
  assert.ok(reasons.some(r => r.kind === '供水' && /禁止切换泵档/.test(r.reason)));
});

test('冷窗收尾：双枪湿 H0 时推荐先排空，且给出安全停喷判断', async () => {
  const { store } = await runScenario(plant, order, await scenario('window-ending.json'));
  const opts = endingOptions(store, 4);
  const h0 = opts.drainFirst.find(d => d.low === 'H0');
  assert.equal(h0.feasible, true); // 3+3=6 ∈ [4,6]
  assert.equal(h0.timeLeft, 2);   // latestClear 6 - now 4
  assert.equal(opts.recommendation.action, 'drain');
  assert.match(opts.recommendation.text, /H0/);
  for (const s of opts.safeStops.filter(s => s.low === 'H0')) {
    assert.equal(s.canStop, true);
  }
});

test('截止时刻已过则不再推荐排空，给出保持安全档位建议', async () => {
  const { store } = await runScenario(plant, order, await scenario('window-ending.json'));
  const opts = endingOptions(store, 6);
  const h0 = opts.drainFirst.find(d => d.low === 'H0');
  assert.equal(h0.timeLeft, 0);
  assert.equal(opts.recommendation.action, 'hold-safe');
});

test('正常交班后没有阻断，收尾建议不再要求排空', async () => {
  const { store } = await runScenario(plant, order, await scenario('shift-normal.json'));
  const pack = buildHandover(store, 9);
  assert.equal(pack.blockers.length, 0);
  assert.deepEqual(pack.endingOptions.drainFirst, []);
  assert.ok(pack.trunks.every(t => t.canSwitchGear === true));
});
