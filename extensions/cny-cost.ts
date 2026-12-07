import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
 *   - 内置种子：DeepSeek、Qwen、Kimi、GLM、Xiaomi MiMo、MiniMax 官方人民币价格；
 *   - 内置抓取：后台每 24 小时按来源刷新官方价格页，也可执行 /cny update 立即刷新；
 *   - 自有缓存：~/.pi/agent/cny-cost/pricing.json，抓取失败保留旧规则，离线时使用种子规则。
 *
 * 已知限制：
 *   - DeepSeek 峰谷窗口按工作日判定，中国法定节假日暂视为工作日；
 *   - 阶梯档位的 thinking 约束用 reasoning>0 近似判断。
 */

const FALLBACK_RATE = 7.25;
const RATE_API = "https://open.er-api.com/v6/latest/USD";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PRICE_TTL_MS = 24 * 60 * 60 * 1000;
const PRICE_THROTTLE_MS = 10 * 60 * 1000;
const STATE_ENTRY_TYPE = "cny-cost:state"; // session entry for persisting the toggle
const PRICE_CACHE_FILE = path.join(os.homedir(), ".pi", "agent", "cny-cost", "pricing.json");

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

interface CachedPriceSource {
  id: string;
  provider: string;
  url: string;
  status: "pending" | "ok" | "error";
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  error?: string;
  rules: PricingRule[];
}

interface PriceCacheFile {
  schemaVersion: 1;
  ttlHours: 24;
  sources: CachedPriceSource[];
}

interface PriceSourceDefinition {
  id: string;
  provider: string;
  url: string;
  minRules: number;
  parse: (text: string) => PricingRule[];
}

export interface PriceRefreshResult {
  attempted: number;
  updated: number;
  failed: number;
  skipped: number;
  rules: number;
  errors: string[];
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
/** message_end 事件携带的当前消息（可能尚未持久化到 sessionManager）。 */
interface CostMessage {
  role?: string;
  usage?: UsageLike;
  provider?: string;
  model?: string;
  timestamp?: number;
}
// ========================= 运行时状态 =========================

let cnyRate = FALLBACK_RATE;
let lastFetchTime = 0;
let showCny = true;

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

// ========================= 官方人民币定价规则 =========================

// 内置种子规则：首次使用、离线和官方页面暂时不可用时的兜底价格
export const SEED_CNY_RULES: PricingRule[] = [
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
  // —— MiniMax（官方人民币按量价；来源 platform.minimax.cn/docs/pricing/overview，2026-12）——
  // 官方价格表只列「缓存读取」，缓存写入按 Anthropic 兼容口径 1.25 × 输入价计；优先服务（service_tier=priority）1.5 倍不收录。
  {"provider": "minimax-cn", "model": "minimax-m4", "currency": "CNY", "aliases": ["MiniMax-M4"], "variants": [{"tiers": [{"rates": {"input": 5, "output": 20, "cacheRead": 0.3, "cacheWrite": 6.25}}]}]},
  {"provider": "minimax-cn", "model": "minimax-m3.1-flash", "currency": "CNY", "aliases": ["MiniMax-M3.1-Flash"], "variants": [{"tiers": [{"rates": {"input": 1, "output": 4, "cacheRead": 0.1, "cacheWrite": 1.25}}]}]},
  {"provider": "minimax-cn", "model": "minimax-m3", "currency": "CNY", "aliases": ["MiniMax-M3"], "variants": [{"tiers": [{"when": {"inputTokensAtMost": 512000}, "rates": {"input": 2.1, "output": 8.4, "cacheRead": 0.42, "cacheWrite": 2.625}}, {"when": {"inputTokensAbove": 512000}, "rates": {"input": 4.2, "output": 16.8, "cacheRead": 0.84, "cacheWrite": 5.25}}]}]},
  // M2.7 / highspeed 已退出官方价格表，按 M3 同档折后价的 1× / 2× 收录
  {"provider": "minimax-cn", "model": "minimax-m2.7", "currency": "CNY", "aliases": ["MiniMax-M2.7"], "variants": [{"tiers": [{"rates": {"input": 2.1, "output": 8.4, "cacheRead": 0.42, "cacheWrite": 2.625}}]}]},
  {"provider": "minimax-cn", "model": "minimax-m2.7-highspeed", "currency": "CNY", "aliases": ["MiniMax-M2.7-highspeed"], "variants": [{"tiers": [{"rates": {"input": 4.2, "output": 16.8, "cacheRead": 0.84, "cacheWrite": 5.25}}]}]},
];

// ========================= 官方价格页解析 =========================

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)));
}

/** 提取单元格文本；先保护文档中的字面量 \<，避免剥标签时误伤档位。 */
export function cellText(html: string): string {
  const escapedLt = "\uE000";
  const text = html
    .replace(/\\</g, escapedLt)
    .replace(/<[^>]*>/g, " ")
    .replace(escapedLt, "<");
  return decodeEntities(text).replace(/\s+/g, " ").trim();
}

