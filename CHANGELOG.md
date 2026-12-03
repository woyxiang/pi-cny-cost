## [1.0.0] - 2026-12-03

- 首次发布：
  - 官方人民币单价直算，不再对国产模型做汇率换算（DeepSeek、Qwen、GLM、Kimi、Xiaomi MiMo）
  - DeepSeek 按请求发生时间判定峰谷时段，空闲时段半价
  - Qwen/GLM 上下文长度阶梯、缓存命中/写入分项计价
  - 无人民币价的模型按 pi 目录价（USD）× 汇率回退，状态栏标注汇率
  - 支持 pi-cost-lens 的 `pricing.json` 同名规则覆盖
  - 计入 toolResult 嵌套用量、cache warming 与 compaction 摘要用量
  - `/cny on|off` 开关
