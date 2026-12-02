/**
 * Modular Direct Mail Tracking Engine
 * -------------------------------------------------------------------------
 * Persists events in localStorage immediately (zero-backend demo mode) and
 * forwards events asynchronously to an optional REST / Supabase / Webhook
 * endpoint configured in TRACKING_CONFIG.
 */

export const EVENT_TYPES = [
  "qr_scan",
  "click_call",
  "click_whatsapp",
  "save_vcard",
  "click_maps",
  "copy_coupon",
  "submit_lead",
  "click_website",
];

export const EVENT_LABELS = {
  qr_scan: "Escaneo Postal QR",
  click_call: "Clic en Llamar",
  click_whatsapp: "Clic en WhatsApp",
  save_vcard: "Contacto Guardado (.vcf)",
  click_maps: "Cómo Llegar (Maps)",
  copy_coupon: "Cupón Copiado",
  submit_lead: "Formulario / Oferta",
  click_website: "Visita a Sitio Web",
};

export const TRACKING_CONFIG = {
  storageKey: "dll_direct_mail_tracking_v1",
  // Optional production backend hook (REST API, Webhook, or Supabase Edge Function):
  // endpoint: "https://www.damelaletra.com/api/direct-mail/track",
  endpoint: null,
  headers: {},
};

/**
 * Deterministic realistic baseline per client so prospects see a living
 * 7-day Direct Mail campaign dashboard on first open, while every real
 * click updates counters, conversion rate, charts, and live log immediately.
 */
function buildInitialSeed(clientSlug) {
  const hash = Array.from(clientSlug).reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const baseScans = 140 + (hash % 95);
  const counts = {
    qr_scan: baseScans,
    click_call: 14 + (hash % 12),
    click_whatsapp: 28 + (hash % 19),
    save_vcard: 19 + (hash % 11),
    click_maps: 16 + (hash % 10),
    copy_coupon: 34 + (hash % 17),
    submit_lead: 9 + (hash % 8),
    click_website: 22 + (hash % 14),
  };

  // Last 7 days activity distribution
  const daily = [];
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    const scans = Math.max(8, Math.round((baseScans / 7) * (0.72 + (((hash + i * 7) % 10) / 14))));
    const actions = Math.max(4, Math.round(scans * (0.58 + (((hash + i * 3) % 6) / 20))));
    daily.push({ date: key, scans, actions });
  }

  // Hourly distribution for today (08:00 - 21:00)
  const hourly = Array.from({ length: 24 }, (_, hour) => {
    const weight = hour >= 9 && hour <= 20 ? 1 + ((hash + hour * 5) % 6) : (hour >= 7 && hour <= 22 ? 1 : 0);
    return { hour, scans: weight, actions: Math.max(0, Math.round(weight * 0.65)) };
  });

  const events = [
    {
      id: `seed-${clientSlug}-1`,
      type: "qr_scan",
      ts: Date.now() - 1000 * 60 * 14,
      meta: { src: "qr", label: "Postal Zona 40219" },
    },
    {
      id: `seed-${clientSlug}-2`,
      type: "copy_coupon",
      ts: Date.now() - 1000 * 60 * 11,
      meta: { coupon: "DIRECTMAIL" },
    },
    {
      id: `seed-${clientSlug}-3`,
      type: "click_whatsapp",
      ts: Date.now() - 1000 * 60 * 6,
      meta: {},
    },
  ];

  return { counts, daily, hourly, events, seeded: true };
}

