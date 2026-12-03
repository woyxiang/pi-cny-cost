import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * cny-cost —— 会话人民币花费显示
 *
 * 计费策略（按准确度优先）：
 *   1. 命中官方人民币定价规则（DeepSeek 峰谷、Qwen/GLM/Kimi 上下文阶梯、缓存分项）
 *      → 按该次请求发生的时间与 token 明细直接以人民币计价，不做任何汇率换算；
 *   2. 无人民币规则的模型（xiaomi、volcengine 套餐、OpenRouter 等）
 *      → 回退到 pi 目录价（USD）× 汇率。
 *
 * 定价数据来源：
 *   - 内置种子：各厂商官方价格页（由 pi-cost-lens 抓取核验于 2026-12-02）
 *   - Xiaomi MiMo：官方定价页直查 https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go
 *     （人民币价，页面更新于 2026-11-18；pi-cost-lens 未收录该厂商）
 *   - ~/.pi/agent/model-pricing/pricing.json：若存在（pi-cost-lens 运行期间每日刷新），
 *     同名规则以文件为准，便于价格变动后自动更新。
 *
 * 已知限制：
 *   - DeepSeek 峰谷窗口按工作日判定，中国法定节假日暂视为工作日
 *     （与 pi-cost-lens 未维护 holidays.json 时的行为一致）；
 *   - 阶梯档位的 thinking 约束用 reasoning>0 近似判断。
 */

const FALLBACK_RATE = 7.25;
const RATE_API = "https://open.er-api.com/v6/latest/USD";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const STATE_ENTRY_TYPE = "cny-cost:state"; // session entry for persisting the toggle
const PRICING_FILE = path.join(os.homedir(), ".pi", "agent", "model-pricing", "pricing.json");

// ========================= 定价规则类型 =========================

interface Rates {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
}

interface TierWhen {
  inputTokensAbove?: number;
  inputTokensAtMost?: number;
  thinking?: boolean;
}

interface TimeWindow {
  tz: string;
  weekdays?: number[]; // ISO：1=周一 … 7=周日
  from?: string; // "HH:MM"（含）
  to?: string; // "HH:MM"（不含）
  holidays?: boolean; // 数据自带标记；暂不解析节假日表，按工作日判定
}

interface Tier {
  when?: TierWhen;
  rates: Rates;
}

interface Variant {
  when?: { time?: TimeWindow[]; mode?: string };
  tiers: Tier[];
}

interface PricingRule {
  provider: string;
  model: string;
  currency: string;
  aliases?: string[];
  variants: Variant[];
}

interface UsageLike {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  reasoning?: number;
  cost?: { total?: number };
}

// ========================= 运行时状态 =========================

let cnyRate = FALLBACK_RATE;
let lastFetchTime = 0;
let showCny = true;

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

// ========================= 官方人民币定价规则 =========================

