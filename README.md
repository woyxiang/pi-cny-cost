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
| 官方人民币直算 | DeepSeek、Qwen、GLM、Kimi、Xiaomi MiMo 等按厂商官方单价逐项计算，**零汇率换算** |
| DeepSeek 峰谷 | 按请求发生时间（`Asia/Shanghai`，IANA 时区）判定高峰/空闲，空闲时段半价 |
| 上下文阶梯 | Qwen、GLM 的输入长度阶梯按整单输入 token 落档 |
| 缓存分项 | Cache Hit / Miss / Write（含 1h TTL）各按各的单价；缓存写入限时免费的按 0 |
| 汇率回退 | 无人民币价的模型（OpenRouter、订阅套餐等）按 pi 目录价（USD）× 实时汇率，状态栏附 `(汇率 x.xxxx)` |
| 价格可更新 | 本机若存在 pi-cost-lens 的 `~/.pi/agent/model-pricing/pricing.json`，同名规则以文件为准 |
| 开关 | `/cny on\|off` 切换显示，状态持久化到会话 |

## 安装

```sh
pi install git:github.com/woyxiang/pi-cny-cost
```

## 计费策略

对会话里每条带用量的条目（assistant 消息、toolResult 嵌套用量、cache warming 的 usage 条目、compaction 摘要用量）：

1. 命中官方人民币规则 → `Σ(token × 官方单价)`，直接人民币，不乘汇率；
2. 无规则 → `pi 目录价(USD) × 汇率`。

### 定价数据来源

- **内置种子**：各厂商官方价格页（pi-cost-lens 抓取核验于 2026-12-02；Xiaomi MiMo 为 [mimo.mi.com](https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go) 直查，页面更新于 2026-11-18）
- **可选覆盖**：`~/.pi/agent/model-pricing/pricing.json`（pi-cost-lens 运行期间每日刷新，同名规则覆盖种子）

### 已知限制

- DeepSeek 峰谷按**工作日**判定，中国法定节假日暂视为工作日（节假日按峰段计，略偏高）
- 阶梯档位的 thinking 约束用 `reasoning > 0` 近似判断
- 批量推理（batch）半价档未收录——Pi 会话均为实时请求
- 订阅制套餐（如 Kimi Coding、火山 Agent Plan）显示的是 API 等价折算，不代表实际扣费（AFP 燃料值等请用专门工具查看）

## 命令

| 命令 | 说明 |
|---|---|
| `/cny` | 切换人民币显示 |
| `/cny on` / `/cny off` | 显式开启 / 关闭 |

## License

MIT
