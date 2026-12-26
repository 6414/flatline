import {
  effectiveTrigger,
  ratchetExtreme,
} from "../safety.mjs";

function finitePrice(price) {
  return Number.isFinite(price) && price > 0;
}

function normDirection(direction) {
  return String(direction || "").toUpperCase() === "ABOVE" ? "ABOVE" : "BELOW";
}

export function crossed(direction, price, trigger) {
  if (!finitePrice(price) || !finitePrice(trigger)) return false;
  return normDirection(direction) === "ABOVE" ? price > trigger : price < trigger;
}

export function distancePct(direction, price, trigger) {
  if (!finitePrice(price) || !finitePrice(trigger)) return 0;
  return normDirection(direction) === "ABOVE"
    ? ((trigger - price) / trigger) * 100
    : ((price - trigger) / trigger) * 100;
}

export function evaluateAlert(alert, prices, nowMs, op = "eval", ackIds = [], snoozeMs = 300000) {
  const direction = normDirection(alert.direction);
  const found = (prices || []).find((row) => row.symbol === alert.symbol && finitePrice(row.price));
  const hasPrice = Boolean(found);
  const price = hasPrice ? found.price : 0;
  const peak = alert.trailing && hasPrice
    ? ratchetExtreme(direction, Number(alert.peak_price) || 0, price)
    : Number(alert.peak_price) || 0;
  const line = effectiveTrigger(
    direction,
    Number(alert.trigger) || 0,
    Boolean(alert.trailing),
    peak,
    Number(alert.trail_pct) || 2,
    Number(alert.trail_amount) || 0,
  );
  const hit = hasPrice && crossed(direction, price, line);
  const room = hasPrice ? distancePct(direction, price, line) : 0;
  const warnPct = Number(alert.warn_pct) > 0 ? Number(alert.warn_pct) : 0;
  const warning = alert.warn_on !== false && warnPct > 0 && hasPrice && !hit && room <= warnPct;

  let latched = Boolean(alert.latched);
  let silenced = Boolean(alert.silenced);
  let snoozeUntil = Number(alert.snooze_until_ms) || 0;
  let triggeredAt = Number(alert.triggered_at_ms) || 0;
  const targeted = (ackIds || []).includes(alert.id);

  if (targeted && (op === "ack" || op === "silence")) {
    silenced = true;
    latched = false;
    snoozeUntil = 0;
    triggeredAt = 0;
  }
  if (targeted && op === "snooze") {
    snoozeUntil = nowMs + (snoozeMs || 300000);
  }
  if (hasPrice && !hit) silenced = false;
  if (hit && !silenced) {
    if (!latched) triggeredAt = nowMs;
    latched = true;
  }

  const snoozed = latched && !silenced && snoozeUntil > nowMs;
  const alarm = latched && !silenced && !snoozed;
  const state = alarm
    ? "ALARM_TRIGGERED"
    : snoozed
      ? "SNOOZED"
      : silenced && hit
        ? "SILENCED"
        : latched
          ? "ALARM_TRIGGERED"
          : warning
            ? "WARNING"
            : "ARMED";
  const tier = alarm || (latched && !silenced) ? "BREACHED" : warning ? "WARNING" : "SAFE";

  return {
    id: alert.id,
    symbol: alert.symbol,
    direction,
    trigger: Number(alert.trigger) || 0,
    price,
    has_price: hasPrice,
    distance_pct: room,
    crossed: hit,
    latched,
    silenced,
    snoozed,
    alarm,
    state,
    triggered_at_ms: triggeredAt,
    snooze_until_ms: snoozeUntil,
    warning,
    trailing: Boolean(alert.trailing),
    effective_trigger: line,
    peak_price: peak,
    tier,
    warn_pct: warnPct,
  };
}

export function evaluateBoard(alerts, prices, nowMs = Date.now(), op = "eval", ackIds = [], snoozeMs = 300000) {
  return (alerts || []).map((alert) => evaluateAlert(alert, prices, nowMs, op, ackIds, snoozeMs));
}
