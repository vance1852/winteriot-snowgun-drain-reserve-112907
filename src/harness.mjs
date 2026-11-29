// 班组场景驱动：按 scenario JSON 操作合成泵、阀、料雪计、水箱与低点观察。
// 同一场景可在两种通道上运行：
//   local —— 设备直接写 EventStore（无网络）；
//   bus   —— 设备经回环 TCP 总线发信封，订阅端再写入 EventStore。
import { Pump, Valve, SnowGauge, WaterTank, lowPointEvent } from './devices.mjs';
import { makeEnvelope } from './events.mjs';
import { EventStore } from './accounting.mjs';

function ensure(condition, msg) {
  if (!condition) throw new Error('场景脚本错误：' + msg);
}

// 合成设备的 sink 回调本身不返回 Promise；经总线时把可能的异步结果 await 掉
async function maybe(value) {
  if (value && typeof value.then === 'function') await value;
}

export async function runScenario(plant, order, scenario, bus = null) {
  const store = new EventStore(plant, order);
  const sink = bus
    ? env => bus.publish(env) // 异步投递，内部等待订阅者
    : env => store.ingest(env);

  const pumps = {};
  const valves = {};
  const gauges = {};
  const tanks = {};
  for (const t of Object.keys(plant.trunks)) {
    pumps[t] = new Pump(t, t, sink);
    tanks[t] = new WaterTank(t, sink);
  }
  for (const g of plant.guns) {
    valves[g.id] = new Valve(g.id, sink);
    gauges[g.id] = new SnowGauge(g.id, sink);
  }

  for (const step of scenario.steps ?? []) {
    switch (step.type) {
      case 'pump-on': {
        const pump = pumps[step.trunk];
        ensure(pump, `未知主管 ${step.trunk}`);
        await maybe(pump.start(step.at, step.gear));
        break;
      }
      case 'pump-off':
        ensure(pumps[step.trunk], `未知主管 ${step.trunk}`);
        await maybe(pumps[step.trunk].stop(step.at));
        break;
      case 'valve':
        ensure(valves[step.gun], `未知喷枪 ${step.gun}`);
        await maybe(valves[step.gun].set(step.at, step.state));
        break;
      case 'water':
        ensure(gauges[step.gun], `未知喷枪 ${step.gun}`);
        // 流量表既记在枪名下（段证据），也记在泵名下（主管耗量）
        await sink(makeEnvelope(step.gun, {
          device: step.gun, kind: 'water',
          span: step.span, value: step.value,
        }));
        await sink(makeEnvelope(step.trunk, {
          device: step.trunk, kind: 'water',
          span: step.span, value: step.value,
        }));
        break;
      case 'snow':
        ensure(gauges[step.gun], `未知喷枪 ${step.gun}`);
        await maybe(gauges[step.gun].measure(step.span, step.value));
        break;
      case 'drain-request':
      case 'low-clear':
        ensure(plant.lows[step.low], `未知低点 ${step.low}`);
        await maybe(lowPointEvent(sink, step.low, step.type, step.at));
        break;
      case 'tank':
        ensure(tanks[step.trunk], `未知主管 ${step.trunk}`);
        await maybe(tanks[step.trunk].reading(step.at, step.level));
        break;
      default:
        throw new Error(`场景含未知步骤类型 ${step.type}`);
    }
  }

  // 总线模式下，等所有已发送字节被订阅侧消化，避免调用方读到未投递完的状态
  if (bus) await bus.drain();
  store.finalize(scenario.now ?? null);
  return { store, events: bus ? [...bus.log] : store.events };
}
