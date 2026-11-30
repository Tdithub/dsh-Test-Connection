# dsh-plugin-model-health · 模型连接

在当前模型的 chip 前面、以及模型列表的每一行前面，点一颗小圆点表示连接质量：

- 🟢 绿 = 连接良好（一次最小请求成功，耗时 ≤ 2s）
- 🟠 橙 = 信号偏弱（成功但慢于 2s）
- 🔴 红 = 断开（报错 / 超时 / 中止）
- ⚪ 灰 = 还没测过

鼠标悬停圆点会显示「连接良好 · 1.1s」这类文字，出错时附带失败原因。

**点一下圆点**会弹出一张谷峰图：这条 provider×模型 路线在今天（本地 0–24 点）
每个小时的平均探活耗时，一根柱子一个小时，下面标出「最快时段 / 最慢时段」。
再点一次、点遮罩或按 Esc 关掉。

## 安装

需要已安装 DeepSeek Harness（`dsh`）。把本目录作为 bundle 装进你的 profile：

```powershell
dsh plugin add <本目录路径>
```

或者在 DSH 里用插件管理器安装本目录。装完在 **设置 → 插件** 里确认
`dsh-plugin-model-health` 已启用，刷新页面即可看到圆点。

## 谷峰是怎么攒出来的

每条路线在宿主里挂一个**环形历史**：48 小时（`HISTORY_TTL_MS`）、最多 400 个点
（`HISTORY_MAX_POINTS`），只记**成功**的探活。失败不进曲线——一次超时说明不了
延迟，混进去图就是假的；失败仍然会照实把圆点变红、把 `error` 带出来。

细数据只在面板打开时要：`GET /model-health/data?detail=<provider>%00<model>`
把那条路线的历史折成 24 个桶（`hourly`，空桶 `avgMs: null`）、给出 `peak` /
`offPeak`，并附上最近 96 个原始点（`recent`）画细走势。不带 `detail` 的响应
依旧是一行一路线的薄快照，所以 12 秒一次的轮询不会因为加了历史而变贵。

**当前模型有自己的预算车道。** 探活额度分成 `PRIORITY_DAILY_LIMIT = 320`
（输入框里选中的那个模型）和 `SHARED_DAILY_LIMIT = 160`（其余所有路线，含刚打开
的模型列表），两条相加 = `DAILY_PROBE_LIMIT = 480`。这样把列表整个扫一遍也不会
把当前模型的曲线凿出洞来——共享车道跑干之后，chip 那条还在继续采样。
路线离开屏幕两分钟（`WATCH_TTL_MS`）就不再算「被看着」，但只要历史还在 48 小时
窗口内，它照样留在快照里（`watched: false`），曲线不会被「关掉列表」这件事抹掉；
超过窗口才彻底丢掉，所以宿主的 Map 不会无限长。

谷峰只说明**这条路线和自己比**什么时候快、什么时候慢。探活是一次
`maxTokens: 1` 的最小请求，耗时主要是排队 + 首 token，思考型模型还会掺进推理
开销，所以不要拿一条路线去横比另一条。

## 怎么测的

宿主半（`index.js`）对每条被盯上的 provider×模型发一次**最小请求**：
`ping` 一个词、`maxTokens: 1`、无系统提示词，然后从流式响应里取第一个
`finish`，记下总耗时与 usage。超时 12s，单条串行、间隔 ≥450ms，避免和正常
对话抢带宽。

**输入框里当前选中的模型**由 chip 一直盯着，默认 5 分钟测一次
（`DEFAULT_INTERVAL_MS = 300000`）；**模型列表一打开，里面的每一行也一起登记测速**。
同一个模型 5 分钟内不重复打，所以反复开关列表不额外花 token。页面切到后台就停
（不心跳，宿主两分钟后自动放手）。每天最多 480 次探活（`DAILY_PROBE_LIMIT`），
分两条车道，超了当天不再打。

## 接口（只读，不改配置）

- `GET /model-health/data` — 当前所有状态；`?refresh=1` 立刻重测；
  `?detail=<provider>%00<model>` 额外要那一条的 `hourly` / `peak` / `offPeak` / `recent`
- `POST /model-health/watch` — `{ provider, model }` 或 `{ routes: [...] }`，登记 + 心跳；
  某一项带 `priority: true` 就占用当前模型的专属车道
- `POST /model-health/test` — `{ provider, model }`，强制测一次并同步返回结果（也会写进那条路线的历史环）

## 边界

- 不写 profile、不改 `cordis.patch.yml`、不落盘。
- 探活会真实产生极少量 token（一次约 30–80 token，取决于模型的思考开销）。
- 分档阈值（2s）与频率（5 分钟）是常量：`SLOW_MS` / `DEFAULT_INTERVAL_MS`。
- 历史只在内存里：宿主重启或插件重载后曲线从零开始，不做持久化。
