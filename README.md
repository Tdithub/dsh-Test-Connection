# dsh-plugin-model-health · 模型连接

在当前模型的 chip 前面、以及模型列表的每一行前面，点一颗小圆点表示连接质量：

- 🟢 绿 = 连接良好（一次最小请求成功，耗时 ≤ 2s）
- 🟠 橙 = 信号偏弱（成功但慢于 2s）
- 🔴 红 = 断开（报错 / 超时 / 中止）
- ⚪ 灰 = 还没测过

鼠标悬停圆点会显示「连接良好 · 1.1s」这类文字，出错时附带失败原因。

## 安装

需要已安装 DeepSeek Harness（`dsh`）。把本目录作为 bundle 装进你的 profile：

```powershell
dsh plugin add <本目录路径>
```

或者在 DSH 里用插件管理器安装本目录。装完在 **设置 → 插件** 里确认
`dsh-plugin-model-health` 已启用，刷新页面即可看到圆点。

## 怎么测的

宿主半（`index.js`）对每条被盯上的 provider×模型发一次**最小请求**：
`ping` 一个词、`maxTokens: 1`、无系统提示词，然后从流式响应里取第一个
`finish`，记下总耗时与 usage。超时 12s，单条串行、间隔 ≥450ms，避免和正常
对话抢带宽。

**输入框里当前选中的模型**由 chip 一直盯着，默认 5 分钟测一次
（`DEFAULT_INTERVAL_MS = 300000`）；**模型列表一打开，里面的每一行也一起登记测速**。
同一个模型 5 分钟内不重复打，所以反复开关列表不额外花 token。页面切到后台就停
（不心跳，宿主两分钟后自动放手）。每天最多 400 次探活（`DAILY_PROBE_LIMIT`），
超了当天不再打。

## 接口（只读，不改配置）

- `GET /model-health/data` — 当前所有状态；`?refresh=1` 立刻重测
- `POST /model-health/watch` — `{ provider, model }` 或 `{ routes: [...] }`，登记 + 心跳
- `POST /model-health/test` — `{ provider, model }`，强制测一次并同步返回结果

## 边界

- 不写 profile、不改 `cordis.patch.yml`、不落盘。
- 探活会真实产生极少量 token（一次约 30–80 token，取决于模型的思考开销）。
- 分档阈值（2s）与频率（60s）是常量：`SLOW_MS` / `DEFAULT_INTERVAL_MS`。
