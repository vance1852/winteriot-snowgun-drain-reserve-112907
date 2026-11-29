import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPlant, loadOrder } from '../src/model.mjs';
import { EventStore, remainingFor, evidenceFor, CATEGORY } from '../src/accounting.mjs';
import { runScenario } from '../src/harness.mjs';

const plant = await loadPlant('fixtures/workshop');
const order = await loadOrder(plant, 'fixtures/workshop/orders/wo-1.json',
  f => readFile(f, 'utf8').then(JSON.parse));
const scenario = async name =>
  JSON.parse(await readFile(`fixtures/workshop/scenarios/${name}`, 'utf8'));

test('正常交班：U 造在目标段并完成，I 有进水但证据不足，L 未喷', async () => {
  const { store } = await runScenario(plant, order, await scenario('shift-normal.json'));
  const u = remainingFor(store, 'U');
  assert.equal(u.category, CATEGORY.ON_TARGET);
  assert.equal(u.completed, true);
  assert.equal(u.remaining, 0); // 实测 18 ≥ 待补 17，扣到 0 为止
  const i = remainingFor(store, 'I');
  assert.equal(i.category, CATEGORY.SPRAYED_UNVERIFIED); // 13 < 12×1.3=15.6
  assert.equal(i.completed, false);
  const l = remainingFor(store, 'L');
  assert.equal(l.category, CATEGORY.NOT_SPRAYED);
  assert.equal(l.remaining, 22); // 无实测，待补量全额保留
});

test('泵停不等于残水离开：无 low-clear 的 H0 保持积水并禁止切档', async () => {
  const { store } = await runScenario(plant, order, await scenario('shift-blocked-gear.json'));
  const low = store.lows.get('H0');
  assert.equal(low.status, 'drain-requested');
  assert.equal(low.provenClearAt, null);
  assert.equal(store.trunks.get('H').canSwitchGear, false);
  // J0 已证实清空，独立支干不受 H0 牵连
  assert.equal(store.lows.get('J0').status, 'proven-clear');
  assert.equal(store.trunks.get('J').canSwitchGear, true);
});

test('sticky：完成段不因其他段缺读数而重开', async () => {
  const store = new EventStore(plant, order);
  store.ingest({ device: 'U', kind: 'valve', at: 0, state: 'open' });
  store.ingest({ device: 'U', kind: 'water', span: [0, 4], value: 16 });
  store.ingest({ device: 'U', kind: 'snow', span: [0, 4], value: 20 });
  store.finalize();
  assert.equal(store.guns.get('U').completed, true);
  // 再来一批不完整事件（模拟其他段缺读数），重放后 U 仍关闭
  const store2 = new EventStore(plant, order);
  for (const ev of store.events) store2.ingest(ev);
  store2.ingest({ device: 'L', kind: 'valve', at: 5, state: 'open' });
  store2.finalize();
  assert.equal(store2.guns.get('U').completed, true);
  assert.equal(store2.guns.get('L').category, CATEGORY.SPRAYED_UNVERIFIED);
});

test('拟产雪不扣待补量：只有 snow 事件改变 remaining', async () => {
  const store = new EventStore(plant, order);
  store.ingest({ device: 'L', kind: 'valve', at: 0, state: 'open' });
  store.ingest({ device: 'L', kind: 'water', span: [0, 2], value: 8 });
  store.finalize();
  assert.equal(store.guns.get('L').remaining, 22); // 有进水、无落雪，不扣
  store.ingest({ device: 'L', kind: 'snow', span: [0, 2], value: 9 });
  store.finalize();
  assert.equal(store.guns.get('L').remaining, 13);
  // 超量落雪不产生负数
  store.ingest({ device: 'L', kind: 'snow', span: [2, 3], value: 50 });
  store.finalize();
  assert.equal(store.guns.get('L').remaining, 0);
});

test('落雪高于产雪带上沿仍算互证但给质量告警；低于下沿判证据不足', () => {
  const hi = new EventStore(plant, order);
  hi.ingest({ device: 'U', kind: 'water', span: [0, 1], value: 4 });
  hi.ingest({ device: 'U', kind: 'snow', span: [0, 1], value: 6 }); // > 4×1.4=5.6
  hi.finalize();
  assert.equal(hi.guns.get('U').quality, 'above-band');
  assert.equal(hi.guns.get('U').category, CATEGORY.ON_TARGET);
  assert.match(hi.guns.get('U').warnings[0], /高于/);

  const lo = new EventStore(plant, order);
  lo.ingest({ device: 'U', kind: 'water', span: [0, 1], value: 4 });
  lo.ingest({ device: 'U', kind: 'snow', span: [0, 1], value: 4 }); // < 4×1.1=4.4
  lo.finalize();
  assert.equal(lo.guns.get('U').quality, 'below-band');
  assert.equal(lo.guns.get('U').category, CATEGORY.SPRAYED_UNVERIFIED);
});

test('low-clear 早于湿管活动不被采信（旧清空记录）', () => {
  const store = new EventStore(plant, order);
  store.ingest({ device: 'H0', kind: 'low-clear', at: 1 });
  store.ingest({ device: 'U', kind: 'water', span: [2, 4], value: 8 });
  store.finalize();
  assert.equal(store.lows.get('H0').provenClearAt, null);
  assert.equal(store.lows.get('H0').status, 'water-held');
  store.ingest({ device: 'H0', kind: 'low-clear', at: 5 });
  store.finalize();
  assert.equal(store.lows.get('H0').provenClearAt, 5);
});

test('状态可落盘并重放，证据查询包含阀/表/低点全量回读', async () => {
  const { store } = await runScenario(plant, order, await scenario('shift-normal.json'));
  const dir = await mkdtemp(join(tmpdir(), 'snow-'));
  try {
    const file = join(dir, 'state.json');
    await store.save(file, 9);
    const reloaded = await EventStore.load(plant, file, order);
    const ev = evidenceFor(reloaded, 'U');
    assert.equal(ev.valve.open, true);
    assert.equal(ev.water, 12);
    assert.equal(ev.measuredSnow, 18);
    assert.equal(ev.lowPoint.provenClearAt, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('非法事件被拒：未知设备、未知种类、坏 span', () => {
  const store = new EventStore(plant, order);
  assert.throws(() => store.ingest({ device: 'X', kind: 'snow', span: [0, 1], value: 1 }), /不存在/);
  assert.throws(() => store.ingest({ device: 'U', kind: 'teleport', at: 1 }), /未知事件种类/);
  assert.throws(() => store.ingest({ device: 'U', kind: 'water', span: [2, 1], value: 1 }), /span/);
});
