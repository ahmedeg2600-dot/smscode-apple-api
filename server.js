import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const SMSCODE_BASE = process.env.SMSCODE_BASE_URL || "https://api.smscode.gg/v1";
const SMSCODE_V2_BASE = process.env.SMSCODE_V2_BASE_URL || SMSCODE_BASE.replace(/\/v1\/?$/, "/v2");
const HERO_BASE = process.env.HEROSMS_BASE_URL || "https://hero-sms.com";
const TIGER_BASE = process.env.TIGERSMS_BASE_URL || "https://api.tiger-sms.com";
// OTPMailbox may poll a statusUrl for several minutes. When SMSCode receives
// a resend, its otp_code and otp_received_at are replaced by the new values.
const configuredCodeTtl = Number(process.env.SMSCODE_CODE_TTL_MS || 300_000);
const SMSCODE_CODE_TTL_MS = Number.isFinite(configuredCodeTtl)
  ? Math.max(60_000, configuredCodeTtl)
  : 300_000;

app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(__dirname, "public")));

const json = async (response) => {
  const raw = await response.text();
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
  if (!response.ok) {
    const providerDetail = body?.error?.message || body?.error || body?.message || (raw || "<empty body>");
    throw new Error(`Provider HTTP ${response.status}: ${typeof providerDetail === "string" ? providerDetail : JSON.stringify(providerDetail)}`);
  }
  return body;
};

function tokenFor(provider) {
  if (provider === "hero") return process.env.HEROSMS_TOKEN;
  if (provider === "tiger") return process.env.TIGERSMS_TOKEN;
  return process.env.SMSCODE_TOKEN;
}

function requireToken(provider) {
  const token = tokenFor(provider);
  if (!token) throw new Error(`متغير البيئة الخاص بـ ${provider} غير موجود على السيرفر`);
  return token;
}

async function smscode(pathname, options = {}) {
  const token = requireToken("smscode");
  return json(await fetch(`${SMSCODE_BASE}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(options.headers || {}) }
  }));
}

async function smscodeAt(base, pathname, options = {}) {
  const token = requireToken("smscode");
  return json(await fetch(`${base}${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(options.headers || {}) }
  }));
}

async function heroLegacy(params) {
  const token = requireToken("hero");
  const query = new URLSearchParams({ api_key: token, ...params });
  const response = await fetch(`${HERO_BASE}/stubs/handler_api.php?${query}`);
  const text = await response.text();
  if (!response.ok || text.startsWith("BAD_") || text.startsWith("NO_")) throw new Error(text || `Hero SMS HTTP ${response.status}`);
  return text;
}

async function tigerLegacy(params) {
  const token = requireToken("tiger");
  const query = new URLSearchParams({ api_key: token, ...params });
  const response = await fetch(`${TIGER_BASE}/stubs/handler_api.php?${query}`);
  const text = await response.text();
  if (!response.ok) throw new Error(text || `Tiger SMS HTTP ${response.status}`);
  let payload = null;
  try { payload = JSON.parse(text); } catch { payload = null; }
  if (payload && typeof payload === "object") {
    const providerError = payload.error || payload.message || (payload.status === "error" ? text : "");
    if (providerError) throw new Error(typeof providerError === "string" ? providerError : JSON.stringify(providerError));
  }
  return text;
}

async function heroOfficial(pathname, options = {}) {
  const token = requireToken("hero");
  return json(await fetch(`${HERO_BASE}/api/v1${pathname}`, {
    ...options,
    headers: { Authorization: `ApiKey ${token}`, Accept: "application/json", ...(options.headers || {}) }
  }));
}

function verificationResult(order) {
  // Prefer SMSCode's canonical field so an old number inside the message body
  // cannot win over the newest provider code after a resend.
  const canonicalCode = String(order?.otp_code || "").match(/\b\d{4,8}\b/)?.[0] || null;
  const source = [order?.otp_message_decoded, order?.otp_message].filter(Boolean).join(" ");
  const code = canonicalCode || source.match(/\b\d{4,8}\b/)?.[0] || null;
  const receivedAt = order?.otp_received_at ? Date.parse(order.otp_received_at) : NaN;
  const ageMs = Number.isFinite(receivedAt) ? Date.now() - receivedAt : 0;
  const validAge = !Number.isFinite(receivedAt) || (ageMs >= -30_000 && ageMs <= SMSCODE_CODE_TTL_MS);
  if (code && validAge) {
    return {
      success: true,
      status: "success",
      message: "verification code received",
      code,
      received_at: Number.isFinite(receivedAt) ? new Date(receivedAt).toISOString() : null,
      code_age_seconds: Number.isFinite(receivedAt) ? Math.max(0, Math.floor(ageMs / 1000)) : null,
    };
  }
  return {
    success: true,
    status: "waiting",
    message: "waiting for a fresh verification code",
    code: null,
    received_at: null,
    code_age_seconds: null,
  };
}

