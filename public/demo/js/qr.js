import QRCode from "./qrcode-bundle.js";

/**
 * Generates an inline crisp SVG QR Code string pointing to the client's tracked URL.
 */
export async function buildQrSvg(url, options = {}) {
  const {
    dark = "#0E0A14",
    light = "#FFFFFF",
    margin = 2,
    errorCorrectionLevel = "M",
  } = options;

  return QRCode.toString(url, {
    type: "svg",
    margin,
    errorCorrectionLevel,
    color: { dark, light },
  });
}

export async function renderQrInto(container, url, options = {}) {
  if (!container) return;
  const svg = await buildQrSvg(url, options);
  container.innerHTML = svg;
  const svgEl = container.querySelector("svg");
  if (svgEl) {
    svgEl.classList.add("w-full", "h-full", "block");
    svgEl.setAttribute("role", "img");
    svgEl.setAttribute("aria-label", `Código QR hacia ${url}`);
  }
  return svg;
}

export async function downloadQrSvg(url, slug = "tarjeta-qr", options = {}) {
  const svg = await buildQrSvg(url, options);
  const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = `${slug}-direct-mail-qr.svg`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
}
