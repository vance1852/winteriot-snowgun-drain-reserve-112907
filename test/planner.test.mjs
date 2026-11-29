import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadPlant, loadOrder, normalize } from '../src/model.mjs';
import { planWork, checkDrainFeasibility } from '../src/planner.mjs';

const plant = await loadPlant('fixtures/workshop');
const order = await loadOrder(plant, 'fixtures/workshop/orders/wo-1.json',
  f => readFile(f, 'utf8').then(JSON.parse));

test('单支路 H0 排空不成立，合流后成立（与夹具测试意图一致）', () => {
  const onlyU = checkDrainFeasibility(plant, ['U'])[0];
  assert.equal(onlyU.feasible, false);
  assert.match(onlyU.reason, /低于/);
  const both = checkDrainFeasibility(plant, ['U', 'L'])[0];
  assert.equal(both.feasible, true);
  assert.equal(both.totalDrainRate, 6);
});

test('规划满足泵流量、水箱、排空截止三类约束', () => {
  const plan = planWork(plant, order);
  assert.equal(plan.feasible, true);

  const H = plan.trunkPlans.H;
  const sprays = H.actions.filter(a => a.type === 'spray');
  const drains = H.actions.filter(a => a.type === 'drain');
  assert.equal(drains.length, 1);
  assert.deepEqual(drains[0].branches.sort(), ['L', 'U']);

  // 逐槽：喷雪与排空流量不超过泵档 7
  for (let t = 0; t < 9; t++) {
    const used = H.actions
      .filter(a => t >= a.span[0] && t < a.span[1])
      .reduce((s, a) => s + a.flow, 0);
    assert.ok(used <= 7, `槽 ${t} 流量 ${used} 超泵上限`);
  }
  // 水箱
  assert.ok(H.waterUsed <= H.tank);
  // U、L 不能并喷（4+4>7）：喷雪区间两两不重叠
  for (let i = 0; i < sprays.length; i++) {
    for (let j = i + 1; j < sprays.length; j++) {
      const [a, b] = [sprays[i].span, sprays[j].span];
      assert.ok(a[1] <= b[0] || b[1] <= a[0]);
    }
  }
  // 排空在 latestClear=6 之前（半开：end<=6），且晚于所有喷雪
  const drain = drains[0];
  assert.ok(drain.span[1] <= 6);
  for (const s of sprays) assert.ok(s.span[1] <= drain.span[0]);

  // 独立支路 J：I 可独立满足
  const J = plan.trunkPlans.J;
  assert.equal(J.drainOk, true);
  const iSpray = J.actions.find(a => a.type === 'spray' && a.gun === 'I');
  assert.ok(iSpray.plannedSnow[0] >= 12);
});

test('规划不扣减待补量：动作里保留原待补量，状态口径在核算侧', () => {
  const plan = planWork(plant, order);
  for (const a of plan.trunkPlans.H.actions.filter(x => x.type === 'spray')) {
    assert.equal(a.remainingDemand, order.segments[a.gun]);
  }
});

test('资源不足时允许缩短段并给出原因', () => {
  const tight = { ...order, id: 'tight', horizon: 7, segments: { ...order.segments, L: 40 } };
  const plan = planWork(plant, tight);
  const H = plan.trunkPlans.H;
  assert.equal(plan.feasible, true); // 排空仍保得住
  assert.ok(H.shortened.some(s => s.gun === 'L'));
  assert.match(H.shortened.find(s => s.gun === 'L').reason, /排空|水箱|产雪/);
});

test('支路隔离的枪不参与规划并给出阻断原因', () => {
  const blocked = { ...order, id: 'blocked', blocked: ['L'] };
  const plan = planWork(plant, blocked);
  // U 单独无法排空 H0 → 整体不可行
  assert.equal(plan.feasible, false);
  const note = plan.trunkPlans.H.blockers.flatMap(b => b.reason);
  assert.ok(note.some(r => /隔离|不可连通/.test(r)) ||
            note.some(r => /H0/.test(r)));
});

test('指定泵档超上限直接拒绝；低档下规划仍逐槽合法', () => {
  assert.throws(() => planWork(plant, { ...order, gears: { H: 9 } }), /超过上限/);
  const plan = planWork(plant, { ...order, gears: { H: 4, J: 3 } });
  for (const t of Object.values(plan.trunkPlans)) {
    const cap = t.trunk === 'H' ? 4 : 3;
    for (let slot = 0; slot < 9; slot++) {
      const used = t.actions
        .filter(a => slot >= a.span[0] && slot < a.span[1])
        .reduce((s, a) => s + a.flow, 0);
      assert.ok(used <= cap);
    }
  }
});

test('冷窗产雪表参与规划：W2 产雪带更低，保守产雪随之下降', () => {
  const p1 = planWork(plant, order);
  const p2 = planWork(plant, { ...order, windowId: 'W2' });
  assert.ok(p2.trunkPlans.H.conservativeSnow < p1.trunkPlans.H.conservativeSnow);
});
