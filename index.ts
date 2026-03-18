import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({
  name: "mcp-weather",
  version: "1.0.0",
});

// ── Tool 1: get-weather（当前天气）────────────────────────────
server.tool(
  "get-weather",
  "获取指定城市的实时天气信息，包括温度、天气状况、风速等。当用户询问天气时使用此工具。",
  {
    city: z.string().describe("城市名称，例如：北京、上海、London"),
  },
  async ({ city }) => {
    const t0 = Date.now();
    const geo = await geocode(city);
    if (!geo) return { content: [{ type: "text", text: `找不到城市"${city}"` }] };

    const t1 = Date.now();
    const res = await fetch(
      `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}` +
      `&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m` +
      `&wind_speed_unit=ms&timezone=auto`
    );
    const data = (await res.json()) as { current: CurrentWeather };
    console.error(`[timing] get-weather weather fetch: ${Date.now() - t1}ms | total: ${Date.now() - t0}ms`);
    const c = data.current;

    return {
      content: [{
        type: "text",
        text: `📍 ${geo.name}，${geo.country}
🌡️ 温度：${c.temperature_2m}°C
🌤️ 天气：${decodeWeatherCode(c.weather_code)}
💧 湿度：${c.relative_humidity_2m}%
💨 风速：${c.wind_speed_10m} m/s`,
      }],
    };
  }
);

// ── Tool 2: get-forecast（未来 7 天预报）──────────────────────
// 新知识点：
//   - 同一个 Server 可以注册多个 Tool
//   - 参数可以有多个，也可以是可选的（.optional()）
//   - AI 会根据用户问的是"今天"还是"这周"自动选择调用哪个工具
server.tool(
  "get-forecast",
  "获取指定城市未来 7 天的天气预报。当用户询问未来天气、本周天气、明天天气时使用此工具。",
  {
    city: z.string().describe("城市名称，例如：北京、上海、London"),
    days: z.number().min(1).max(7).optional().describe("预报天数，1-7，默认 7 天"),
  },
  async ({ city, days = 7 }) => {
    const t0 = Date.now();
    const geo = await geocode(city);
    if (!geo) return { content: [{ type: "text", text: `找不到城市"${city}"` }] };

    const t1 = Date.now();
    const res = await fetch(
      `https://api.open-meteo.com/v1/forecast?latitude=${geo.lat}&longitude=${geo.lon}` +
      `&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_sum` +
      `&forecast_days=${days}&timezone=auto`
    );
    const data = (await res.json()) as { daily: DailyForecast };
    console.error(`[timing] get-forecast weather fetch: ${Date.now() - t1}ms | total: ${Date.now() - t0}ms`);
    const d = data.daily;

    const lines = d.time.map((date: string, i: number) => {
      const label = i === 0 ? "今天" : i === 1 ? "明天" : date.slice(5); // 去掉年份
      return `${label}  ${decodeWeatherCode(d.weather_code[i])}  ` +
             `${d.temperature_2m_min[i]}~${d.temperature_2m_max[i]}°C  ` +
             `降水 ${d.precipitation_sum[i]}mm`;
    });

    return {
      content: [{
        type: "text",
        text: `📍 ${geo.name}，${geo.country} — 未来 ${days} 天预报\n\n` + lines.join("\n"),
      }],
    };
  }
);

// ── 共享工具函数 ──────────────────────────────────────────────
// 两个 Tool 都需要地理编码，提取成公共函数复用
// 这和 mcp-ediprod 里多个 Tool 共用同一个 glowClient 是同一个思路
interface GeoResult { name: string; country: string; lat: number; lon: number }
interface CurrentWeather {
  temperature_2m: number; relative_humidity_2m: number;
  weather_code: number; wind_speed_10m: number;
}
interface DailyForecast {
  time: string[]; weather_code: number[];
  temperature_2m_max: number[]; temperature_2m_min: number[];
  precipitation_sum: number[];
}

// 地理编码缓存：城市名 → 经纬度，进程生命周期内有效
// geocodeCache 存已完成的结果，geocodePending 存进行中的 Promise
// 两者共同防止"缓存竞态"：并发请求同一城市时只发一次 HTTP
const geocodeCache = new Map<string, GeoResult>();
const geocodePending = new Map<string, Promise<GeoResult | null>>();

async function geocode(city: string): Promise<GeoResult | null> {
  // 命中缓存：直接返回
  if (geocodeCache.has(city)) {
    console.error(`[timing] geocode(${city}): 0ms (cache hit)`);
    return geocodeCache.get(city)!;
  }
  // 并发请求同一城市：复用正在进行的 Promise
  if (geocodePending.has(city)) {
    console.error(`[timing] geocode(${city}): pending (dedup)`);
    return geocodePending.get(city)!;
  }
  // 首次请求：发起 HTTP，挂载到 pending
  const t0 = Date.now();
  const promise = (async () => {
    try {
      const res = await fetch(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`
      );
      const data = (await res.json()) as {
        results?: { name: string; country: string; latitude: number; longitude: number }[]
      };
      console.error(`[timing] geocode(${city}): ${Date.now() - t0}ms`);
      if (!data.results?.length) return null;
      const r = data.results[0];
      const result = { name: r.name, country: r.country, lat: r.latitude, lon: r.longitude };
      geocodeCache.set(city, result);  // 写入缓存
      return result;
    } finally {
      geocodePending.delete(city);  // 无论成功失败都清除 pending
    }
  })();
  geocodePending.set(city, promise);
  return promise;
}

function decodeWeatherCode(code: number): string {
  const map: Record<number, string> = {
    0: "晴天", 1: "大部晴朗", 2: "局部多云", 3: "阴天",
    45: "有雾", 48: "冻雾",
    51: "小毛毛雨", 53: "中毛毛雨", 55: "大毛毛雨",
    61: "小雨", 63: "中雨", 65: "大雨",
    71: "小雪", 73: "中雪", 75: "大雪",
    80: "小阵雨", 81: "中阵雨", 82: "强阵雨",
    95: "雷雨", 96: "雷雨伴小冰雹", 99: "雷雨伴大冰雹",
  };
  return map[code] ?? `未知(${code})`;
}

// ── 启动 ──────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("mcp-weather 已启动，工具：get-weather, get-forecast");