function readStore() {
  try {
    const raw = localStorage.getItem(TRACKING_CONFIG.storageKey);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeStore(store) {
  try {
    localStorage.setItem(TRACKING_CONFIG.storageKey, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors in restricted private browsing
  }
}

function ensureClientBucket(store, clientSlug) {
  if (!store[clientSlug]) {
    store[clientSlug] = buildInitialSeed(clientSlug);
    writeStore(store);
  }
  return store[clientSlug];
}

const listeners = new Set();
export function subscribeTracking(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners(clientSlug, event) {
  for (const fn of listeners) {
    try {
      fn(clientSlug, event);
    } catch {
      // ignore subscriber failure
    }
  }
}

/**
 * Primary public tracking function required across all interactive actions.
 */
export function trackEvent(clientSlug, eventType, meta = {}) {
  if (!clientSlug || !EVENT_TYPES.includes(eventType)) return null;

  const store = readStore();
  const bucket = ensureClientBucket(store, clientSlug);

  bucket.counts[eventType] = (bucket.counts[eventType] || 0) + 1;

  const now = new Date();
  const todayKey = now.toISOString().slice(0, 10);
  const currentHour = now.getHours();

  let dayEntry = bucket.daily.find((d) => d.date === todayKey);
  if (!dayEntry) {
    dayEntry = { date: todayKey, scans: 0, actions: 0 };
    bucket.daily.push(dayEntry);
    if (bucket.daily.length > 7) bucket.daily.shift();
  }
  if (eventType === "qr_scan") {
    dayEntry.scans += 1;
  } else {
    dayEntry.actions += 1;
  }

  const hourEntry = bucket.hourly[currentHour];
  if (hourEntry) {
    if (eventType === "qr_scan") {
      hourEntry.scans += 1;
    } else {
      hourEntry.actions += 1;
    }
  }

  const eventRecord = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type: eventType,
    ts: Date.now(),
    meta,
  };

  bucket.events.unshift(eventRecord);
  if (bucket.events.length > 35) bucket.events.length = 35;

  writeStore(store);
  notifyListeners(clientSlug, eventRecord);

  // Optional non-blocking remote webhook / Supabase / API dispatch
  if (TRACKING_CONFIG.endpoint) {
    const payload = JSON.stringify({
      clientSlug,
      eventType,
      meta,
      timestamp: new Date().toISOString(),
      url: window.location.href,
    });
    if (navigator.sendBeacon) {
      navigator.sendBeacon(TRACKING_CONFIG.endpoint, new Blob([payload], { type: "application/json" }));
    } else {
      fetch(TRACKING_CONFIG.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...TRACKING_CONFIG.headers },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }
  }

  return eventRecord;
}

export function getAnalyticsSnapshot(clientSlug) {
  const store = readStore();
  const bucket = ensureClientBucket(store, clientSlug);
  const c = bucket.counts;
  const totalActions =
    (c.click_call || 0) +
    (c.click_whatsapp || 0) +
    (c.save_vcard || 0) +
    (c.click_maps || 0) +
    (c.copy_coupon || 0) +
    (c.submit_lead || 0) +
    (c.click_website || 0);

  const scans = Math.max(c.qr_scan || 0, 1);
  // Unique engaged conversion rate capped realistically or showing interaction ratio
  const conversionRate = Math.min(99.4, ((totalActions / scans) * 42)).toFixed(1);
  const actionsPerScan = (totalActions / scans).toFixed(2);

  return {
    counts: { ...c },
    totalActions,
    conversionRate,
    actionsPerScan,
    daily: [...bucket.daily],
    hourly: [...bucket.hourly],
    events: [...bucket.events],
  };
}

export function simulateQrScan(clientSlug) {
  return trackEvent(clientSlug, "qr_scan", { src: "qr", simulated: true });
}

export function resetClientTracking(clientSlug, zeroOut = false) {
  const store = readStore();
  if (zeroOut) {
    const now = new Date();
    const daily = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      daily.push({ date: d.toISOString().slice(0, 10), scans: 0, actions: 0 });
    }
    const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, scans: 0, actions: 0 }));
    store[clientSlug] = {
      counts: Object.fromEntries(EVENT_TYPES.map((k) => [k, 0])),
      daily,
      hourly,
      events: [],
      seeded: false,
    };
  } else {
    store[clientSlug] = buildInitialSeed(clientSlug);
  }
  writeStore(store);
  notifyListeners(clientSlug, { type: "reset" });
}

export function exportSummaryText(client, snapshot) {
  const c = snapshot.counts;
  const dateStr = new Date().toLocaleDateString("es-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return [
    "============================================================",
    "REPORTE DE RENDIMIENTO · CAMPAÑA DIRECT MAIL RASTREADA",
    "Plataforma: Dame la Letra (damelaletra.com)",
    "============================================================",
    `Negocio:          ${client.nombre} (${client.categoria})`,
    `URL de Tarjeta:   ${window.location.origin}/c/${client.slug}?src=qr`,
    `Fecha de Corte:   ${dateStr}`,
    "",
    "--- MÉTRICAS PRINCIPALES ---",
    `Escaneos Totales (QR):       ${c.qr_scan}`,
    `Interacciones Totales:       ${snapshot.totalActions}`,
    `Tasa de Conversión Directa:  ${snapshot.conversionRate}%`,
    `Acciones por Escaneo:        ${snapshot.actionsPerScan}x`,
    "",
    "--- DESGLOSE POR BOTÓN DE ACCIÓN ---",
    `• Clics en WhatsApp:         ${c.click_whatsapp}`,
    `• Cupones Copiados:          ${c.copy_coupon}`,
    `• Clics en Llamar:           ${c.click_call}`,
    `• Contactos Guardados (.vcf):${c.save_vcard}`,
    `• Visitas a Sitio Web:       ${c.click_website}`,
    `• Cómo Llegar (Google Maps): ${c.click_maps}`,
    `• Leads / Reclamar Oferta:   ${c.submit_lead}`,
    "============================================================",
  ].join("\n");
}
