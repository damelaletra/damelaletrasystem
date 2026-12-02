import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { db } from "./db.js";
import { stripeService } from "./stripeService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CONTRACT_CONFIGS = {
  "la-bonita": {
    slug: "la-bonita",
    contractId: "DLL-LBJ-2026-01",
    clientName: "La Bonita Joyería",
    providerName: "Dame la Letra LLC",
    providerRep: "Miguel Sosa",
    city: "Louisville",
    state: "Kentucky",
    startDate: "2026-11-17",
    amountUsd: 1000,
    paymentLinkId: "plink_1UcrP1B83HpvZvQkeEvUXKIS",
    paymentLinkUrl: "https://buy.stripe.com/bJe4gy4Vp9yc6fSchH5kk00"
  }
};

function getFallbackFilePath(slug) {
  const baseDir = (process.env.VERCEL || process.env.NODE_ENV === "production")
    ? "/tmp"
    : path.join(__dirname, "../../data");
  return path.join(baseDir, `contract_${slug}.json`);
}

function readLocalFallback(slug) {
  try {
    const file = getFallbackFilePath(slug);
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    }
  } catch (err) {
    console.warn("[CONTRACTS] Local fallback read error:", err.message);
  }
  return null;
}

function writeLocalFallback(slug, record) {
  try {
    const file = getFallbackFilePath(slug);
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(record, null, 2), "utf-8");
  } catch (err) {
    console.warn("[CONTRACTS] Local fallback write error:", err.message);
  }
}

export function getContractConfig(slug) {
  return CONTRACT_CONFIGS[slug] || null;
}

export function buildPaymentUrl(config, signerEmail = "") {
  const url = new URL(config.paymentLinkUrl);
  url.searchParams.set("client_reference_id", config.contractId);
  if (signerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signerEmail)) {
    url.searchParams.set("prefilled_email", signerEmail);
  }
  return url.toString();
}

export async function getContractState(slug) {
  const config = getContractConfig(slug);
  if (!config) return null;

  const latestId = `contract-${slug}-latest`;
  let stored = null;

  try {
    const { data, error } = await db.supabase
      .from("event_logs")
      .select("data, updated_at")
      .eq("id", latestId)
      .maybeSingle();

    if (!error && data?.data) {
      stored = data.data;
    }
  } catch (err) {
    console.warn("[CONTRACTS] Supabase read fallback:", err.message);
  }

  if (!stored) {
    stored = readLocalFallback(slug);
  }

  return formatPublicContractState(config, stored);
}

function formatPublicContractState(config, stored) {
  const signerEmail = stored?.signerEmail || "";
  return {
    slug: config.slug,
    contractId: config.contractId,
    clientName: config.clientName,
    providerName: config.providerName,
    providerRep: config.providerRep,
    city: config.city,
    state: config.state,
    startDate: config.startDate,
    amountUsd: config.amountUsd,
    signed: !!stored?.signed,
    signerName: stored?.signerName || "",
    signerRole: stored?.signerRole || "",
    signerEmail,
    signedAt: stored?.signedAt || null,
    signatureDataUrl: stored?.signatureDataUrl || null,
    paid: !!stored?.paid,
    paidAt: stored?.paidAt || null,
    stripeSessionId: stored?.stripeSessionId || null,
    paymentVerifiedByStripeApi: !!stored?.paymentVerifiedByStripeApi,
    paymentUrl: buildPaymentUrl(config, signerEmail)
  };
}

async function saveContractState(slug, record, auditEventType, auditMeta = {}) {
  const latestId = `contract-${slug}-latest`;
  writeLocalFallback(slug, record);

  try {
    await db.supabase.from("event_logs").upsert({
      id: latestId,
      data: record
    });
    await db.supabase.from("event_logs").insert({
      id: `contract-${slug}-${auditEventType}-${Date.now()}`,
      data: {
        contract_slug: slug,
        event_type: auditEventType,
        signerName: record.signerName,
        signerRole: record.signerRole,
        signerEmail: record.signerEmail,
        signedAt: record.signedAt,
        paid: record.paid,
        paidAt: record.paidAt,
        stripeSessionId: record.stripeSessionId,
        ...auditMeta
      }
    });
  } catch (err) {
    console.warn("[CONTRACTS] Supabase persist warning:", err.message);
  }
}

