const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;

export function normalizeAddress(value) {
  const address = String(value || "").trim();
  if (!ADDRESS_RE.test(address)) return null;
  return address.toLowerCase();
}

function finiteNumber(value) {
  if (value == null || value === "" || value === "NaN") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function finitePrice(value) {
  const n = finiteNumber(value);
  return n != null && n > 0 ? n : null;
}

export function parseClearinghouseState(payload) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Hyperliquid clearinghouseState unavailable");
  }
  const rows = Array.isArray(payload.assetPositions) ? payload.assetPositions : [];
  const positions = [];
  for (const row of rows) {
    const pos = row?.position && typeof row.position === "object" ? row.position : row;
    const coin = pos?.coin;
    if (typeof coin !== "string" || !SYMBOL_RE.test(coin) || coin.startsWith("#") || coin.startsWith("@")) continue;
    const szi = finiteNumber(pos.szi);
    if (szi == null || szi === 0) continue;
    const side = szi > 0 ? "long" : "short";
    positions.push({
      coin,
      side,
      size: Math.abs(szi),
      entryPx: finitePrice(pos.entryPx),
      liquidationPx: finitePrice(pos.liquidationPx),
      leverage: finiteNumber(pos.leverage?.value) ?? finiteNumber(pos.leverage),
      unrealizedPnl: finiteNumber(pos.unrealizedPnl),
      marginUsed: finiteNumber(pos.marginUsed),
    });
  }
  return positions;
}

export function defaultTrigger(position, bufferPct = 2) {
  const buffer = Math.max(0.1, Number(bufferPct) || 2) / 100;
  const liq = finitePrice(position?.liquidationPx);
  const entry = finitePrice(position?.entryPx);
  if (position?.side === "short") {
    if (liq != null) return liq * (1 - buffer);
    if (entry != null) return entry * (1 + buffer);
    return null;
  }
  if (liq != null) return liq * (1 + buffer);
  if (entry != null) return entry * (1 - buffer);
  return null;
}

export function fundingView(rate, source) {
  const raw = finiteNumber(rate);
  if (raw == null) {
    return { funding: null, fundingHourly: null, funding8h: null, fundingAnnual: null };
  }
  if (source === "binance") {
    const hourly = raw / 8;
    return {
      funding: raw,
      fundingHourly: hourly,
      funding8h: raw,
      fundingAnnual: raw * 3 * 365,
    };
  }
  return {
    funding: raw,
    fundingHourly: raw,
    funding8h: raw * 8,
    fundingAnnual: raw * 24 * 365,
  };
}

export function ratchetExtreme(direction, extreme, price) {
  if (!finitePrice(price)) return extreme;
  if (!finitePrice(extreme)) return price;
  if (String(direction).toUpperCase() === "ABOVE") return price < extreme ? price : extreme;
  return price > extreme ? price : extreme;
}

export function trailLine(direction, extreme, trailPct, trailAmount) {
  if (!finitePrice(extreme)) return null;
  const amount = Number(trailAmount) || 0;
  if (amount > 0) {
    if (String(direction).toUpperCase() === "ABOVE") return extreme + amount;
    const next = extreme - amount;
    return next > 0 ? next : null;
  }
  const pct = Number(trailPct) > 0 ? Number(trailPct) : 2;
  if (String(direction).toUpperCase() === "ABOVE") return extreme * (1 + pct / 100);
  return extreme * (1 - pct / 100);
}

export function effectiveTrigger(direction, base, trailing, extreme, trailPct, trailAmount) {
  if (!trailing || !finitePrice(base)) return base;
  const trailed = trailLine(direction, extreme, trailPct, trailAmount);
  if (!finitePrice(trailed)) return base;
  if (String(direction).toUpperCase() === "ABOVE") return trailed < base ? trailed : base;
  return trailed > base ? trailed : base;
}

export function wickMove(samples, now, windowMs = 60000) {
  const rows = (samples || []).filter((row) => Number.isFinite(row?.price) && row.price > 0 && now - row.at <= windowMs);
  if (rows.length < 2) return null;
  const first = rows[0].price;
  const last = rows[rows.length - 1].price;
  let high = first;
  let low = first;
  for (const row of rows) {
    if (row.price > high) high = row.price;
    if (row.price < low) low = row.price;
  }
  const movePct = ((last - first) / first) * 100;
  const rangePct = ((high - low) / first) * 100;
  return { first, last, high, low, movePct, rangePct };
}

export function fundingAgainstSide(hourly, side) {
  if (!Number.isFinite(hourly) || !side) return false;
  if (side === "long" || side === "BELOW") return hourly > 0;
  if (side === "short" || side === "ABOVE") return hourly < 0;
  return false;
}

function clip(text, max) {
  return String(text || "").slice(0, max);
}

export function formatNotify(channel, config = {}, payload = {}) {
  const kind = String(payload.kind || "ping");
  const title = clip(payload.title || "FLATLINE", 180);
  const body = clip(payload.body || title, 500);
  const urgent = kind === "alarm" || kind === "disconnect" || kind === "breach";
  const warning = kind === "warning" || kind === "funding" || kind === "wick";
  if (channel === "telegram") {
    const token = String(config.botToken || "").trim();
    const chatId = String(config.chatId || "").trim();
    if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("telegram bot token is invalid");
    if (!chatId || chatId.length > 64) throw new Error("telegram chat id is invalid");
    return {
      url: `https://api.telegram.org/bot${token}/sendMessage`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: `${title}\n${body}`.slice(0, 3500), disable_web_page_preview: true }),
    };
  }
  if (channel === "ntfy") {
    const topicUrl = String(config.topicUrl || "").trim();
    if (!topicUrl) throw new Error("ntfy topic url is required");
    const headers = {
      title,
      priority: urgent ? "5" : warning ? "4" : "3",
      "content-type": "text/plain; charset=utf-8",
    };
    if (config.token) headers.authorization = `Bearer ${String(config.token).trim()}`;
    return { url: topicUrl, method: "POST", headers, body };
  }
  if (channel === "pushover") {
    const appToken = String(config.appToken || "").trim();
    const userKey = String(config.userKey || "").trim();
    if (!appToken || !userKey) throw new Error("pushover app token and user key are required");
    const params = new URLSearchParams({
      token: appToken,
      user: userKey,
      title,
      message: body,
      priority: urgent ? "2" : warning ? "1" : "0",
    });
    if (urgent) {
      params.set("retry", "30");
      params.set("expire", "600");
    }
    return {
      url: "https://api.pushover.net/1/messages.json",
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString(),
    };
  }
  if (channel === "webhook") {
    const url = String(config.url || payload.url || "").trim();
    if (!url) throw new Error("webhook url is required");
    return { url, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title, body, kind, symbol: payload.symbol || "", price: Number(payload.price) || 0 }), webhook: true };
  }
  throw new Error("unknown notify channel");
}
