// 回环 TCP 事件总线。
// 线上字节为 UTF-8 换行分隔 JSON；分片边界没有消息含义。
// 中继保存完整日志，新连接重放历史后再推实时事件，模拟“两次 TCP 连接”。
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { parseEnvelope, splitLines, validateRecord } from '../events.mjs';

export class EventBus {
  constructor() {
    this.server = null;
    this.port = null;
    this.log = []; // 已转发的信封（按到达顺序）
    this.sockets = new Set();
    this.waiters = []; // 等待首个订阅者接入的 resolve 队列
    this.publishedCount = 0;
    this.clientDelivered = 0; // 订阅客户端已处理的实时信封数
  }

  async listen(host = '127.0.0.1') {
    this.server = createServer(socket => {
      this.sockets.add(socket);
      socket.on('error', () => socket.destroy());
      // 唤醒等待订阅者的发布方
      while (this.waiters.length) this.waiters.shift()();
      // 新连接先补发历史，保证重连仍能取得完整报文流
      for (const env of this.log) socket.write(JSON.stringify(env) + '\n');
      socket.on('data', buffer => {
        const { lines } = splitLines(buffer);
        for (const line of lines) {
          const env = parseEnvelope(line);
          validateRecord(env.record);
          this.log.push(env);
          for (const peer of this.sockets) {
            if (peer !== socket && !peer.destroyed) {
              peer.write(JSON.stringify(env) + '\n');
            }
          }
        }
      });
      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });
    this.server.listen({ host, port: 0 });
    await once(this.server, 'listening');
    this.port = this.server.address().port;
    return { host, port: this.port };
  }

  hasSubscriber() {
    for (const s of this.sockets) if (!s.destroyed && s.writable) return true;
    return false;
  }

  /** 发布方在没有订阅者时等待连接建立，避免“先发布后连接”丢事件。 */
  async waitForSubscriber() {
    if (this.hasSubscriber()) return;
    await new Promise(resolve => this.waiters.push(resolve));
  }

  async publish(env) {
    if (!this.hasSubscriber()) await this.waitForSubscriber();
    this.log.push(env);
    this.publishedCount++;
    for (const peer of this.sockets) {
      if (!peer.destroyed) peer.write(JSON.stringify(env) + '\n');
    }
  }

  /** 订阅客户端每落地一条实时信封后回报，用于 drain 核算。 */
  noteClientDelivered() {
    this.clientDelivered++;
  }

  /**
   * 等待订阅客户端把已发布的实时信封处理完。
   * 回环同进程下以“客户端已处理数 >= 已发布数”为投递安静点，不靠固定延时。
   * 历史补发（新连接重放）不计入 publishedCount，故不影响 drain 判断。
   */
  async drain() {
    const target = this.publishedCount;
    const deadline = Date.now() + 2000;
    while (this.clientDelivered < target && Date.now() < deadline) {
      await new Promise(r => setImmediate(r));
    }
    if (this.clientDelivered < target) {
      throw new Error('等待订阅侧投递确认超时');
    }
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise(resolve => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}

// 客户端：收集信封直到 socket 结束（测试用），也可 onMessage 常驻。
// 传入 bus 时，每条落地的实时信封都会回报投递计数，配合 bus.drain()。
export async function collectOnce(busOrPort, host = '127.0.0.1', bus = null) {
  const port = typeof busOrPort === 'number' ? busOrPort : busOrPort.port;
  const owner = bus ?? (typeof busOrPort === 'number' ? null : busOrPort);
  const client = connect({ host, port });
  await once(client, 'connect');
  const envelopes = [];
  let leftover = '';
  client.on('data', buffer => {
    const parts = splitLines(buffer, leftover);
    leftover = parts.leftover;
    for (const line of parts.lines) {
      const env = parseEnvelope(line);
      envelopes.push(env);
      owner?.noteClientDelivered();
    }
  });
  await once(client, 'close');
  return envelopes;
}

export function subscribe(bus, onMessage, host = '127.0.0.1') {
  const client = connect({ host, port: bus.port });
  let leftover = '';
  client.on('data', buffer => {
    const parts = splitLines(buffer, leftover);
    leftover = parts.leftover;
    for (const line of parts.lines) {
      const env = parseEnvelope(line);
      onMessage(env);
      // 回环同进程：这条消息已被订阅回调处理，回报给总线
      bus.noteClientDelivered();
    }
  });
  client.on('error', () => client.destroy());
  // 调用方应 await 就绪后再发布，避免数据早于连接建立
  client.ready = once(client, 'connect').then(() => client);
  return client;
}