// 内置种子规则（生成自 ~/.pi/agent/model-pricing/pricing.json 中全部 currency=CNY 的规则）
const SEED_CNY_RULES: PricingRule[] = [
  {"provider": "deepseek", "model": "deepseek-flash", "currency": "CNY", "aliases": ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"], "variants": [{"when": {"time": [{"tz": "Asia/Shanghai", "weekdays": [1, 2, 3, 4, 5], "from": "09:00", "to": "12:00", "holidays": true}, {"tz": "Asia/Shanghai", "weekdays": [1, 2, 3, 4, 5], "from": "14:00", "to": "18:00", "holidays": true}]}, "tiers": [{"rates": {"cacheRead": 0.04, "input": 2, "output": 8, "cacheWrite": 0}}]}, {"tiers": [{"rates": {"cacheRead": 0.02, "input": 1, "output": 4, "cacheWrite": 0}}]}]},
  {"provider": "deepseek", "model": "deepseek-v4-pro", "currency": "CNY", "aliases": ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"], "variants": [{"when": {"time": [{"tz": "Asia/Shanghai", "weekdays": [1, 2, 3, 4, 5], "from": "09:00", "to": "12:00", "holidays": true}, {"tz": "Asia/Shanghai", "weekdays": [1, 2, 3, 4, 5], "from": "14:00", "to": "18:00", "holidays": true}]}, "tiers": [{"rates": {"cacheRead": 0.3, "input": 9, "output": 27, "cacheWrite": 0}}]}, {"tiers": [{"rates": {"cacheRead": 0.15, "input": 4.5, "output": 13.5, "cacheWrite": 0}}]}]},
  {"provider": "qwen", "model": "qwen4-max", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 10, "output": 30}}]}]},
  {"provider": "qwen", "model": "qwen3.8-max", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.8-max-0902", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.7-max", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.7-max-2026-06-08", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.7-max-2026-05-20", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.7-max-preview", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000, "thinking": true}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.7-max-2026-05-17", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000, "thinking": true}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen-max", "currency": "CNY", "variants": [{"tiers": [{"when": {"thinking": false}, "rates": {"input": 2.4, "output": 9.6}}]}]},
  {"provider": "qwen", "model": "qwen3.7-plus", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 8}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 6, "output": 24}}]}]},
  {"provider": "qwen", "model": "qwen3.7-plus-2026-05-26", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 8}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 6, "output": 24}}]}]},
  {"provider": "qwen", "model": "qwen3.6-plus", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 12}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 8, "output": 48}}]}]},
  {"provider": "qwen", "model": "qwen3.6-plus-2026-04-02", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 12}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 8, "output": 48}}]}]},
  {"provider": "qwen", "model": "qwen3.5-plus", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.8, "output": 4.8}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 12}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4, "output": 24}}]}]},
  {"provider": "qwen", "model": "qwen3.5-plus-2026-04-20", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.8, "output": 4.8}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 12}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4, "output": 24}}]}]},
  {"provider": "qwen", "model": "qwen3.5-plus-2026-02-15", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.8, "output": 4.8}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2, "output": 12}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4, "output": 24}}]}]},
  {"provider": "qwen", "model": "qwen-plus", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.8, "output": 2}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2.4, "output": 20}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4.8, "output": 48}}]}]},
  {"provider": "qwen", "model": "qwen-plus-latest", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.8, "output": 2}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2.4, "output": 20}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4.8, "output": 48}}]}]},
  {"provider": "qwen", "model": "qwen-plus-2025-12-01", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.8, "output": 2}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2.4, "output": 20}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4.8, "output": 48}}]}]},
  {"provider": "qwen", "model": "qwen-plus-2025-07-14", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 2}}]}]},
  {"provider": "qwen", "model": "qwen-plus-2025-04-28", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 2}}]}]},
  {"provider": "qwen", "model": "qwen-plus-2025-01-25", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 2}}]}]},
  {"provider": "qwen", "model": "qwen-plus-2025-01-12", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 2}}]}]},
  {"provider": "qwen", "model": "qwen-plus-2024-12-20", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 2}}]}]},
  {"provider": "qwen", "model": "qwen3.8-flash", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 0.8, "output": 2.7}}]}]},
  {"provider": "qwen", "model": "qwen3.7-flash", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 32000}, "rates": {"input": 0.2, "output": 0.8}}, {"when": {"inputTokensAbove": 32000, "inputTokensAtMost": 256000}, "rates": {"input": 0.6, "output": 2.4}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 1.2, "output": 4.8}}]}]},
  {"provider": "qwen", "model": "qwen3.7-flash-2026-07-15", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 32000}, "rates": {"input": 0.2, "output": 0.8}}, {"when": {"inputTokensAbove": 32000, "inputTokensAtMost": 256000}, "rates": {"input": 0.6, "output": 2.4}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 1.2, "output": 4.8}}]}]},
  {"provider": "qwen", "model": "qwen3.6-flash", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 256000}, "rates": {"input": 1.2, "output": 7.2}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4.8, "output": 28.8}}]}]},
  {"provider": "qwen", "model": "qwen3.6-flash-2026-04-16", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 256000}, "rates": {"input": 1.2, "output": 7.2}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 4.8, "output": 28.8}}]}]},
  {"provider": "qwen", "model": "qwen3.5-flash", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.2, "output": 2}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 0.8, "output": 8}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 1.2, "output": 12}}]}]},
  {"provider": "qwen", "model": "qwen3.5-flash-2026-02-23", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.2, "output": 2}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 0.8, "output": 8}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 1.2, "output": 12}}]}]},
  {"provider": "qwen", "model": "qwen-flash", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.15, "output": 1.5}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 0.6, "output": 6}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 1.2, "output": 12}}]}]},
  {"provider": "qwen", "model": "qwen-flash-2025-07-28", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 128000}, "rates": {"input": 0.15, "output": 1.5}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 0.6, "output": 6}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 1.2, "output": 12}}]}]},
  {"provider": "qwen", "model": "qwen3-vl-plus", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 32000}, "rates": {"input": 1, "output": 10}}, {"when": {"inputTokensAbove": 32000, "inputTokensAtMost": 128000}, "rates": {"input": 1.5, "output": 15}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 3, "output": 30}}]}]},
  {"provider": "qwen", "model": "qwen3-coder-flash", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 32000}, "rates": {"input": 1, "output": 4}}, {"when": {"inputTokensAbove": 32000, "inputTokensAtMost": 128000}, "rates": {"input": 1.5, "output": 6}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2.5, "output": 10}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 5, "output": 25}}]}]},
  {"provider": "qwen", "model": "qwen3-coder-flash-2025-07-28", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 32000}, "rates": {"input": 1, "output": 4}}, {"when": {"inputTokensAbove": 32000, "inputTokensAtMost": 128000}, "rates": {"input": 1.5, "output": 6}}, {"when": {"inputTokensAbove": 128000, "inputTokensAtMost": 256000}, "rates": {"input": 2.5, "output": 10}}, {"when": {"inputTokensAbove": 256000, "inputTokensAtMost": 1000000}, "rates": {"input": 5, "output": 25}}]}]},
  {"provider": "qwen", "model": "qwen3.8-2.4t-a95b", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 12, "output": 36}}]}]},
  {"provider": "qwen", "model": "qwen3.8-27b", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 1000000}, "rates": {"input": 3, "output": 12}}]}]},
  {"provider": "qwen", "model": "qwen3.6-35b-a3b", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 1.8, "output": 10.8}}]}]},
  {"provider": "qwen", "model": "qwen3.6-27b", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 3, "output": 18}}]}]},
  {"provider": "qwen", "model": "qwen3.5-397b-a17b", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 1.2, "output": 7.2}}, {"rates": {"input": 3, "output": 18}}]}]},
  {"provider": "qwen", "model": "qwen3.5-122b-a10b", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 6.4}}, {"rates": {"input": 2, "output": 16}}]}]},
  {"provider": "qwen", "model": "qwen3.5-27b", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.6, "output": 4.8}}, {"rates": {"input": 1.8, "output": 14.4}}]}]},
  {"provider": "qwen", "model": "qwen3.5-35b-a3b", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.4, "output": 3.2}}, {"rates": {"input": 1.6, "output": 12.8}}]}]},
  {"provider": "moonshot", "model": "kimi-k2.6", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 6.5, "output": 27, "cacheRead": 1.1}}]}]},
  {"provider": "moonshot", "model": "kimi-k2.7-code", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 6.5, "output": 27, "cacheRead": 1.3}}]}]},
  {"provider": "moonshot", "model": "kimi-k2.7-code-highspeed", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 13, "output": 54, "cacheRead": 2.6}}]}]},
  {"provider": "moonshot", "model": "kimi-k3", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 20, "output": 100, "cacheRead": 2, "cacheWrite": 20, "cacheWrite1h": 40}}]}]},
  {"provider": "zai", "model": "glm-5.4", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 8, "output": 28, "cacheRead": 2, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5.3", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 8, "output": 28, "cacheRead": 2, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5.3-flash", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.8, "output": 2.8, "cacheRead": 0.23, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5.3-flashx", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 2, "output": 7, "cacheRead": 0.57, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5.3-flashx-legal", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 2, "output": 7, "cacheRead": 0.57, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5.2", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 8, "output": 28, "cacheRead": 2, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5.1", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 31999}, "rates": {"input": 6, "output": 24, "cacheRead": 1.3, "cacheWrite": 0}}, {"when": {"inputTokensAbove": 31999}, "rates": {"input": 8, "output": 28, "cacheRead": 2, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5-turbo", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 31999}, "rates": {"input": 5, "output": 22, "cacheRead": 1.2, "cacheWrite": 0}}, {"when": {"inputTokensAbove": 31999}, "rates": {"input": 7, "output": 26, "cacheRead": 1.8, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 31999}, "rates": {"input": 4, "output": 18, "cacheRead": 1, "cacheWrite": 0}}, {"when": {"inputTokensAbove": 31999}, "rates": {"input": 6, "output": 22, "cacheRead": 1.5, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-ocr", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 0.2, "output": 0.2, "cacheWrite": 0}}]}]},
  {"provider": "zai", "model": "glm-5v-turbo", "currency": "CNY", "variants": [{"tiers": [{"when": {"inputTokensAtMost": 31999}, "rates": {"input": 5, "output": 22, "cacheRead": 1.2, "cacheWrite": 0}}, {"when": {"inputTokensAbove": 31999}, "rates": {"input": 7, "output": 26, "cacheRead": 1.8, "cacheWrite": 0}}]}]},
  // —— Xiaomi MiMo（官方按量计费人民币价，缓存写入限时免费；来源 mimo.mi.com，2026-11-18）——
  {"provider": "xiaomi", "model": "mimo-v2.6-flash", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 1, "output": 2, "cacheRead": 0.02, "cacheWrite": 0}}]}]},
  {"provider": "xiaomi", "model": "mimo-v2.6-pro", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 3, "output": 6, "cacheRead": 0.025, "cacheWrite": 0}}]}]},
  {"provider": "xiaomi", "model": "mimo-v2.6-pro-ultraspeed", "currency": "CNY", "variants": [{"tiers": [{"rates": {"input": 30, "output": 60, "cacheRead": 0.25, "cacheWrite": 0}}]}]},
];

