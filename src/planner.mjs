// 组合喷雪规划器。
// 约束（同一主管内按整数时间槽逐槽核算）：
//   1. 任意槽：在喷枪流量 + 排空流量 ≤ 泵档流量上限；
//   2. 总支水（rate × 喷雪槽数）≤ 水箱蓄水；
//   3. 支路隔离（blocked / 阀门不可达）的枪不参与；
//   4. 每条湿过的支路都必须在低点 latestClear 之前排空：
//      排空总流量 = 各支路 drainRate 之和，必须落在低点 need[min,max] 内；
//   5. 排空槽必须晚于该低点所有支路的喷雪结束时刻。
// 目标按字典序：排空可行 > 保守满足段数 > 保守雪量 > 提早收工。
import { EPS, round2, yieldBand } from './model.mjs';

const NODE_CAP = 200_000;

/**
 * 只做排空能力核算：给定一组将要喷雪的支路，低点排空是否成立。
 * 不检查时间槽（时间槽在完整规划里检查），供交班场景复用。
 */
export function checkDrainFeasibility(plant, wetGunIds) {
  const byLow = new Map();
  for (const id of wetGunIds) {
    const gun = plant.guns.find(g => g.id === id);
    if (!gun) throw new Error(`未知喷枪 ${id}`);
    if (!byLow.has(gun.low)) byLow.set(gun.low, []);
    byLow.get(gun.low).push(gun);
  }
  return [...byLow.entries()].map(([lowId, guns]) => {
    const low = plant.lows[lowId];
    const total = round2(guns.reduce((s, g) => s + g.drainRate, 0));
    const [min, max] = low.need;
    const feasible = total >= min - EPS && total <= max + EPS;
    return {
      low: lowId,
      wetBranches: guns.map(g => g.id),
      totalDrainRate: total,
      need: [min, max],
      latestClear: low.latestClear,
      feasible,
      reason: feasible
        ? null
        : total < min - EPS
          ? `合流排空 ${total} 低于低点 ${lowId} 最小需求 ${min}`
          : `合流排空 ${total} 高于低点 ${lowId} 最大需求 ${max}`,
    };
  });
}

function sprayOptions(plant, gun, demand, band, horizon) {
  const [spanLo, spanHi] = gun.span;
  const maxEnd = horizon == null ? spanHi : Math.min(spanHi, horizon);
  const opts = [{ gun: gun.id, spray: null }]; // 不喷也是一种选择（保排空）
  if (demand <= EPS) return opts;
  for (let start = spanLo; start < maxEnd; start++) {
    for (let end = start + 1; end <= maxEnd; end++) {
      const duration = end - start;
      const water = gun.rate * duration;
      opts.push({
        gun: gun.id,
        spray: {
          start,
          end,
          water,
          snowLo: round2(water * band.lo),
          snowHi: round2(water * band.hi),
        },
      });
    }
  }
  return opts;
}

/** 在已经固定的喷雪安排上，为每个湿过支路的低点找排空槽；返回动作或 null。 */
function placeDrains(plant, trunkId, sprays, gearFlow, horizon) {
  const byLow = new Map();
  for (const sp of sprays) {
    const gun = plant.guns.find(g => g.id === sp.gun);
    if (!byLow.has(gun.low)) byLow.set(gun.low, []);
    byLow.get(gun.low).push({ gun, sp });
  }
  const drains = [];
  // 按截止时刻排序，最紧的低点先放
  const entries = [...byLow.entries()].sort(
    (a, b) => plant.lows[a[0]].latestClear - plant.lows[b[0]].latestClear,
  );
  for (const [lowId, list] of entries) {
    const low = plant.lows[lowId];
    const total = round2(list.reduce((s, { gun }) => s + gun.drainRate, 0));
    if (total < low.need[0] - EPS || total > low.need[1] + EPS) return null;
    const earliest = Math.max(...list.map(({ sp }) => sp.end));
    // latestClear 是“必须已清空”的时刻：排空区间 end 不得晚于它
    const latestStart = low.latestClear - low.drainSlots;
    if (horizon != null) {
      if (earliest > horizon - low.drainSlots) return null;
    }
    let placed = null;
    outer: for (let s = earliest; s <= latestStart; s++) {
      for (let k = 0; k < low.drainSlots; k++) {
        const slot = s + k;
        if (conflicts(plant, trunkId, sprays, drains, slot, total, gearFlow)) {
          continue outer;
        }
      }
      placed = {
        low: lowId,
        start: s,
        end: s + low.drainSlots,
        flow: total,
        branches: list.map(({ gun }) => gun.id),
      };
      break;
    }
    if (!placed) return null;
    drains.push(placed);
  }
  return drains;
}

