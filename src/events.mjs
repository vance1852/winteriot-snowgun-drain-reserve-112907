// 班组回传事件的校验与归一化。
// 事件种类：
//   pump-on      泵实际起喷档位（合成泵回读）
//   pump-off     泵已停（只表示停泵，不代表残水已离开跨坡支管）
//   valve        开/关阀回读（班组实际开阀证据）
//   water        泵流量表：span 内累计进水 value
//   snow         料雪计实测落雪量
//   drain-request 低点提出排空（不是出口实测，不能当作已排空）
//   low-clear    低点实测清空
//   tank         水箱读数
export const EVENT_KINDS = new Set([
  'pump-on',
  'pump-off',
  'valve',
  'water',
  'snow',
  'drain-request',
  'low-clear',
  'tank',
]);

export function validateRecord(record, plant = null) {
  if (!record || typeof record !== 'object') {
    throw new Error('事件必须是对象');
  }
  const { device, kind } = record;
  if (typeof device !== 'string' || !device) {
    throw new Error('事件缺少 device');
  }
  if (!EVENT_KINDS.has(kind)) {
    throw new Error(`设备 ${device} 回传了未知事件种类 ${kind}`);
  }
  const needAt = ['pump-on', 'pump-off', 'valve', 'drain-request', 'low-clear', 'tank'];
  if (needAt.includes(kind)) {
    if (!(Number.isFinite(record.at) && record.at >= 0)) {
      throw new Error(`${device} 的 ${kind} 缺少合法 at`);
    }
  }
  if (kind === 'pump-on' && !(Number.isFinite(record.gear) && record.gear > 0)) {
    throw new Error(`${device} 的 pump-on 缺少合法 gear`);
  }
  if (kind === 'valve' && !['open', 'closed'].includes(record.state)) {
    throw new Error(`${device} 的 valve 回读 state 只能是 open/closed`);
  }
  if (kind === 'water' || kind === 'snow') {
    if (!Array.isArray(record.span) || record.span.length !== 2 ||
        !(record.span[1] > record.span[0])) {
      throw new Error(`${device} 的 ${kind} 缺少合法 span`);
    }
    if (!(Number.isFinite(record.value) && record.value >= 0)) {
      throw new Error(`${device} 的 ${kind} 缺少合法 value`);
    }
  }
  if (kind === 'tank' && !(Number.isFinite(record.level) && record.level >= 0)) {
    throw new Error(`${device} 的 tank 缺少合法 level`);
  }
  if (plant) {
    const known = new Set([
      ...plant.guns.map(g => g.id),
      ...Object.keys(plant.lows),
      ...Object.keys(plant.trunks),
    ]);
    if (!known.has(device)) {
      throw new Error(`事件引用了资料中不存在的设备 ${device}`);
    }
  }
  return record;
}

export function makeEnvelope(session, record) {
  validateRecord(record);
  return { channel: 'events', session, record };
}

// 分片边界没有消息含义：按换行切分，跨缓冲的半行留给下一次拼接。
export function splitLines(buffer, leftover = '') {
  const text = leftover + buffer.toString('utf8');
  const lines = text.split('\n');
  const rest = lines.pop() ?? '';
  return { lines: lines.filter(Boolean), leftover: rest };
}

export function parseEnvelope(line) {
  let env;
  try {
    env = JSON.parse(line);
  } catch {
    throw new Error('报文不是合法 JSON');
  }
  if (!env || env.channel !== 'events' ||
      typeof env.session !== 'string' || !env.record) {
    throw new Error('报文不符合 {channel,session,record} 信封约定');
  }
  return env;
}