let fileRules: PricingRule[] = [];
let fileMtimeMs = Number.NaN;
let rulesByKey = new Map<string, PricingRule>();
let rulesByAlias = new Map<string, PricingRule>();

function rebuildRuleIndex(): void {
  rulesByKey = new Map();
  for (const r of [...SEED_CNY_RULES, ...fileRules]) {
    if (r.currency !== "CNY") continue;
    rulesByKey.set(`${r.provider}/${r.model}`, r); // 文件规则覆盖同名种子规则
  }
  rulesByAlias = new Map();
  for (const r of rulesByKey.values()) {
    for (const alias of r.aliases ?? []) {
      const key = `${r.provider}/${alias}`; // 别名只在同 provider 内生效，避免跨厂商误配
      if (!rulesByAlias.has(key)) rulesByAlias.set(key, r);
    }
  }
}

/** 按 mtime 增量加载 pi-cost-lens 的 pricing.json（存在且 schemaVersion=1 时覆盖种子同名规则）。 */
function refreshPricingFile(): void {
  let mtime: number;
  try {
    mtime = fs.statSync(PRICING_FILE).mtimeMs;
  } catch {
    if (fileRules.length > 0) {
      fileRules = [];
      rebuildRuleIndex();
    }
    fileMtimeMs = Number.NaN;
    return;
  }
  if (mtime === fileMtimeMs) return;
  fileMtimeMs = mtime;
  try {
    const data = JSON.parse(fs.readFileSync(PRICING_FILE, "utf8")) as {
      schemaVersion?: number;
      rules?: PricingRule[];
    };
    fileRules = data.schemaVersion === 1 && Array.isArray(data.rules) ? data.rules : [];
  } catch {
    fileRules = []; // 文件可能正被写入，等下次 mtime 变化再试
  }
  rebuildRuleIndex();
}