function cleanMarkdownCell(raw: string): string {
  return cellText(raw)
    .replace(/\\([\[\]<>])/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 解析元/百万 Token 单价；不支持返回 null，免费返回 0，促销返回折后价。 */
export function priceCell(raw: string): number | null {
  const text = cleanMarkdownCell(raw);
  if (!text || text.includes("不支持") || text.includes("$")) return null;
  if (text.includes("限时免费") || /^免费$/.test(text)) return 0;
  const promo = text.match(/原价\s*(\d+(?:\.\d+)?)\s*元\s*[（(]\s*限时\s*(\d+(?:\.\d+)?)\s*折\s*[）)]/);
  if (promo) return Number(promo[1]) * Number(promo[2]) / 10;
  if (/(?:\/|每)\s*(?:小时|页|张|分钟|次|百万字符)/.test(text)) return null;
  const match = text.match(/^(?:[¥￥]\s*)?(\d+(?:\.\d+)?)\s*(?:元)?(?:\s*\/\s*(?:M?Tok|百万\s*Tokens?))?$/i);
  return match ? Number(match[1]) : null;
}

interface HtmlTableGrid {
  headers: string[][];
  rows: string[][];
}

function spanAttr(attrs: string, name: string): number {
  const re = new RegExp(`${name}\\s*=\\s*(?:\\{\\s*(\\d+)\\s*\\}|["']?\\s*(\\d+))`, "i");
  const match = attrs.match(re);
  return Math.max(1, Number(match?.[1] ?? match?.[2] ?? 1));
}

function parseHtmlRows(html: string): string[][] {
  const result: string[][] = [];
  let spans = new Map<number, { text: string; remaining: number }>();
  for (const tr of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const row: string[] = [];
    const nextSpans = new Map<number, { text: string; remaining: number }>();
    for (const [column, span] of spans) {
      row[column] = span.text; // 占位列已填值，后续单元格必须跳过
      if (span.remaining > 1) nextSpans.set(column, { text: span.text, remaining: span.remaining - 1 });
    }
    for (const cell of tr[1].matchAll(/<t[dh]\b([^>]*)>([\s\S]*?)<\/t[dh]>/gi)) {
      let column = 0;
      while (row[column] !== undefined) column++;
      const text = cellText(cell[2]);
      const colSpan = spanAttr(cell[1], "colspan");
      const rowSpan = spanAttr(cell[1], "rowspan");
      for (let offset = 0; offset < colSpan; offset++) {
        row[column + offset] = text;
        if (rowSpan > 1) nextSpans.set(column + offset, { text, remaining: rowSpan - 1 });
      }
      column += colSpan;
    }
    result.push(row);
    spans = nextSpans;
  }
  return result;
}

/** HTML 表格转规则网格，thead/tbody 分建并填充 rowSpan/colSpan。 */
export function htmlTableGrid(table: string): HtmlTableGrid {
  const thead = table.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/i);
  const tbody = table.match(/<tbody\b[^>]*>([\s\S]*?)<\/tbody>/i);
  if (thead) {
    const bodyHtml = tbody ? tbody[1] : table.replace(thead[0], "");
    return { headers: parseHtmlRows(thead[1]), rows: parseHtmlRows(bodyHtml) };
  }
  const rows = parseHtmlRows(tbody ? tbody[1] : table);
  return { headers: rows.slice(0, 1), rows: rows.slice(1) };
}

/** 多行表头按列纵向合并，相邻重复标题只保留一次。 */
export function headerTitles(headers: string[][]): string[] {
  const width = Math.max(0, ...headers.map((row) => row.length));
  const titles: string[] = [];
  for (let column = 0; column < width; column++) {
    const parts: string[] = [];
    for (const row of headers) {
      const value = (row[column] ?? "").trim();
      if (value && parts[parts.length - 1] !== value) parts.push(value);
    }
    titles.push(parts.join(" "));
  }
  return titles;
}

interface MarkdownTable {
  index: number;
  headers: string[];
  rows: string[][];
}

function splitMarkdownRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cleanMarkdownCell);
}

function markdownTables(text: string): MarkdownTable[] {
  const tables: MarkdownTable[] = [];
  const lines = text.split(/\r?\n/);
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  for (let i = 0; i < lines.length;) {
    if (!/^\s*(?:>\s?)?\|/.test(lines[i])) {
      i++;
      continue;
    }
    const start = i;
    const block: string[] = [];
    while (i < lines.length && /^\s*(?:>\s?)?\|/.test(lines[i])) {
      block.push(lines[i].replace(/^\s*>\s?/, ""));
      i++;
    }
    if (block.length < 2) continue;
    const separator = splitMarkdownRow(block[1]);
    if (!separator.every((cell) => /^:?-+:?$/.test(cell.replace(/\s/g, "")))) continue;
    tables.push({
      index: offsets[start],
      headers: splitMarkdownRow(block[0]),
      rows: block.slice(2).map(splitMarkdownRow),
    });
  }
  return tables;
}

