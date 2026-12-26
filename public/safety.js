(() => {
  const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
  const SYMBOL_RE = /^[A-Za-z0-9:_-]{1,32}$/;

  function normalizeAddress(value) {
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

  function parseClearinghouseState(payload) {
    if (!payload || typeof payload !== "object") throw new Error("Hyperliquid clearinghouseState unavailable");
    const rows = Array.isArray(payload.assetPositions) ? payload.assetPositions : [];
    const positions = [];
    for (const row of rows) {
      const pos = row?.position && typeof row.position === "object" ? row.position : row;
      const coin = pos?.coin;
      if (typeof coin !== "string" || !SYMBOL_RE.test(coin) || coin.startsWith("#") || coin.startsWith("@")) continue;
      const szi = finiteNumber(pos.szi);
      if (szi == null || szi === 0) continue;
      positions.push({
        coin,
        side: szi > 0 ? "long" : "short",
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

  function defaultTrigger(position, bufferPct = 2) {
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

  function wickMove(samples, now, windowMs = 60000) {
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
    return {
      first,
      last,
      high,
      low,
      movePct: ((last - first) / first) * 100,
      rangePct: ((high - low) / first) * 100,
    };
  }

  function fundingAgainstSide(hourly, side) {
    if (!Number.isFinite(hourly) || !side) return false;
    if (side === "long" || side === "BELOW") return hourly > 0;
    if (side === "short" || side === "ABOVE") return hourly < 0;
    return false;
  }

  async function fetchPositions(address) {
    const user = normalizeAddress(address);
    if (!user) throw new Error("wallet address must be a public 0x address");
    let data = null;
    try {
      const res = await fetch("/api/hyperliquid/positions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ address: user }),
      });
      if (res.ok) data = await res.json();
    } catch {
      data = null;
    }
    if (!data?.ok) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch("https://api.hyperliquid.xyz/info", {
          method: "POST",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          signal: ctrl.signal,
          body: JSON.stringify({ type: "clearinghouseState", user }),
        });
        if (!res.ok) throw new Error(`Hyperliquid clearinghouseState unavailable (${res.status})`);
        data = { ok: true, address: user, positions: parseClearinghouseState(await res.json()), fetched_at: Date.now() };
      } finally {
        clearTimeout(timer);
      }
    }
    if (!data?.ok) throw new Error(data?.error || "positions unavailable");
    return data;
  }

  window.FlatlineSafety = {
    normalizeAddress,
    parseClearinghouseState,
    defaultTrigger,
    wickMove,
    fundingAgainstSide,
    fetchPositions,
  };
})();