export function resolveRule(provider: string, model: string): PricingRule | undefined {
  return rulesByKey.get(`${provider}/${model}`) ?? rulesByAlias.get(`${provider}/${model}`);
}

// ========================= 价格计算 =========================

const tzFormatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_TO_ISO: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

function zonedParts(ts: number, tz: string): { weekday: number; minutes: number } {
  let fmt = tzFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    tzFormatters.set(tz, fmt);
  }
  let weekday = 0;
  let hour = 0;
  let minute = 0;
  for (const part of fmt.formatToParts(new Date(ts))) {
    if (part.type === "weekday") weekday = WEEKDAY_TO_ISO[part.value] ?? 0;
    else if (part.type === "hour") hour = Number(part.value) % 24; // ICU 某些版本午夜为 24
    else if (part.type === "minute") minute = Number(part.value);
  }
  return { weekday, minutes: hour * 60 + minute };
}

/** 条目 timestamp 兼容 ISO 字符串与毫秒数字。 */
function parseTs(v: string | number): number {
  return typeof v === "number" ? v : Date.parse(v);
}

function parseHm(s: string): number {
  const [h, m] = s.split(":");
  return Number(h) * 60 + Number(m ?? 0);
}

function timeMatches(windows: TimeWindow[], ts: number): boolean {
  for (const w of windows) {
    try {
      const { weekday, minutes } = zonedParts(ts, w.tz);
      if (w.weekdays && !w.weekdays.includes(weekday)) continue;
      if (w.from && minutes < parseHm(w.from)) continue;
      if (w.to && minutes >= parseHm(w.to)) continue;
      return true;
    } catch {
      // 无效时区：跳过该窗口
    }
  }
  return false;
}