function conflicts(plant, trunkId, sprays, drains, slot, extraFlow, gearFlow) {
  let used = extraFlow;
  for (const sp of sprays) {
    if (slot >= sp.start && slot < sp.end) {
      used += plant.guns.find(g => g.id === sp.gun).rate;
    }
  }
  for (const dr of drains) {
    if (slot >= dr.start && slot < dr.end) used += dr.flow;
  }
  return used > gearFlow + EPS;
}

function scorePlan(plant, order, sprays, drains) {
  let conservative = 0;
  let satisfied = 0;
  let sprayEnd = 0;
  for (const sp of sprays) {
    conservative += sp.snowLo;
    if (sp.snowLo >= order.segments[sp.gun] - EPS) satisfied++;
    sprayEnd = Math.max(sprayEnd, sp.end);
  }
  const drainEnd = drains.reduce((m, d) => Math.max(m, d.end), sprayEnd);
  // 字典序：排空可行（由调用方保证 true）、满足段数、保守雪量、负收工时刻
  return { satisfied, conservative: round2(conservative), end: drainEnd };
}

function betterScore(a, b) {
  if (a.satisfied !== b.satisfied) return a.satisfied > b.satisfied;
  if (Math.abs(a.conservative - b.conservative) > EPS) {
    return a.conservative > b.conservative;
  }
  return a.end < b.end;
}

function planTrunk(plant, order, trunkId, gearFlow) {
  const trunkGuns = plant.guns.filter(
    g => g.trunk === trunkId && !order.blocked.has(g.id),
  );
  const tank = plant.trunks[trunkId].tank;
  const perGun = trunkGuns.map(g => ({
    gun: g,
    band: yieldBand(plant, g.id, order.windowId),
    options: sprayOptions(plant, g, order.segments[g.id],
      yieldBand(plant, g.id, order.windowId), order.horizon),
  }));

  let nodes = 0;
  let truncated = false;
  let best = null; // 含排空可行的最佳叶
  let bestInfeasible = null; // 排空不可行时的兜底（保排空原则下只作参照）

  const chosen = [];
  function dfs(i) {
    if (++nodes > NODE_CAP) {
      truncated = true;
      return;
    }
    if (i === perGun.length) {
      const sprays = chosen.map(c => c.spray).filter(Boolean);
      const water = round2(sprays.reduce((s, sp) => s + sp.water, 0));
      if (water > tank + EPS) return;
      const drains = placeDrains(plant, trunkId, sprays, gearFlow, order.horizon);
      const sc = scorePlan(plant, order, sprays, drains ?? []);
      const leaf = { sprays, drains, water, score: sc, drainOk: !!drains };
      // 全不喷的空方案不能冒充“排空可行”：没有喷雪就没有排空义务，
      // 只在所有喷雪方案都不可行时作为兜底参照。
      if (drains && sprays.length > 0) {
        if (!best || betterScore(sc, best.score)) best = leaf;
      } else if (!bestInfeasible || betterScore(sc, bestInfeasible.score)) {
        bestInfeasible = leaf;
      }
      return;
    }
    // 先试喷雪选项，再试不喷，保证确定性
    for (const opt of perGun[i].options) {
      if (!opt.spray) {
        chosen.push({ gun: perGun[i].gun.id, spray: null });
      } else {
        const sp = { gun: opt.gun, ...opt.spray };
        // 逐槽流量与水箱剪枝
        let prune = false;
        for (let t = sp.start; t < sp.end; t++) {
          if (conflicts(plant, trunkId, chosen.map(c => c.spray).filter(Boolean),
            [], t, perGun[i].gun.rate, gearFlow)) {
            prune = true;
            break;
          }
        }
        const waterSoFar = chosen.reduce(
          (s, c) => s + (c.spray?.water ?? 0), 0) + sp.water;
        if (prune || waterSoFar > tank + EPS) continue;
        chosen.push({ gun: opt.gun, spray: sp });
      }
      dfs(i + 1);
      chosen.pop();
      if (truncated) return;
    }
  }
  dfs(0);

  const winner = best ?? bestInfeasible;
  return buildTrunkPlan(
    plant, order, trunkId, gearFlow, perGun, winner, truncated, !!best,
    plant.guns.filter(g => g.trunk === trunkId && order.blocked.has(g.id)),
  );
}

