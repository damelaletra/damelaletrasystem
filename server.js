import express from "express";
import cors from "cors";
import path from "path";
import dotenv from "dotenv";
import { fileURLToPath } from "url";
import { db } from "./src/core/db.js";
import { stateMachine } from "./src/core/stateMachine.js";
import { cascadingEngine } from "./src/core/cascading.js";
import { channels } from "./src/core/channels.js";
import { getObservabilityMetrics } from "./src/core/observability.js";
import { stripeService } from "./src/core/stripeService.js";
import { getContractState, signContract, confirmContractPayment } from "./src/core/contracts.js";

import { providerOnboarding } from "./src/core/providerOnboarding.js";
import { cognitiveEngine } from "./src/core/cognitiveEngine.js";
import twilio from "twilio";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 4500;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false })); // Needed for Twilio Webhooks
app.use(express.static(path.join(__dirname, "public")));

// Stub Vercel Web Analytics script outside Vercel Edge so local/Railway consoles stay error-free
app.get("/_vercel/insights/script.js", (_req, res) => {
  res.type("application/javascript").send("/* vercel analytics stub */");
});

// Explicit Health Check for Railway
app.get(["/", "/health"], (req, res) => {
  res.status(200).send("DML Engine Online");
});

// Direct Page Routes
app.get(["/simulator", "/simulator.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "simulator.html"));
});
app.get(["/admin", "/admin.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});
app.get(["/provider", "/provider.html"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "provider.html"));
});
app.get(["/contrato/la-bonita", "/contrato/la-bonita/"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "contrato", "la-bonita", "index.html"));
});
app.get(["/demo", "/demo/", "/demo/c/:slug", "/c/:slug"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "demo", "index.html"));
});

// Health check
app.get(["/api/health", "/health"], (req, res) => {
  res.json({
    status: "ok",
    cognitiveEngine: cognitiveEngine.adapter.constructor.name,
    twilioReady: !!channels.twilioClient,
    twilioPhone: process.env.TWILIO_PHONE_NUMBER || null,
    accountSidSet: !!process.env.TWILIO_ACCOUNT_SID,
    authTokenSet: !!process.env.TWILIO_AUTH_TOKEN,
    channels: {
      whatsapp: "live",
      sms: "live",
      voice: "aspirational"
    },
    nodeEnv: process.env.NODE_ENV || "development"
  });
});

// Real-time Server-Sent Events (SSE)
app.get(["/api/events", "/events"], (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  channels.registerSseClient(res);

  res.write(`event: connected\ndata: {"status":"ok","time":"${new Date().toISOString()}"}\n\n`);
});

// --- Concurrency & Race Condition Lock (Hueco #5) ---
const processingQueue = new Map();

function enqueueMessageProcessing(phone, processingFunction) {
  if (!processingQueue.has(phone)) {
    processingQueue.set(phone, Promise.resolve());
  }
  const queue = processingQueue.get(phone);
  
  const updatedQueue = queue.then(() => {
    return processingFunction().catch(err => console.error(`[QUEUE ERROR] for ${phone}:`, err));
  });
  
  processingQueue.set(phone, updatedQueue);
  
  updatedQueue.then(() => {
    if (processingQueue.get(phone) === updatedQueue) {
      processingQueue.delete(phone);
    }
  });
}
// ---------------------------------------------------

// --- RATE LIMITER (Anti-Spam Escudo 1) ---
const rateLimitMap = new Map();
const LIMIT_WINDOW_MS = 60000; // 1 minuto
const MAX_MESSAGES_PER_WINDOW = 5;

// --- MEDIA CACHE FOR MMS & WHATSAPP IMAGES ---
const mediaCache = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, item] of mediaCache.entries()) {
    if (now - item.created > 24 * 60 * 60 * 1000) {
      mediaCache.delete(id);
    }
  }
}, 60 * 60 * 1000);

app.get("/api/media/:mediaId", (req, res) => {
  const media = mediaCache.get(req.params.mediaId);
  if (!media) {
    return res.status(404).send("Media no encontrada o expirada");
  }
  // PII & Privacy Guard: Never allow search engines or scrapers to index customer damage photos
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.setHeader("Content-Type", media.contentType);
  res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate");
  res.send(media.buffer);
});
// ----------------------------------------------