function pickVariant(variants: Variant[], ts: number): Variant | null {
  for (const v of variants) {
    const w = v.when;
    if (w?.mode && w.mode !== "realtime") continue; // 会话只有 realtime usage
    if (w?.time && !timeMatches(w.time, ts)) continue;
    return v; // 无 when 的变体是兜底档
  }
  return null;
}

function pickTier(tiers: Tier[], u: UsageLike): Tier {
  if (tiers.length === 1) return tiers[0];
  // 上下文长度阶梯按整单输入 token（含缓存）落档
  const input = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  const thinking = (u.reasoning ?? 0) > 0;
  const inBounds = (t: Tier) =>
    (t.when?.inputTokensAbove === undefined || input > t.when.inputTokensAbove) &&
    (t.when?.inputTokensAtMost === undefined || input <= t.when.inputTokensAtMost);
  const thinkOk = (t: Tier) => t.when?.thinking === undefined || t.when.thinking === thinking;
  return tiers.find((t) => inBounds(t) && thinkOk(t)) ?? tiers.find(inBounds) ?? tiers[0];
}

/** 按官方人民币单价与该次请求的时间/明细计算人民币成本；无法定价返回 null。 */
export function priceCny(rule: PricingRule, u: UsageLike, ts: number): number | null {
  const variant = pickVariant(rule.variants, ts);
  if (!variant || !variant.tiers || variant.tiers.length === 0) return null;
  const rates = pickTier(variant.tiers, u).rates ?? {};
  const cacheWrite = u.cacheWrite ?? 0;
  const cacheWrite1h = Math.min(u.cacheWrite1h ?? 0, cacheWrite);
  const cacheWriteBase = cacheWrite - cacheWrite1h;
  const cny =
    (u.input ?? 0) * (rates.input ?? 0) +
    (u.output ?? 0) * (rates.output ?? 0) +
    (u.cacheRead ?? 0) * (rates.cacheRead ?? 0) +
    cacheWriteBase * (rates.cacheWrite ?? 0) +
    cacheWrite1h * (rates.cacheWrite1h ?? rates.cacheWrite ?? 0);
  return cny / 1e6;
}

// ========================= 汇率（仅用于无人民币规则的模型） =========================

