// 交班核算：把班组回传事件按到达顺序重放成设备状态。
// 关键规则：
//   - 拟产雪不扣待补量；remaining 只随料雪计实测值下降，且不低于 0；
//   - 三分类：on-target（进水+落雪互证且在产雪带内）/
//             sprayed-unverified（已喷但没有足够产雪证据）/
//             not-sprayed（未喷）；
//   - 已完成的独立段 sticky，不因其他段缺读数而重开；
//   - pump-off 只停泵；低点是否清空只看晚于最近湿管活动的 low-clear。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { EPS, round2, yieldBand } from './model.mjs';
import { validateRecord } from './events.mjs';
import { checkDrainFeasibility } from './planner.mjs';

export const CATEGORY = {
  ON_TARGET: 'on-target',
  SPRAYED_UNVERIFIED: 'sprayed-unverified',
  NOT_SPRAYED: 'not-sprayed',
};

export const CATEGORY_CN = {
  [CATEGORY.ON_TARGET]: '造在目标段',
  [CATEGORY.SPRAYED_UNVERIFIED]: '已喷但没有足够产雪证据',
  [CATEGORY.NOT_SPRAYED]: '未喷',
};

function blankGun(gun) {
  return {
    id: gun.id,
    trunk: gun.trunk,
    low: gun.low,
    valveOpen: false,
    lastValveAt: null,
    water: 0,
    waterSpans: [],
    snow: 0,
    snowSpans: [],
    quality: null, // 'in-band' | 'below-band' | 'above-band'
    warnings: [],
    lastWetAt: -Infinity,
    category: CATEGORY.NOT_SPRAYED,
    completed: false,
    remaining: gun.need,
  };
}

export class EventStore {
  constructor(plant, order = null) {
    this.plant = plant;
    this.order = order;
    this.events = [];
    this.guns = new Map(plant.guns.map(g => [g.id, blankGun(g)]));
    this.lows = new Map(Object.entries(plant.lows).map(([id, low]) => [id, {
      id,
      latestClear: low.latestClear,
      need: low.need,
      drainSlots: low.drainSlots,
      drainRequests: [],
      clears: [],
      provenClearAt: null,
      status: 'dry', // dry | water-held | drain-requested | proven-clear
    }]));
    this.trunks = new Map(Object.entries(plant.trunks).map(([id, t]) => [id, {
      id,
      max: t.max,
      tank: t.tank,
      gear: null,
      running: false,
      pumpEvents: [],
      waterUsed: 0,
      tankLevel: null, // 无 tank 回读前保持未知，不用满箱冒充实测
      canSwitchGear: true,
    }]));
  }

  ingest(envelopeOrRecord) {
    const record = envelopeOrRecord.record ?? envelopeOrRecord;
    validateRecord(record, this.plant);
    const seq = this.events.length;
    this.events.push({ seq, ...record });
    this.#apply(record);
    return seq;
  }

  #apply(ev) {
    if (this.guns.has(ev.device)) {
      const g = this.guns.get(ev.device);
      switch (ev.kind) {
        case 'valve':
          g.valveOpen = ev.state === 'open';
          g.lastValveAt = ev.at;
          break;
        case 'pump-on':
        case 'pump-off':
          break; // 枪名下的泵事件只作来源标记，泵状态归主管
        case 'water':
          g.water = round2(g.water + ev.value);
          g.waterSpans.push({ span: ev.span, value: ev.value });
          g.lastWetAt = Math.max(g.lastWetAt, ev.span[1]);
          break;
        case 'snow':
          g.snow = round2(g.snow + ev.value);
          g.snowSpans.push({ span: ev.span, value: ev.value });
          g.lastWetAt = Math.max(g.lastWetAt, ev.span[1]);
          break;
        default:
          break;
      }
      return;
    }
    if (this.lows.has(ev.device)) {
      const low = this.lows.get(ev.device);
      if (ev.kind === 'drain-request') low.drainRequests.push(ev.at);
      if (ev.kind === 'low-clear') low.clears.push(ev.at);
      return;
    }
    const trunk = this.trunks.get(ev.device);
    if (trunk) {
      if (ev.kind === 'pump-on') {
        trunk.running = true;
        trunk.gear = ev.gear;
        trunk.pumpEvents.push(ev);
      } else if (ev.kind === 'pump-off') {
        trunk.running = false;
        trunk.pumpEvents.push(ev);
      } else if (ev.kind === 'water') {
        trunk.waterUsed = round2(trunk.waterUsed + ev.value);
      } else if (ev.kind === 'tank') {
        trunk.tankLevel = ev.level;
      }
    }
  }

  /** 重放结束后统一核算分类、完成态、低点与主管状态。 */
  finalize(now = null) {
    for (const g of this.guns.values()) {
      const band = yieldBand(this.plant, g.id, this.order?.windowId ?? null);
      const sprayed = g.water > EPS || g.valveOpen || g.waterSpans.length > 0;
      if (g.water > EPS && g.snow > EPS) {
        const loExpect = g.water * band.lo;
        const hiExpect = g.water * band.hi;
        if (g.snow + EPS < loExpect) {
          g.quality = 'below-band';
          g.warnings = [
            `实测落雪 ${g.snow} 低于产雪带下沿 ${round2(loExpect)}`];
        } else if (g.snow - EPS > hiExpect) {
          g.quality = 'above-band';
          g.warnings = [
            `实测落雪 ${g.snow} 高于产雪带上沿 ${round2(hiExpect)}`];
        } else {
          g.quality = 'in-band';
          g.warnings = [];
        }
      }
      const corroborated = g.quality === 'in-band' || g.quality === 'above-band';
      if (sprayed && corroborated) g.category = CATEGORY.ON_TARGET;
      else if (sprayed) g.category = CATEGORY.SPRAYED_UNVERIFIED;
      else g.category = CATEGORY.NOT_SPRAYED;

      const demand = this.order?.segments?.[g.id] ?? this.plant.guns
        .find(x => x.id === g.id).need;
      // 只按实测雪量扣待补量；计划量从不参与
      g.remaining = round2(Math.max(0, demand - g.snow));
      // sticky：完成后不重开
      if (!g.completed && g.snow + EPS >= demand && corroborated) {
        g.completed = true;
      }
    }

    for (const low of this.lows.values()) {
      const wetAt = Math.max(
        -Infinity,
        ...[...this.guns.values()]
          .filter(g => g.low === low.id)
          .map(g => g.lastWetAt),
      );
      const clearAfterWet = low.clears
        .filter(at => at >= wetAt - EPS)
        .sort((a, b) => a - b);
      low.provenClearAt = clearAfterWet.length ? clearAfterWet[0] : null;
      const requested = low.drainRequests
        .some(at => at >= wetAt - EPS);
      if (!Number.isFinite(wetAt)) low.status = 'dry';
      else if (low.provenClearAt != null) low.status = 'proven-clear';
      else if (requested) low.status = 'drain-requested';
      else low.status = 'water-held';
    }

    for (const trunk of this.trunks.values()) {
      const held = [...this.lows.values()].some(low =>
        this.plant.guns.some(g => g.trunk === trunk.id && g.low === low.id) &&
        low.provenClearAt == null &&
        [...this.guns.values()].some(g =>
          g.low === low.id && g.lastWetAt > -Infinity));
      // 遗留段排空未证实，共用管路不能当作已经可切另一档
      trunk.canSwitchGear = !held && !trunk.running;
    }
    this.now = now;
    return this.snapshot();
  }

  snapshot() {
    return {
      orderId: this.order?.id ?? null,
      events: this.events,
      guns: [...this.guns.values()],
      lows: [...this.lows.values()],
      trunks: [...this.trunks.values()],
    };
  }

  static async load(plant, file, order = null) {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const store = new EventStore(plant, order);
    for (const ev of raw.events ?? []) store.ingest(ev);
    store.finalize(raw.now ?? null);
    return store;
  }

  async save(file, now = null) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(
      { now: now ?? this.now ?? null, events: this.events }, null, 2));
  }
}

