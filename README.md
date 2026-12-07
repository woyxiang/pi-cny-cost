# pi-cny-cost

> Pi 编码代理的**会话人民币花费显示**扩展。
>
> 这不是把 `$` 换成 `¥`：命中官方人民币价格的模型，按「该次请求真实发生的时间 + token 明细」**直接以人民币计价**；没有人民币价格的模型才回退到「pi 目录美元价 × 汇率」。

```text
旧版（目录USD×汇率）：¥0.852 (汇率 7.2543)
本扩展（官方价直算）： ¥0.392
```

## 特性

| 能力 | 说明 |
|---|---|
| 官方人民币直算 | DeepSeek、Qwen、GLM、Kimi、Xiaomi MiMo、MiniMax 等按厂商官方单价逐项计算，**零汇率换算** |
| DeepSeek 峰谷 | 按请求发生时间（`Asia/Shanghai`，IANA 时区）判定高峰/空闲，空闲时段半价 |
| 上下文阶梯 | Qwen、GLM、MiniMax M3 的输入长度阶梯按整单输入 token 落档 |
| 缓存分项 | Cache Hit / Miss / Write（含 1h TTL）各按各的单价；缓存写入限时免费的按 0 |
| 汇率回退 | 无人民币价的模型（OpenRouter、订阅套餐等）按 pi 目录价（USD）× 实时汇率，状态栏附 `(汇率 x.xxxx)` |
| 内置价格更新 | 自动抓取 DeepSeek、阿里云、Moonshot、智谱、Xiaomi、MiniMax 六个官方来源，每 24 小时按源刷新，无需其他插件 |
| 离线兜底 | 自有缓存原子写入；单源失败保留旧价，缓存不可用时回退到内置种子规则 |
| 开关与刷新 | `/cny on\|off` 切换显示，`/cny update` 立即刷新价格 |

## 安装

```sh
pi install git:github.com/woyxiang/pi-cny-cost
```

## 计费策略

对会话里每条带用量的条目（assistant 消息、toolResult 嵌套用量、cache warming 的 usage 条目、compaction 摘要用量）：

1. 命中官方人民币规则 → `Σ(token × 官方单价)`，直接人民币，不乘汇率；
2. 无规则 → `pi 目录价(USD) × 汇率`。

### 定价数据来源

扩展内置六个官方价格源的抓取与解析，不依赖 pi-cost-lens：

- [DeepSeek](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)：峰谷时段、缓存命中/未命中与输出价
- [阿里云百炼](https://help.aliyun.com/zh/model-studio/billing-for-model-studio)：千问及千问开源版的北京地域价格、输入长度阶梯、思考/非思考与缓存分项
- [Moonshot Kimi](https://platform.kimi.com/docs/pricing/chat)：输入、输出、缓存命中及 5 分钟/1 小时缓存写入价
- [智谱 GLM](https://docs.bigmodel.cn/cn/guide/start/pricing)：文本与视觉模型、上下文阶梯及缓存分项
- [Xiaomi MiMo](https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go)：实时推理人民币价
- [MiniMax](https://platform.minimaxi.com/document/price)：M4 / M3.1-Flash / M3（含 512k 输入阶梯与折后价）缓存读取分项

抓取结果保存在 `~/.pi/agent/cny-cost/pricing.json`。每个来源成功抓取后缓存 24 小时；扩展加载、会话开始和消息结束时会在后台检查更新，10 分钟内不会重复尝试。解析结果通过条数、厂商、币种和费率校验后才整组替换旧规则；网络失败或页面结构变化会保留该来源旧价，没有缓存时使用内置种子。缓存文件采用临时文件加重命名原子写入，并可同步其他 pi 会话写入的新价格。

### 已知限制

- DeepSeek 峰谷按**工作日**判定，中国法定节假日暂视为工作日（节假日按峰段计，略偏高）
- 阶梯档位的 thinking 约束用 `reasoning > 0` 近似判断
- 批量推理（batch）半价档未收录——Pi 会话均为实时请求
- MiniMax 优先服务（`service_tier=priority`，1.5 倍价）未收录，一律按标准档计价；官方未单列缓存写入价，按输入价 1.25 倍计
- 订阅制套餐（如 Kimi Coding、火山 Agent Plan、MiniMax M Plan）显示的是 API 等价折算，不代表实际扣费（AFP 燃料值等请用专门工具查看）

## 命令

| 命令 | 说明 |
|---|---|
| `/cny` | 切换人民币显示 |
| `/cny on` / `/cny off` | 显式开启 / 关闭 |
| `/cny update` | 绕过 TTL 立即抓取六个官方价格源；失败来源保留旧价 |

## License

MIT