function flatRule(provider: string, model: string, rates: Rates): PricingRule {
  return { provider, model, currency: "CNY", variants: [{ tiers: [{ rates }] }] };
}

export function parseDeepseek(html: string): PricingRule[] {
  const table = html.match(/<table\b[^>]*>[\s\S]*?<\/table>/i)?.[0];
  if (!table) return [];
  const grid = htmlTableGrid(table);
  const models = headerTitles(grid.headers).map((title) => title.match(/^(deepseek-[\w.-]+)/i)?.[1]?.toLowerCase()).filter((model): model is string => Boolean(model));
  if (models.length < 2) return [];
  const offpeak: Rates[] = models.map(() => ({}));
  const peak: Rates[] = models.map(() => ({}));
  for (const row of grid.rows) {
    const joined = row.join(" ");
    const period = joined.includes("空闲时段") ? offpeak : joined.includes("高峰时段") ? peak : null;
    if (!period) continue;
    const key = joined.includes("缓存命中") ? "cacheRead" : joined.includes("缓存未命中") ? "input" : joined.includes("百万tokens输出") ? "output" : null;
    if (!key) continue;
    const prices = row.slice(-models.length).map(priceCell);
    prices.forEach((price, index) => {
      if (price !== null) period[index][key] = price;
    });
  }
  const ranges = [...html.matchAll(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/g)].map((match) => {
    const normalize = (value: string) => value.replace(/^\d{1,2}/, (hour) => hour.padStart(2, "0"));
    return { from: normalize(match[1]), to: normalize(match[2]) };
  });
  const windows = (ranges.length > 0 ? ranges : [{ from: "09:00", to: "12:00" }, { from: "14:00", to: "18:00" }])
    .map((range) => ({ tz: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5], ...range, holidays: true }));
  const rules: PricingRule[] = [];
  models.forEach((model, index) => {
    if (offpeak[index].input === undefined || offpeak[index].output === undefined || offpeak[index].cacheRead === undefined) return;
    if (peak[index].input === undefined || peak[index].output === undefined || peak[index].cacheRead === undefined) return;
    rules.push({
      provider: "deepseek",
      model: model!,
      currency: "CNY",
      variants: [
        { when: { time: windows }, tiers: [{ rates: { ...peak[index], cacheWrite: 0 } }] },
        { tiers: [{ rates: { ...offpeak[index], cacheWrite: 0 } }] },
      ],
    });
  });
  return rules;
}

export function parseMimo(html: string): PricingRule[] {
  const table = html.match(/<table\b[^>]*>[\s\S]*?<\/table>/i)?.[0];
  if (!table) return [];
  const rules: PricingRule[] = [];
  for (const row of htmlTableGrid(table).rows) {
    if (row.join(" ").includes("批量推理")) continue;
    const model = cleanMarkdownCell(row[1] ?? "").match(/^(mimo-[\w.-]+)/i)?.[1]?.toLowerCase();
    if (!model) continue;
    const cacheRead = priceCell(row[2] ?? "");
    const input = priceCell(row[3] ?? "");
    const output = priceCell(row[4] ?? "");
    if (cacheRead === null || input === null || output === null) continue; // 美元表在此自然排除
    rules.push(flatRule("xiaomi", model, { cacheRead, input, output, cacheWrite: 0 }));
  }
  return rules;
}

function scaledTokens(value: string, unit?: string): number {
  return Number(value) * (unit?.toUpperCase() === "M" ? 1e6 : unit?.toUpperCase() === "K" ? 1e3 : 1);
}

function zhipuTierWhen(raw: string): TierWhen | undefined {
  const text = cleanMarkdownCell(raw);
  const range = text.match(/\[\s*(\d+(?:\.\d+)?)([KM]?)\s*,\s*(\d+(?:\.\d+)?)([KM]?)\s*\)/i);
  if (range) {
    const lower = scaledTokens(range[1], range[2]);
    const upper = scaledTokens(range[3], range[4]);
    return { ...(lower > 0 ? { inputTokensAbove: lower - 1 } : {}), inputTokensAtMost: upper - 1 };
  }
  const above = text.match(/≥\s*(\d+(?:\.\d+)?)([KM]?)/i);
  return above ? { inputTokensAbove: scaledTokens(above[1], above[2]) - 1 } : undefined;
}

function hasContextTier(tier: Tier): boolean {
  return tier.when?.inputTokensAbove !== undefined || tier.when?.inputTokensAtMost !== undefined;
}

