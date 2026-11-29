# 造雪支路停喷排空与剩余补雪量

本地设备联调项目：用合成的泵、阀、料雪计和水箱读数，办理初级道补雪的喷雪规划、班组回传与停机交接。仅依赖 Node.js 标准库。

## 领域约束（程序口径）

- **共用主管**：上段 U、下段 L 共用主管 H；独立段 I 走支路 J。同一时间槽内“在喷流量 + 排空流量”不得超过泵当前档位上限（H 上限 7，U+L 各 4，不能并喷）。
- **蓄水**：一支管的累计进水不得超过其水箱容量（H=30、J=16）。
- **低点排空**：喷雪结束后，跨坡支管残水必须在低点 `latestClear`（结冰时刻）前排空。排空流量为该低点各湿支路 `drainRate` 合流，且要落在 `need[min,max]` 内。H0 单 U（3）达不到下限 4，必须 U+L 合流（6）才成立。
- **允许缩短**：资源或窗口不足时，可以缩短某段喷雪来保住排空和下一场冷窗，规划会给出缩短原因。
- **拟产雪不扣待补量**：计划里只写 `plannedSnow` 区间作对照；`remaining` 只随料雪计**实测**落雪量下降，且不低于 0。
- **泵停 ≠ 残水离开**：`pump-off` 只停泵。低点是否清空只看晚于最近湿管活动的 `low-clear`；只有 `drain-request` 不算。遗留段排空未证实，共用管路 `canSwitchGear=false`，下一班不能切另一档。
- **三分类回传**：
  - `on-target` 造在目标段：有进水且实测落雪落在（或高于）产雪带，互证成立；
  - `sprayed-unverified` 已喷但没有足够产雪证据：有进水/开阀，但无落雪或落雪低于产雪带下沿；
  - `not-sprayed` 未喷。
  - 已完成的独立段 **sticky**，事件溯源重放不会因其他段缺读数而重开。

## 目录

```
input.mjs              原始资料读取与 SHA-256 清单核对（既有）
cli.mjs                命令行入口
src/
  model.mjs            资料归一化、工单读取、产雪带查询
  planner.mjs          组合喷雪规划（流量/蓄水/连通/排空截止约束 + 字典序搜索）
  events.mjs           事件校验、信封与换行分片解析
  devices.mjs          合成泵、阀、料雪计、水箱
  accounting.mjs       事件溯源、三分类、剩余量、sticky、占用原因、证据查询
  handover.mjs         交班包与冷窗收尾决策（先排空/安全停喷/保持安全档）
  harness.mjs          班组场景驱动（本地直连或经 TCP 总线）
  wire/bus.mjs         回环 TCP 事件总线（换行 JSON，分片无消息含义，重连补发）
fixtures/
  records.json program.txt manifest.json wire.json   既有哈希固定夹具
  workshop/            本项目合成资料与场景（plant.json / orders / scenarios）
test/                  node:test 测试
```

## 运行

```bash
node --test            # 全部 37 个测试
node input.mjs fixtures
```

### 命令

```bash
# 接下一张组合喷雪工单（流量上限、连通路径、蓄水、排空截止一起核算）
node cli.mjs plan fixtures/workshop/orders/wo-1.json --dir fixtures/workshop

# 办理班组回传；--wire 走回环 TCP 总线，否则设备直连事件库
node cli.mjs run fixtures/workshop/scenarios/shift-normal.json \
  --dir fixtures/workshop --order fixtures/workshop/orders/wo-1.json \
  --state out/state.json [--wire]

node cli.mjs handover  --dir fixtures/workshop --state out/state.json   # 交班包+收尾建议
node cli.mjs remaining U --dir fixtures/workshop --state out/state.json # 查某段剩余补雪量
node cli.mjs why        --dir fixtures/workshop --state out/state.json   # 为何占着供水/放水
node cli.mjs evidence U --dir fixtures/workshop --state out/state.json   # 某段交班实际证据
```

## 交换约定

- `rate` 无单位流量，`span` 半开 `[lo,hi)`；`water` 为泵运行耗量，`yield` 为单位进水可证雪量区间。
- `drain-request` 不是出口实测；`low-clear` 才表示指定低点清空。
- 线上报文为 `{channel,session,record}` 的 UTF-8 换行分隔 JSON；TCP 分片边界没有消息含义，按换行重组。
- `fixtures/workshop/` 复用同结构资料目录，`program.txt`、`records.json` 仍受 `manifest.json` 的 SHA-256 约束；`plant.json` 是扩展合成资料（泵档位、冷窗产雪表、排空槽数）。
