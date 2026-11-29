#!/usr/bin/env node
// 本地设备联调命令行：规划、班组回传、重放与交班查询。
import { readFile } from 'node:fs/promises';
import { loadPlant, loadOrder } from './src/model.mjs';
import { planWork } from './src/planner.mjs';
import { EventStore, remainingFor, whyHeld, evidenceFor, CATEGORY_CN } from './src/accounting.mjs';
import { buildHandover } from './src/handover.mjs';
import { runScenario } from './src/harness.mjs';
import { EventBus, subscribe } from './src/wire/bus.mjs';

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      flags[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else {
      pos.push(argv[i]);
    }
  }
  return { pos, flags };
}

const readJson = file => readFile(file, 'utf8').then(JSON.parse);
const out = value => console.log(JSON.stringify(value, null, 2));

function printPlan(plan) {
  console.log(`工单 ${plan.orderId}（冷窗 ${plan.windowId ?? '默认'}）：${plan.feasible ? '可行' : '存在阻断'}`);
  for (const t of Object.values(plan.trunkPlans)) {
    console.log(`\n主管 ${t.trunk}  泵档流量 ${t.gear.flow}  蓄水 ${t.waterUsed}/${t.tank}  保守产雪 ${t.conservativeSnow}`);
    for (const a of t.actions) {
      if (a.type === 'spray') {
        console.log(`  喷雪 ${a.gun} 槽[${a.span[0]},${a.span[1]}) 流量${a.flow} 进水${a.water} 计划产雪${a.plannedSnow.join('~')}（待补量仍为 ${a.remainingDemand}，计划不扣减）`);
      } else {
        console.log(`  排空 低点${a.low} 槽[${a.span[0]},${a.span[1]}) 合流${a.flow} 支路${a.branches.join('+')}`);
      }
    }
    for (const s of t.shortened) console.log(`  缩短：${s.gun} —— ${s.reason}`);
    for (const b of t.blockers) console.log(`  阻断：${b.gun} —— ${b.reason}`);
  }
  if (plan.warnings.length) console.log('\n警告：' + plan.warnings.join('；'));
}

function printHandover(pack) {
  console.log(`交班时刻 ${pack.at}`);
  for (const g of pack.guns) {
    const tag = g.completed ? ' [已完成-不重开]' : '';
    console.log(`  段 ${g.gun}: ${g.categoryCn}${tag} 进水${g.water} 实测雪${g.measuredSnow} 剩余${g.remaining}` +
      (g.warnings.length ? ` 质量告警: ${g.warnings.join('；')}` : ''));
  }
  for (const low of pack.lows) {
    console.log(`  低点 ${low.low}: ${low.status} 排空证实@${low.provenClearAt ?? '无'} 截止${low.latestClear} 剩余窗口${low.windowLeft}`);
  }
  for (const t of pack.trunks) {
    console.log(`  主管 ${t.trunk}: ${t.running ? `运转中(${t.gear}档)` : '泵停'} 可切档=${t.canSwitchGear} 水箱${t.tankLevel == null ? '无实测读数' : `${t.tankLevel}/${t.tank}`}`);
  }
  for (const b of pack.blockers) console.log(`  禁止: ${b.scope} ${b.rule} —— ${b.reason}`);
  const r = pack.endingOptions.recommendation;
  console.log(`  收尾建议[${r.action}]: ${r.text}`);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const [command, ...rest] = pos;
  const dir = flags.dir ?? 'fixtures';
  const stateFile = flags.state ?? 'out/state.json';
  const plant = await loadPlant(dir);
  const order = flags.order ? await loadOrder(plant, flags.order, readJson) : null;

  switch (command) {
    case 'plan': {
      if (!rest[0]) throw new Error('用法: plan <工单.json>');
      const ord = await loadOrder(plant, rest[0], readJson);
      const plan = planWork(plant, ord);
      printPlan(plan);
      out(plan);
      break;
    }
    case 'run': {
      if (!rest[0]) throw new Error('用法: run <场景.json> [--wire] [--state 路径]');
      const scenario = await readJson(rest[0]);
      let store;
      if (flags.wire) {
        const bus = new EventBus();
        await bus.listen();
        const wired = new EventStore(plant, order);
        const client = subscribe(bus, env => wired.ingest(env.record));
        await client.ready;
        await runScenario(plant, order, scenario, bus);
        await new Promise(resolve => client.end(resolve));
        await bus.close();
        store = wired;
      } else {
        ({ store } = await runScenario(plant, order, scenario));
      }
      store.finalize(scenario.now ?? null);
      await store.save(stateFile, scenario.now ?? null);
      printHandover(buildHandover(store, scenario.now ?? null));
      console.log(`\n状态已写入 ${stateFile}`);
      break;
    }
    case 'replay':
    case 'handover': {
      const store = await EventStore.load(plant, stateFile, order);
      printHandover(buildHandover(store, flags.at != null ? Number(flags.at) : undefined));
      break;
    }
    case 'remaining': {
      if (!rest[0]) throw new Error('用法: remaining <喷枪段>');
      const store = await EventStore.load(plant, stateFile, order);
      out(remainingFor(store, rest[0]));
      break;
    }
    case 'why': {
      const store = await EventStore.load(plant, stateFile, order);
      const reasons = whyHeld(store);
      if (!reasons.length) console.log('当前没有占着供水或放水机会的设备。');
      for (const r of reasons) console.log(`[${r.kind}] ${r.scope}: ${r.reason}`);
      out(reasons);
      break;
    }
    case 'evidence': {
      if (!rest[0]) throw new Error('用法: evidence <喷枪段>');
      const store = await EventStore.load(plant, stateFile, order);
      out(evidenceFor(store, rest[0]));
      break;
    }
    default:
      console.log([
        '用法: node cli.mjs <命令> [参数] [--dir fixtures] [--state out/state.json] [--order 工单.json]',
        '  plan <工单.json>        接下一张组合喷雪工单并给出规划',
        '  run <场景.json>         办理班组回传（--wire 走回环 TCP 总线）',
        '  replay                  重放状态并打印交班包',
        '  handover                同 replay，含冷窗收尾建议',
        '  remaining <段>          查某一处剩余补雪量',
        '  why                     为何还占着供水或放水机会',
        '  evidence <段>           交班时某段的实际证据',
      ].join('\n'));
  }
}

main().catch(err => {
  console.error('失败：' + err.message);
  process.exitCode = 1;
});
