import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadPlant, loadOrder } from '../src/model.mjs';
import { planWork } from '../src/planner.mjs';

const plant = await loadPlant('fixtures/workshop');
const load = f => loadOrder(plant, f,
  p => readFile(p, 'utf8').then(JSON.parse));

test('接下一张组合工单 WO-2：独立冷窗与档位下仍满足全部硬约束', async () => {
  const order = await load('fixtures/workshop/orders/wo-2.json');
  const plan = planWork(plant, order);
  assert.equal(plan.orderId, 'WO-2');
  assert.equal(plan.windowId, 'W2');
  assert.equal(plan.feasible, true);

  for (const t of Object.values(plan.trunkPlans)) {
    // 逐槽流量不超本工单实际档位
    const cap = t.gear.flow;
    for (let slot = 0; slot < order.horizon; slot++) {
      const used = t.actions
        .filter(a => slot >= a.span[0] && slot < a.span[1])
        .reduce((s, a) => s + a.flow, 0);
      assert.ok(used <= cap, `${t.trunk} 槽 ${slot} 超档`);
    }
    // 蓄水不超水箱
    assert.ok(t.waterUsed <= t.tank);
    // 每个实际湿过的低点都有排空动作且在截止前
    const wetLows = new Set(t.actions
      .filter(a => a.type === 'spray')
      .map(a => plant.guns.find(g => g.id === a.gun).low));
    for (const low of wetLows) {
      const drain = t.actions.find(a => a.type === 'drain' && a.low === low);
      assert.ok(drain, `${t.trunk} 缺少低点 ${low} 排空`);
      assert.ok(drain.span[1] <= plant.lows[low].latestClear);
    }
  }
});

test('WO-2 与 WO-1 互不污染：各自待补量独立，计划均不扣减待补量', async () => {
  const o1 = await load('fixtures/workshop/orders/wo-1.json');
  const o2 = await load('fixtures/workshop/orders/wo-2.json');
  assert.notEqual(o1.segments.U, o2.segments.U);
  for (const order of [o1, o2]) {
    const plan = planWork(plant, order);
    for (const t of Object.values(plan.trunkPlans)) {
      for (const a of t.actions.filter(x => x.type === 'spray')) {
        assert.equal(a.remainingDemand, order.segments[a.gun]);
      }
    }
  }
});

test('同一张工单在隔离某支路后排空不可行会被判为阻断而非静默放过', async () => {
  const order = await load('fixtures/workshop/orders/wo-2.json');
  const blocked = { ...order, id: 'WO-2b', blocked: ['L'] };
  const plan = planWork(plant, blocked);
  assert.equal(plan.feasible, false);
  const h = plan.trunkPlans.H;
  assert.ok(h.blockers.some(b => /隔离/.test(b.reason)));
  assert.ok(h.blockers.some(b => /H0/.test(b.reason)));
});
