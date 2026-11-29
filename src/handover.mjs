// 交班包与冷窗收尾决策。
// endingOptions 回答“冷窗将结束，先办哪个排空或安全停在哪一段”：
//   先列能在 latestClear 前排空的低点（按截止时刻升序），
//   再列各湿支路能否安全停喷（停喷后仍需合流排空成立）。
import { EPS, round2 } from './model.mjs';
import { checkDrainFeasibility } from './planner.mjs';
import { CATEGORY_CN } from './accounting.mjs';

export function buildHandover(store, now) {
  const t = now ?? store.now ?? 0;
  const guns = [...store.guns.values()].map(g => ({
    gun: g.id,
    trunk: g.trunk,
    category: g.category,
    categoryCn: CATEGORY_CN[g.category],
    water: g.water,
    measuredSnow: g.snow,
    quality: g.quality,
    remaining: g.remaining,
    completed: g.completed,
    warnings: g.warnings,
  }));

  const lows = [...store.lows.values()].map(low => ({
    low: low.id,
    status: low.status,
    provenClearAt: low.provenClearAt,
    drainRequests: low.drainRequests,
    latestClear: low.latestClear,
    windowLeft: round2(low.latestClear - t),
  }));

  const trunks = [...store.trunks.values()].map(trunk => ({
    trunk: trunk.id,
    running: trunk.running,
    gear: trunk.gear,
    canSwitchGear: trunk.canSwitchGear,
    waterUsed: trunk.waterUsed,
    tankLevel: trunk.tankLevel,
    tank: trunk.tank,
  }));

  const blockers = [];
  for (const trunk of store.trunks.values()) {
    if (!trunk.canSwitchGear) {
      blockers.push({
        scope: `主管 ${trunk.id}`,
        rule: '禁止切换泵档',
        reason: '存在湿过且未证实排空的支路，共用管路不能当作已可切另一档',
      });
    }
  }

  return {
    at: t,
    guns,
    lows,
    trunks,
    blockers,
    endingOptions: endingOptions(store, t),
  };
}

export function endingOptions(store, now) {
  const wetGuns = [...store.guns.values()].filter(g => g.lastWetAt > -Infinity);
  const byLow = new Map();
  for (const g of wetGuns) {
    if (!byLow.has(g.low)) byLow.set(g.low, []);
    byLow.get(g.low).push(g);
  }

  const drainActions = [];
  const safeStops = [];

  for (const [lowId, guns] of byLow) {
    const low = store.lows.get(lowId);
    // 已证实清空的低点不再占用收尾机会
    if (low.provenClearAt != null) continue;
    const ids = guns.map(g => g.id);
    const checks = checkDrainFeasibility(store.plant, ids);
    const check = checks[0];
    const timeLeft = low.latestClear - now;
    const slots = low.drainSlots ?? 1;
    const timeFeasible = timeLeft >= slots - EPS;
    const canDrainNow =
      check.feasible &&
      timeFeasible &&
      !guns.some(g => g.valveOpen && store.trunks.get(g.trunk)?.running);

    drainActions.push({
      low: lowId,
      wetBranches: ids,
      totalDrainRate: check.totalDrainRate,
      need: check.need,
      latestClear: low.latestClear,
      timeLeft: round2(timeLeft),
      feasible: check.feasible,
      timeFeasible,
      reason: !check.feasible
        ? check.reason
        : !timeFeasible
          ? `合流可行但剩余窗口 ${round2(timeLeft)} 不足排空 ${slots} 槽，已无法在截止前清空`
          : canDrainNow
            ? '合流排空满足需求且在截止前，可立即办理'
            : '合流可行，但尚有喷枪在喷，需先停喷',
      // 截止越近越优先；时间已不够的排到最后
      rank: check.feasible && timeFeasible ? timeLeft : Infinity,
    });
  }

  // 安全停喷：停掉某枪后，同低点其余湿支路（含它自己）合流排空仍需成立。
  for (const g of wetGuns) {
    const low = store.lows.get(g.low);
    if (low.provenClearAt != null) continue;
    const peers = wetGuns.filter(x => x.low === g.low).map(x => x.id);
    const check = checkDrainFeasibility(store.plant, peers)[0];
    const slots = low.drainSlots ?? 1;
    const stopThenDrain = check.feasible &&
      low.latestClear - now >= slots - EPS;
    safeStops.push({
      gun: g.id,
      low: g.low,
      canStop: stopThenDrain,
      reason: stopThenDrain
        ? `停喷后支路合流排空 ${check.totalDrainRate} 落在 need ${check.need.join('~')}，可在 ${low.latestClear} 前清空`
        : `停喷后仍无法满足低点 ${g.low} 排空条件：${check.reason}，需等待合流支路配合`,
    });
  }

  drainActions.sort((a, b) => a.rank - b.rank);
  return {
    drainFirst: drainActions,
    safeStops,
    recommendation: recommend(drainActions, safeStops),
  };
}

function recommend(drainActions, safeStops) {
  // 没有未清空低点：收尾正常，无需再排空
  if (drainActions.length === 0) {
    return {
      action: 'all-clear',
      text: '所有湿过支路的低点均已证实清空，共用管路可正常交接切档',
    };
  }
  const ready = drainActions.find(d => d.feasible && d.timeFeasible && d.timeLeft >= 0);
  if (ready) {
    return {
      action: 'drain',
      text: `优先为低点 ${ready.low}（支路 ${ready.wetBranches.join('+')}）办理排空，` +
            `剩余窗口 ${ready.timeLeft}，合流 ${ready.totalDrainRate} 满足 ${ready.need.join('~')}`,
    };
  }
  const stoppable = safeStops.find(s => s.canStop);
  if (stoppable) {
    return {
      action: 'stop-then-drain',
      text: `先安全停喷 ${stoppable.gun}，随即在低点 ${stoppable.low} 合流排空`,
    };
  }
  return {
    action: 'hold-safe',
    text: '没有低点能在截止前排空，保持当前档位并立即上报，禁止切换共用管路泵档',
  };
}