// --- WEBHOOK IDEMPOTENCY / DEDUP ESCUDO (Persistido en Supabase + Caché RAM) ---
// Previene reintentos duplicados de Twilio ante latencias de red o reinicios de dynos

// 2. Real Twilio Webhook (SMS & WhatsApp Gateway) - Async Decoupled (Hueco #4)
app.post(["/api/webhooks/twilio", "/webhooks/twilio"], async (req, res) => {
  try {
    const rawFrom = req.body.From || "";
    const bodyText = (req.body.Body || "").trim();
    const isWhatsApp = rawFrom.startsWith("whatsapp:");
    const cleanPhone = rawFrom.replace("whatsapp:", "").trim();
    const channel = isWhatsApp ? "WHATSAPP" : "SMS";

    const messageSid = req.body.MessageSid || req.body.SmsMessageSid || req.body.SmsSid;
    if (messageSid) {
      const isDuplicate = await db.isDuplicateWebhook(messageSid, "twilio", { From: cleanPhone, Body: bodyText.slice(0, 100) });
      if (isDuplicate) {
        console.warn(`[TWILIO WEBHOOK DEDUP] 🛑 Mensaje duplicado ignorado (MessageSid: ${messageSid}, persistido en Supabase)`);
        return res.type("text/xml").send("<Response></Response>");
      }
    }

    const numMedia = parseInt(req.body.NumMedia || "0", 10);
    const mediaUrl0 = req.body.MediaUrl0;
    const mediaContentType0 = req.body.MediaContentType0;

    // --- ESCUDO RATE LIMITER ---
    const now = Date.now();
    if (!rateLimitMap.has(cleanPhone)) {
      rateLimitMap.set(cleanPhone, []);
    }
    let timestamps = rateLimitMap.get(cleanPhone);
    timestamps = timestamps.filter(t => now - t < LIMIT_WINDOW_MS);
    timestamps.push(now);
    rateLimitMap.set(cleanPhone, timestamps);

    if (timestamps.length > MAX_MESSAGES_PER_WINDOW) {
      console.warn(`[RATE LIMITER] 🛑 Bloqueando a ${cleanPhone} por posible spam (${timestamps.length} msgs en 1 min)`);
      // Ignorar silenciosamente a nivel de servidor HTTP (cero llamadas a IA, cero lecturas de DB)
      return res.type("text/xml").send("<Response></Response>"); 
    }
    // ---------------------------

    // 1. Inmediatamente responder a Twilio (HTTP 200) para evitar Timeouts de 15s
    res.type("text/xml").send("<Response></Response>");

    // 2. Encolar el procesamiento en background para evitar Race Conditions
    enqueueMessageProcessing(cleanPhone, async () => {
      let finalBodyText = bodyText;
      let visualAnalysis = null;
      let publicMediaUrl = null;
      let gpsData = null;

      // --- 1. PROCESAMIENTO DE AUDIO NATIVO (GEMINI AUDIO-TO-TEXT) ---
      if (numMedia > 0 && mediaContentType0 && mediaContentType0.startsWith("audio/")) {
        console.log(`\n[TWILIO WEBHOOK] Audio detectado desde ${cleanPhone} de tipo ${mediaContentType0}`);
        try {
          const auth = Buffer.from(process.env.TWILIO_ACCOUNT_SID + ":" + process.env.TWILIO_AUTH_TOKEN).toString('base64');
          const fetchResponse = await fetch(mediaUrl0, {
            headers: { 'Authorization': `Basic ${auth}` }
          });
          if (fetchResponse.ok) {
            const arrayBuffer = await fetchResponse.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            const { cognitiveEngine } = await import("./src/core/cognitiveEngine.js");
            const transcription = await cognitiveEngine.transcribeAudio(buffer, mediaContentType0);
            finalBodyText = (finalBodyText + "\n[Nota de voz transcrita]: " + transcription).trim();
          } else {
            console.error("[TWILIO WEBHOOK] Failed to download audio from Twilio:", fetchResponse.statusText);
          }
        } catch (err) {
          console.error("[TWILIO WEBHOOK] Error descargando/procesando audio:", err.message);
        }
      }

      const BUSINESS_REG_REGEX = /(?:quiero|quisi[eé]ra|me\s+gustar[ií]a|puedo|c[oó]mo|como|para|deseo|necesito)\s+(?:registrar|inscribir|anunciar|meter|agregar|subir|poner|dar\s+de\s+alta)\s+(?:mi\s+)?(?:negocio|empresa|servicios?|trabajo|perfil|oficina|bufete|taller|barber[ií]a)|(?:registrar|inscribir|anunciar)\s+(?:mi\s+)?(?:negocio|empresa|servicios?)|(?:quiero\s+)?(?:inscribirme|registrarme|anunciarme)|cu[aá]nto\s+cuesta\s+(?:la\s+)?(?:inscripci[oó]n|inscribirse|registrarse|anunciarse)/i;
      const recentPhoneReqs = db.getRecentRequestsForPhone(cleanPhone, 3);
      const latestPhoneReq = recentPhoneReqs[0] || null;
      const latestReqAgeMs = latestPhoneReq ? (Date.now() - new Date(latestPhoneReq.created_at || 0).getTime()) : Infinity;
      const hasActiveBusinessRegistrationContext =
        db.getRequests(r => r.conversation_reference === cleanPhone && r.status === "WAITING_BUSINESS_REGISTRATION").length > 0 ||
        (latestPhoneReq && latestReqAgeMs <= 60 * 60 * 1000 && (
          latestPhoneReq.service_category === "BUSINESS_REGISTRATION" ||
          BUSINESS_REG_REGEX.test(latestPhoneReq.raw_message || "")
        )) ||
        BUSINESS_REG_REGEX.test(finalBodyText);

      // --- 2. PROCESAMIENTO VISUAL DE FOTOS (AVERÍAS O FLYERS DE INSCRIPCIÓN DE NEGOCIO) ---
      if (numMedia > 0 && mediaContentType0 && mediaContentType0.startsWith("image/")) {
        console.log(`\n[TWILIO WEBHOOK] Imagen detectada desde ${cleanPhone} de tipo ${mediaContentType0} (registrationContext=${hasActiveBusinessRegistrationContext})`);
        try {
          const auth = Buffer.from(process.env.TWILIO_ACCOUNT_SID + ":" + process.env.TWILIO_AUTH_TOKEN).toString('base64');
          const fetchResponse = await fetch(mediaUrl0, {
            headers: { 'Authorization': `Basic ${auth}` }
          });
          if (fetchResponse.ok) {
            const arrayBuffer = await fetchResponse.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            
            const mediaId = "img-" + Date.now() + "-" + Math.random().toString(36).substring(2, 7);
            mediaCache.set(mediaId, { buffer, contentType: mediaContentType0, created: Date.now() });

            const serverBaseUrl = process.env.PUBLIC_APP_URL || "https://damelaletrasystem-production.up.railway.app";
            publicMediaUrl = `${serverBaseUrl}/api/media/${mediaId}`;

            const { cognitiveEngine } = await import("./src/core/cognitiveEngine.js");
            visualAnalysis = await cognitiveEngine.analyzeDamagePhoto(buffer, mediaContentType0, {
              isRegistrationContext: hasActiveBusinessRegistrationContext,
              captionText: finalBodyText
            });
            if (hasActiveBusinessRegistrationContext || visualAnalysis?.is_business_flyer) {
              const bizDesc = visualAnalysis?.business_registration_data?.display_name
                ? `${visualAnalysis.business_registration_data.display_name} — ${visualAnalysis.business_registration_data.bio || visualAnalysis.detected_problem || ""}`
                : (visualAnalysis?.detected_problem || "Flyer/tarjeta de negocio");
              const flyerNote = `[Flyer/Imagen de negocio para inscripción]: ${bizDesc}`;
              finalBodyText = finalBodyText ? `${finalBodyText}\n${flyerNote}` : flyerNote;
            } else if (visualAnalysis && visualAnalysis.detected_problem) {
              const photoNote = `[Foto analizada por IA]: ${visualAnalysis.detected_problem}`;
              finalBodyText = finalBodyText ? `${finalBodyText}\n${photoNote}` : photoNote;
            }
          } else {
            console.error("[TWILIO WEBHOOK] Failed to download image from Twilio:", fetchResponse.statusText);
          }
        } catch (err) {
          console.error("[TWILIO WEBHOOK] Error descargando/analizando foto:", err.message);
        }
      }

      // --- 3. PROCESAMIENTO DE UBICACIÓN GPS NATIVA DE WHATSAPP ---
      if (req.body.Latitude && req.body.Longitude) {
        const lat = parseFloat(req.body.Latitude);
        const lng = parseFloat(req.body.Longitude);
        const address = req.body.Address || req.body.Label || `GPS (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
        gpsData = {
          latitude: lat,
          longitude: lng,
          location_raw: address
        };
        console.log(`[TWILIO WEBHOOK] Ubicación GPS nativa recibida de ${cleanPhone}:`, gpsData);
        const gpsNote = `[Ubicación GPS: ${address}]`;
        finalBodyText = finalBodyText ? `${finalBodyText}\n${gpsNote}` : gpsNote;
      }

      const extraMetadata = {
        mediaUrl: publicMediaUrl,
        visualAnalysis: visualAnalysis,
        gpsData: gpsData
      };

      console.log(`\n[TWILIO WEBHOOK] Empieza procesamiento de ${channel} desde ${cleanPhone}: "${finalBodyText}"`);

      const provider = db.getProviderByPhone(cleanPhone);
      const waitingReq = provider ? db.getActiveWaitingRequestForPhone(cleanPhone) : null;
      const activeCustomerFlowReq = db.getRequests(r =>
        r.conversation_reference === cleanPhone &&
        (
          r.status === "WAITING_CUSTOMER" ||
          r.status === "WAITING_DISPATCH_CONFIRMATION" ||
          r.status === "WAITING_CUSTOMER_CLARIFICATION"
        )
      )[0];

      const isBusinessRegistrationFlow =
        hasActiveBusinessRegistrationContext ||
        Boolean(visualAnalysis?.is_business_flyer) ||
        BUSINESS_REG_REGEX.test(finalBodyText);

      const isExplicitProfileUpdate =
        !isBusinessRegistrationFlow &&
        /(actualiza|actualizar|agrégame|agregame|agregar|añade|anade|ponme disponible|mi horario|mis servicios|mi perfil|mi tarifa|quítame|quitame|rec[aá]rgame|recargar|10\s+consultas?\s+m[aá]s|diez\s+m[aá]s|cu[aá]ntas\s+consultas\s+me\s+quedan|plan\s+mensual|plan\s+titular)/i.test(finalBodyText);

      const isExplicitCustomerNeed =
        !isBusinessRegistrationFlow &&
        !isExplicitProfileUpdate &&
        (
          Boolean(extraMetadata.mediaUrl) ||
          Boolean(extraMetadata.gpsData) ||
          /(necesito|busco|quiero contratar|me urge|se me rompió|se me rompio|se me ponchó|se me poncho|tengo una fuga|tengo una gotera|dejé la llave|deje la llave|no enciende|no enfría|no enfria|quién hace|quien hace|tienes algún|tienes algun|algún plomero|algun plomero|algún mecánico|algun mecanico|algún abogado|algun abogado|algún contador|algun contador|una consulta|hacer mis taxes|precio del dólar|precio del dolar)/i.test(finalBodyText)
        );

      if (isBusinessRegistrationFlow && !waitingReq) {
        console.log(`[TWILIO WEBHOOK] Inbound identified as Business Registration Flow from ${cleanPhone}`);
        await providerOnboarding.handleNewBusinessRegistration(cleanPhone, finalBodyText, channel, extraMetadata);
      } else if (provider && isExplicitProfileUpdate) {
        console.log(`[TWILIO WEBHOOK] Inbound identified as Explicit Provider Profile Update: ${provider.name} (${cleanPhone})`);
        await providerOnboarding.handleProviderDirectMessage(provider, finalBodyText, channel);
      } else if (activeCustomerFlowReq && !waitingReq) {
        console.log(`[TWILIO WEBHOOK] Inbound identified as active Customer conversation (${activeCustomerFlowReq.status}) from ${cleanPhone} for request ${activeCustomerFlowReq.id}`);
        await stateMachine.processCustomerInput(finalBodyText, channel, cleanPhone, extraMetadata);
      } else if (provider && isExplicitCustomerNeed) {
        console.log(`[TWILIO WEBHOOK] Inbound identified as Business requesting a service as Customer: ${provider.name} (${cleanPhone})`);
        await stateMachine.processCustomerInput(finalBodyText, channel, cleanPhone, extraMetadata);
      } else if (provider && waitingReq) {
        const activeProviderId = waitingReq.matched_provider_id || provider.id;
        const resolvedProvider = db.getProviderById(activeProviderId) || provider;
        console.log(`[TWILIO WEBHOOK] Inbound identified as Provider Quote: ${resolvedProvider.name} (${cleanPhone}) para request: ${waitingReq.id}`);
        await cascadingEngine.handleProviderResponse(activeProviderId, finalBodyText, waitingReq.id);
      } else if (provider && !waitingReq) {
        console.log(`[TWILIO WEBHOOK] Inbound identified as Provider Direct Message: ${provider.name} (${cleanPhone})`);
        const onboardingResult = await providerOnboarding.handleProviderDirectMessage(provider, finalBodyText, channel);
        if (onboardingResult && onboardingResult.isCustomerRequest) {
          console.log(`[TWILIO WEBHOOK] Rerouting provider direct message as a Customer request from ${cleanPhone}`);
          await stateMachine.processCustomerInput(finalBodyText, channel, cleanPhone, extraMetadata);
        }
      } else {
        console.log(`[TWILIO WEBHOOK] Processing as Customer request from ${cleanPhone}`);
        await stateMachine.processCustomerInput(finalBodyText, channel, cleanPhone, extraMetadata);
      }
    });

  } catch (err) {
    console.error("[TWILIO WEBHOOK ERROR]", err);
    if (!res.headersSent) res.status(500).type("text/xml").send("<Response></Response>");
  }
});

// --- TWILIO VOICE INTEGRATION MOVED TO BOTTOM ---

// 3. Customer Message Ingestion (Web UI Gateway)
app.post(["/api/customer/message", "/customer/message"], async (req, res) => {
  try {
    const { message, conversationRef = "web-client-1", channel = "WEB" } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    const result = await stateMachine.processCustomerInput(message, channel, conversationRef);
    return res.json({ success: true, result });
  } catch (err) {
    console.error("[API] Customer message error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// 4. Provider Response Gateway (Web Simulator Gateway for Quotes)
app.post(["/api/provider/response", "/provider/response"], async (req, res) => {
  try {
    const { providerId, response, requestId } = req.body;
    if (!providerId || !response) {
      return res.status(400).json({ error: "providerId and response are required." });
    }

    const result = await cascadingEngine.handleProviderResponse(providerId, response, requestId);
    return res.json({ success: true, result });
  } catch (err) {
    console.error("[API] Provider response error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// 4.1 Provider Direct Conversational Message (Profile Updates & Onboarding)
app.post(["/api/provider/message", "/provider/message"], async (req, res) => {
  try {
    const { providerId, message, channel = "WHATSAPP" } = req.body;
    const provider = db.getProviderById(providerId) || db.getProviderByPhone(providerId) || db.getProviderById("prov-miguel-sosa");
    if (!provider) {
      return res.status(404).json({ error: "Provider not found" });
    }
    const result = await providerOnboarding.handleProviderDirectMessage(provider, message, channel);
    return res.json({ success: true, result });
  } catch (err) {
    console.error("[API] Provider direct message error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// 4.2 Admin Reset / Wipe Queue
app.post(["/api/admin/wipe", "/admin/wipe"], async (req, res) => {
  try {
    db.data.requests = [];
    db.data.quotes = [];
    db.data.connections = [];
    db.save();
    await db.supabase.from("requests").delete().neq("id", "dummy");
    await db.supabase.from("quotes").delete().neq("id", "dummy");
    await db.supabase.from("connections").delete().neq("id", "dummy");
    console.log("[ADMIN] Colas y solicitudes borradas completamente.");
    return res.json({ success: true, message: "Todas las colas y solicitudes fueron borradas." });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// 4.2 Unified Provider Chat (Automated Context Detection: Lead Quote vs Profile Training)
app.post(["/api/provider/chat", "/provider/chat"], async (req, res) => {
  try {
    const { message, providerId = "prov-miguel-sosa", channel = "WHATSAPP" } = req.body;
    if (!message || !message.trim()) {
      return res.status(400).json({ error: "Message cannot be empty." });
    }

    const provider = db.getProviderById(providerId) || db.getProviderByPhone(providerId) || db.getProviderById("prov-miguel-sosa") || db.getProviders()[0];
    if (!provider) {
      return res.status(404).json({ error: "Provider not found" });
    }

    // Check if there is an active waiting request for this provider or any active waiting request in the system
    let waitingReq = db.getActiveWaitingRequestForPhone(provider.phone) ||
      db.getRequests(r => (r.status === "WAITING_PROVIDER" || r.status === "WAITING_CUSTOMER_CLARIFICATION") && r.matched_provider_id === provider.id)[0];

    // In simulation mode, if no request is matched strictly to this provider id, check if there's any active waiting request
    if (!waitingReq) {
      const anyWaiting = db.getRequests(r => r.status === "WAITING_PROVIDER" || r.status === "WAITING_CUSTOMER_CLARIFICATION");
      if (anyWaiting.length > 0) {
        waitingReq = anyWaiting[0];
      }
    }

    if (waitingReq) {
      const targetProviderId = waitingReq.matched_provider_id || provider.id;
      const targetProvider = db.getProviderById(targetProviderId) || provider;
      console.log(`[PROVIDER CHAT] Identified as Quote/Clarification response for Request ${waitingReq.id} by ${targetProvider.name}`);
      const result = await cascadingEngine.handleProviderResponse(targetProviderId, message, waitingReq.id);
      const updatedReq = db.getRequestById(waitingReq.id);
      const updatedProvider = db.getProviderById(targetProviderId);

      channels.broadcast("ai_intelligence_update", {
        actor: "PROVIDER",
        mode: "QUOTE_RESPONSE",
        provider: updatedProvider,
        request: updatedReq,
        rawMessage: message,
        result: result,
        timestamp: new Date().toISOString()
      });

      return res.json({
        success: true,
        mode: "QUOTE_RESPONSE",
        request: updatedReq,
        provider: updatedProvider,
        result
      });
    } else {
      console.log(`[PROVIDER CHAT] Identified as Conversational Profile Training for ${provider.name}`);
      const result = await providerOnboarding.handleProviderDirectMessage(provider, message, channel);
      const updatedProvider = db.getProviderById(provider.id);

      channels.broadcast("ai_intelligence_update", {
        actor: "PROVIDER",
        mode: "PROFILE_TRAINING",
        provider: updatedProvider,
        rawMessage: message,
        result: result,
        timestamp: new Date().toISOString()
      });

      return res.json({
        success: true,
        mode: "PROFILE_TRAINING",
        provider: updatedProvider,
        result
      });
    }
  } catch (err) {
    console.error("[API] Provider chat error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// 4.3 Get Provider Profile
app.get("/api/provider/profile/:id", (req, res) => {
  const provider = db.getProviderById(req.params.id) || db.getProviderByPhone(req.params.id);
  if (!provider) return res.status(404).json({ error: "Provider not found" });
  return res.json({ provider });
});

// 4.4 Reset Provider Profile for Clean Training from Scratch
app.post("/api/admin/reset-provider-profile", (req, res) => {
  const { providerId = "prov-miguel-sosa" } = req.body;
  const blankState = {
    bio: "Perfil nuevo sin entrenar. Escribe en el chat para cargar servicios y datos.",
    services: [],
    pricing_notes: "Sin tarifas configuradas",
    website: "",
    availability_status: "AVAILABLE",
    base_location_name: "Louisville Metro"
  };
  const updated = db.updateProvider(providerId, blankState);
  
  channels.broadcast("ai_intelligence_update", {
    actor: "SYSTEM",
    mode: "PROFILE_RESET",
    provider: updated,
    message: "Perfil del negocio reiniciado a blanco para entrenamiento desde cero.",
    timestamp: new Date().toISOString()
  });

  return res.json({ success: true, provider: updated, message: "Perfil reiniciado a cero exitosamente." });
});

// 5. Request Queries
app.get("/api/requests", (req, res) => {
  const requests = db.getRequests();
  return res.json({ requests });
});

app.get("/api/requests/:id", (req, res) => {
  const request = db.getRequestById(req.params.id);
  if (!request) return res.status(404).json({ error: "Request not found" });
  const logs = db.getEventLogs(req.params.id);
  return res.json({ request, logs });
});

// 6. Providers Management & Progressive Profiles
app.get("/api/providers", (req, res) => {
  const providers = db.getProviders();
  return res.json({ providers });
});

app.post("/api/providers/:id/availability", (req, res) => {
  const { availability_status, capacity_today, conditional_rules } = req.body;
  const updated = db.updateProvider(req.params.id, {
    ...(availability_status && { availability_status }),
    ...(capacity_today !== undefined && { capacity_today }),
    ...(conditional_rules && { conditional_rules })
  });
  if (!updated) return res.status(404).json({ error: "Provider not found" });
  return res.json({ success: true, provider: updated });
});

// 7. Operator Concierge Overrides
app.post("/api/admin/assign", (req, res) => {
  const { requestId, providerId } = req.body;
  const result = stateMachine.operatorAssignProvider(requestId, providerId);
  return res.json({ success: true, result });
});

app.post("/api/admin/fallback", (req, res) => {
  const { requestId } = req.body;
  const result = stateMachine.operatorForceFallback(requestId);
  return res.json({ success: true, result });
});

app.post("/api/admin/reset", (req, res) => {
  db.seed();
  return res.json({ success: true, message: "Database reseeded to pristine Louisville network." });
});

// 8. Observability & Demand Intelligence
app.get("/api/metrics", (req, res) => {
  const metrics = getObservabilityMetrics();
  return res.json(metrics);
});

// 9. Stripe Payments, Billing, Invoicing & Connect API
app.post("/api/stripe/subscribe", async (req, res) => {
  try {
    const { providerId, planTier } = req.body;
    const provider = db.getProviderById(providerId);
    if (!provider) return res.status(404).json({ error: "Provider not found" });

    const session = await stripeService.createSubscriptionCheckout(provider, planTier);
    return res.json({ success: true, url: session.url, sessionId: session.id });
  } catch (err) {
    console.error("[API STRIPE ERROR]", err);
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/stripe/lead-fee", async (req, res) => {
  try {
    const { providerId, requestId } = req.body;
    const provider = db.getProviderById(providerId);
    const request = db.getRequestById(requestId);
    if (!provider || !request) return res.status(404).json({ error: "Provider or Request not found" });

    const session = await stripeService.createLeadFeeCheckout(provider, request);
    return res.json({ success: true, url: session.url, sessionId: session.id });
  } catch (err) {
    console.error("[API STRIPE ERROR]", err);
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/stripe/connect", async (req, res) => {
  try {
    const { providerId } = req.body;
    const provider = db.getProviderById(providerId);
    if (!provider) return res.status(404).json({ error: "Provider not found" });

    const accountLink = await stripeService.createConnectOnboardingLink(provider);
    return res.json({ success: true, url: accountLink.url });
  } catch (err) {
    console.error("[API STRIPE ERROR]", err);
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/stripe/invoice", async (req, res) => {
  try {
    const { providerId } = req.body;
    const provider = db.getProviderById(providerId);
    if (!provider) return res.status(404).json({ error: "Provider not found" });

    const completed = db.getRequests(r => r.matched_provider_id === providerId && r.status === "CONNECTED");
    const invoice = await stripeService.createMonthlyLeadInvoice(provider, completed);
    return res.json({ success: true, invoice });
  } catch (err) {
    console.error("[API STRIPE ERROR]", err);
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/webhooks/stripe", async (req, res) => {
  try {
    const event = req.body;
    await stripeService.handleWebhookEvent(event);
    if (event?.type === "checkout.session.completed") {
      const session = event.data?.object;
      const slug = session?.metadata?.contract_slug || (session?.payment_link === "plink_1UcrP1B83HpvZvQkeEvUXKIS" ? "la-bonita" : null);
      if (slug && session?.id) {
        await confirmContractPayment(slug, session.id, "webhook");
      }
    }
    return res.json({ received: true });
  } catch (err) {
    console.error("[STRIPE WEBHOOK ERROR]", err);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
});

// 9b. Digital Contracts & Stripe Payment Link Integration
app.get("/api/contracts/:slug", async (req, res) => {
  const contract = await getContractState(req.params.slug);
  if (!contract) return res.status(404).json({ error: "Contrato no encontrado" });
  return res.json({ success: true, contract });
});

app.post("/api/contracts/:slug/sign", async (req, res) => {
  try {
    const result = await signContract(req.params.slug, req.body, {
      ip: req.headers["x-forwarded-for"] || req.socket?.remoteAddress || null,
      userAgent: req.headers["user-agent"] || null
    });
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    return res.json({
      success: true,
      alreadySigned: result.alreadySigned,
      contract: result.contract,
      paymentUrl: result.paymentUrl
    });
  } catch (err) {
    console.error("[CONTRACT SIGN ERROR]", err);
    return res.status(500).json({ error: "No se pudo registrar la firma." });
  }
});

app.post("/api/contracts/:slug/confirm-payment", async (req, res) => {
  try {
    const result = await confirmContractPayment(req.params.slug, req.body?.sessionId, "redirect");
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    return res.json({ success: true, contract: result.contract });
  } catch (err) {
    console.error("[CONTRACT PAYMENT CONFIRM ERROR]", err);
    return res.status(500).json({ error: "No se pudo confirmar el pago." });
  }
});

// 10. Voice Central (Twilio Native STT & TTS)
app.post("/api/webhooks/voice", (req, res) => {
  try {
    const twiml = new twilio.twiml.VoiceResponse();
    const gather = twiml.gather({
      input: 'speech',
      action: '/api/webhooks/voice/process',
      language: 'es-US', // Acento Latino
      speechTimeout: 'auto',
      hints: 'plomería, plomero, aire acondicionado, mecánico, techo, abogado, taxes'
    });
    gather.say({ language: 'es-US', voice: 'Polly.Lupe-Neural' }, "Hola, estás llamando a Dame La Letra. Cuéntame, ¿qué necesitas hoy?");
    
    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error("[VOICE WEBHOOK ERROR]", err);
    res.status(500).send("Error");
  }
});

app.post("/api/webhooks/voice/process", async (req, res) => {
  try {
    const speechResult = req.body.SpeechResult || "";
    const rawFrom = req.body.From || "";
    const cleanPhone = rawFrom.trim();
    
    const twiml = new twilio.twiml.VoiceResponse();
    
    if (speechResult.trim().length > 0) {
      console.log(`[TWILIO VOICE] Llamada entrante de ${cleanPhone}. Transcripción: "${speechResult}"`);
      
      // Esperar sincrónicamente a que Gemini extraiga la intención y el Matching Engine encuentre al mejor proveedor
      const result = await stateMachine.processCustomerInput(speechResult, "VOICE_CALL", cleanPhone);
      
      if (result && result.matchedProvider) {
        twiml.say({ language: 'es-US', voice: 'Polly.Lupe-Neural' }, "Entendido. Transfiriendo tu llamada al especialista de inmediato.");
        twiml.dial({ callerId: '+15026731333' }, result.matchedProvider.phone);
      } else if (result && result.status === "WAITING_CUSTOMER_CLARIFICATION") {
        twiml.say({ language: 'es-US', voice: 'Polly.Lupe-Neural' }, "Tengo una duda con tu solicitud. Te acabo de enviar un mensaje de texto, por favor responde por ahí.");
      } else {
        twiml.say({ language: 'es-US', voice: 'Polly.Lupe-Neural' }, "Entendido. Estamos buscando a un experto para ti. Te contactaremos por mensaje de texto. Hasta luego.");
      }
    } else {
      twiml.say({ language: 'es-US', voice: 'Polly.Lupe-Neural' }, "No logré escucharte bien. Por favor envía un mensaje de texto con tu problema. Adiós.");
    }
    
    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error("[VOICE PROCESS ERROR]", err);
    res.status(500).send("Error");
  }
});

// 11. Custom 404 Page
app.use((req, res, next) => {
  if (req.method === 'GET' && !req.path.startsWith('/api/')) {
    return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  }
  next();
});

db.initDb().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`\n======================================================`);
    console.log(`  DAME LA LETRA (DML) - Core Engine Running on Port ${PORT} (0.0.0.0)`);
    console.log(`  Twilio Louisville Inbound Webhook: /api/webhooks/twilio`);
    console.log(`  Louisville Network Operational (+1 502-673-1333)`);
    console.log(`  - Customer Portal:     http://localhost:${PORT}/`);
    console.log(`  - Concierge Admin:     http://localhost:${PORT}/admin.html`);
    console.log(`  - Provider Simulator:  http://localhost:${PORT}/provider.html`);
    console.log(`======================================================\n`);
  });
});

export default app;
