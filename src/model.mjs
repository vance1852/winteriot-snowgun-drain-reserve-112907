// 领域资料装载与归一化。
// records.json 由既有 input.mjs 做 SHA-256 校验后读取；
// plant.json 是本项目新增的合成设备资料（泵档位、冷窗产雪表、排空时长等）。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readInput } from '../input.mjs';

export const EPS = 1e-9;

export function round2(n) {
  return Math.round((n + EPS) * 100) / 100;
}

// 半开区间 [lo, hi) 的包含判断
export function inSpan(span, t) {
  return t >= span[0] - EPS && t < span[1] - EPS;
}

function fail(msg) {
  throw new Error('资料校验失败：' + msg);
}

function assertBand(name, band) {
  if (!Array.isArray(band) || band.length !== 2 || !(band[0] <= band[1])) {
    fail(`${name} 必须是 [下限, 上限] 且下限不大于上限`);
  }
}

/**
 * 把 records.json（固定夹具）与 plant.json（扩展资料）归一化为同一对象。
 * 不修改原始记录；产雪表按冷窗展开，缺省回退到枪上的单一 yield 区间。
 */
export function normalize(records, ext = {}) {
  if (!records || typeof records !== 'object') fail('records 为空');
  for (const key of ['trunks', 'drain', 'guns']) {
    if (!records[key]) fail(`缺少 ${key}`);
  }

  const trunks = {};
  for (const [id, t] of Object.entries(records.trunks)) {
    if (!(t.max > 0)) fail(`主管 ${id} 的 max 必须为正数`);
    if (!(t.tank > 0)) fail(`主管 ${id} 的 tank 必须为正数`);
    const pump = ext.pumps?.[id];
    const gears = pump?.gears?.length
      ? pump.gears.map(g => {
          if (!(g.flow > 0)) fail(`主管 ${id} 泵档 ${g.id} 流量非法`);
          return { id: String(g.id), flow: g.flow };
        })
      : [{ id: '默认档', flow: t.max }];
    if (!gears.some(g => Math.abs(g.flow - t.max) <= EPS)) {
      // records 里的 max 是当前在用泵档上限，泵档表必须包含它
      gears.push({ id: '默认档', flow: t.max });
    }
    trunks[id] = { id, max: t.max, tank: t.tank, gears };
  }

  const lows = {};
  for (const [id, d] of Object.entries(records.drain)) {
    assertBand(`低点 ${id} 的 need`, d.need);
    if (!(d.latestClear >= 0)) fail(`低点 ${id} 的 latestClear 非法`);
    lows[id] = {
      id,
      need: [...d.need],
      latestClear: d.latestClear,
      drainSlots: ext.drain?.[id]?.drainSlots ?? ext.defaults?.drainSlots ?? 1,
    };
  }

  const windows = Array.isArray(ext.windows) ? ext.windows : [];
  for (const w of windows) {
    if (!w.id) fail('冷窗缺少 id');
    assertBand(`冷窗 ${w.id} 的湿球温度区间`, w.wetBulb);
  }

  const guns = records.guns.map(g => {
    if (!trunks[g.trunk]) fail(`枪 ${g.id} 引用了未知主管 ${g.trunk}`);
    if (!lows[g.low]) fail(`枪 ${g.id} 引用了未知低点 ${g.low}`);
    assertBand(`枪 ${g.id} 的 span`, g.span);
    assertBand(`枪 ${g.id} 的 yield`, g.yield);
    if (!(g.rate > 0) || !(g.drainRate > 0) || !(g.need > 0)) {
      fail(`枪 ${g.id} 的 rate/drainRate/need 必须为正数`);
    }
    // 每扇冷窗一条产雪带；缺省窗回退到枪自带 yield
    const windowYields = [];
    for (const w of windows) {
      const band = w.yields?.[g.id] ?? g.yield;
      assertBand(`枪 ${g.id} 在冷窗 ${w.id} 的 yield`, band);
      windowYields.push({ windowId: w.id, lo: band[0], hi: band[1] });
    }
    windowYields.push({ windowId: null, lo: g.yield[0], hi: g.yield[1] });
    return {
      id: g.id,
      trunk: g.trunk,
      rate: g.rate,
      span: [...g.span],
      need: g.need,
      drainRate: g.drainRate,
      low: g.low,
      windowYields,
    };
  });

  return { trunks, lows, guns, windows, source: records };
}

export async function loadPlant(folder = 'fixtures') {
  // readInput 已对 program.txt / records.json 做哈希校验
  const input = await readInput(folder);
  let ext = {};
  try {
    ext = JSON.parse(await readFile(join(folder, 'plant.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const plant = normalize(input.records, ext);
  plant.program = input.source;
  return plant;
}

export function yieldBand(plant, gunId, windowId = null) {
  const gun = plant.guns.find(g => g.id === gunId);
  if (!gun) fail(`未知喷枪 ${gunId}`);
  const hit = gun.windowYields.find(w => w.windowId === windowId);
  if (hit) return { lo: hit.lo, hi: hit.hi };
  const fallback = gun.windowYields.find(w => w.windowId === null);
  return { lo: fallback.lo, hi: fallback.hi };
}

/** 读取并校验一张组合喷雪工单 */
export async function loadOrder(plant, file, readJson) {
  const raw = readJson
    ? await readJson(file)
    : JSON.parse(await readFile(file, 'utf8'));
  if (!raw.id) fail('工单缺少 id');
  if (raw.windowId && !plant.windows.some(w => w.id === raw.windowId)) {
    fail(`工单引用了未知冷窗 ${raw.windowId}`);
  }
  const segments = {};
  const demand = raw.segments ?? {};
  for (const gun of plant.guns) {
    const v = demand[gun.id];
    if (v !== undefined) {
      if (!(v >= 0)) fail(`工单中段 ${gun.id} 的待补量非法`);
      segments[gun.id] = v;
    } else {
      segments[gun.id] = gun.need;
    }
  }
  for (const id of Object.keys(demand)) {
    if (!segments[id]) fail(`工单引用了未知喷枪段 ${id}`);
  }
  const blocked = new Set(raw.blocked ?? []);
  for (const id of blocked) {
    if (!plant.guns.some(g => g.id === id)) fail(`blocked 引用了未知喷枪 ${id}`);
  }
  return {
    id: raw.id,
    windowId: raw.windowId ?? null,
    horizon: raw.horizon ?? null,
    segments,
    blocked,
  };
}
