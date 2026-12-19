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
  return provider === "hero" ? process.env.HEROSMS_TOKEN : process.env.SMSCODE_TOKEN;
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

async function heroOfficial(pathname, options = {}) {
  const token = requireToken("hero");
  return json(await fetch(`${HERO_BASE}/api/v1${pathname}`, {
    ...options,
    headers: { Authorization: `ApiKey ${token}`, Accept: "application/json", ...(options.headers || {}) }
  }));
}

function verificationResult(order) {
  const source = [order?.otp_code, order?.otp_message_decoded, order?.otp_message].filter(Boolean).join(" ");
  const code = order?.otp_code || source.match(/\b\d{4,8}\b/)?.[0] || null;
  const receivedAt = order?.otp_received_at ? Date.parse(order.otp_received_at) : NaN;
  const ageMs = Number.isFinite(receivedAt) ? Date.now() - receivedAt : 0;
  // Keep the link reusable: hide a previously delivered code after 60 seconds.
  if (code && ageMs >= 0 && ageMs <= 60_000) {
    return { success: true, status: "success", message: "verification code received", code };
  }
  return { success: true, status: "waiting", message: "waiting verification code", code: null };
}

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "apple-number-gui", version: "no-server-file-write-1" }));
app.get("/api/config-status", (_req, res) => res.json({
  ok: true,
  providers: { smscode: Boolean(process.env.SMSCODE_TOKEN), hero: Boolean(process.env.HEROSMS_TOKEN) }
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
    res.json(verificationResult(result?.data || result));
  }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.get("/api/order/hero/:id", async (req, res) => {
  try { res.json({ data: await heroLegacy({ action: "getStatus", id: req.params.id }) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));

if (process.env.NODE_ENV !== "production") app.listen(PORT, "0.0.0.0", () => console.log(`Apple GUI listening on :${PORT}`));
export default app;