function buildTrunkPlan(plant, order, trunkId, gearFlow, perGun, winner, truncated, hasFeasible, blockedGuns) {
  const actions = [];
  const shortened = [];
  const blockers = [];
  let waterUsed = 0;
  let conservativeSnow = 0;

  if (winner) {
    for (const sp of winner.sprays) {
      const gun = plant.guns.find(g => g.id === sp.gun);
      waterUsed += sp.water;
      conservativeSnow += sp.snowLo;
      const demand = order.segments[gun.id];
      const fullDuration = gun.span[1] - gun.span[0];
      const duration = sp.end - sp.start;
      if (sp.snowLo < demand - EPS) {
        const reasons = [];
        if (duration < fullDuration) reasons.push('为低点排空与冷窗截止缩短喷程');
        if (winner.water >= plant.trunks[trunkId].tank - EPS) reasons.push('水箱蓄水触顶');
        if (!reasons.length) reasons.push('泵流量上限下保守产雪仍不足');
        shortened.push({ gun: gun.id, reason: reasons.join('；') });
      }
      actions.push({
        type: 'spray',
        gun: gun.id,
        span: [sp.start, sp.end],
        flow: gun.rate,
        water: sp.water,
        plannedSnow: [sp.snowLo, sp.snowHi],
        remainingDemand: demand, // 计划不扣减待补量，只做对照
      });
    }
    if (winner.drains) {
      for (const dr of winner.drains) {
        actions.push({
          type: 'drain',
          low: dr.low,
          span: [dr.start, dr.end],
          flow: dr.flow,
          branches: dr.branches,
        });
      }
    }
  }

  // 阻断信息分两类：支路隔离、低点排空不成立（按赢家方案实际湿过的支路核算）
  for (const gun of blockedGuns) {
    blockers.push({ gun: gun.id, reason: '支路隔离阀关闭或路径不可连通' });
  }
  const wetIds = winner ? winner.sprays.map(sp => sp.gun) : [];
  const involvedLowIds = [...new Set(perGun.map(({ gun }) => gun.low))];
  const wetChecks = wetIds.length ? checkDrainFeasibility(plant, wetIds) : [];
  const drainChecks = involvedLowIds.map(lowId =>
    wetChecks.find(c => c.low === lowId) ?? {
      low: lowId, wetBranches: [], totalDrainRate: 0,
      need: plant.lows[lowId].need, latestClear: plant.lows[lowId].latestClear,
      feasible: hasFeasible,
      reason: hasFeasible ? null : '该低点没有可合流排空的湿支路（可能全部被隔离）',
    });
  if (!hasFeasible) {
    blockers.push(
      ...drainChecks.filter(c => !c.feasible).map(c => ({
        gun: c.wetBranches.join('+') || c.low,
        reason: `低点 ${c.low} 排空不成立：${c.reason}`,
      })),
    );
  }
  actions.sort((a, b) => a.span[0] - b.span[0] || a.span[1] - b.span[1]);
  return {
    trunk: trunkId,
    gear: { flow: gearFlow },
    actions,
    waterUsed: round2(waterUsed),
    tank: plant.trunks[trunkId].tank,
    conservativeSnow: round2(conservativeSnow),
    shortened,
    blockers,
    drainChecks,
    drainOk: winner ? hasFeasible : true,
    searchTruncated: truncated,
  };
}

/** 规划一张组合工单：主管之间相互独立，分别搜索后汇总。 */
export function planWork(plant, order) {
  const normOrder = order.blocked instanceof Set
    ? order
    : { ...order, blocked: new Set(order.blocked ?? []) };
  const trunkIds = [...new Set(plant.guns.map(g => g.trunk))];
  const trunkPlans = {};
  const warnings = [];
  for (const id of trunkIds) {
    // 工单不指定泵档时使用 records 中的当前上限档
    const gearFlow = normOrder.gears?.[id] ?? plant.trunks[id].max;
    if (gearFlow > plant.trunks[id].max + EPS) {
      throw new Error(`主管 ${id} 指定泵档 ${gearFlow} 超过上限 ${plant.trunks[id].max}`);
    }
    trunkPlans[id] = planTrunk(plant, normOrder, id, gearFlow);
    if (trunkPlans[id].searchTruncated) {
      warnings.push(`主管 ${id} 搜索触及节点上限，结果为当前最优近似`);
    }
  }
  const allDrainChecks = Object.values(trunkPlans).flatMap(t => t.drainChecks);
  const feasible =
    Object.values(trunkPlans).every(t => t.drainOk) &&
    allDrainChecks.every(c => c.feasible);
  return {
    orderId: normOrder.id,
    windowId: normOrder.windowId,
    feasible,
    trunkPlans,
    drainChecks: allDrainChecks,
    warnings,
  };
}