export async function signContract(slug, payload, requestMeta = {}) {
  const config = getContractConfig(slug);
  if (!config) {
    return { error: "Contrato no encontrado", status: 404 };
  }

  const current = await getContractState(slug);
  if (current?.signed) {
    return {
      alreadySigned: true,
      contract: current,
      paymentUrl: current.paymentUrl
    };
  }

  const signerName = String(payload?.signerName || "").trim();
  const signerRole = String(payload?.signerRole || "Representante Autorizado").trim();
  const signerEmail = String(payload?.signerEmail || "").trim();
  const signatureDataUrl = String(payload?.signatureDataUrl || "").trim();
  const acceptedTerms = payload?.acceptedTerms === true;

  if (!signerName || signerName.length < 2 || signerName.length > 120) {
    return { error: "Ingresa el nombre completo de la persona que firma.", status: 400 };
  }
  if (signerRole.length > 120) {
    return { error: "El cargo excede el límite permitido.", status: 400 };
  }
  if (signerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(signerEmail)) {
    return { error: "El correo electrónico no tiene un formato válido.", status: 400 };
  }
  if (!acceptedTerms) {
    return { error: "Debes aceptar los términos del contrato antes de firmar.", status: 400 };
  }
  if (!signatureDataUrl.startsWith("data:image/png;base64,") || signatureDataUrl.length > 350000) {
    return { error: "Por favor dibuja tu firma manuscrita válida en el recuadro.", status: 400 };
  }

  const record = {
    slug,
    contractId: config.contractId,
    signed: true,
    signerName,
    signerRole: signerRole || "Representante Autorizado",
    signerEmail,
    signatureDataUrl,
    signedAt: new Date().toISOString(),
    paid: false,
    paidAt: null,
    stripeSessionId: null,
    paymentVerifiedByStripeApi: false
  };

  await saveContractState(slug, record, "signed", {
    ip: requestMeta.ip || null,
    userAgent: requestMeta.userAgent || null
  });

  const publicState = formatPublicContractState(config, record);
  return {
    alreadySigned: false,
    contract: publicState,
    paymentUrl: publicState.paymentUrl
  };
}

export async function confirmContractPayment(slug, sessionId = "", source = "redirect") {
  const config = getContractConfig(slug);
  if (!config) {
    return { error: "Contrato no encontrado", status: 404 };
  }

  const cleanSessionId = String(sessionId || "").trim();
  if (!cleanSessionId.startsWith("cs_")) {
    return { error: "Identificador de sesión de Stripe inválido.", status: 400 };
  }

  const current = await getContractState(slug);
  let verifiedByStripeApi = false;
  let customerEmailFromStripe = "";
  let customerNameFromStripe = "";

  if (stripeService.isConfigured()) {
    const key = process.env.STRIPE_SECRET_KEY || "";
    const keyIsLive = key.startsWith("sk_live_");
    const sessionIsLive = cleanSessionId.startsWith("cs_live_");

    if (keyIsLive === sessionIsLive) {
      try {
        const session = await stripeService.client.checkout.sessions.retrieve(cleanSessionId);
        if (session.payment_status !== "paid") {
          return { error: "El pago aún no figura como completado en Stripe.", status: 402 };
        }
        verifiedByStripeApi = true;
        customerEmailFromStripe = session.customer_details?.email || "";
        customerNameFromStripe = session.customer_details?.name || "";
      } catch (err) {
        console.warn("[CONTRACTS] Stripe session verify error:", err.message);
        return { error: "No se pudo verificar la sesión de pago en Stripe.", status: 400 };
      }
    }
  }

  const record = {
    slug,
    contractId: config.contractId,
    signed: current?.signed || false,
    signerName: current?.signerName || customerNameFromStripe || "",
    signerRole: current?.signerRole || "",
    signerEmail: current?.signerEmail || customerEmailFromStripe || "",
    signatureDataUrl: current?.signatureDataUrl || null,
    signedAt: current?.signedAt || null,
    paid: true,
    paidAt: current?.paidAt || new Date().toISOString(),
    stripeSessionId: cleanSessionId,
    paymentVerifiedByStripeApi: verifiedByStripeApi || !!current?.paymentVerifiedByStripeApi
  };

  await saveContractState(slug, record, "paid", { source, verifiedByStripeApi });
  return { contract: formatPublicContractState(config, record) };
}
