import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { loadPlant, loadOrder } from '../src/model.mjs';
import { runScenario } from '../src/harness.mjs';
import { EventBus, collectOnce, subscribe } from '../src/wire/bus.mjs';
import { parseEnvelope, splitLines } from '../src/events.mjs';

const plant = await loadPlant('fixtures/workshop');
const order = await loadOrder(plant, 'fixtures/workshop/orders/wo-1.json',
  f => readFile(f, 'utf8').then(JSON.parse));
const normal = JSON.parse(
  await readFile('fixtures/workshop/scenarios/shift-normal.json', 'utf8'));

test('回环总线上两次连接都能取得完整报文流（含历史补发）', async () => {
  const bus = new EventBus();
  await bus.listen();
  const closeAll = async () => {
    for (const socket of [...bus.sockets]) {
      const closed = once(socket, 'close');
      socket.end();
      await closed;
    }
  };
  try {
    const first = collectOnce(bus.port, '127.0.0.1', bus);
    await bus.waitForSubscriber();
    await runScenario(plant, order, normal, bus);
    await bus.drain();
    await closeAll();
    const firstEnv = await first;
    // water 步骤同时发给枪与泵，信封数 = 步骤数 + water 步骤数
    const expected = normal.steps.length + normal.steps.filter(s => s.type === 'water').length;
    assert.equal(firstEnv.length, expected);

    // 第二次连接：仅重放历史，没有新发布，订阅计数从当前已发布量继续
    const second = collectOnce(bus.port, '127.0.0.1', bus);
    await bus.waitForSubscriber();
    await closeAll();
    const secondEnv = await second;
    assert.deepEqual(secondEnv.map(e => e.record), firstEnv.map(e => e.record));
  } finally {
    await bus.close();
  }
});

test('经 TCP 总线驱动的合成设备与本地直连得到同一交班状态', async () => {
  const local = await runScenario(plant, order, normal);

  const bus = new EventBus();
  await bus.listen();
  const { EventStore } = await import('../src/accounting.mjs');
  const wiredStore = new EventStore(plant, order);
  try {
    const client = subscribe(bus, env => wiredStore.ingest(env.record));
    await client.ready;
    await runScenario(plant, order, normal, bus);
    await new Promise(resolve => client.end(resolve));
  } finally {
    await bus.close();
  }
  wiredStore.finalize(normal.now);
  const a = local.store.snapshot();
  const b = wiredStore.snapshot();
  assert.equal(a.events.length, b.events.length);
  assert.deepEqual(
    a.guns.map(g => [g.id, g.category, g.remaining, g.completed]),
    b.guns.map(g => [g.id, g.category, g.remaining, g.completed]),
  );
  assert.deepEqual(
    a.lows.map(l => [l.id, l.status, l.provenClearAt]),
    b.lows.map(l => [l.id, l.status, l.provenClearAt]),
  );
});

test('分片边界没有消息含义：任意切分字节后重组得到同样信封', () => {
  const line = JSON.stringify({
    channel: 'events', session: 'U',
    record: { device: 'U', kind: 'water', span: [0, 3], value: 12 },
  }) + '\n';
  const bytes = Buffer.from(line, 'utf8');
  const chunks = [bytes.subarray(0, 3), bytes.subarray(3, 7), bytes.subarray(7)];
  let leftover = '';
  const lines = [];
  for (const c of chunks) {
    const part = splitLines(c, leftover);
    leftover = part.leftover;
    lines.push(...part.lines);
  }
  assert.equal(lines.length, 1);
  assert.deepEqual(parseEnvelope(lines[0]).record,
    { device: 'U', kind: 'water', span: [0, 3], value: 12 });
});

test('坏信封与坏记录被拒', () => {
  assert.throws(() => parseEnvelope('{"channel":"x"}'), /信封约定/);
  assert.throws(() => parseEnvelope('not-json'), /合法 JSON/);
});
