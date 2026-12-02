import { icon } from "./icons.js";
import { downloadVCard } from "./vcard.js";
import { renderQrInto, downloadQrSvg, buildQrSvg } from "./qr.js";
import {
  EVENT_LABELS,
  trackEvent,
  getAnalyticsSnapshot,
  simulateQrScan,
  resetClientTracking,
  subscribeTracking,
  exportSummaryText,
} from "./tracking.js";

const state = {
  clients: [],
  current: null,
  chartMode: "daily",
  qrTrackedOnLoad: false,
};

// ---------------------------------------------------------------------------
// Helpers: Color contrast, slug routing, escaping, toast
// ---------------------------------------------------------------------------
function escapeHtml(str = "") {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getContrastInk(hex = "#C9A96E") {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return "#FFFFFF";
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.56 ? "#0E0A14" : "#FFFFFF";
}

function hexToRgba(hex = "#C9A96E", alpha = 0.14) {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return `rgba(201,169,110,${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function applyBrandTheme(colorPrimario) {
  const root = document.documentElement;
  root.style.setProperty("--brand", colorPrimario);
  root.style.setProperty("--brand-ink", getContrastInk(colorPrimario));
  root.style.setProperty("--brand-soft", hexToRgba(colorPrimario, 0.12));
  root.style.setProperty("--brand-border", hexToRgba(colorPrimario, 0.36));
}

function getSlugFromUrl() {
  const path = window.location.pathname;
  const match = path.match(/\/c\/([^/]+)/);
  if (match && match[1]) return decodeURIComponent(match[1]);

  const params = new URLSearchParams(window.location.search);
  if (params.get("c")) return params.get("c");

  if (window.location.hash.startsWith("#/c/")) {
    return decodeURIComponent(window.location.hash.slice(4).split("?")[0]);
  }
  return null;
}

function getTrackedQrUrl(slug) {
  const origin = window.location.origin;
  const basePath = window.location.pathname.startsWith("/demo") ? "/demo" : "";
  return `${origin}${basePath}/c/${encodeURIComponent(slug)}?src=qr`;
}

let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.remove("opacity-0", "translate-y-4");
  el.classList.add("opacity-100", "translate-y-0");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("opacity-0", "translate-y-4");
    el.classList.remove("opacity-100", "translate-y-0");
  }, 2600);
}

function formatRelativeTime(ts) {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return "Ahora mismo";
  if (diffSec < 60) return `Hace ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `Hace ${mins} min`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Hace ${hrs}h`;
  return `Hace ${Math.floor(hrs / 24)}d`;
}

// ---------------------------------------------------------------------------
// Selector & Top Bar Hydration
// ---------------------------------------------------------------------------
function renderClientSwitchers() {
  const select = document.getElementById("client-selector");
  const pills = document.getElementById("client-pills");
  if (!select || !pills) return;

  select.innerHTML = state.clients
    .map(
      (c) =>
        `<option value="${escapeHtml(c.slug)}" ${c.slug === state.current.slug ? "selected" : ""}>${escapeHtml(c.nombre)} · ${escapeHtml(c.categoria)}</option>`
    )
    .join("");

  pills.innerHTML = state.clients
    .map((c) => {
      const active = c.slug === state.current.slug;
      return `
        <button
          type="button"
          data-select-client="${escapeHtml(c.slug)}"
          class="inline-flex shrink-0 items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold transition ${
            active
              ? "border-amber-300/80 bg-amber-300/15 text-amber-200"
              : "border-white/10 bg-white/5 text-slate-300 hover:border-white/25 hover:text-white"
          }"
        >
          <span class="h-2 w-2 rounded-full" style="background:${escapeHtml(c.colorPrimario)}"></span>
          <span>${escapeHtml(c.nombre)}</span>
        </button>
      `;
    })
    .join("");

  pills.querySelectorAll("[data-select-client]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectClient(btn.dataset.selectClient, { pushUrl: true });
    });
  });
}

function updateLiveBadges() {
  if (!state.current) return;
  const snap = getAnalyticsSnapshot(state.current.slug);
  const totalBadge = `${snap.counts.qr_scan} QR · ${snap.totalActions} clics`;
  const top = document.getElementById("badge-live-count-top");
  const flt = document.getElementById("badge-live-count-float");
  if (top) top.textContent = totalBadge;
  if (flt) flt.textContent = `${snap.totalActions} clics`;
}

// ---------------------------------------------------------------------------
// Public Client Mini-Web Card Render (430px Mobile-First)
// ---------------------------------------------------------------------------
function renderClientCard(client) {
  applyBrandTheme(client.colorPrimario);
  document.title = `${client.nombre} · Tarjeta Digital Direct Mail`;

  const shell = document.getElementById("card-shell");
  if (!shell) return;

  const waHref = `https://wa.me/${encodeURIComponent(client.contacto.whatsapp)}?text=${encodeURIComponent(
    client.contacto.mensajeWhatsappPrellenado || `Hola ${client.nombre}`
  )}`;
  const telHref = `tel:${client.contacto.telefono.replace(/[^\d+]/g, "")}`;
  const isFromQr = new URLSearchParams(window.location.search).get("src") === "qr";

  shell.innerHTML = `
    <!-- 1. HEADER CON BANNER, LOGO Y BADGE VERIFICADO -->
    <section class="relative">
      <div class="relative h-44 w-full overflow-hidden bg-slate-900">
        <img
          src="${escapeHtml(client.bannerUrl)}"
          alt="${escapeHtml(client.nombre)}"
          class="h-full w-full object-cover"
        />
        <div
          class="absolute inset-0"
          style="background: linear-gradient(180deg, rgba(14,10,20,0.22) 0%, rgba(14,10,20,0.78) 100%);"
        ></div>

        <div class="absolute inset-x-4 top-3.5 flex items-center justify-between gap-2">
          <span class="inline-flex items-center gap-1.5 rounded-full bg-black/55 px-3 py-1 text-[11px] font-semibold text-white backdrop-blur-md ring-1 ring-white/15">
            ${escapeHtml(client.categoria)}
          </span>
          <span class="inline-flex items-center gap-1 rounded-full bg-black/55 px-2.5 py-1 text-[11px] font-bold text-amber-300 backdrop-blur-md ring-1 ring-white/15">
            ${icon("star", "w-3.5 h-3.5 fill-amber-300 text-amber-300", "currentColor")}
            <span>${client.resenas.promedio.toFixed(1)}</span>
          </span>
        </div>

        ${
          isFromQr
            ? `<div class="absolute bottom-3 right-3 rounded-full bg-emerald-500/90 px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white shadow">
                 ✓ Escaneo Direct Mail Verificado
               </div>`
            : ""
        }
      </div>

      <div class="px-5 pb-5">
        <div class="-mt-11 flex items-end justify-between gap-3">
          <div
            class="relative z-10 flex h-20 w-24 shrink-0 items-center justify-center rounded-2xl border-4 border-white p-2.5 shadow-lg"
            style="background: ${escapeHtml(client.logoBg || "#0E0A14")};"
          >
            <img
              src="${escapeHtml(client.logoUrl)}"
              alt="Logo ${escapeHtml(client.nombre)}"
              class="max-h-full max-w-full object-contain"
            />
          </div>

          <span class="mb-1 inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-700">
            ${icon("badgeCheck", "w-3.5 h-3.5 text-emerald-600")}
            <span>Negocio Local Verificado</span>
          </span>
        </div>

        <div class="mt-3">
          <h1 class="text-2xl font-black tracking-tight text-slate-900 leading-tight">${escapeHtml(client.nombre)}</h1>
          <p class="mt-1.5 text-sm leading-snug text-slate-600">${escapeHtml(client.eslogan)}</p>
        </div>
      </div>
    </section>

    <!-- 2. BLOQUE DE OFERTA DESTACADA -->
    <section class="px-5 pb-5">
      <div
        class="relative overflow-hidden rounded-2xl border p-4 shadow-sm"
        style="background: var(--brand-soft); border-color: var(--brand-border);"
      >
        <div class="flex items-center justify-between gap-2">
          <span
            class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider"
            style="background: var(--brand); color: var(--brand-ink);"
          >
            ${icon("gift", "w-3 h-3")}
            <span>Oferta de la Postal</span>
          </span>
          <span class="text-[11px] font-semibold text-slate-600">${escapeHtml(client.oferta.vigencia)}</span>
        </div>

        <h2 class="mt-2.5 text-base font-extrabold leading-snug text-slate-900">
          ${escapeHtml(client.oferta.titulo)}
        </h2>
        <p class="mt-1 text-xs leading-relaxed text-slate-700">
          ${escapeHtml(client.oferta.descripcion)}
        </p>

        <!-- Cupón Copiable con un clic -->
        <div class="mt-3 flex items-center justify-between gap-2 rounded-xl border border-dashed bg-white/90 px-3 py-2" style="border-color: var(--brand-border);">
          <div class="min-w-0">
            <span class="block text-[10px] font-bold uppercase tracking-wider text-slate-400">Código de Cupón</span>
            <span class="font-mono text-sm font-black tracking-wider text-slate-900">${escapeHtml(client.oferta.codigoCupon)}</span>
          </div>
          <button
            id="btn-copy-coupon"
            type="button"
            class="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-800 transition hover:bg-slate-200 active:scale-95"
          >
            ${icon("copy", "w-3.5 h-3.5")}
            <span>Copiar</span>
          </button>
        </div>

        <!-- Botón Principal: Reclamar Oferta / Cotizar -->
        <button
          id="btn-claim-offer"
          type="button"
          class="mt-3 flex min-h-[50px] w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-sm font-extrabold shadow-md transition hover:brightness-105 active:scale-[0.98]"
          style="background: var(--brand); color: var(--brand-ink);"
        >
          ${icon("sparkles", "w-4 h-4")}
          <span>Reclamar Oferta / Cotizar</span>
        </button>
      </div>
    </section>

    <!-- 3. BOTONES DE ACCIÓN PRINCIPAL (Thumb-friendly) -->
    <section class="px-5 pb-5">
      <div class="grid grid-cols-2 gap-2.5">
        <a
          id="btn-action-call"
          href="${escapeHtml(telHref)}"
          class="flex min-h-[56px] items-center gap-3 rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-left transition hover:border-slate-300 hover:bg-slate-100 active:scale-[0.98]"
        >
          <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-900 text-white">
            ${icon("phone", "w-5 h-5")}
          </span>
          <span class="min-w-0">
            <span class="block text-xs font-extrabold text-slate-900">Llamar Ahora</span>
            <span class="block truncate text-[11px] text-slate-500">${escapeHtml(client.contacto.telefono)}</span>
          </span>
        </a>

        <a
          id="btn-action-whatsapp"
          href="${escapeHtml(waHref)}"
          target="_blank"
          rel="noopener noreferrer"
          class="flex min-h-[56px] items-center gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-left transition hover:border-emerald-300 hover:bg-emerald-100/80 active:scale-[0.98]"
        >
          <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white">
            ${icon("messageCircle", "w-5 h-5")}
          </span>
          <span class="min-w-0">
            <span class="block text-xs font-extrabold text-emerald-950">WhatsApp Directo</span>
            <span class="block truncate text-[11px] text-emerald-700">Mensaje listo</span>
          </span>
        </a>

        <button
          id="btn-action-vcard"
          type="button"
          class="flex min-h-[56px] items-center gap-3 rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-left transition hover:border-slate-300 hover:bg-slate-100 active:scale-[0.98]"
        >
          <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white" style="background: var(--brand); color: var(--brand-ink);">
            ${icon("userPlus", "w-5 h-5")}
          </span>
          <span class="min-w-0">
            <span class="block text-xs font-extrabold text-slate-900">Guardar Contacto</span>
            <span class="block truncate text-[11px] text-slate-500">Archivo .vcf</span>
          </span>
        </button>

        <a
          id="btn-action-maps"
          href="${escapeHtml(client.contacto.googleMapsUrl)}"
          target="_blank"
          rel="noopener noreferrer"
          class="flex min-h-[56px] items-center gap-3 rounded-2xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-left transition hover:border-slate-300 hover:bg-slate-100 active:scale-[0.98]"
        >
          <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-600 text-white">
            ${icon("mapPin", "w-5 h-5")}
          </span>
          <span class="min-w-0">
            <span class="block text-xs font-extrabold text-slate-900">Cómo Llegar</span>
            <span class="block truncate text-[11px] text-slate-500">Google Maps</span>
          </span>
        </a>
      </div>

      <!-- Sitio Web Oficial + Dirección -->
      <div class="mt-2.5 flex items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5">
        <div class="min-w-0">
          <p class="truncate text-xs font-semibold text-slate-700">${escapeHtml(client.contacto.direccionTexto)}</p>
          <a
            id="btn-action-website"
            href="${escapeHtml(client.contacto.sitioWeb)}"
            target="_blank"
            rel="noopener noreferrer"
            class="mt-0.5 inline-flex items-center gap-1 text-xs font-bold underline decoration-slate-300 underline-offset-2 hover:text-slate-950"
          >
            ${icon("globe", "w-3.5 h-3.5 text-slate-500")}
            <span>${escapeHtml(client.contacto.sitioWeb.replace(/^https?:\/\//, ""))}</span>
            ${icon("externalLink", "w-3 h-3 text-slate-400")}
          </a>
        </div>
        <span class="rounded-lg bg-slate-100 px-2 py-1 text-[10px] font-bold uppercase text-slate-500">Web</span>
      </div>
    </section>

    <!-- 4. GALERÍA HORIZONTAL DE TRABAJOS / PRODUCTOS -->
    <section class="pb-5">
      <div class="mb-2.5 flex items-center justify-between px-5">
        <h3 class="text-xs font-extrabold uppercase tracking-wider text-slate-500">Trabajos y Productos</h3>
        <span class="text-[11px] font-medium text-slate-400">Desliza →</span>
      </div>
      <div class="flex snap-x snap-mandatory gap-3 overflow-x-auto px-5 pb-1 no-scrollbar">
        ${client.galeria
          .map(
            (item, idx) => `
          <button
            type="button"
            data-gallery-idx="${idx}"
            class="group relative w-56 shrink-0 snap-start overflow-hidden rounded-2xl border border-slate-200 bg-slate-100 text-left shadow-sm"
          >
            <img
              src="${escapeHtml(item.url)}"
              alt="${escapeHtml(item.caption)}"
              loading="lazy"
              class="h-36 w-full object-cover transition duration-300 group-hover:scale-105"
            />
            <div class="bg-white px-3 py-2">
              <p class="truncate text-xs font-bold text-slate-800">${escapeHtml(item.caption)}</p>
            </div>
          </button>
        `
          )
          .join("")}
      </div>
    </section>

    <!-- 5. PRUEBA SOCIAL (RESEÑAS) + HORARIOS -->
    <section class="space-y-4 px-5 pb-5">
      <!-- Reseñas -->
      <div class="rounded-2xl border border-slate-200 bg-slate-50/70 p-4">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="text-xl font-black text-slate-900">${client.resenas.promedio.toFixed(1)}</span>
            <div>
              <div class="flex items-center gap-0.5 text-amber-400">
                ${Array.from({ length: 5 })
                  .map(() => icon("star", "w-3.5 h-3.5 fill-amber-400", "currentColor"))
                  .join("")}
              </div>
              <p class="text-[11px] font-medium text-slate-500">${client.resenas.total} reseñas verificadas</p>
            </div>
          </div>
          <span class="rounded-full bg-white px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-slate-600 ring-1 ring-slate-200">
            Google Reviews
          </span>
        </div>

        <div class="mt-3 space-y-2.5">
          ${client.resenas.testimonios
            .slice(0, 2)
            .map(
              (t) => `
            <blockquote class="rounded-xl border border-slate-200/80 bg-white p-3">
              <p class="text-xs leading-relaxed text-slate-700">“${escapeHtml(t.texto)}”</p>
              <footer class="mt-1.5 flex items-center justify-between text-[11px]">
                <span class="font-bold text-slate-900">${escapeHtml(t.autor)}</span>
                <span class="text-slate-400">${escapeHtml(t.fecha)}</span>
              </footer>
            </blockquote>
          `
            )
            .join("")}
        </div>
      </div>

      <!-- Horarios de Atención -->
      <div class="rounded-2xl border border-slate-200 bg-white p-4">
        <div class="mb-2.5 flex items-center gap-2">
          ${icon("clock", "w-4 h-4 text-slate-500")}
          <h3 class="text-xs font-extrabold uppercase tracking-wider text-slate-600">Horario de Atención</h3>
        </div>
        <dl class="divide-y divide-slate-100 text-xs">
          ${client.horarios
            .map(
              (h) => `
            <div class="flex items-center justify-between py-2 first:pt-0 last:pb-0">
              <dt class="font-semibold text-slate-600">${escapeHtml(h.dias)}</dt>
              <dd class="font-bold text-slate-900">${escapeHtml(h.horas)}</dd>
            </div>
          `
            )
            .join("")}
        </dl>
      </div>

      <!-- Redes Sociales + Mini QR para compartir -->
      <div class="flex items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-3.5">
        <div>
          <p class="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">Conecta &amp; Comparte</p>
          <div class="mt-2 flex items-center gap-2">
            <a href="${escapeHtml(client.redes.instagram)}" target="_blank" rel="noopener noreferrer" aria-label="Instagram" class="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 transition hover:text-slate-950">
              ${icon("instagram", "w-4 h-4")}
            </a>
            <a href="${escapeHtml(client.redes.facebook)}" target="_blank" rel="noopener noreferrer" aria-label="Facebook" class="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 transition hover:text-slate-950">
              ${icon("facebook", "w-4 h-4")}
            </a>
            <a href="${escapeHtml(client.redes.tiktok)}" target="_blank" rel="noopener noreferrer" aria-label="TikTok" class="flex h-9 w-9 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 transition hover:text-slate-950">
              ${icon("music2", "w-4 h-4")}
            </a>
          </div>
        </div>

        <button
          id="btn-card-qr"
          type="button"
          class="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-white p-2 text-left shadow-sm transition hover:border-slate-300 active:scale-95"
        >
          <div id="mini-card-qr" class="h-12 w-12 shrink-0 overflow-hidden rounded-lg bg-white p-0.5"></div>
          <div class="pr-1">
            <span class="block text-[11px] font-extrabold text-slate-900">Código QR</span>
            <span class="block text-[10px] text-slate-500">Escanear / Probar</span>
          </div>
        </button>
      </div>
    </section>

    <!-- 6. FOOTER DISCRETO DE DAME LA LETRA -->
    <footer class="border-t border-slate-100 bg-slate-50 px-5 py-4 text-center">
      <a href="/" class="inline-flex flex-col items-center gap-1.5 text-[11px] text-slate-500 transition hover:text-slate-800">
        <span class="inline-flex items-center gap-1.5 rounded-full bg-[#0E0A14] px-2.5 py-1">
          <img src="/demo/assets/dame-la-letra-logo.png" alt="Dame la Letra" class="h-3 w-auto object-contain" />
        </span>
        <span>Tarjeta interactiva creada por <strong class="font-bold text-slate-700">Dame la Letra</strong> • Campaña Direct Mail Rastreada</span>
      </a>
    </footer>
  `;

  // Render crisp mini QR inside card footer
  const qrTargetUrl = getTrackedQrUrl(client.slug);
  renderQrInto(document.getElementById("mini-card-qr"), qrTargetUrl, { margin: 1 });

  // Bind card action events + tracking
  bindCardEvents(client);
  updateLiveBadges();
}

function bindCardEvents(client) {
  const copyBtn = document.getElementById("btn-copy-coupon");
  copyBtn?.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(client.oferta.codigoCupon);
    } catch {
      // fallback ignore
    }
    trackEvent(client.slug, "copy_coupon", { coupon: client.oferta.codigoCupon });
    copyBtn.innerHTML = `${icon("check", "w-3.5 h-3.5 text-emerald-600")} <span class="text-emerald-700">¡Copiado!</span>`;
    showToast(`Cupón ${client.oferta.codigoCupon} copiado al portapapeles`);
    setTimeout(() => {
      if (document.getElementById("btn-copy-coupon") === copyBtn) {
        copyBtn.innerHTML = `${icon("copy", "w-3.5 h-3.5")} <span>Copiar</span>`;
      }
    }, 2000);
  });

  document.getElementById("btn-claim-offer")?.addEventListener("click", () => openLeadModal(client));
  document.getElementById("btn-action-call")?.addEventListener("click", () => {
    trackEvent(client.slug, "click_call", { phone: client.contacto.telefono });
  });
  document.getElementById("btn-action-whatsapp")?.addEventListener("click", () => {
    trackEvent(client.slug, "click_whatsapp", { whatsapp: client.contacto.whatsapp });
  });
  document.getElementById("btn-action-vcard")?.addEventListener("click", () => {
    downloadVCard(client);
    trackEvent(client.slug, "save_vcard", { slug: client.slug });
    showToast(`Contacto "${client.nombre}.vcf" descargado`);
  });
  document.getElementById("btn-action-maps")?.addEventListener("click", () => {
    trackEvent(client.slug, "click_maps");
  });
  document.getElementById("btn-action-website")?.addEventListener("click", () => {
    trackEvent(client.slug, "click_website", { url: client.contacto.sitioWeb });
  });
  document.getElementById("btn-card-qr")?.addEventListener("click", () => openQrModal(client));

  // Gallery Lightbox
  document.querySelectorAll("[data-gallery-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.galleryIdx);
      const item = client.galeria[idx];
      if (!item) return;
      document.getElementById("lightbox-img").src = item.url;
      document.getElementById("lightbox-img").alt = item.caption;
      document.getElementById("lightbox-caption").textContent = item.caption;
      openModal("modal-lightbox");
    });
  });
}

// ---------------------------------------------------------------------------
// Modals: Open/Close, Lead Capture, QR Modal, Live Analytics Panel
// ---------------------------------------------------------------------------
function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove("hidden");
  el.classList.add("flex");
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add("hidden");
  el.classList.remove("flex");
}

function openLeadModal(client) {
  const form = document.getElementById("lead-form");
  const success = document.getElementById("lead-success");
  form.classList.remove("hidden");
  success.classList.add("hidden");
  form.reset();

  document.getElementById("lead-modal-title").textContent = `Reclamar Oferta · ${client.nombre}`;
  document.getElementById("lead-modal-subtitle").textContent = `Cupón ${client.oferta.codigoCupon} — ${client.oferta.titulo}`;
  document.getElementById("lead-message").value = `Hola, me interesa reclamar la oferta (${client.oferta.codigoCupon}) de su postal.`;
  openModal("modal-lead");
}

async function openQrModal(client) {
  const url = getTrackedQrUrl(client.slug);
  document.getElementById("qr-modal-title").textContent = client.nombre;
  document.getElementById("qr-modal-url").textContent = url;
  await renderQrInto(document.getElementById("qr-modal-svg"), url, { margin: 2 });
  openModal("modal-qr");
}

function renderAnalyticsPanel() {
  const client = state.current;
  if (!client) return;
  const snap = getAnalyticsSnapshot(client.slug);
  const c = snap.counts;

  document.getElementById("analytics-client-name").textContent = client.nombre;
  const logoBox = document.getElementById("analytics-logo-box");
  logoBox.style.background = client.logoBg || "#0E0A14";
  logoBox.innerHTML = `<img src="${escapeHtml(client.logoUrl)}" alt="" class="max-h-full max-w-full object-contain" />`;

  const kpis = [
    { label: "Escaneos QR", val: c.qr_scan, accent: true, sub: "Visitas desde postal" },
    { label: "Tasa Conversión", val: `${snap.conversionRate}%`, accent: true, sub: `${snap.totalActions} acciones totales` },
    { label: "WhatsApp Directo", val: c.click_whatsapp, sub: "Conversaciones" },
    { label: "Clics en Llamar", val: c.click_call, sub: "Llamadas tel:" },
    { label: "Contactos (.vcf)", val: c.save_vcard, sub: "Guardados en agenda" },
    { label: "Cupones Copiados", val: c.copy_coupon, sub: client.oferta.codigoCupon },
    { label: "Leads / Ofertas", val: c.submit_lead, sub: "Formularios enviados" },
    { label: "Maps + Web", val: c.click_maps + c.click_website, sub: `${c.click_maps} Maps · ${c.click_website} Web` },
  ];

  document.getElementById("analytics-kpis").innerHTML = kpis
    .map(
      (k) => `
    <div class="rounded-2xl border ${k.accent ? "border-amber-300/30 bg-amber-300/10" : "border-white/10 bg-white/[0.04]"} p-3">
      <span class="block text-[11px] font-semibold text-slate-400">${escapeHtml(k.label)}</span>
      <span class="mt-1 block text-xl font-black tabular-nums ${k.accent ? "text-[#FFCC29]" : "text-white"}">${escapeHtml(String(k.val))}</span>
      <span class="mt-0.5 block truncate text-[10px] text-slate-400">${escapeHtml(k.sub)}</span>
    </div>
  `
    )
    .join("");

  renderActivityChart(snap, client.colorPrimario);

  // Event Feed
  const feedEl = document.getElementById("analytics-feed");
  if (!snap.events.length) {
    feedEl.innerHTML = `<li class="py-4 text-center text-slate-500">Aún no hay eventos registrados. Haz clic en los botones de la tarjeta para verlos aparecer aquí.</li>`;
  } else {
    feedEl.innerHTML = snap.events
      .slice(0, 10)
      .map(
        (ev) => `
      <li class="flex items-center justify-between gap-3 py-2">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="h-2 w-2 shrink-0 rounded-full" style="background:${escapeHtml(client.colorPrimario)}"></span>
          <span class="truncate font-semibold text-slate-200">${escapeHtml(EVENT_LABELS[ev.type] || ev.type)}</span>
          ${
            ev.meta?.simulated
              ? `<span class="rounded bg-amber-400/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">Simulado</span>`
              : ""
          }
          ${
            ev.meta?.name
              ? `<span class="truncate text-slate-400">(${escapeHtml(ev.meta.name)})</span>`
              : ""
          }
        </div>
        <span class="shrink-0 text-[11px] text-slate-400">${formatRelativeTime(ev.ts)}</span>
      </li>
    `
      )
      .join("");
  }
}

function renderActivityChart(snap, brandColor) {
  const chartEl = document.getElementById("analytics-chart");
  if (!chartEl) return;

  if (state.chartMode === "daily") {
    const maxVal = Math.max(1, ...snap.daily.map((d) => Math.max(d.scans, d.actions)));
    const dayNames = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
    chartEl.innerHTML = `
      <div class="grid grid-cols-7 items-end gap-2 pt-4" style="height: 150px;">
        ${snap.daily
          .map((d) => {
            const dt = new Date(`${d.date}T12:00:00`);
            const label = dayNames[dt.getDay()] || d.date.slice(5);
            const scanH = Math.max(8, Math.round((d.scans / maxVal) * 100));
            const actH = Math.max(6, Math.round((d.actions / maxVal) * 100));
            return `
            <div class="flex h-full flex-col items-center justify-end gap-1.5">
              <div class="flex w-full items-end justify-center gap-1" style="height: 108px;">
                <div class="w-3 rounded-t-md bg-white/25 transition-all duration-300" style="height:${scanH}%" title="Escaneos: ${d.scans}"></div>
                <div class="w-3 rounded-t-md transition-all duration-300" style="height:${actH}%; background:${escapeHtml(brandColor)}" title="Acciones: ${d.actions}"></div>
              </div>
              <span class="text-[10px] font-semibold text-slate-400">${label}</span>
            </div>
          `;
          })
          .join("")}
      </div>
      <div class="mt-3 flex items-center justify-center gap-4 text-[11px] text-slate-400">
        <span class="inline-flex items-center gap-1.5"><span class="h-2.5 w-2.5 rounded-sm bg-white/25"></span> Escaneos QR</span>
        <span class="inline-flex items-center gap-1.5"><span class="h-2.5 w-2.5 rounded-sm" style="background:${escapeHtml(brandColor)}"></span> Clics de Acción</span>
      </div>
    `;
  } else {
    // Hourly view (08h - 21h)
    const slice = snap.hourly.slice(8, 22);
    const maxVal = Math.max(1, ...slice.map((h) => h.scans + h.actions));
    chartEl.innerHTML = `
      <div class="grid grid-cols-14 items-end gap-1 pt-4" style="height: 150px; grid-template-columns: repeat(14, minmax(0, 1fr));">
        ${slice
          .map((h) => {
            const total = h.scans + h.actions;
            const pct = total === 0 ? 4 : Math.max(10, Math.round((total / maxVal) * 100));
            return `
            <div class="flex h-full flex-col items-center justify-end gap-1.5">
              <div class="flex w-full items-end justify-center" style="height: 108px;">
                <div class="w-full max-w-[14px] rounded-t-sm transition-all duration-300" style="height:${pct}%; background:${total > 0 ? escapeHtml(brandColor) : "rgba(255,255,255,0.1)"}" title="${h.hour}:00 — ${total} eventos"></div>
              </div>
              <span class="text-[9px] text-slate-400">${h.hour}h</span>
            </div>
          `;
          })
          .join("")}
      </div>
      <p class="mt-3 text-center text-[11px] text-slate-400">Distribución horaria de hoy (08:00 – 21:00)</p>
    `;
  }
}

async function exportMonthlyReport() {
  const client = state.current;
  if (!client) return;
  const snap = getAnalyticsSnapshot(client.slug);
  const c = snap.counts;
  const qrSvg = await buildQrSvg(getTrackedQrUrl(client.slug), { margin: 1 });
  const dateStr = new Date().toLocaleDateString("es-US", { year: "numeric", month: "long", day: "numeric" });

  // Populate print-only executive report
  const reportEl = document.getElementById("print-report");
  reportEl.innerHTML = `
    <div style="border-bottom: 2px solid #0E0A14; padding-bottom: 16px; display: flex; justify-content: space-between; align-items: center;">
      <div>
        <p style="font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 1px; color: #64748B;">Reporte Mensual · Campaña Direct Mail Rastreada</p>
        <h1 style="font-size: 26px; font-weight: 900; margin: 4px 0 0;">${escapeHtml(client.nombre)}</h1>
        <p style="font-size: 13px; color: #475569;">${escapeHtml(client.categoria)} · Corte al ${escapeHtml(dateStr)}</p>
      </div>
      <div style="width: 84px; height: 84px;">${qrSvg}</div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin: 20px 0;">
      <div style="border: 1px solid #CBD5E1; border-radius: 10px; padding: 12px;">
        <div style="font-size: 11px; color: #64748B; font-weight: 700;">ESCANEOS QR</div>
        <div style="font-size: 24px; font-weight: 900;">${c.qr_scan}</div>
      </div>
      <div style="border: 1px solid #CBD5E1; border-radius: 10px; padding: 12px;">
        <div style="font-size: 11px; color: #64748B; font-weight: 700;">CLICS DE ACCIÓN</div>
        <div style="font-size: 24px; font-weight: 900;">${snap.totalActions}</div>
      </div>
      <div style="border: 1px solid #CBD5E1; border-radius: 10px; padding: 12px;">
        <div style="font-size: 11px; color: #64748B; font-weight: 700;">CONVERSIÓN</div>
        <div style="font-size: 24px; font-weight: 900;">${snap.conversionRate}%</div>
      </div>
      <div style="border: 1px solid #CBD5E1; border-radius: 10px; padding: 12px;">
        <div style="font-size: 11px; color: #64748B; font-weight: 700;">LEADS / OFERTAS</div>
        <div style="font-size: 24px; font-weight: 900;">${c.submit_lead}</div>
      </div>
    </div>

    <h2 style="font-size: 14px; font-weight: 800; text-transform: uppercase; margin: 18px 0 8px;">Desglose por Canal de Conversión</h2>
    <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
      <tbody>
        <tr style="border-bottom: 1px solid #E2E8F0;"><td style="padding: 8px 0;">WhatsApp Directo</td><td style="text-align: right; font-weight: 800;">${c.click_whatsapp}</td></tr>
        <tr style="border-bottom: 1px solid #E2E8F0;"><td style="padding: 8px 0;">Cupones Copiados (${escapeHtml(client.oferta.codigoCupon)})</td><td style="text-align: right; font-weight: 800;">${c.copy_coupon}</td></tr>
        <tr style="border-bottom: 1px solid #E2E8F0;"><td style="padding: 8px 0;">Llamadas Telefónicas</td><td style="text-align: right; font-weight: 800;">${c.click_call}</td></tr>
        <tr style="border-bottom: 1px solid #E2E8F0;"><td style="padding: 8px 0;">Contactos Guardados (.vcf)</td><td style="text-align: right; font-weight: 800;">${c.save_vcard}</td></tr>
        <tr style="border-bottom: 1px solid #E2E8F0;"><td style="padding: 8px 0;">Visitas a Sitio Web</td><td style="text-align: right; font-weight: 800;">${c.click_website}</td></tr>
        <tr style="border-bottom: 1px solid #E2E8F0;"><td style="padding: 8px 0;">Indicaciones Google Maps</td><td style="text-align: right; font-weight: 800;">${c.click_maps}</td></tr>
        <tr><td style="padding: 8px 0;">Formularios Reclamar Oferta</td><td style="text-align: right; font-weight: 800;">${c.submit_lead}</td></tr>
      </tbody>
    </table>

    <p style="margin-top: 24px; font-size: 11px; color: #64748B;">
      Generado automáticamente por Dame la Letra · www.damelaletra.com · URL rastreada: ${escapeHtml(getTrackedQrUrl(client.slug))}
    </p>
  `;

  // Also offer instant downloadable summary TXT fallback alongside Print/PDF dialog
  const txt = exportSummaryText(client, snap);
  const blob = new Blob([txt], { type: "text/plain;charset=utf-8" });
  const dlUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = dlUrl;
  a.download = `reporte-direct-mail-${client.slug}.txt`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);

  showToast("Resumen descargado y vista PDF lista");
  setTimeout(() => window.print(), 250);
}

// ---------------------------------------------------------------------------
// Client Selection & Routing
// ---------------------------------------------------------------------------
function selectClient(slug, { pushUrl = false, forceQrScan = false } = {}) {
  const found = state.clients.find((c) => c.slug === slug) || state.clients[0];
  if (!found) return;
  state.current = found;

  if (pushUrl) {
    const base = window.location.pathname.startsWith("/demo") ? "/demo" : "";
    const targetUrl = forceQrScan ? `${base}/c/${found.slug}?src=qr` : `${base}/c/${found.slug}`;
    window.history.pushState({ slug: found.slug }, "", targetUrl);
  }

  renderClientSwitchers();
  renderClientCard(found);

  if (forceQrScan) {
    trackEvent(found.slug, "qr_scan", { src: "qr", simulated: true });
    showToast("Escaneo QR simulado registrado (+1 qr_scan)");
  }

  const analyticsOpen = !document.getElementById("modal-analytics")?.classList.contains("hidden");
  if (analyticsOpen) renderAnalyticsPanel();
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function init() {
  document.getElementById("icon-top-qr").innerHTML = icon("qrCode", "w-4 h-4");

  try {
    const res = await fetch("/demo/data/clients.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.clients = await res.json();
  } catch (err) {
    document.getElementById("card-shell").innerHTML = `
      <div class="p-8 text-center text-slate-700">
        <p class="font-bold">No se pudo cargar data/clients.json</p>
        <p class="mt-1 text-xs text-slate-500">${escapeHtml(err.message)}</p>
      </div>
    `;
    return;
  }

  const slugFromUrl = getSlugFromUrl();
  const initialClient = state.clients.find((c) => c.slug === slugFromUrl) || state.clients[0];
  state.current = initialClient;

  // Auto-track qr_scan when arriving via ?src=qr
  const params = new URLSearchParams(window.location.search);
  if (params.get("src") === "qr" && !state.qrTrackedOnLoad) {
    state.qrTrackedOnLoad = true;
    trackEvent(initialClient.slug, "qr_scan", { src: "qr" });
  }

  renderClientSwitchers();
  renderClientCard(initialClient);

  // Subscribe to live tracking updates
  subscribeTracking((slug) => {
    if (state.current && slug === state.current.slug) {
      updateLiveBadges();
      const analyticsModal = document.getElementById("modal-analytics");
      if (analyticsModal && !analyticsModal.classList.contains("hidden")) {
        renderAnalyticsPanel();
      }
    }
  });

  // Top selector change
  document.getElementById("client-selector")?.addEventListener("change", (e) => {
    selectClient(e.target.value, { pushUrl: true });
  });

  // Browser back/forward navigation
  window.addEventListener("popstate", () => {
    const slug = getSlugFromUrl();
    if (slug) selectClient(slug, { pushUrl: false });
  });

  // Modal openers
  const openAnalytics = () => {
    renderAnalyticsPanel();
    openModal("modal-analytics");
  };
  document.getElementById("btn-open-analytics-top")?.addEventListener("click", openAnalytics);
  document.getElementById("btn-open-analytics-float")?.addEventListener("click", openAnalytics);
  document.getElementById("btn-open-qr")?.addEventListener("click", () => openQrModal(state.current));

  // Modal closers (backdrop & X buttons)
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  ["modal-lead", "modal-analytics", "modal-qr", "modal-lightbox"].forEach((id) => {
    const modal = document.getElementById(id);
    modal?.addEventListener("click", (e) => {
      if (e.target === modal) closeModal(id);
    });
  });

  // Lead form submission
  document.getElementById("lead-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = document.getElementById("lead-name").value.trim();
    const phone = document.getElementById("lead-phone").value.trim();
    const message = document.getElementById("lead-message").value.trim();

    trackEvent(state.current.slug, "submit_lead", { name, phone, message });

    document.getElementById("lead-form").classList.add("hidden");
    const successEl = document.getElementById("lead-success");
    successEl.classList.remove("hidden");
    document.getElementById("lead-success-desc").textContent =
      `Enviamos tu solicitud (${name} · ${phone}) con el código ${state.current.oferta.codigoCupon} directo a ${state.current.nombre}. Revisa el Panel de Tracking para ver el lead registrado al instante.`;
    showToast("Solicitud enviada • Evento submit_lead registrado");
  });

  // Analytics controls
  document.getElementById("btn-sim-qr")?.addEventListener("click", () => {
    simulateQrScan(state.current.slug);
    showToast("Escaneo de Postal QR simulado (+1 qr_scan)");
  });

  document.getElementById("btn-export-report")?.addEventListener("click", exportMonthlyReport);

  document.getElementById("btn-reset-metrics")?.addEventListener("click", () => {
    resetClientTracking(state.current.slug, true);
    showToast("Contadores reiniciados a 0 para prueba limpia");
  });

  document.querySelectorAll(".chart-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.chartMode = tab.dataset.chartMode;
      document.querySelectorAll(".chart-tab").forEach((t) => {
        const active = t.dataset.chartMode === state.chartMode;
        t.classList.toggle("bg-white/15", active);
        t.classList.toggle("text-white", active);
        t.classList.toggle("text-slate-400", !active);
      });
      renderAnalyticsPanel();
    });
  });

  // QR modal actions
  document.getElementById("btn-copy-qr-url")?.addEventListener("click", async () => {
    const url = getTrackedQrUrl(state.current.slug);
    try {
      await navigator.clipboard.writeText(url);
    } catch {
      // ignore
    }
    showToast("URL con parámetro ?src=qr copiada");
  });

  document.getElementById("btn-download-qr")?.addEventListener("click", () => {
    downloadQrSvg(getTrackedQrUrl(state.current.slug), state.current.slug);
    showToast("Archivo QR SVG descargado");
  });

  document.getElementById("btn-test-qr-visit")?.addEventListener("click", () => {
    closeModal("modal-qr");
    selectClient(state.current.slug, { pushUrl: true, forceQrScan: true });
  });
}

init();