/** 某段剩余补雪量及依据 */
export function remainingFor(store, gunId) {
  const g = store.guns.get(gunId);
  if (!g) throw new Error(`未知喷枪段 ${gunId}`);
  return {
    gun: gunId,
    remaining: g.remaining,
    measuredSnow: g.snow,
    water: g.water,
    category: g.category,
    categoryCn: CATEGORY_CN[g.category],
    completed: g.completed,
    basis: g.completed
      ? '实测落雪已满足待补量且产雪互证，段已关闭（sticky）'
      : g.snow > EPS
        ? `待补量只按料雪计实测 ${g.snow} 扣减；计划产雪不参与`
        : '尚无实测落雪量，待补量全额保留',
  };
}

/** 为何还占着供水或放水机会：逐主管/低点给出占用原因 */
export function whyHeld(store) {
  const reasons = [];
  for (const trunk of store.trunks.values()) {
    if (trunk.running) {
      reasons.push({
        scope: `主管 ${trunk.id}`,
        kind: '供水',
        reason: `泵仍在 ${trunk.gear} 档运转，流量空间被在喷枪占用`,
      });
    }
    const wetGuns = [...store.guns.values()].filter(g =>
      g.trunk === trunk.id && g.lastWetAt > -Infinity);
    for (const lowId of new Set(wetGuns.map(g => g.low))) {
      const low = store.lows.get(lowId);
      if (low.provenClearAt != null) continue;
      const branches = wetGuns.filter(g => g.low === lowId);
      reasons.push({
        scope: `低点 ${lowId}`,
        kind: '放水',
        reason:
          `支路 ${branches.map(b => b.id).join('、')} 残水未证实清空（` +
          `${low.status === 'drain-requested' ? '已提排空但无 low-clear' : '尚无排空证据'}）` +
          `；截止 latestClear=${low.latestClear}`,
      });
      reasons.push({
        scope: `主管 ${trunk.id}`,
        kind: '供水',
        reason: `低点 ${lowId} 排空未证实，共用管路禁止切换泵档`,
      });
    }
    if (trunk.waterUsed > EPS) {
      reasons.push({
        scope: `主管 ${trunk.id}`,
        kind: '供水',
        reason: trunk.tankLevel == null
          ? `累计进水 ${trunk.waterUsed}，水箱尚无实测读数（容量 ${trunk.tank}）`
          : `累计进水 ${trunk.waterUsed}，水箱读数 ${trunk.tankLevel}/${trunk.tank}`,
      });
    }
  }
  return reasons;
}

/** 某段交班时的实际证据 */
export function evidenceFor(store, gunId) {
  const g = store.guns.get(gunId);
  if (!g) throw new Error(`未知喷枪段 ${gunId}`);
  const low = store.lows.get(g.low);
  return {
    gun: gunId,
    valve: { open: g.valveOpen, lastAt: g.lastValveAt },
    water: g.water,
    waterSpans: g.waterSpans,
    measuredSnow: g.snow,
    snowSpans: g.snowSpans,
    quality: g.quality,
    warnings: g.warnings,
    category: g.category,
    categoryCn: CATEGORY_CN[g.category],
    completed: g.completed,
    remaining: g.remaining,
    lowPoint: {
      id: g.low,
      status: low.status,
      drainRequests: low.drainRequests,
      clears: low.clears,
      provenClearAt: low.provenClearAt,
      latestClear: low.latestClear,
    },
  };
}