function tiersToRules(provider: string, candidates: Array<{ model: string; tier: Tier }>): PricingRule[] {
  const byModel = new Map<string, Tier[]>();
  for (const candidate of candidates) {
    const list = byModel.get(candidate.model) ?? [];
    list.push(candidate.tier);
    byModel.set(candidate.model, list);
  }
  const rules: PricingRule[] = [];
  for (const [model, allTiers] of byModel) {
    const preferTiered = allTiers.some(hasContextTier);
    const seen = new Set<string>();
    const tiers = allTiers.filter((tier) => {
      if (preferTiered && !hasContextTier(tier)) return false;
      const key = JSON.stringify(tier.when ?? {});
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (tiers.length > 0) rules.push({ provider, model, currency: "CNY", variants: [{ tiers }] });
  }
  return rules;
}

export function parseZhipu(markdown: string): PricingRule[] {
  const candidates: Array<{ model: string; tier: Tier }> = [];
  for (const table of markdownTables(markdown)) {
    const headers = table.headers.map((header) => header.replace(/\s/g, ""));
    if (!headers.some((header) => header.includes("输入单价（元/百万Tokens）"))) continue;
    const modelColumn = headers.findIndex((header) => header.includes("模型名称"));
    const tierColumn = headers.findIndex((header) => header === "上下文");
    const inputColumn = headers.findIndex((header) => header.includes("输入单价"));
    const outputColumn = headers.findIndex((header) => header.includes("输出单价"));
    const cacheWriteColumn = headers.findIndex((header) => header.includes("缓存存储"));
    const cacheReadColumn = headers.findIndex((header) => header.includes("缓存命中"));
    for (const row of table.rows) {
      const model = (row[modelColumn] ?? "").match(/^(glm[a-z0-9._-]*)/i)?.[1]?.toLowerCase();
      const input = priceCell(row[inputColumn] ?? "");
      const output = priceCell(row[outputColumn] ?? "");
      if (!model || input === null || output === null) continue;
      const cacheWrite = priceCell(row[cacheWriteColumn] ?? "");
      const cacheRead = priceCell(row[cacheReadColumn] ?? "");
      const rates: Rates = { input, output };
      if (cacheWrite !== null) rates.cacheWrite = cacheWrite;
      if (cacheRead !== null) rates.cacheRead = cacheRead;
      candidates.push({ model, tier: { when: zhipuTierWhen(row[tierColumn] ?? ""), rates } });
    }
  }
  return tiersToRules("zai", candidates);
}

export function parseKimi(html: string): PricingRule[] {
  const rules: PricingRule[] = [];
  const seen = new Set<string>();
  const pattern = /(kimi-[\w.-]+)`[^`]{0,20},((?:`¥[^`]*`,?)+)/g;
  for (const match of html.matchAll(pattern)) {
    const model = match[1].toLowerCase();
    if (seen.has(model)) continue;
    const prices = [...match[2].matchAll(/`¥([^`]*)`/g)].map((price) => priceCell(`¥${price[1]}`));
    if (![3, 4, 5].includes(prices.length) || prices.some((price) => price === null)) continue;
    const values = prices as number[];
    const rates: Rates = { input: values[0], output: values[1], cacheRead: values[2] };
    if (values.length >= 4) rates.cacheWrite = values[3];
    if (values.length === 5) rates.cacheWrite1h = values[4];
    rules.push(flatRule("moonshot", model, rates));
    seen.add(model);
  }
  return rules;
}

function normalizeHeader(header: string): string {
  return header.replace(/\s/g, "").replace(/（/g, "(").replace(/）/g, ")").toLowerCase();
}

/** undefined=平铺，null=无法识别的档位（该行应跳过）。 */
function aliyunTierWhen(raw: string): TierWhen | null | undefined {
  const text = cleanMarkdownCell(raw).replace(/\s/g, "");
  if (!text || text.includes("无阶梯计价")) return undefined;
  const match = text.match(/^(?:0|(\d+(?:\.\d+)?)([KM]))<Token≤(\d+(?:\.\d+)?)([KM])$/i);
  if (!match) return null;
  return {
    ...(match[1] ? { inputTokensAbove: scaledTokens(match[1], match[2]) } : {}),
    inputTokensAtMost: scaledTokens(match[3], match[4]),
  };
}

export function parseAliyun(markdown: string): PricingRule[] {
  const candidates: Array<{ model: string; tier: Tier }> = [];
  const sections = markdown.split(/^(?=## )/m).filter((section) => /^## 文本生成-千问(?:-开源版)?\s/.test(section));
  for (const section of sections) {
    const foreignTabs = [...section.matchAll(/<Tab\b[^>]*title="([^"]+)"[^>]*>[\s\S]*?<\/Tab>/gi)]
      .filter((match) => !match[1].includes("华北2（北京）"))
      .map((match) => ({ start: match.index ?? 0, end: (match.index ?? 0) + match[0].length }));
    const tables = [
      ...[...section.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)].map((match) => ({ index: match.index ?? 0, grid: htmlTableGrid(match[0]) })),
      ...markdownTables(section).map((table) => ({ index: table.index, grid: { headers: [table.headers], rows: table.rows } })),
    ].filter((table) => !foreignTabs.some((tab) => table.index >= tab.start && table.index < tab.end))
      .sort((a, b) => a.index - b.index);
    for (const table of tables) {
      const titles = headerTitles(table.grid.headers);
      const headers = titles.map(normalizeHeader);
      const modelColumn = headers.findIndex((header) => header.includes("模型id") || header.includes("模型名称"));
      const tierColumn = headers.findIndex((header) => header.includes("输入token") && !header.includes("输入单价"));
      const modeColumn = headers.findIndex((header) => header === "模式");
      const inputColumn = headers.findIndex((header) => header.includes("输入单价") && !header.includes("缓存") && header.includes("每百万token"));
      const cacheReadColumn = headers.findIndex((header) => header.includes("缓存命中") && header.includes("输入单价") && header.includes("每百万token"));
      const outputColumns = headers.map((header, index) => header.includes("输出单价") && header.includes("每百万token") ? index : -1).filter((index) => index >= 0);
      if (modelColumn < 0 || inputColumn < 0) continue;
      for (const row of table.grid.rows) {
        const model = cleanMarkdownCell(row[modelColumn] ?? "").match(/^(qwen[a-z0-9._-]*)/i)?.[1]?.toLowerCase();
        if (!model) continue;
        const input = priceCell(row[inputColumn] ?? "");
        if (input === null) continue;
        const tierWhen = tierColumn >= 0 ? aliyunTierWhen(row[tierColumn] ?? "") : undefined;
        if (tierWhen === null) continue;
        const cacheRead = cacheReadColumn >= 0 ? priceCell(row[cacheReadColumn] ?? "") : null;
        const mode = modeColumn >= 0 ? cleanMarkdownCell(row[modeColumn] ?? "") : "";
        const modeThinking = mode.includes("仅非思考") ? false : mode.includes("仅思考") ? true : undefined;
        const outputs = outputColumns.map((column) => priceCell(row[column] ?? ""));
        if (outputs.some((output) => output === null)) continue;
        const add = (output: number | undefined, thinking: boolean | undefined) => {
          const when: TierWhen = { ...(tierWhen ?? {}) };
          if (thinking !== undefined) when.thinking = thinking;
          const rates: Rates = { input };
          if (output !== undefined) rates.output = output;
          if (cacheRead !== null) rates.cacheRead = cacheRead;
          candidates.push({ model, tier: { when: Object.keys(when).length > 0 ? when : undefined, rates } });
        };
        if (outputs.length >= 2) {
          add(outputs[0]!, false); // 双输出列固定为非思考在前、思考在后
          add(outputs[1]!, true);
        } else {
          add(outputs[0]!, modeThinking);
        }
      }
    }
  }
  return tiersToRules("qwen", candidates);
}

/** MiniMax 折后单元格形如 `<del>4.20</del> 2.10`（原价划线 + 实际价），取实际价。 */
function minimaxPriceCell(raw: string): number | null {
  const direct = priceCell(raw);
  if (direct !== null) return direct;
  const numbers = cleanMarkdownCell(raw).match(/\d+(?:\.\d+)?/g);
  return numbers && numbers.length > 0 ? priceCell(numbers[numbers.length - 1]!) : null;
}

/** 历史模型按输入长度分档：单元格形如「MiniMax-M3 ≤ 512k 输入 tokens 永久五折」。 */
function minimaxTierWhen(raw: string): TierWhen | undefined {
  const text = cleanMarkdownCell(raw).replace(/\s/g, "");
  const atMost = text.match(/≤(\d+(?:\.\d+)?)([KM])/i);
  if (atMost) return { inputTokensAtMost: scaledTokens(atMost[1]!, atMost[2]) };
  const above = text.match(/(?:^|[^<>])>(\d+(?:\.\d+)?)([KM])/i);
  return above ? { inputTokensAbove: scaledTokens(above[1]!, above[2]) } : undefined;
}

export function parseMinimax(html: string): PricingRule[] {
  const start = html.search(/<section[^>]*id="models\/text"/i);
  if (start < 0) return [];
  const rest = html.slice(start);
  const nextSection = rest.slice(1).search(/<section\b/i);
  let section = nextSection >= 0 ? rest.slice(0, nextSection + 1) : rest;
  // 「优先*」标签页按 1.5 倍计价，会话默认走标准档；即便标签 id 变化，同名档位也由 tiersToRules 先去重保留标准档
  const priorityPanel = section.search(/id="panel-%E4%BC%98%E5%85%88/i);
  if (priorityPanel >= 0) section = section.slice(0, priorityPanel);
  const candidates: Array<{ model: string; tier: Tier }> = [];
  for (const table of section.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)) {
    const grid = htmlTableGrid(table[0]!);
    const headers = headerTitles(grid.headers).map(normalizeHeader);
    const modelColumn = headers.findIndex((header) => header.includes("模型"));
    const inputColumn = headers.findIndex((header) => header.includes("输入价格"));
    const outputColumn = headers.findIndex((header) => header.includes("输出价格"));
    const cacheReadColumn = headers.findIndex((header) => header.includes("缓存读取"));
    if (modelColumn < 0 || inputColumn < 0 || outputColumn < 0) continue;
    for (const row of grid.rows) {
      const modelCell = row[modelColumn] ?? "";
      const model = cleanMarkdownCell(modelCell).match(/(minimax-[a-z0-9._-]+)/i)?.[1]?.toLowerCase();
      if (!model) continue;
      const input = minimaxPriceCell(row[inputColumn] ?? "");
      const output = minimaxPriceCell(row[outputColumn] ?? "");
      if (input === null || output === null) continue;
      const cacheRead = cacheReadColumn >= 0 ? minimaxPriceCell(row[cacheReadColumn] ?? "") : null;
      const rates: Rates = { input, output, cacheWrite: input * 1.25 }; // 官方未列缓存写入，按输入价 1.25 倍计
      if (cacheRead !== null) rates.cacheRead = cacheRead;
      candidates.push({ model, tier: { when: minimaxTierWhen(modelCell), rates } });
    }
  }
  return tiersToRules("minimax-cn", candidates);
}

const PRICE_SOURCES: PriceSourceDefinition[] = [
  { id: "deepseek", provider: "deepseek", url: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing", minRules: 2, parse: parseDeepseek },
  { id: "qwen", provider: "qwen", url: "https://help.aliyun.com/zh/model-studio/billing-for-model-studio.md", minRules: 15, parse: parseAliyun },
  { id: "moonshot", provider: "moonshot", url: "https://platform.kimi.com/docs/pricing/chat", minRules: 3, parse: parseKimi },
  { id: "zai", provider: "zai", url: "https://docs.bigmodel.cn/cn/guide/start/pricing.md", minRules: 3, parse: parseZhipu },
  { id: "xiaomi", provider: "xiaomi", url: "https://mimo.mi.com/docs/zh-CN/price/pay-as-you-go", minRules: 2, parse: parseMimo },
  { id: "minimax", provider: "minimax-cn", url: "https://platform.minimaxi.com/document/price", minRules: 2, parse: parseMinimax },
];

let fileRules: PricingRule[] = [];
let cacheSources: CachedPriceSource[] = [];
let fileMtimeMs = Number.NaN;
let lastPriceRefreshAttempt = 0;
let priceRefreshInFlight: Promise<PriceRefreshResult> | null = null;
let priceRefreshInFlightForced = false;
let rulesByKey = new Map<string, PricingRule>();
let rulesByAlias = new Map<string, PricingRule>();

function rebuildRuleIndex(): void {
  rulesByKey = new Map();
  for (const rule of SEED_CNY_RULES) {
    if (rule.currency === "CNY") rulesByKey.set(`${rule.provider}/${rule.model}`, rule);
  }
  for (const rule of fileRules) {
    if (rule.currency !== "CNY") continue;
    const key = `${rule.provider}/${rule.model}`;
    const seed = SEED_CNY_RULES.find((candidate) => `${candidate.provider}/${candidate.model}` === key);
    const aliases = (!rule.aliases || rule.aliases.length === 0) && seed?.aliases ? seed.aliases : rule.aliases;
    rulesByKey.set(key, aliases ? { ...rule, aliases } : rule); // 抓取规则覆盖种子，但承接种子别名
  }
  rulesByAlias = new Map();
  for (const rule of rulesByKey.values()) {
    for (const alias of rule.aliases ?? []) {
      const key = `${rule.provider}/${alias}`; // 别名只在同 provider 内生效，避免跨厂商误配
      if (!rulesByAlias.has(key)) rulesByAlias.set(key, rule);
    }
  }
}

function validateRules(rules: PricingRule[], source: PriceSourceDefinition, minRules = source.minRules): void {
  if (!Array.isArray(rules) || rules.length < minRules) {
    throw new Error(`${source.id} 仅解析出 ${Array.isArray(rules) ? rules.length : 0} 条规则（至少 ${minRules} 条）`);
  }
  for (const rule of rules) {
    if (rule.provider !== source.provider || rule.currency !== "CNY" || !rule.model || !Array.isArray(rule.variants) || rule.variants.length === 0) {
      throw new Error(`${source.id} 解析出无效规则 ${rule.provider}/${rule.model}`);
    }
    for (const variant of rule.variants) {
      if (!Array.isArray(variant.tiers) || variant.tiers.length === 0) throw new Error(`${source.id}/${rule.model} 缺少价格档位`);
      for (const tier of variant.tiers) {
        const rates = Object.entries(tier.rates ?? {});
        if (rates.length === 0 || rates.some(([, value]) => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1000)) {
          throw new Error(`${source.id}/${rule.model} 含无效费率`);
        }
      }
    }
  }
}

/** 按 mtime 增量加载自有缓存，便于同步其他 pi 会话写入的新价格。 */
function syncPriceCache(): void {
  let mtime: number;
  try {
    mtime = fs.statSync(PRICE_CACHE_FILE).mtimeMs;
  } catch {
    if (fileRules.length > 0 || cacheSources.length > 0) {
      fileRules = [];
      cacheSources = [];
      rebuildRuleIndex();
    }
    fileMtimeMs = Number.NaN;
    return;
  }
  if (mtime === fileMtimeMs) return;
  fileMtimeMs = mtime;
  try {
    const data = JSON.parse(fs.readFileSync(PRICE_CACHE_FILE, "utf8")) as Partial<PriceCacheFile>;
    if (data.schemaVersion !== 1 || !Array.isArray(data.sources)) throw new Error("缓存 schema 无效");
    const loaded: CachedPriceSource[] = [];
    for (const definition of PRICE_SOURCES) {
      const raw = data.sources.find((source) => source?.id === definition.id);
      if (!raw) continue;
      const rules = Array.isArray(raw.rules) ? raw.rules : [];
      validateRules(rules, definition, 0);
      loaded.push({
        id: definition.id,
        provider: definition.provider,
        url: definition.url,
        status: raw.status === "ok" || raw.status === "error" ? raw.status : "pending",
        ...(typeof raw.lastAttemptAt === "string" ? { lastAttemptAt: raw.lastAttemptAt } : {}),
        ...(typeof raw.lastSuccessAt === "string" ? { lastSuccessAt: raw.lastSuccessAt } : {}),
        ...(typeof raw.error === "string" ? { error: raw.error } : {}),
        rules,
      });
    }
    cacheSources = loaded;
    fileRules = cacheSources.flatMap((source) => source.rules);
  } catch {
    cacheSources = [];
    fileRules = []; // 损坏缓存不覆盖种子；下次成功刷新会原子替换文件
  }
  rebuildRuleIndex();
}

function writePriceCache(): void {
  const directory = path.dirname(PRICE_CACHE_FILE);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = `${PRICE_CACHE_FILE}.${process.pid}.${Date.now()}.tmp`;
  const data: PriceCacheFile = { schemaVersion: 1, ttlHours: 24, sources: cacheSources };
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(temporary, PRICE_CACHE_FILE);
    fileMtimeMs = fs.statSync(PRICE_CACHE_FILE).mtimeMs;
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* rename 后临时文件已不存在 */ }
  }
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

function emptyRefreshResult(skipped = 0): PriceRefreshResult {
  return { attempted: 0, updated: 0, failed: 0, skipped, rules: fileRules.length, errors: [] };
}

async function doRefreshPrices(force: boolean): Promise<PriceRefreshResult> {
  syncPriceCache();
  const result = emptyRefreshResult();
  const now = Date.now();
  for (const definition of PRICE_SOURCES) {
    let state = cacheSources.find((source) => source.id === definition.id);
    if (!state) {
      state = { id: definition.id, provider: definition.provider, url: definition.url, status: "pending", rules: [] };
      cacheSources.push(state);
    }
    const successAt = Date.parse(state.lastSuccessAt ?? "");
    const attemptAt = Date.parse(state.lastAttemptAt ?? "");
    if (!force && Number.isFinite(successAt) && now - successAt < PRICE_TTL_MS) {
      result.skipped++;
      continue;
    }
    if (!force && state.status === "error" && Number.isFinite(attemptAt) && now - attemptAt < PRICE_THROTTLE_MS) {
      result.skipped++;
      continue;
    }
    result.attempted++;
    state.lastAttemptAt = new Date(now).toISOString();
    try {
      const text = await fetchText(definition.url);
      const rules = definition.parse(text);
      validateRules(rules, definition);
      state.rules = rules; // 只有整组校验通过才替换旧规则
      state.status = "ok";
      state.lastSuccessAt = new Date().toISOString();
      delete state.error;
      result.updated++;
    } catch (error) {
      state.status = "error"; // 保留 state.rules，离线或页面变动时继续使用旧缓存
      state.error = error instanceof Error ? error.message : String(error);
      result.failed++;
      result.errors.push(`${definition.id}: ${state.error}`);
    }
  }
  if (result.attempted > 0) {
    fileRules = cacheSources.flatMap((source) => source.rules);
    writePriceCache();
    rebuildRuleIndex();
  }
  result.rules = fileRules.length;
  return result;
}

/** 后台刷新全部官方价格源；force 同时绕过全局节流、逐源 TTL 和失败冷却。 */
export function refreshPrices(force = false): Promise<PriceRefreshResult> {
  if (priceRefreshInFlight) {
    if (force && !priceRefreshInFlightForced) {
      return priceRefreshInFlight.catch(() => emptyRefreshResult()).then(() => refreshPrices(true));
    }
    return priceRefreshInFlight;
  }
  const now = Date.now();
  if (!force && now - lastPriceRefreshAttempt < PRICE_THROTTLE_MS) {
    return Promise.resolve(emptyRefreshResult(PRICE_SOURCES.length));
  }
  lastPriceRefreshAttempt = now;
  priceRefreshInFlightForced = force;
  const run = doRefreshPrices(force).finally(() => {
    if (priceRefreshInFlight === run) {
      priceRefreshInFlight = null;
      priceRefreshInFlightForced = false;
    }
  });
  priceRefreshInFlight = run;
  return run;
}

function maybeRefreshPrices(): void {
  syncPriceCache();
  void refreshPrices().catch(() => { /* 后台刷新失败不打断会话，旧缓存/种子仍可用 */ });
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
  maybeRefreshPrices();

  // ---- Initial fetch on load ----
  fetchRate().then((rate) => {
    if (rate !== null) {
      cnyRate = rate;
    }
    lastFetchTime = Date.now();
  });

  // ---- /cny command: toggle display or refresh prices ----
  pi.registerCommand("cny", {
    description: "Toggle CNY cost display or update prices (/cny on|off|update)",
    getArgumentCompletions: (prefix: string) => {
      const options = ["on", "off", "update"];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0 ? filtered.map((o) => ({ value: o, label: o })) : null;
    },
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "update") {
        try {
          const result = await refreshPrices(true);
          const failureNote = result.failed > 0 ? `，${result.failed} 个来源失败并保留旧价格` : "";
          if (ctx.hasUI) ctx.ui.notify(`价格刷新完成：更新 ${result.updated}/${result.attempted} 个来源，缓存 ${result.rules} 条规则${failureNote}`, "info");
        } catch (error) {
          if (ctx.hasUI) ctx.ui.notify(`价格刷新失败：${error instanceof Error ? error.message : String(error)}`, "info");
        }
        return;
      }
      showCny = arg === "off" ? false : arg === "on" ? true : !showCny;

      // Persist so the choice survives restarts
      pi.appendEntry(STATE_ENTRY_TYPE, { show: showCny });

      if (ctx.hasUI) {
        if (!showCny) {
          ctx.ui.setStatus("cny-cost", undefined);
        } else {
          // 打开时立即重算显示，否则要等下一条消息才出现 ¥
          await refreshCnyStatus(ctx);
        }
        ctx.ui.notify(`CNY display ${showCny ? "on" : "off"}`, "info");
      }
    },
  });

  // ---- Restore display preference on load/reload ----
  pi.on("session_start", async (_event, ctx) => {
    maybeRefreshPrices();
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) {
        // Default is off; only an explicit "show: true" restores "on"
        showCny = (entry.data as { show?: boolean } | undefined)?.show === true;
      }
    }
    // 恢复已有会话时立即重算状态栏，不必等下一条消息
    await refreshCnyStatus(ctx);
  });

  // ---- 状态栏刷新：扫描全部会话用量，可附带 message_end 事件携带的当前消息 ----
  // pi 在扩展 emit message_end 之后才把当前消息持久化进 sessionManager，
  // 只扫 entries 会漏掉最后一条消息（表现为会话无 ¥ 显示），因此用事件消息补计。
  const refreshCnyStatus = async (ctx: ExtensionContext, current?: CostMessage): Promise<void> => {
    if (!ctx.hasUI || !showCny) return;

    let directCny = 0; // 命中官方人民币规则的部分（直接计价）
    let usdTotal = 0; // 无规则部分：pi 目录价（USD），需换算

    const addUsage = (usage: UsageLike, provider: string | undefined, model: string | undefined, ts: number | undefined): void => {
      const rule = provider && model ? resolveRule(provider, model) : undefined;
      const cny = rule && ts !== undefined && !Number.isNaN(ts) ? priceCny(rule, usage, ts) : null;
      if (cny !== null) {
        directCny += cny;
      } else {
        usdTotal += usage.cost?.total ?? 0;
      }
    };

    const persistedTs = new Set<number>();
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
        if (m.timestamp !== undefined) persistedTs.add(m.timestamp);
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

      if (!usage) continue;
      addUsage(usage, provider, model, ts);
    }

    // 补计事件携带、尚未持久化的当前消息（已持久化则跳过，避免重复计费）
    if (current?.usage?.cost && (current.role === "assistant" || current.role === "toolResult")) {
      const ts = current.timestamp;
      if (ts === undefined || !persistedTs.has(ts)) {
        addUsage(current.usage, current.provider, current.model, ts);
      }
    }

    if (directCny <= 0 && usdTotal <= 0) return;

    const rate = usdTotal > 0 ? await getRate() : cnyRate;
    const cny = directCny + usdTotal * rate;
    const rateNote = usdTotal > 0 ? ` (汇率 ${rate.toFixed(4)})` : "";
    ctx.ui.setStatus("cny-cost", `${DIM}¥${cny.toFixed(3)}${rateNote}${RESET}`);
  };

  pi.on("message_end", async (event, ctx) => {
    maybeRefreshPrices();
    await refreshCnyStatus(ctx, event.message as CostMessage);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus("cny-cost", undefined);
  });
}