function heroVerificationResult(raw) {
  // Hero's getStatusV2 response carries the current code in either data.code
  // or data.smsCode. The provider replaces this value when a fresh SMS is
  // requested, so the statusUrl always exposes the newest code and never a
  // locally cached response.
  let payload = raw;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch { payload = { raw: payload }; }
  }
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const code = String(data?.code || data?.smsCode || payload?.code || payload?.smsCode || "")
    .match(/\b\d{4,8}\b/)?.[0] || null;
  if (code) {
    return { success: true, status: "success", message: "verification code received", code };
  }
  return { success: true, status: "waiting", message: "waiting for a fresh verification code", code: null };
}

function tigerVerificationResult(raw) {
  // Mirror the script's Tiger parsing: getStatusV2 carries the current code
  // under sms.code (or a plain code/smsCode field), and the legacy getStatus
  // endpoint returns STATUS_OK:<code>:<text>. The statusUrl tries V2 first
  // and falls back to the legacy endpoint when V2 has no code yet, exactly
  // like the direct Tiger flow in the main script, so OTPMailbox always
  // sees the newest code after a fresh-SMS request.
  let payload = raw;
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload); } catch { payload = { raw: payload }; }
  }
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const sms = data?.sms && typeof data.sms === "object" ? data.sms : payload?.sms;
  let code = String(sms?.code || sms?.smsCode || data?.code || data?.smsCode || payload?.code || payload?.smsCode || "")
    .match(/\b\d{4,8}\b/)?.[0] || null;
  if (!code && typeof payload?.raw === "string" && payload.raw.toUpperCase().startsWith("STATUS_OK:")) {
    const candidate = payload.raw.split(":", 3)[1] || "";
    if (/^\d{4,8}$/.test(candidate.trim())) code = candidate.trim();
  }
  if (code) {
    return { success: true, status: "success", message: "verification code received", code };
  }
  return { success: true, status: "waiting", message: "waiting for a fresh verification code", code: null };
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "apple-number-gui", version: "no-server-file-write-1" }));
app.get("/api/config-status", (_req, res) => res.json({
  ok: true,
  providers: { smscode: Boolean(process.env.SMSCODE_TOKEN), hero: Boolean(process.env.HEROSMS_TOKEN), tiger: Boolean(process.env.TIGERSMS_TOKEN) }
}));

