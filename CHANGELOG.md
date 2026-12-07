## [1.2.0] - 2026-12-07

- 新增 MiniMax 官方人民币价格源（`platform.minimaxi.com/document/price`）：解析语言模型表，取划线原价后的折后实际价，支持 M3 的 512k 输入阶梯
- 内置 MiniMax 种子规则（M4、M3.1-Flash、M3、M2.7、M2.7-highspeed），覆盖 `minimax-cn` provider 的大小写模型 id（`MiniMax-M3.1-Flash` 等别名）
- 缓存写入按输入价 1.25 倍计（官方价格表只列缓存读取）；优先服务（1.5 倍价）不收录

## [1.1.1] - 2026-12-05

- 修复会话最后一条消息不显示 ¥ 的问题：pi 在 `message_end` 扩展 emit 之后才持久化当前消息，改为同时计入事件携带的消息（按时间戳去重，避免重复计费）
- `/cny on` 与会话恢复（`session_start`）时立即重算状态栏，不再需要等下一条消息才出现 ¥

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