async function fetchRate(): Promise<number | null> {
  try {
    const res = await fetch(RATE_API);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result: string;
      rates: { CNY: number };
    };
    if (data.result === "success" && typeof data.rates?.CNY === "number") {
      return data.rates.CNY;
    }
    return null;
  } catch {
    return null;
  }
}

async function getRate(): Promise<number> {
  const now = Date.now();
  if (now - lastFetchTime < REFRESH_INTERVAL_MS) {
    return cnyRate;
  }
  const rate = await fetchRate();
  lastFetchTime = now;
  if (rate !== null) {
    cnyRate = rate;
  }
  return cnyRate;
}

export default function (pi: ExtensionAPI) {
  rebuildRuleIndex();
  refreshPricingFile();

  // ---- Initial fetch on load ----
  fetchRate().then((rate) => {
    if (rate !== null) {
      cnyRate = rate;
    }
    lastFetchTime = Date.now();
  });

  // ---- /cny command: toggle display ----
  pi.registerCommand("cny", {
    description: "Toggle CNY cost display (/cny on|off)",
    getArgumentCompletions: (prefix: string) => {
      const options = ["on", "off"];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0 ? filtered.map((o) => ({ value: o, label: o })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      showCny = arg === "off" ? false : arg === "on" ? true : !showCny;

      // Persist so the choice survives restarts
      pi.appendEntry(STATE_ENTRY_TYPE, { show: showCny });

      if (ctx.hasUI) {
        if (!showCny) {
          ctx.ui.setStatus("cny-cost", undefined);
        }
        ctx.ui.notify(`CNY display ${showCny ? "on" : "off"}`, "info");
      }
    },
  });

  // ---- Restore display preference on load/reload ----
  pi.on("session_start", async (_event, ctx) => {
    refreshPricingFile();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) {
        // Default is off; only an explicit "show: true" restores "on"
        showCny = (entry.data as { show?: boolean } | undefined)?.show === true;
      }
    }
  });

  pi.on("message_end", async (_event, ctx) => {
    if (!ctx.hasUI || !showCny) return;
    refreshPricingFile();

    let directCny = 0; // 命中官方人民币规则的部分（直接计价）
    let usdTotal = 0; // 无规则部分：pi 目录价（USD），需换算

    for (const entry of ctx.sessionManager.getEntries()) {
      let usage: UsageLike | undefined;
      let provider: string | undefined;
      let model: string | undefined;
      let ts: number | undefined;

      if (entry.type === "message") {
        const m = entry.message;
        if (m.role !== "assistant" && m.role !== "toolResult") continue;
        if (!m.usage?.cost) continue;
        usage = m.usage;
        if (m.role === "assistant") {
          provider = m.provider;
          model = m.model;
        }
        ts = m.timestamp;
      } else if (entry.type === "usage") {
        if (!entry.usage?.cost) continue;
        usage = entry.usage;
        provider = entry.provider;
        model = entry.model;
        ts = parseTs(entry.timestamp);
      } else if (entry.type === "compaction") {
        if (!entry.usage?.cost) continue;
        usage = entry.usage; // 摘要生成用量无 provider/model，只能按目录价换算
        ts = parseTs(entry.timestamp);
      } else {
        continue;
      }

      const rule = provider && model ? resolveRule(provider, model) : undefined;
      const cny = rule && ts !== undefined && !Number.isNaN(ts) ? priceCny(rule, usage, ts) : null;
      if (cny !== null) {
        directCny += cny;
      } else {
        usdTotal += usage?.cost?.total ?? 0;
      }
    }

    if (directCny <= 0 && usdTotal <= 0) return;

    const rate = usdTotal > 0 ? await getRate() : cnyRate;
    const cny = directCny + usdTotal * rate;
    const rateNote = usdTotal > 0 ? ` (汇率 ${rate.toFixed(4)})` : "";
    ctx.ui.setStatus("cny-cost", `${DIM}¥${cny.toFixed(3)}${rateNote}${RESET}`);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus("cny-cost", undefined);
  });
}