app.get("/api/smscode/countries", async (_req, res) => {
  try { res.json(await smscode("/catalog/countries")); } catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/smscode/products", async (req, res) => {
  try {
    const countryId = String(req.query.country_id || "");
    const services = await smscode(`/catalog/services?country_id=${encodeURIComponent(countryId)}`);
    const apple = (services.data || []).find((service) =>
      String(service.code || "").toLowerCase().includes("apple") || String(service.name || "").toLowerCase().includes("apple")
    );
    if (!apple) throw new Error("خدمة Apple غير متاحة لهذه الدولة");
    const q = new URLSearchParams({ country_id: countryId, platform_id: String(apple.id), limit: "10000", sort: "price_asc" });
    const products = await smscodeAt(SMSCODE_V2_BASE, `/catalog/products?${q}`);
    if (Array.isArray(products.data)) {
      products.data = products.data.map((product) => ({ ...product, service_name: apple.name || "Apple", platform_name: apple.name || "Apple" }));
    }
    res.json(products);
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Countries remain compatible with the legacy endpoint; prices use Hero's official API.
app.get("/api/hero/countries", async (_req, res) => {
  try { res.json({ data: JSON.parse(await heroLegacy({ action: "getCountries" })) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/hero/products", async (_req, res) => {
  try {
    res.json(await heroOfficial("/activations/offers/sms"));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

app.post("/api/order", async (req, res) => {
  const { provider, countryId, productId, maxPrice, heroCountry, heroService } = req.body || {};
  try {
    let result;
    let record;
    if (provider === "smscode") {
      if (!countryId || !productId) throw new Error("اختر الدولة ومنتج Apple أولًا");
      result = await smscode("/orders/create", { method: "POST", headers: { "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({
        catalog_product_id: Number(productId), ...(maxPrice ? { max_price: Number(maxPrice) } : {}), quantity: 1
      }) });
      const order = result?.data?.orders?.[0];
      record = { provider, id: order?.id, number: order?.phone_number, createdAt: new Date().toISOString() };
    } else if (provider === "hero") {
      if (!heroCountry || !heroService) throw new Error("اختر الدولة ومنتج Apple أولًا");
      const text = await heroLegacy({ action: "getNumberV2", service: heroService, country: heroCountry, ...(maxPrice ? { maxPrice } : {}) });
      const [status, id, number] = text.split(":");
      if (status !== "ACCESS_NUMBER") throw new Error(text);
      result = { data: { id, phone_number: number, status: "ACTIVE" } };
      record = { provider, id, number, createdAt: new Date().toISOString() };
    } else if (provider === "tiger") {
      const tigerCountry = heroCountry;
      const tigerService = heroService;
      if (!tigerCountry || !tigerService) throw new Error("اختر الدولة ومنتج Apple أولًا");
      const text = await tigerLegacy({ action: "getNumberV2", service: tigerService, country: tigerCountry, ...(maxPrice ? { maxPrice } : {}) });
      let payload = null;
      try { payload = JSON.parse(text); } catch { payload = null; }
      const id = payload?.activationId;
      const number = payload?.phoneNumber;
      if (!id || !number) throw new Error(text);
      result = { data: { id, phone_number: number, status: "ACTIVE" } };
      record = { provider, id, number, createdAt: new Date().toISOString() };
    } else throw new Error("مزود غير صالح");
    const statusUrl = `/api/order/${provider}/${record.id}`;
    record.statusUrl = statusUrl;
    // Vercel's deployed filesystem is read-only. The Windows GUI persists
    // the number and status URL locally in numbers.txt/numbers.json.
    res.json({ ...result, record, statusUrl });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get("/api/order/smscode/:id", async (req, res) => {
  try {
    // The main account script creates SMS Code orders through the v2 API.
    // Query the same v2 order endpoint here; using v1 causes Provider HTTP 400.
    const result = await smscodeAt(SMSCODE_V2_BASE, `/orders/${encodeURIComponent(req.params.id)}`);
    // OTPMailbox must always see the provider's newest state, never a cached
    // response from Vercel, a browser, or an intermediate CDN.
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    res.json(verificationResult(result?.data || result));
  }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/order/hero/:id", async (req, res) => {
  try {
    // Use the same V2 status response that the main script uses, so the
    // relay returns the current Hero code after every fresh-SMS request.
    const result = await heroLegacy({ action: "getStatusV2", id: req.params.id });
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    res.json(heroVerificationResult(result));
  }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/order/tiger/:id", async (req, res) => {
  try {
    // Use the same Tiger status responses that the main script uses, so the
    // relay returns the current Tiger code after every fresh-SMS request.
    // V2 first; when it has no code yet (or returns NOT_FOUND), fall back to
    // the legacy getStatus endpoint (STATUS_OK:<code>:...), mirroring the
    // direct Tiger flow in the main script.
    let result = null;
    let lastError = null;
    try {
      result = await tigerLegacy({ action: "getStatusV2", id: req.params.id });
    } catch (e) {
      lastError = e;
    }
    let parsed = tigerVerificationResult(result);
    if (!parsed.code) {
      try {
        const legacy = await tigerLegacy({ action: "getStatus", id: req.params.id, full_text: "false" });
        const legacyParsed = tigerVerificationResult(legacy);
        if (legacyParsed.code) parsed = legacyParsed;
      } catch (e) {
        lastError = lastError || e;
      }
    }
    if (!parsed.code && lastError && !result) throw lastError;
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });
    res.json(parsed);
  }
  catch (e) { res.status(502).json({ error: e.message }); }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

if (process.env.NODE_ENV !== "production") app.listen(PORT, "0.0.0.0", () => console.log(`Apple GUI listening on :${PORT}`));
export default app;
