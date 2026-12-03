## [1.1.0] - 2026-12-03

- 内置 DeepSeek、阿里云、Moonshot、智谱、Xiaomi 五个官方价格源抓取与解析，不再依赖 pi-cost-lens
- 新增自有缓存 `~/.pi/agent/cny-cost/pricing.json`：24 小时逐源 TTL、10 分钟节流与失败冷却、原子写入和跨会话 mtime 同步
- 抓取失败或校验失败保留旧规则，无缓存时回退内置种子；抓取覆盖种子时保留 DeepSeek 模型别名
- 新增 `/cny update` 强制刷新命令，启动、会话开始和消息结束时后台检查价格更新
- 支持阿里双行表头与阶梯/思考模式、Kimi K3 缓存分项、智谱阶梯、DeepSeek 峰谷和 MiMo 实时价

## [1.0.0] - 2026-12-03

- 首次发布：
  - 官方人民币单价直算，不再对国产模型做汇率换算（DeepSeek、Qwen、GLM、Kimi、Xiaomi MiMo）
  - DeepSeek 按请求发生时间判定峰谷时段，空闲时段半价
  - Qwen/GLM 上下文长度阶梯、缓存命中/写入分项计价
  - 无人民币价的模型按 pi 目录价（USD）× 汇率回退，状态栏标注汇率
  - 支持 pi-cost-lens 的 `pricing.json` 同名规则覆盖
  - 计入 toolResult 嵌套用量、cache warming 与 compaction 摘要用量
  - `/cny on|off` 开关
