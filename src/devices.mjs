// 合成设备：泵、支路隔离阀、料雪计、水箱。
// 所有设备只做读数合成，把 record 交给注入的 sink（本地直连或 TCP 中继）。
import { makeEnvelope } from './events.mjs';

export class Pump {
  constructor(id, trunkId, sink) {
    this.id = id;
    this.trunkId = trunkId;
    this.sink = sink;
    this.running = false;
    this.gear = null;
  }

  start(at, gear) {
    if (this.running) throw new Error(`泵 ${this.id} 已在运转`);
    this.running = true;
    this.gear = gear;
    return this.sink(makeEnvelope(this.id, {
      device: this.id, kind: 'pump-on', at, gear,
    }));
  }

  // 停泵仅表示停止加压；跨坡支管残水由低点排空另行证实。
  stop(at) {
    if (!this.running) throw new Error(`泵 ${this.id} 并未运转`);
    this.running = false;
    return this.sink(makeEnvelope(this.id, {
      device: this.id, kind: 'pump-off', at,
    }));
  }

  // 泵出口流量表：span 内累计进水
  meter(span, value) {
    return this.sink(makeEnvelope(this.id, {
      device: this.id, kind: 'water', span, value,
    }));
  }
}

export class Valve {
  constructor(gunId, sink, initiallyOpen = false) {
    this.id = gunId; // 阀与喷枪段同名
    this.sink = sink;
    this.open = initiallyOpen;
  }

  set(at, state) {
    this.open = state === 'open';
    return this.sink(makeEnvelope(this.id, {
      device: this.id, kind: 'valve', at, state,
    }));
  }
}

export class SnowGauge {
  constructor(gunId, sink) {
    this.id = gunId;
    this.sink = sink;
  }

  // 料雪计实测落雪；fault 时合成偏低读数，用于“证据不足”场景
  measure(span, value) {
    return this.sink(makeEnvelope(this.id, {
      device: this.id, kind: 'snow', span, value,
    }));
  }
}

export class WaterTank {
  constructor(trunkId, sink) {
    this.id = trunkId;
    this.sink = sink;
  }

  reading(at, level) {
    return this.sink(makeEnvelope(this.id, {
      device: this.id, kind: 'tank', at, level,
    }));
  }
}

// 低点观察由班组直接回传 drain-request / low-clear，经同一 sink 发出
export function lowPointEvent(sink, lowId, kind, at) {
  return sink(makeEnvelope(lowId, { device: lowId, kind, at }));
}
