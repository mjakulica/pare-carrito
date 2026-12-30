// Pare Carrito SAS - API autoalojada (Node.js + Express + PostgreSQL)
// Usuarios reales con bcrypt, JWT, permisos por endpoint, espejo relacional
// para reportes pesados en SQL y exportaciones masivas.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { billingConfig, nowArt, computeDueInvoices, runBilling, regeneratePdf, emitCreditNote, creditNoteTypeFor } = require("./billing");
const { controlDailySummary, controlPaymentChecks, parseBankText, parseBankJson } = require("./control");
const { repairAccounting, repairSummary, isOpeningRow, alignChangedOrderSaldos } = require("./dataRepair");
const { matchClients, phoneSuggestions, groupSuggestions, chatSuggestions, normalizeArPhone } = require("./whatsappInbox");
const { dailySalesSummary, dailySalesHtml, dailySalesLine, archiveEmailHtml } = require("./dailyReport");
const { syncSheetsFromStateDiff, pushPrecio } = require("./sheetsSync");

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL || "postgres://parecarrito:parecarrito@localhost:5432/parecarrito";
const JWT_SECRET = process.env.JWT_SECRET || "";
const JWT_EXPIRES = process.env.JWT_EXPIRES || "12h";
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, "..", "uploads");
const ADMIN_USERNAME = process.env.ADMIN_USERNAME || "gerente";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "gerente123";
const STATE_HISTORY_KEEP = Number(process.env.STATE_HISTORY_KEEP || 30);
const MOONSHOT_API_KEY = process.env.MOONSHOT_API_KEY || "";
const MOONSHOT_API_URL = (process.env.MOONSHOT_API_URL || "https://api.moonshot.ai/v1/chat/completions").trim();
const MOONSHOT_MODEL = process.env.MOONSHOT_MODEL || "kimi-k2.7";
const MOONSHOT_VISION_MODEL = process.env.MOONSHOT_VISION_MODEL || "kimi-k3.1-pro";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const OPENROUTER_API_URL = (process.env.OPENROUTER_API_URL || "https://openrouter.ai/api/v1/chat/completions").trim();
const OPENROUTER_VISION_MODEL = process.env.OPENROUTER_VISION_MODEL || "openai/gpt-4o-mini";
// Google Cloud Vision - DOCUMENT_TEXT_DETECTION (mejor para texto manuscrito). Se autentica con
// API key (?key=). Endpoint: POST /v1/images:annotate. Devuelve fullTextAnnotation.text.
const GOOGLE_VISION_API_KEY = process.env.GOOGLE_VISION_API_KEY || "";
const GOOGLE_VISION_URL = (process.env.GOOGLE_VISION_URL || "https://vision.googleapis.com/v1/images:annotate").trim();
const GOOGLE_VISION_LANG = (process.env.GOOGLE_VISION_LANG || "es-t-i0-handwrit").trim();

if (!JWT_SECRET) {
  console.error("FALTA JWT_SECRET en las variables de entorno. Genere uno con: openssl rand -hex 32");
  process.exit(1);
}

const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");

let mailTransport = null;
function getMailTransport() {
  if (mailTransport !== null) return mailTransport;
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
    mailTransport = false;
    return mailTransport;
  }
  try {
    const nodemailer = require("nodemailer");
    mailTransport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });
  } catch {
    mailTransport = false;
  }
  return mailTransport;
}

function whatsappOff(settings) {
  return !!process.env.WHATSAPP_DISABLED || (settings && settings.whatsappEnabled === false);
}
async function sendMail(to, subject, html, attachments) {
  if (process.env.MAILING_DISABLED) {
    console.log("[mail deshabilitado por MAILING_DISABLED] Para:", to, "| Asunto:", subject);
    return false;
  }
  const transport = getMailTransport();
  if (!transport) {
    console.log("[mail desactivado] Para:", to, "| Asunto:", subject, attachments && attachments.length ? "| Adjuntos: " + attachments.length : "");
    return false;
  }
  try {
    const message = { from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, html };
    if (Array.isArray(attachments) && attachments.length) message.attachments = attachments;
    await transport.sendMail(message);
    return true;
  } catch (error) {
    console.error("Error enviando mail a", to, ":", error.message);
    return false;
  }
}

function billingMoney(value) {
  return "$" + Number(value || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function buildBillingDetailPdf(client, entry, orders) {
  return new Promise((resolve, reject) => {
    let PDFDocument;
    try {
      PDFDocument = require("pdfkit");
    } catch (e) {
      return reject(new Error("pdfkit no instalado: " + e.message));
    }
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.fontSize(16).text("Pare Carrito SAS", { align: "left" });
    doc.fontSize(12).fillColor("#444").text("Detalle de pedidos facturados");
    doc.moveDown(0.4).fillColor("#000").fontSize(10);
    doc.text(`${client.id || ""} - ${client.name || ""}${client.legalName ? " - " + client.legalName : ""}`);
    if (client.cuit) doc.text("CUIT: " + client.cuit);
    doc.text(`Periodo: ${entry.from} a ${entry.to}  (${orders.length} pedidos)`);
    if (entry.numero) doc.text("Comprobante: " + entry.numero + (entry.cae ? "  CAE " + entry.cae : ""));
    doc.moveDown(0.6);

    orders.forEach((order) => {
      const orderTotal = Number(order.totalAmount || 0);
      const orderIva = Number(order.ivaAmount || 0);
      doc.fontSize(10).fillColor("#17228a").text(`${order.date}  -  Pedido ${order.id}`);
      doc.fillColor("#000").fontSize(9);
      (order.items || []).forEach((item) => {
        const qty = Number(item.quantity || 0);
        const imp = Number(item.totalWithIva != null ? item.totalWithIva : (item.subtotal || 0));
        const name = item.productName + (item.note ? " (" + item.note + ")" : "");
        doc.text(`    ${name}   x${qty}   ${billingMoney(item.unitPrice)}   =   ${billingMoney(imp)}`);
      });
      doc.fillColor("#444").text(`    Total pedido: ${billingMoney(orderTotal)}   (IVA ${billingMoney(orderIva)})`, { align: "right" });
      doc.fillColor("#000").moveDown(0.4);
    });

    doc.moveDown(0.4);
    doc.fontSize(11).text(`Neto: ${billingMoney(entry.neto)}     IVA: ${billingMoney(entry.iva)}     Total: ${billingMoney(entry.total)}`, { align: "right" });
    doc.end();
  });
}

async function fetchPdfAttachment(url, filename) {
  if (!url) return null;
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const ab = await r.arrayBuffer();
    return { filename, content: Buffer.from(ab), contentType: "application/pdf" };
  } catch (e) {
    console.warn("No se pudo descargar la factura PDF:", e.message);
    return null;
  }
}

async function emailBillingResults(results) {
  try { const r = await pool.query("SELECT data->'appSettings'->>'mailingEnabled' AS m FROM app_state WHERE id = 'main'"); if (r.rows[0] && r.rows[0].m === "false") { console.log("[mail] facturacion desactivada por configuracion"); return; } } catch (e) { /* ignore */ }
  const entries = (results || []).filter((e) => e && e.status === "ok" && String(e.freq || "") !== "diaria" && e.email);
  if (!entries.length) return;
  const stateRow = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  const data = stateRow.rows.length ? stateRow.rows[0].data : { clients: [], orders: [] };
  const clientsById = {};
  (data.clients || []).forEach((c) => { clientsById[c.id] = c; });
  const ordersById = {};
  (data.orders || []).forEach((o) => { ordersById[o.id] = o; });
  for (const entry of entries) {
    try {
      const client = clientsById[entry.clientId] || { id: entry.clientId, name: entry.clientName };
      const orders = (entry.orderIds || []).map((id) => ordersById[id]).filter(Boolean);
      const attachments = [];
      try {
        const pdf = await buildBillingDetailPdf(client, entry, orders);
        attachments.push({ filename: `detalle-${entry.clientId}-${entry.from}_${entry.to}.pdf`, content: pdf, contentType: "application/pdf" });
      } catch (e) {
        console.error("No se pudo generar el PDF de detalle:", e.message);
      }
      const facturaUrls = entry.pdf
        ? [entry.pdf]
        : (Array.isArray(entry.partials) ? entry.partials.map((p) => p.pdf).filter(Boolean) : []);
      for (let i = 0; i < facturaUrls.length; i += 1) {
        const att = await fetchPdfAttachment(facturaUrls[i], `factura-${entry.numero || entry.clientId}-${i + 1}.pdf`);
        if (att) attachments.push(att);
      }
      const html = `<p>Hola,</p>
        <p>Adjuntamos el detalle de los pedidos facturados del período <strong>${entry.from}</strong> a <strong>${entry.to}</strong> (${(entry.orderIds || []).length} pedidos) junto con la factura correspondiente.</p>
        <p>Total: <strong>${billingMoney(entry.total)}</strong> (IVA ${billingMoney(entry.iva)}).</p>
        ${facturaUrls.length ? `<p>Factura: <a href="${facturaUrls[0]}">ver PDF</a></p>` : ""}
        <p>Pare Carrito SAS</p>`;
      await sendMail(entry.email, `Factura y detalle de pedidos ${entry.from} - ${entry.to}`, html, attachments);
    } catch (e) {
      console.error("Fallo el envío de detalle de facturación a", entry.email, ":", e.message);
    }
  }
}

const pool = new Pool({ connectionString: DATABASE_URL });
const app = express();
app.use(express.json({ limit: "80mb" }));
app.disable("x-powered-by");

// ---------- CORS ----------
app.use((req, res, next) => {
  res.set("access-control-allow-origin", ALLOWED_ORIGIN);
  res.set("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.set("access-control-allow-headers", "content-type,authorization,x-file-name");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});

// ---------- Autenticacion / permisos ----------
function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function escapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function signToken(user) {
  return jwt.sign({ sub: user.id, username: user.username, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: JWT_EXPIRES });
}

// Version de la app de cada navegador. Las versiones nuevas mandan el encabezado x-app-version;
// las anteriores a la v42 no lo mandan y quedan como "anterior a v42".
const deviceVersionSeen = new Map();
function describeDevice(ua) {
  const s = String(ua || "");
  const so = /iPhone|iPad/.test(s) ? "iPhone" : /Android/.test(s) ? "Android" : /Windows/.test(s) ? "Windows" : /Mac OS/.test(s) ? "Mac" : /Linux/.test(s) ? "Linux" : "Otro";
  const nav = /Edg\//.test(s) ? "Edge" : /CriOS|Chrome\//.test(s) ? "Chrome" : /FxiOS|Firefox\//.test(s) ? "Firefox" : /Safari\//.test(s) ? "Safari" : "Navegador";
  return so + " " + nav;
}
function recordDeviceVersion(req) {
  try {
    const user = req.user && req.user.username;
    if (!user || req.user.role === "customer") return;
    const version = String(req.headers["x-app-version"] || "anterior a v42").slice(0, 30);
    const device = String(req.headers["x-device-id"] || describeDevice(req.headers["user-agent"])).slice(0, 80);
    const key = user + "|" + device;
    const prev = deviceVersionSeen.get(key);
    if (prev && prev.version === version && Date.now() - prev.at < 60000) return;
    deviceVersionSeen.set(key, { version, at: Date.now() });
    pool.query(
      "INSERT INTO device_versions (username, device, app_version, last_seen) VALUES ($1,$2,$3,now()) ON CONFLICT (username, device) DO UPDATE SET app_version = EXCLUDED.app_version, last_seen = now()",
      [user, device, version]
    ).catch(() => {});
  } catch (e) { /* nunca frena el pedido */ }
}

function authenticate(req, res, next) {
  const header = String(req.headers.authorization || "");
  const token = header.replace(/^Bearer\s+/i, "").trim();
  if (!token) return res.status(401).json({ error: "Falta el token. Inicie sesión en /auth/login." });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Token inválido o vencido. Vuelva a iniciar sesión." });
  }
  // El revisor de Meta solo puede usar la demo de WhatsApp: cualquier otra ruta se rechaza aca,
  // asi ningun dato del sistema le llega aunque la ruta no pida un rol.
  if (req.user.role === REVIEWER_ROLE) {
    if (!REVIEWER_PATHS.has(req.path)) return res.status(403).json({ error: "Esta cuenta de revisión solo puede usar la demo de WhatsApp." });
    return reviewerStillValid(req.user.sub)
      .then((valido) => (valido ? next() : res.status(401).json({ error: "El acceso de revisión venció o fue desactivado." })))
      .catch(() => res.status(503).json({ error: "No se pudo verificar el acceso." }));
  }
  recordDeviceVersion(req);
  next();
}

// ---------- Revisor de Meta ----------
const REVIEWER_ROLE = "revisor";
const REVIEWER_USER_ID = "USR-REVISOR-META";
const REVIEWER_USERNAME = "revisor.meta";
const REVIEWER_PATHS = new Set(["/revisor/info", "/revisor/test", "/revisor/templates"]);

async function reviewerStillValid(userId) {
  const { rows } = await pool.query("SELECT u.is_active, r.expires_at FROM users u JOIN reviewer_access r ON r.user_id = u.id WHERE u.id = $1", [String(userId || "")]);
  return !!(rows[0] && rows[0].is_active && new Date(rows[0].expires_at).getTime() > Date.now());
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: "Permisos insuficientes para esta operación (requiere: " + roles.join(", ") + ")." });
    }
    next();
  };
}

function parseImageDataUrl(value) {
  const text = String(value || "");
  const match = text.match(/^data:(image\/(?:png|jpe?g|webp));base64,([a-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const normalized = match[2].replace(/\s/g, "");
  return {
    mimeType: match[1].toLowerCase(),
    base64: normalized,
    byteLength: Buffer.byteLength(normalized, "base64"),
    dataUrl: "data:" + match[1].toLowerCase() + ";base64," + normalized
  };
}

function sanitizeExternalApiError(detail) {
  const text = String(detail || "").trim();
  if (!text) return "";
  if (/insufficient balance|recharge|billing|suspended/i.test(text)) {
    return "la cuenta no tiene saldo o el plan esta suspendido; revise la facturacion de Moonshot/Kimi.";
  }
  if (/model/i.test(text) && /not|invalid|support|exist|found/i.test(text)) {
    return "el modelo configurado no esta disponible para OCR de imagen.";
  }
  if (/unauthorized|invalid api key|authentication|auth/i.test(text)) {
    return "la API key no fue aceptada por Moonshot/Kimi.";
  }
  if (/rate limit|too many requests/i.test(text)) {
    return "se alcanzo el limite temporal de uso de la API.";
  }
  return text
    .replace(/sk-[A-Za-z0-9._-]+/g, "[redactado]")
    .replace(/ak-[A-Za-z0-9._-]+/g, "[redactado]")
    .replace(/org-[A-Za-z0-9._-]+/g, "[redactado]")
    .slice(0, 240);
}

// ---------- Rutas publicas ----------
// Navegadores vistos en los ultimos 3 dias con su version (solo gerente/admin).
// Problemas que reporta la app desde cada dispositivo (errores, cambios que no se pudieron guardar).
// Solo se anotan en el log del servidor: docker compose logs api | grep "\[dispositivo\]".
const clientLogCounts = new Map();
app.post("/client-log", authenticate, (req, res) => {
  const user = String((req.user && req.user.username) || "?");
  const hora = new Date().toISOString().slice(0, 13);
  const clave = user + "|" + hora;
  const n = (clientLogCounts.get(clave) || 0) + 1;
  clientLogCounts.set(clave, n);
  if (clientLogCounts.size > 500) clientLogCounts.clear();
  if (n <= 60) {
    const b = req.body || {};
    const corto = (v, max) => String(v || "").replace(/\s+/g, " ").slice(0, max);
    console.warn("[dispositivo] " + user + " " + corto(req.get("x-device-id"), 40) + " " + corto(req.get("x-app-version"), 10)
      + " " + corto(b.route, 40) + " " + corto(b.kind, 30) + ": " + corto(b.message, 500) + (b.detail ? " | " + corto(b.detail, 800) : ""));
  }
  res.status(204).end();
});

app.get("/devices/versions", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query("SELECT username, device, app_version, last_seen FROM device_versions WHERE last_seen > now() - interval '3 days' ORDER BY last_seen DESC");
  res.json({ devices: rows.map((r) => ({ username: r.username, device: r.device, version: r.app_version, lastSeen: r.last_seen.toISOString() })) });
});

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, app: "Pare Carrito SAS", db: "ok", time: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ ok: false, db: "error", detail: error.message });
  }
});

const loginAttempts = new Map(); // clave: usuario|ip -> { count, blockedUntil }
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

function loginAttemptKey(req, username) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  return String(username).toLowerCase() + "|" + ip;
}

app.post("/auth/login", async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: "Envíe usuario y contraseña." });
  const attemptKey = loginAttemptKey(req, username);
  const attempt = loginAttempts.get(attemptKey);
  if (attempt && attempt.blockedUntil && attempt.blockedUntil > Date.now()) {
    const minutes = Math.ceil((attempt.blockedUntil - Date.now()) / 60000);
    return res.status(429).json({ error: "Demasiados intentos fallidos. Espere " + minutes + " minuto(s) y vuelva a intentar." });
  }
  const { rows } = await pool.query(
    "SELECT * FROM users WHERE (lower(username) = lower($1) OR lower(email) = lower($1))",
    [String(username).trim()]
  );
  const user = rows[0];
  if (!user || !user.password_hash || !(await bcrypt.compare(String(password), user.password_hash))) {
    // Solo cuentan contraseñas distintas: un equipo que reintenta sola la misma clave vieja no tiene que
    // bloquear al usuario en todos los demas equipos. Adivinar claves sigue limitado a 5 intentos.
    const previous = loginAttempts.get(attemptKey) || { count: 0 };
    const tried = crypto.createHash("sha256").update(String(password)).digest("hex");
    previous.tried = previous.tried || new Set();
    if (previous.tried.has(tried)) {
      loginAttempts.set(attemptKey, previous);
      return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
    }
    previous.tried.add(tried);
    previous.count += 1;
    if (previous.count >= LOGIN_MAX_ATTEMPTS) {
      previous.blockedUntil = Date.now() + LOGIN_BLOCK_MS;
      previous.count = 0;
      previous.tried = new Set();
    }
    loginAttempts.set(attemptKey, previous);
    return res.status(401).json({ error: "Usuario o contraseña incorrectos." });
  }
  loginAttempts.delete(attemptKey);
  if (user.role === REVIEWER_ROLE) {
    if (!user.is_active || !(await reviewerStillValid(user.id).catch(() => false))) return res.status(403).json({ error: "Este acceso de revisión venció o fue desactivado." });
    await pool.query("UPDATE reviewer_access SET last_login_at = now() WHERE user_id = $1", [user.id]).catch(() => {});
    return res.json({ token: jwt.sign({ sub: user.id, username: user.username, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: "4h" }), role: user.role, name: user.name, username: user.username, expiresIn: "4h", defaultPassword: false });
  }
  if (!user.is_active) {
    return res.status(403).json({ error: "Su cuenta queda pendiente de aprobación, por favor comunicarse con administración para empezar a trabajar con nosotros.", pending: true });
  }
  // La web ya no ve las contraseñas: el aviso de "use una contraseña propia" lo decide el servidor.
  const defaultPassword = ["manager", "admin", "employee", "contador"].includes(user.role) && DEFAULT_PASSWORDS.includes(String(password));
  res.json({ token: signToken(user), role: user.role, name: user.name, username: user.username, expiresIn: JWT_EXPIRES, defaultPassword });
});

// Vincular otra cuenta de cliente (Configuracion del cliente): se verifica la contraseña de esa
// cuenta en el servidor, ya que la web no tiene las contraseñas.
app.post("/auth/link-account", authenticate, requireRole("customer", "example"), async (req, res) => {
  const username = String((req.body && req.body.username) || "").trim().toLowerCase();
  const password = String((req.body && req.body.password) || "");
  const unlinkClientId = String((req.body && req.body.unlinkClientId) || "");
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const stateRow = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    const data = stateRow.rows.length ? stateRow.rows[0].data || {} : {};
    const yo = (data.users || []).find((u) => u && String(u.id) === String(req.user.sub));
    if (!yo) { await clientDb.query("ROLLBACK"); return res.status(404).json({ error: "Usuario no encontrado." }); }
    let ids = Array.from(new Set([...(yo.linkedClientIds || []), yo.clientId].filter(Boolean)));
    if (unlinkClientId) {
      if (unlinkClientId === yo.clientId) { await clientDb.query("ROLLBACK"); return res.status(400).json({ error: "No se puede desvincular la cuenta principal." }); }
      ids = ids.filter((id) => id !== unlinkClientId);
    } else {
      const { rows } = await clientDb.query("SELECT * FROM users WHERE role = 'customer' AND lower(username) = $1", [username]);
      const otro = rows[0];
      if (!otro || !otro.password_hash || !otro.client_id || !(await bcrypt.compare(password, otro.password_hash))) {
        await clientDb.query("ROLLBACK");
        return res.status(400).json({ error: "Usuario o contraseña de la cuenta vinculada incorrectos." });
      }
      ids = Array.from(new Set([...ids, otro.client_id]));
    }
    yo.linkedClientIds = ids;
    yo.updatedAt = new Date().toISOString();
    await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = $2 WHERE id = 'main'", [data, req.user.username]);
    await clientDb.query("UPDATE users SET linked_client_ids = $1, updated_at = now() WHERE id = $2", [JSON.stringify(ids), yo.id]);
    await clientDb.query("COMMIT");
    res.json({ ok: true, linkedClientIds: ids });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("auth/link-account:", error.message);
    res.status(500).json({ error: "No se pudo vincular la cuenta." });
  } finally {
    clientDb.release();
  }
});

// ---------- Registro de clientes y recuperación de contraseña ----------
const INVOICE_TYPES = ["Sin Factura", "Factura A", "Factura B"];

app.post("/auth/register", async (req, res) => {
  const b = req.body || {};
  const required = { username: "nombre de usuario", password: "contraseña", localName: "nombre del local", address: "dirección", email: "correo electrónico", openingTime: "horario de apertura", maxDeliveryTime: "horario máximo de entrega", phone: "teléfono", zone: "zona", invoiceType: "tipo de factura" };
  for (const [key, label] of Object.entries(required)) {
    if (!String(b[key] || "").trim()) return res.status(400).json({ error: "Falta el campo obligatorio: " + label + "." });
  }
  if (!INVOICE_TYPES.includes(b.invoiceType)) return res.status(400).json({ error: "Tipo de factura inválido." });
  const needsInvoice = b.invoiceType !== "Sin Factura";
  if (needsInvoice && !String(b.cuit || "").trim()) return res.status(400).json({ error: "Falta el campo obligatorio: CUIT." });
  if (String(b.password).length < 6) return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres." });
  const username = String(b.username).trim().toLowerCase();
  const taken = await pool.query("SELECT 1 FROM users WHERE lower(username) = $1", [username]);
  if (taken.rows.length) return res.status(409).json({ error: "Ese nombre de usuario ya existe. Elija otro." });

  const stateRow = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  if (!stateRow.rows.length) return res.status(503).json({ error: "El sistema todavía no fue inicializado por el negocio." });
  const data = stateRow.rows[0].data;
  data.clients = Array.isArray(data.clients) ? data.clients : [];
  data.users = Array.isArray(data.users) ? data.users : [];
  if (data.users.some((u) => String(u.username || "").toLowerCase() === username)) {
    return res.status(409).json({ error: "Ese nombre de usuario ya existe. Elija otro." });
  }
  let nextNum = 1;
  data.clients.forEach((c) => {
    const n = Number(c.id);
    if (Number.isFinite(n) && n >= nextNum) nextNum = n + 1;
  });
  const clientId = String(nextNum).padStart(3, "0");
  const client = {
    id: clientId, name: String(b.localName).trim(), address: String(b.address).trim(), phone: String(b.phone).trim(),
    email: String(b.email).trim(), billingEmail: String(b.billingEmail || "").trim(), contactName: "",
    paymentType: "cuenta_corriente", priceTier: needsInvoice ? "con_factura" : "general", priceAdjustmentPct: 0,
    needsInvoice, cuit: needsInvoice ? String(b.cuit).trim() : "", legalName: String(b.localName).trim(), invoiceType: b.invoiceType,
    invoiceFrequency: "mensual", zone: String(b.zone).trim(), openingTime: String(b.openingTime).trim(),
    maxDeliveryTime: String(b.maxDeliveryTime).trim(), vehicleId: "", isActive: true,
    notes: String(b.notes || "").trim()
  };
  const user = {
    id: "USR-REG-" + Date.now(), name: client.name, username, role: "customer", passwordSetAt: new Date().toISOString(),
    clientId, linkedClientIds: [clientId], email: client.email, phone: client.phone,
    isActive: false, pendingApproval: true, registeredAt: new Date().toISOString()
  };
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    // Se vuelve a leer el estado BLOQUEADO y se agrega sobre esa version: la copia de arriba solo
    // sirve para validar. Escribirla entera podia pisar lo que otro dispositivo guardo en el medio.
    const fresh = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    const current = fresh.rows.length ? fresh.rows[0].data : data;
    current.clients = Array.isArray(current.clients) ? current.clients : [];
    current.users = Array.isArray(current.users) ? current.users : [];
    let freshNum = 1;
    current.clients.forEach((c) => {
      const n = Number(c.id);
      if (Number.isFinite(n) && n >= freshNum) freshNum = n + 1;
    });
    client.id = String(freshNum).padStart(3, "0");
    user.clientId = client.id;
    user.linkedClientIds = [client.id];
    current.clients.push(client);
    current.users.push(user);
    await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'registro-web' WHERE id = 'main'", [current]);
    await clientDb.query("INSERT INTO state_history (data, updated_by) VALUES ($1, 'registro-web')", [current]);
    await syncUsersFromState(clientDb, { users: [user] }, new Map([[String(user.id), String(b.password)]]));
    await clientDb.query("COMMIT");
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("registro:", error);
    return res.status(500).json({ error: "No se pudo completar el registro: " + error.message });
  } finally {
    clientDb.release();
  }
  sendMail(client.email, "Registro recibido - Pare Carrito SAS",
    `<p>Hola ${client.name},</p><p>Recibimos su registro en Pare Carrito SAS. Su cuenta (usuario <strong>${username}</strong>) queda <strong>pendiente de aprobación</strong>: administración la revisara a la brevedad y le avisaremos cuando este activa.</p><p>Ante cualquier consulta, escribanos por WhatsApp al +54 9 387 456 6725.</p>`);
  const admins = await pool.query("SELECT email FROM users WHERE role IN ('manager','admin') AND email <> '' AND is_active = TRUE");
  for (const row of admins.rows) {
    sendMail(row.email, "Nuevo registro de cliente pendiente de aprobación",
      `<p>Se registro un nuevo cliente:</p><ul><li>Local: <strong>${client.name}</strong></li><li>Usuario: ${username}</li><li>Zona: ${client.zone}</li><li>Telefono: ${client.phone}</li><li>CUIT: ${client.cuit}</li><li>Factura: ${client.invoiceType}</li></ul><p>Para aprobarlo: ingrese al sistema → página <strong>Usuarios</strong> → activar la cuenta.</p>`);
  }
  res.status(201).json({ ok: true, pending: true, clientId: client.id });
});

app.post("/clients/activation-email", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const to = String((req.body && req.body.email) || "").trim();
  const name = String((req.body && req.body.name) || "").trim();
  if (!to) return res.status(400).json({ error: "Falta el email del cliente." });
  const sent = await sendMail(to, "Cuenta activada - Pare Carrito SAS",
    `<p>Hola ${name || "cliente"},</p><p>Buenas noticias: su cuenta en Pare Carrito SAS ya esta <strong>activada</strong>. Ya puede ingresar y realizarnos su primer pedido.</p><p>Ante cualquier consulta, escribanos por WhatsApp al +54 9 387 456 6725.</p>`);
  return res.json({ ok: true, sent });
});

// Notificacion de bienvenida al crear un usuario desde el ERP (manager/admin)
app.post("/auth/welcome", async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || "").trim();
  if (!email) return res.status(400).json({ error: "Falta el correo electrónico." });
  const name = String(b.name || "").trim();
  const username = String(b.username || "").trim();
  const password = String(b.password || "");
  const isActive = b.isActive === true;
  const link = PUBLIC_URL || "";
  const statusText = isActive
    ? "<p>Su cuenta ya esta <strong>activa</strong> y puede ingresar.</p>"
    : "<p>Su cuenta queda <strong>pendiente de aprobación</strong>: administración la revisara a la brevedad y le avisaremos cuando este activa.</p>";
  const sent = await sendMail(email, "Bienvenido/a a Pare Carrito SAS",
    `<p>Hola ${name || username},</p>` +
    `<p>Le informamos que se creo su usuario en el sistema de Pare Carrito SAS.</p>` +
    `<ul><li><strong>Usuario:</strong> ${escapeHtml(username)}</li><li><strong>Contraseña:</strong> ${escapeHtml(password)}</li></ul>` +
    `${statusText}<p>Para ingresar: <a href="${escapeHtml(link)}">${escapeHtml(link) || "Pare Carrito SAS"}</a></p>` +
    `<p>Ante cualquier consulta, escribanos por WhatsApp al +54 9 387 456 6725.</p>`);
  res.json({ ok: sent });
});

app.post("/auth/recover", async (req, res) => {
  const identifier = String((req.body || {}).usernameOrEmail || "").trim().toLowerCase();
  if (!identifier) return res.status(400).json({ error: "Indique su usuario o correo electrónico." });
  const { rows } = await pool.query("SELECT * FROM users WHERE lower(username) = $1 OR lower(email) = $1", [identifier]);
  const user = rows[0];
  if (user && user.email) {
    const token = crypto.randomBytes(24).toString("hex");
    await pool.query("INSERT INTO password_resets (token, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [token, user.id]);
    const link = (PUBLIC_URL || "") + "/#/restablecer/" + token;
    sendMail(user.email, "Recuperar contraseña - Pare Carrito SAS",
      `<p>Hola ${user.name},</p><p>Para crear una nueva contraseña haga clic en este enlace (válido por 1 hora):</p><p><a href="${link}">${link}</a></p><p>Si usted no pidió este cambio, ignore este correo.</p>`);
  }
  res.json({ ok: true, message: "Si el usuario existe y tiene correo registrado, le envíamos las instrucciones." });
});

// Datos propios desde Configuracion (cualquier rol): nombre, correo, telefono y contraseña. Va directo
// al servidor y actualiza a la vez el usuario del estado y el de la tabla de acceso. Antes se cambiaba
// solo en el dispositivo: el cliente no sincroniza usuarios, y para el equipo el cambio se perdia si
// otro dispositivo habia guardado justo antes (el parche desactualizado no modifica usuarios).
app.post("/auth/profile", authenticate, async (req, res) => {
  const b = req.body || {};
  const userId = String(req.user.sub || "");
  const newPassword = b.newPassword == null ? "" : String(b.newPassword);
  if (newPassword && newPassword.length < 6) return res.status(400).json({ error: "La contraseña nueva debe tener al menos 6 caracteres." });
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const acceso = await clientDb.query("SELECT id, password_hash FROM users WHERE id = $1 FOR UPDATE", [userId]);
    if (!acceso.rows.length) { await clientDb.query("ROLLBACK"); return res.status(404).json({ error: "Usuario no encontrado." }); }
    if (newPassword) {
      const actualOk = acceso.rows[0].password_hash && await bcrypt.compare(String(b.currentPassword || ""), acceso.rows[0].password_hash);
      if (!actualOk) { await clientDb.query("ROLLBACK"); return res.status(400).json({ error: "La contraseña actual no es correcta." }); }
    }
    const stateRow = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    const data = stateRow.rows.length ? stateRow.rows[0].data || {} : {};
    const stateUser = (data.users || []).find((u) => u && String(u.id) === userId);
    const cambios = {};
    if (typeof b.name === "string" && b.name.trim()) cambios.name = b.name.trim().slice(0, 120);
    if (typeof b.email === "string") cambios.email = b.email.trim().slice(0, 160);
    if (typeof b.phone === "string") cambios.phone = b.phone.trim().slice(0, 40);
    if (cambios.email && stateUser) {
      const otro = (data.users || []).find((u) => u && String(u.id) !== userId && String(u.email || "").toLowerCase() === cambios.email.toLowerCase() && !(u.role === "customer" && stateUser.role === "customer"));
      if (otro) { await clientDb.query("ROLLBACK"); return res.status(400).json({ error: "Ese correo ya esta usado por otro usuario." }); }
    }
    if (stateUser) {
      delete stateUser.password;
      if (newPassword) cambios.passwordSetAt = new Date().toISOString();
      Object.assign(stateUser, cambios, { updatedAt: new Date().toISOString() });
      await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = $2 WHERE id = 'main'", [data, req.user.username]);
    }
    if (newPassword) {
      const hash = await bcrypt.hash(newPassword, 10);
      await clientDb.query("UPDATE users SET password_hash = $1, password_fingerprint = $2, updated_at = now() WHERE id = $3", [hash, fingerprint(newPassword), userId]);
    }
    if (cambios.name || cambios.email !== undefined) {
      await clientDb.query("UPDATE users SET name = COALESCE($1, name), email = COALESCE($2, email), updated_at = now() WHERE id = $3", [cambios.name || null, cambios.email !== undefined ? cambios.email : null, userId]);
    }
    await clientDb.query("COMMIT");
    res.json({ ok: true, passwordChanged: !!newPassword, user: stateUser ? { id: stateUser.id, name: stateUser.name, email: stateUser.email || "", phone: stateUser.phone || "" } : null });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("auth/profile:", error.message);
    res.status(500).json({ error: "No se pudieron guardar los datos." });
  } finally {
    clientDb.release();
  }
});

app.post("/auth/reset", async (req, res) => {
  const { token, password } = req.body || {};
  if (!token || !password) return res.status(400).json({ error: "Faltan datos." });
  if (String(password).length < 6) return res.status(400).json({ error: "La contraseña debe tener al menos 6 caracteres." });
  const { rows } = await pool.query("SELECT * FROM password_resets WHERE token = $1 AND used = FALSE AND expires_at > now()", [token]);
  const reset = rows[0];
  if (!reset) return res.status(400).json({ error: "El enlace es inválido o ya venció. Pida uno nuevo desde Me olvidé la contraseña." });
  const hash = await bcrypt.hash(String(password), 10);
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    await clientDb.query("UPDATE users SET password_hash = $1, password_fingerprint = $2, updated_at = now() WHERE id = $3", [hash, fingerprint(password), reset.user_id]);
    await clientDb.query("UPDATE password_resets SET used = TRUE WHERE token = $1", [token]);
    const stateRow = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (stateRow.rows.length) {
      const data = stateRow.rows[0].data;
      const stateUser = (data.users || []).find((u) => u.id === reset.user_id);
      if (stateUser) {
        delete stateUser.password;
        stateUser.passwordSetAt = new Date().toISOString();
        await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'reset-password' WHERE id = 'main'", [data]);
      }
    }
    await clientDb.query("COMMIT");
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    return res.status(500).json({ error: "No se pudo cambiar la contraseña: " + error.message });
  } finally {
    clientDb.release();
  }
  res.json({ ok: true });
});

// ---------- Estado del ERP (sincronización) ----------
const STATE_READ_ROLES = ["manager", "admin", "employee", "contador", "proveedor"];
const SYNC_ROLES = ["manager", "admin", "contador"];
const PATCH_SYNC_ROLES = ["manager", "admin", "employee", "contador", "proveedor"];
const EMPLOYEE_STALE_PATCH_ARRAY_KEYS = new Set([
  "orders", "remitos", "saldos", "purchases", "payments", "caja",
  "providerLedger", "providerPayments", "clientTransfers", "vendorLedger",
  "attendance", "employeePayments", "employeeReimbursements", "performanceAdjustments",
  "replacements", "stockMovements", "cashClosings"
]);
const HISTORY_KEYS = ["productListPriceHistory", "productSalesQuantityHistory", "productPurchaseHistory"];
const ARRAY_PATCH_KEYS = [
  "orders", "deletedOrders", "exampleOrders", "remitos", "saldos", "purchases", "payments", "caja",
  "providerLedger", "providerPayments", "clientTransfers", "vendorLedger",
  "attendance", "employeePayments", "employeeReimbursements", "performanceAdjustments",
  "clients", "products", "providers", "vehicles", "users", "cashBoxes",
  "preferences", "productAliases", "clientProductAliases", "quantityAliases", "clientQuantityAliases",
  "costRelations", "productRelations", "billingLog",
  "replacements", "stockMovements", "cashClosings", "marginSections", "priceAutoLog", "priceAutoSchedule",
  "holidays", "ocrCorrections", "checklistLog"
];
const OBJECT_PATCH_KEYS = ["prices", "appSettings"];

function stripHistoryFromState(data) {
  const clean = { ...(data || {}) };
  HISTORY_KEYS.forEach((key) => delete clean[key]);
  return clean;
}

function historyPayloadFromState(data) {
  const source = data || {};
  return {
    listPriceHistory: Array.isArray(source.productListPriceHistory) ? source.productListPriceHistory : [],
    salesQuantityHistory: Array.isArray(source.productSalesQuantityHistory) ? source.productSalesQuantityHistory : [],
    purchaseHistory: Array.isArray(source.productPurchaseHistory) ? source.productPurchaseHistory : []
  };
}

async function upsertProductHistoryState(db, data, updatedBy) {
  const history = historyPayloadFromState(data);
  if (!history.listPriceHistory.length && !history.salesQuantityHistory.length && !history.purchaseHistory.length) return;
  await db.query(
    `INSERT INTO product_history_state (id, list_price_history, sales_quantity_history, purchase_history, updated_at, updated_by)
     VALUES ('main', $1, $2, $3, now(), $4)
     ON CONFLICT (id) DO UPDATE SET
       list_price_history = EXCLUDED.list_price_history,
       sales_quantity_history = EXCLUDED.sales_quantity_history,
       purchase_history = EXCLUDED.purchase_history,
       updated_at = EXCLUDED.updated_at,
       updated_by = EXCLUDED.updated_by`,
    [history.listPriceHistory, history.salesQuantityHistory, history.purchaseHistory, updatedBy]
  );
}

async function loadProductHistoryState(db) {
  const { rows } = await db.query("SELECT list_price_history, sales_quantity_history, purchase_history, updated_at FROM product_history_state WHERE id = 'main'");
  if (!rows.length) return { listPriceHistory: [], salesQuantityHistory: [], purchaseHistory: [], updatedAt: null };
  return {
    listPriceHistory: Array.isArray(rows[0].list_price_history) ? rows[0].list_price_history : [],
    salesQuantityHistory: Array.isArray(rows[0].sales_quantity_history) ? rows[0].sales_quantity_history : [],
    purchaseHistory: Array.isArray(rows[0].purchase_history) ? rows[0].purchase_history : [],
    updatedAt: rows[0].updated_at ? rows[0].updated_at.toISOString() : null
  };
}

function filterHistoryByRange(records, from, to) {
  const start = String(from || "0000-01-01").slice(0, 10);
  const end = String(to || "9999-12-31").slice(0, 10);
  return (Array.isArray(records) ? records : []).filter((record) => {
    const date = String(record && record.date || "").slice(0, 10);
    return date && date >= start && date <= end;
  });
}


// El historial de productos se guardaba en product_history_state, pero nadie llena esa tabla: el
// cliente saca esas tres listas del estado antes de sincronizar (stripHistoryForSync), asi que
// quedaba siempre vacia y la pagina Historiales no mostraba nada. Se arma desde los pedidos y las
// compras que ya estan en el estado, que es de donde salen los datos igual.
function historyRecordsFromState(data, from, to) {
  const source = data || {};
  const start = String(from || "0000-01-01").slice(0, 10);
  const end = String(to || "9999-12-31").slice(0, 10);
  const enRango = (date) => date && date >= start && date <= end;
  const EXCL = ["other_expense", "freight", "market_price", "provider_payment", "cash_movement"];

  const purchaseHistory = [];
  for (const purchase of Array.isArray(source.purchases) ? source.purchases : []) {
    const date = String(purchase && purchase.date || "").slice(0, 10);
    if (!purchase || !enRango(date) || purchase.status === "anulado") continue;
    if (EXCL.includes(purchase.expenseType || "purchase")) continue;
    const items = Array.isArray(purchase.items) && purchase.items.length
      ? purchase.items
      : (purchase.productId ? [{ productId: purchase.productId, productName: purchase.productName, quantity: purchase.quantity, unitCost: purchase.unitCost, totalCost: purchase.totalCost }] : []);
    for (const item of items) {
      if (!item || !item.productId) continue;
      const quantity = Number(item.quantity || 0);
      const unitCost = Number(item.unitCost || 0);
      purchaseHistory.push({
        date,
        productId: String(item.productId),
        productName: item.productName || "",
        quantity,
        unitCost,
        totalCost: Number(item.totalCost != null ? item.totalCost : quantity * unitCost)
      });
    }
  }

  const salesQuantityHistory = [];
  const minPrice = {};
  for (const order of Array.isArray(source.orders) ? source.orders : []) {
    const date = String(order && order.date || "").slice(0, 10);
    if (!order || !enRango(date) || ["cancelado", "anulado"].includes(order.status)) continue;
    for (const item of Array.isArray(order.items) ? order.items : []) {
      if (!item || !item.productId) continue;
      const price = Number(item.unitPrice || 0);
      // Sin "price" a proposito: la columna de la matriz es el PRECIO DE LISTA del dia, que se
      // arma abajo. Si se manda el precio del item, cada fila pisaria al anterior con el precio
      // del ultimo cliente (que puede tener ajuste).
      salesQuantityHistory.push({
        date,
        productId: String(item.productId),
        productName: item.productName || "",
        quantity: Number(item.quantity || 0)
      });
      // Precio de lista del dia: el mas bajo que se cobro, que es el del cliente sin ajuste.
      const key = String(item.productId) + "|" + date;
      if (price > 0 && (minPrice[key] == null || price < minPrice[key])) minPrice[key] = price;
    }
  }
  const listPriceHistory = Object.keys(minPrice).map((key) => {
    const [productId, date] = key.split("|");
    return { date, productId, price: minPrice[key] };
  });

  return { purchaseHistory, salesQuantityHistory, listPriceHistory };
}

function productLookupFromState(data) {
  const map = new Map();
  for (const product of Array.isArray(data && data.products) ? data.products : []) {
    if (product && product.id) map.set(String(product.id), product);
  }
  return map;
}

function ensureHistoryMatrixRow(rows, record, product) {
  const key = String(record.productId || record.productName || "");
  if (!key) return null;
  if (!rows[key]) rows[key] = {
    productId: record.productId || "",
    productName: record.productName || (product ? product.name : key),
    category: product ? product.category : (record.category || "OTROS"),
    unitType: record.unitType || (product ? product.unitType : ""),
    totalQuantity: 0,
    totalAmount: 0,
    days: {}
  };
  return rows[key];
}

function sortHistoryMatrixRows(rows) {
  return Object.values(rows).sort((a, b) => String(a.category || "").localeCompare(String(b.category || "")) || String(a.productName || "").localeCompare(String(b.productName || "")));
}

function buildPurchaseHistoryMatrix(records, productMap) {
  const rows = {};
  for (const record of Array.isArray(records) ? records : []) {
    const date = String(record && record.date || "").slice(0, 10);
    if (!date) continue;
    const product = productMap.get(String(record.productId || ""));
    const row = ensureHistoryMatrixRow(rows, record, product);
    if (!row) continue;
    if (!row.days[date]) row.days[date] = { quantity: 0, amount: 0, price: 0 };
    const quantity = Number(record.quantity || 0);
    const price = Number(record.unitCost || record.price || 0);
    const amount = Number(record.totalCost || quantity * price);
    row.totalQuantity += quantity;
    row.totalAmount += amount;
    row.days[date].quantity += quantity;
    row.days[date].amount += amount;
    row.days[date].price = Math.max(row.days[date].price, price);
  }
  return sortHistoryMatrixRows(rows);
}

function buildSalesHistoryMatrix(salesRecords, priceRecords, productMap) {
  const priceByProductDate = {};
  for (const record of Array.isArray(priceRecords) ? priceRecords : []) {
    const date = String(record && record.date || "").slice(0, 10);
    if (record && record.productId && date) priceByProductDate[String(record.productId) + "|" + date] = Number(record.price || 0);
  }
  const rows = {};
  for (const record of Array.isArray(salesRecords) ? salesRecords : []) {
    const date = String(record && record.date || "").slice(0, 10);
    if (!date) continue;
    const product = productMap.get(String(record.productId || ""));
    const row = ensureHistoryMatrixRow(rows, record, product);
    if (!row) continue;
    if (!row.days[date]) row.days[date] = { quantity: 0, amount: 0, price: 0 };
    const quantity = Number(record.quantity || 0);
    const price = Number(record.listPrice || record.price || priceByProductDate[String(record.productId || "") + "|" + date] || 0);
    const amount = quantity * price;
    row.totalQuantity += quantity;
    row.totalAmount += amount;
    row.days[date].quantity += quantity;
    row.days[date].amount += amount;
    row.days[date].price = price;
  }
  return sortHistoryMatrixRows(rows);
}

const historyMatrixCache = new Map();

function rememberHistoryMatrixCache(key, value) {
  historyMatrixCache.set(key, value);
  if (historyMatrixCache.size > 24) {
    const firstKey = historyMatrixCache.keys().next().value;
    if (firstKey) historyMatrixCache.delete(firstKey);
  }
  return value;
}

function patchKeyForItem(key, item) {
  if (!item) return "";
  if (key === "preferences") return String(item.clientId || "") + "|" + String(item.productId || "");
  if (key === "productAliases") return String(item.productId || "") + "|" + String(item.alias || "");
  if (key === "clientProductAliases") return String(item.clientId || "") + "|" + String(item.productId || "") + "|" + String(item.alias || "");
  if (key === "quantityAliases") return String(item.alias || "");
  if (key === "clientQuantityAliases") return String(item.clientId || "") + "|" + String(item.alias || "");
  if (key === "costRelations") return item.id || JSON.stringify([item.sourceProductId, item.targetProductId, item.productId]);
  if (key === "productRelations") return item.id || String(item.retailProductId || "") + "|" + String(item.wholesaleProductId || "");
  if (key === "priceAutoSchedule") return String(item.productId || "");
  return String(item.id || "");
}

// Pedidos y compras viejos viajan a los dispositivos SIN productos (vista rapida). Si el
// dispositivo modifica uno de esos (mover fotos al servidor, borrar fotos viejas, etc.) sube la
// copia vacia, y antes el servidor la guardaba encima de la completa: se perdian los productos
// para siempre (pedidos "sin productos" aun con el historial completo cargado). Una copia sin
// items nunca pisa los items guardados si viene marcada como recortada o si el pedido tiene
// importe (un pedido real sin productos no tiene total).
const ITEM_COLLECTIONS = new Set(["orders", "purchases"]);
function keepStoredItems(key, incoming, stored) {
  if (!ITEM_COLLECTIONS.has(key) || !incoming || !stored) return incoming;
  const vacio = !Array.isArray(incoming.items) || incoming.items.length === 0;
  const guardados = Array.isArray(stored.items) ? stored.items : [];
  const out = { ...incoming };
  delete out.__itemsStripped;
  delete out.itemsCount;
  if (!vacio || !guardados.length) return out;
  const recortado = !!incoming.__itemsStripped || Number(incoming.itemsCount || 0) > 0;
  const conImporte = Math.abs(Number(incoming.totalAmount != null ? incoming.totalAmount : incoming.totalCost) || 0) > 0.001;
  if (!recortado && !conImporte) return out;
  out.items = guardados;
  // Los totales tambien vuelven a los guardados si la copia vacia los dejo en cero.
  if (!conImporte) {
    ["subtotalAmount", "ivaAmount", "totalAmount", "totalCost"].forEach((campo) => {
      if (stored[campo] !== undefined) out[campo] = stored[campo];
    });
  }
  return out;
}

// ---- Sincronizacion por producto dentro de cada pedido ----
// Antes se comparaba el pedido ENTERO: si dos dispositivos tocaban el mismo pedido a la vez (por
// ejemplo uno corrige el peso en Unidades y otro registra una compra que reprecia los pedidos del
// dia), ganaba la copia mas nueva completa y el otro cambio se perdia. Ahora cada producto del
// pedido lleva la hora de su ultimo cambio de cantidad (_tq), de precio (_tp) y del resto (_to), y
// al juntar dos copias se toma cada dato de la copia que lo cambio mas tarde. Los productos que
// se sacan del pedido dejan constancia en order.removedItems para no reaparecer.
const ITEM_OTHER_FIELDS = ["productId", "productName", "unitType", "note", "ivaRate", "assignedToType", "assignedToId", "unitAdjusted"];
function itemOtherSignature(item) {
  return ITEM_OTHER_FIELDS.map((key) => String(item[key] == null ? "" : item[key])).join("|");
}
// Sella las horas de cambio comparando con lo que el item tenia la ultima vez. Se llama desde el
// punto unico por el que pasan todas las modificaciones de un pedido. "base" es la ultima version
// del pedido que se sincronizo: sirve para los pedidos de antes de este cambio, que no tienen
// guardado contra que comparar.
function stampOrderItemChanges(order, nowIso, base) {
  if (!order || !Array.isArray(order.items)) return;
  const now = nowIso || new Date().toISOString();
  const delBase = new Map(((base && base.items) || []).filter((item) => item && item.id).map((item) => [item.id, item]));
  const previos = Array.isArray(order._itemIds) ? order._itemIds : (base ? Array.from(delBase.keys()) : null);
  order.items.forEach((item) => {
    if (!item) return;
    const q = Number(item.quantity || 0);
    const p = Number(item.unitPrice || 0);
    const o = itemOtherSignature(item);
    if (item._q === undefined) {
      const antes = delBase.get(item.id);
      if (antes) {
        if (Number(antes.quantity || 0) !== q) item._tq = now;
        if (Number(antes.unitPrice || 0) !== p) item._tp = now;
        if (itemOtherSignature(antes) !== o) item._to = now;
      } else if (!previos || previos.indexOf(item.id) === -1) {
        // Producto nuevo en el pedido (o pedido nuevo): cuenta como recien agregado.
        item._tq = now; item._tp = now; item._to = now;
      }
    } else {
      if (item._q !== q) item._tq = now;
      if (item._p !== p) item._tp = now;
      if (item._o !== o) item._to = now;
    }
    item._q = q; item._p = p; item._o = o;
  });
  const actuales = new Set(order.items.map((item) => item && item.id).filter(Boolean));
  if (previos) {
    previos.forEach((id) => {
      if (!actuales.has(id)) {
        order.removedItems = order.removedItems || {};
        order.removedItems[id] = now;
      }
    });
  }
  // Si un item vuelve (se agrego de nuevo con el mismo id) deja de estar quitado.
  if (order.removedItems) Object.keys(order.removedItems).forEach((id) => { if (actuales.has(id)) delete order.removedItems[id]; });
  order._itemIds = Array.from(actuales);
}
function itemStampTime(item) {
  return [item._tq, item._tp, item._to].map((t) => String(t || "")).sort().pop() || "";
}
function mergeItemCopies(a, b) {
  // b es la copia del pedido mas nuevo: ante empate (o sin horas) gana b.
  const pick = (campo) => (String(a[campo] || "") > String(b[campo] || "") ? a : b);
  const fq = pick("_tq"), fp = pick("_tp"), fo = pick("_to");
  const out = { ...b };
  ITEM_OTHER_FIELDS.forEach((key) => { if (fo[key] !== undefined) out[key] = fo[key]; else delete out[key]; });
  out._to = fo._to; out._o = fo._o;
  out.quantity = fq.quantity; out._tq = fq._tq; out._q = fq._q;
  out.unitAdjusted = fq.unitAdjusted !== undefined ? fq.unitAdjusted : out.unitAdjusted;
  out.unitPrice = fp.unitPrice; out._tp = fp._tp; out._p = fp._p;
  if (fp.priceManual) out.priceManual = true; else delete out.priceManual;
  if (fq !== b || fp !== b) {
    out.subtotal = Number(out.quantity || 0) * Number(out.unitPrice || 0);
    out.ivaAmount = out.subtotal * (Number(out.ivaRate || 0) / 100);
    out.totalWithIva = out.subtotal + out.ivaAmount;
  }
  return out;
}
// Junta dos copias del mismo pedido producto por producto. Devuelve null si ninguna copia tiene
// horas por producto (pedidos de antes de este cambio): ahi sigue mandando la copia mas nueva.
function mergeOrderCopies(a, b) {
  if (!a || !b) return null;
  const sellado = (order) => (order.items || []).some((item) => item && (item._tq || item._tp || item._to)) || !!(order.removedItems && Object.keys(order.removedItems).length);
  if (!sellado(a) && !sellado(b)) return null;
  const nuevo = String(b.updatedAt || "") >= String(a.updatedAt || "") ? b : a;
  const viejo = nuevo === b ? a : b;
  const quitados = { ...(viejo.removedItems || {}) };
  Object.keys(nuevo.removedItems || {}).forEach((id) => { if (String(nuevo.removedItems[id]) > String(quitados[id] || "")) quitados[id] = nuevo.removedItems[id]; });
  const delViejo = new Map((viejo.items || []).filter((item) => item && item.id).map((item) => [item.id, item]));
  const items = [];
  const vistos = new Set();
  (nuevo.items || []).forEach((item) => {
    if (!item || !item.id) { if (item) items.push(item); return; }
    vistos.add(item.id);
    const otro = delViejo.get(item.id);
    const junto = otro ? mergeItemCopies(otro, item) : item;
    if (quitados[item.id] && String(quitados[item.id]) >= itemStampTime(junto)) return;
    items.push(junto);
  });
  (viejo.items || []).forEach((item) => {
    if (!item || !item.id || vistos.has(item.id)) return;
    // Solo en la copia vieja: si tiene hora propia y nadie lo quito despues, lo agrego otro
    // dispositivo y se conserva. Sin hora (pedido anterior a este cambio) manda la copia nueva.
    const t = itemStampTime(item);
    if (!t) return;
    if (quitados[item.id] && String(quitados[item.id]) >= t) return;
    items.push(item);
  });
  Object.keys(quitados).forEach((id) => { if (items.some((item) => item && item.id === id)) delete quitados[id]; });
  const out = { ...nuevo, items, updatedAt: [a.updatedAt, b.updatedAt].map((t) => String(t || "")).sort().pop() };
  if (Object.keys(quitados).length) out.removedItems = quitados; else delete out.removedItems;
  out._itemIds = items.map((item) => item && item.id).filter(Boolean);
  // Totales a partir de los productos juntados (el envio y su IVA se toman de la copia nueva).
  const ivaItemsNuevo = (nuevo.items || []).reduce((s, item) => s + Number((item && item.ivaAmount) || 0), 0);
  const ivaEnvio = Math.max(0, Number(nuevo.ivaAmount || 0) - ivaItemsNuevo);
  const envio = Math.max(0, Number(nuevo.shippingFee || 0) || 0);
  out.subtotalAmount = items.reduce((s, item) => s + Number((item && item.subtotal) || 0), 0);
  out.ivaAmount = items.reduce((s, item) => s + Number((item && item.ivaAmount) || 0), 0) + ivaEnvio;
  out.totalAmount = out.subtotalAmount + out.ivaAmount + envio;
  return out;
}

function applyArrayPatch(target, key, changes) {
  const current = Array.isArray(target[key]) ? target[key] : [];
  const map = new Map();
  current.forEach((item) => {
    const id = patchKeyForItem(key, item);
    if (id) map.set(id, item);
  });
  // Con la vista rapida el dispositivo NO tiene el historial viejo. Un borrado de una fila
  // anterior a la ventana solo puede venir de un desfasaje (el dispositivo cree que no existe),
  // nunca de un borrado real hecho por alguien: se ignora. Asi ninguna vista recortada puede
  // borrar historial que no llego a bajar.
  const deleteFloor = WINDOW_COLLECTIONS.includes(key) ? cutoffDate(MAX_WINDOW_DAYS) : "";
  (Array.isArray(changes && changes.delete) ? changes.delete : []).forEach((id) => {
    const existing = map.get(String(id));
    if (deleteFloor && existing && recordDate(existing) && recordDate(existing) < deleteFloor) return;
    map.delete(String(id));
  });
  (Array.isArray(changes && changes.upsert) ? changes.upsert : []).forEach((item) => {
    const id = patchKeyForItem(key, item);
    if (!id) return;
    // La fila de "Saldo anterior" la arma el servidor para la ventana del celular: nunca se guarda.
    if (WINDOW_COLLECTIONS.includes(key) && isOpeningRow(item)) return;
    // No dejar que una copia MAS VIEJA pise una MAS NUEVA: si ambas tienen updatedAt y la que
    // llega es anterior a la guardada, se ignora. Evita que un dispositivo con datos
    // desactualizados revierta cambios ya confirmados (ej. precios actualizados por una compra
    // o un item borrado que "reaparece").
    const existing = map.get(id);
    if (key === "orders" && existing && item) {
      const junto = mergeOrderCopies(existing, keepStoredItems(key, item, existing));
      if (junto) {
        map.set(id, junto);
        if (Math.abs(Number(junto.totalAmount || 0) - Number(item.totalAmount || 0)) > 0.004) mergedOrderTotals.set(String(junto.id), junto);
        return;
      }
    }
    if (existing && existing.updatedAt && item && item.updatedAt && String(item.updatedAt) < String(existing.updatedAt)) return;
    map.set(id, existing ? keepStoredItems(key, item, existing) : keepStoredItems(key, item, null));
  });
  target[key] = Array.from(map.values());
}

// Los ajustes manuales de saldo de clientes los hace SOLO el gerente. La app ya esconde el boton
// para los demas roles; esto lo hace valer tambien en el servidor: si otro rol manda un ajuste
// nuevo, cambia uno existente o lo borra, se ignora y queda lo que habia.
const MANUAL_BALANCE_ADJUSTMENT = "ajuste_manual";
function protectManualBalanceAdjustments(beforeData, nextData, role) {
  if (role === "manager" || !nextData) return nextData;
  const esAjuste = (entry) => !!entry && entry.relatedEntityType === MANUAL_BALANCE_ADJUSTMENT;
  const antes = new Map((Array.isArray(beforeData && beforeData.saldos) ? beforeData.saldos : [])
    .filter(esAjuste).map((entry) => [String(entry.id), entry]));
  const despues = Array.isArray(nextData.saldos) ? nextData.saldos : [];
  let cambio = false;
  const saldos = [];
  despues.forEach((entry) => {
    if (!esAjuste(entry)) {
      // Tampoco se puede disfrazar un ajuste existente cambiandole el tipo.
      if (entry && antes.has(String(entry.id))) { cambio = true; return; }
      saldos.push(entry);
      return;
    }
    const original = antes.get(String(entry.id));
    if (!original) { cambio = true; return; }
    if (JSON.stringify(original) !== JSON.stringify(entry)) cambio = true;
    saldos.push(original);
  });
  const presentes = new Set(saldos.filter(esAjuste).map((entry) => String(entry.id)));
  antes.forEach((entry, id) => {
    if (!presentes.has(id)) { saldos.push(entry); cambio = true; }
  });
  if (cambio) console.warn("Ajuste de saldo ignorado: solo el gerente puede ajustar saldos (rol " + role + ").");
  nextData.saldos = saldos;
  return nextData;
}

// Pedidos cuyo total quedo distinto al juntar copias: su movimiento de saldo se alinea al final.
let mergedOrderTotals = new Map();

// ---- Reprecio de pedidos en el SERVIDOR ----
// Antes cada equipo repreciaba solo los pedidos que tenia en ese momento: si un pedido se habia
// cargado en otro equipo y todavia no habia llegado, quedaba con el precio viejo (cliente 45 con la
// frutilla a $11.300 mientras el cliente 7 ya tenia $14.690). Ahora, cuando al servidor le llega un
// precio nuevo (Precios, compras, precio de mercado, ajuste automatico), el reprecia TODOS los
// pedidos afectados y los equipos reciben el resultado. Mismas reglas que la app:
// precio de lista (o costo para clientes "al costo") x (1 + ajuste % del cliente), IVA solo para
// clientes con factura. Los precios cargados a mano en un pedido (priceManual) no se tocan.
const IVA_RATES = { no_gravado: 0, exento: 0, "0": 0, "2.5": 2.5, "5": 5, "10.5": 10.5, "21": 21, "27": 27 };
const PRICE_EXCLUDED_EXPENSES = new Set(["other_expense", "freight", "provider_payment", "provider_return", "cash_movement", "prepared"]);
function serverProductPrice(data, productId) {
  const rec = data.prices && data.prices[productId];
  const product = (data.products || []).find((p) => p && p.id === productId);
  return rec ? Number(rec.price || 0) : product ? Number(product.salePrice || 0) : 0;
}
function serverProductCost(data, productId) {
  const rec = data.prices && data.prices[productId];
  const product = (data.products || []).find((p) => p && p.id === productId);
  const cost = rec && Number(rec.cost) > 0 ? Number(rec.cost) : (product ? Number(product.baseCost || 0) : 0);
  return Math.max(0, cost);
}
// fechasCompletas: dias en los que se reprecian TODOS los productos de todos los pedidos con la lista
// actual (boton "Aplicar la lista de precios" de Remitos), para corregir pedidos que quedaron viejos.
// Margen minimo entre costo y precio de lista (igual que MIN_MARGIN_PCT de la app). La app ya no deja
// guardar menos, pero el servidor lo vuelve a controlar en cada precio que CAMBIA en esta escritura
// (versiones viejas de la app, planilla, importaciones): si queda por debajo, sube el precio de lista
// al minimo. Los que ya estaban mal y nadie toco no se corrigen solos: la pagina Precios los marca
// en rojo, porque casi siempre el error es el costo (un cajon cargado como kilo) y no el precio.
const MIN_MARGIN_PCT = 8;
function enforceMinMarginOnServer(beforeData, nextData) {
  const antes = (beforeData && beforeData.prices) || {};
  const ahora = (nextData && nextData.prices) || {};
  const corregidos = [];
  Object.keys(ahora).forEach((pid) => {
    const rec = ahora[pid];
    if (!rec || typeof rec !== "object") return;
    const prev = antes[pid] || {};
    const cambio = Number(prev.cost || 0) !== Number(rec.cost || 0) || Number(prev.price || 0) !== Number(rec.price || 0);
    const costo = Number(rec.cost || 0);
    if (!cambio || !(costo > 0)) return;
    const minimo = Math.ceil(costo * (1 + MIN_MARGIN_PCT / 100) - 1e-6);
    if (Number(rec.price || 0) >= minimo) return;
    const precioAnterior = Number(rec.price || 0);
    ahora[pid] = { ...rec, price: minimo, marginPct: Math.round(((minimo / costo) - 1) * 1000) / 10 };
    const product = (nextData.products || []).find((p) => p && p.id === pid);
    if (product) product.salePrice = minimo;
    corregidos.push(pid + " " + precioAnterior + "->" + minimo + " (costo " + costo + ")");
  });
  if (corregidos.length) console.warn("Margen minimo " + MIN_MARGIN_PCT + "%: se subio el precio de lista de " + corregidos.join(", "));
  return corregidos.length;
}

function repriceOrdersOnServer(beforeData, nextData, nowIso, fechasCompletas) {
  if (!nextData || !Array.isArray(nextData.orders)) return 0;
  const completas = fechasCompletas instanceof Set ? fechasCompletas : new Set();
  const hoy = nowArt().dateISO;
  const porFecha = new Map(); // fecha -> Set(productId)
  const marcar = (fecha, pid) => { if (!fecha || !pid) return; if (!porFecha.has(fecha)) porFecha.set(fecha, new Set()); porFecha.get(fecha).add(String(pid)); };
  // 1) Precios que cambiaron: se reprecian los pedidos de hoy (igual que la app).
  const antes = (beforeData && beforeData.prices) || {};
  const ahora = nextData.prices || {};
  Object.keys(ahora).forEach((pid) => {
    const a = antes[pid] || {}; const b = ahora[pid] || {};
    if (Number(a.price || 0) !== Number(b.price || 0) || Number(a.cost || 0) !== Number(b.cost || 0)) marcar(hoy, pid);
  });
  // 2) Compras nuevas o modificadas: se reprecian los pedidos de la fecha de la compra.
  const comprasAntes = new Map(((beforeData && beforeData.purchases) || []).filter(Boolean).map((p) => [String(p.id), JSON.stringify(p)]));
  (nextData.purchases || []).forEach((p) => {
    if (!p || p.status === "anulado" || PRICE_EXCLUDED_EXPENSES.has(p.expenseType || "purchase")) return;
    if (comprasAntes.get(String(p.id)) === JSON.stringify(p)) return;
    const items = Array.isArray(p.items) && p.items.length ? p.items : (p.productId ? [{ productId: p.productId }] : []);
    items.forEach((it) => marcar(p.date, it && it.productId));
  });
  // 3) Pedidos NUEVOS: el precio lo pone el servidor (el equipo pudo tener una lista vieja). Los
  //    cargados a mano, las reposiciones y la carga historica (ids IMP-) no se tocan.
  const idsAntes = new Set(((beforeData && beforeData.orders) || []).filter(Boolean).map((o) => String(o.id)));
  const nuevos = new Set(nextData.orders.filter((o) => o && !idsAntes.has(String(o.id)) && !/^IMP/i.test(String(o.id))).map((o) => String(o.id)));
  if (!porFecha.size && !nuevos.size && !completas.size) return 0;
  const clientes = new Map((nextData.clients || []).filter(Boolean).map((c) => [String(c.id), c]));
  const productos = new Map((nextData.products || []).filter(Boolean).map((p) => [String(p.id), p]));
  const cambiados = new Map();
  nextData.orders = nextData.orders.map((order) => {
    const esNuevo = order && (nuevos.has(String(order.id)) || (completas.has(order.date) && !/^IMP/i.test(String(order.id))));
    if (!order || ["cancelado", "anulado"].includes(order.status) || (!porFecha.has(order.date) && !esNuevo) || !Array.isArray(order.items)) return order;
    // Reposiciones: van sin cargo a proposito.
    if (/reposici[oó]n de /i.test(String(order.notes || ""))) return order;
    const pids = porFecha.get(order.date) || new Set();
    const client = clientes.get(String(order.clientId));
    const ajuste = client ? Number(client.priceAdjustmentPct || 0) : 0;
    const conIva = !!client && (client.priceTier === "con_factura" || client.needsInvoice);
    let cambio = false;
    const items = order.items.map((item) => {
      if (!item || (!esNuevo && !pids.has(String(item.productId))) || item.priceManual) return item;
      const product = productos.get(String(item.productId));
      if (!product) return item;
      const base = client && client.priceTier === "al_costo" ? serverProductCost(nextData, product.id) : serverProductPrice(nextData, product.id);
      const nuevo = Math.max(0, base * (1 + ajuste / 100));
      if (!(base > 0) || Math.abs(nuevo - Number(item.unitPrice || 0)) < 0.005) return item;
      cambio = true;
      const ivaRate = conIva ? (IVA_RATES[String(product.ivaType || "10.5")] != null ? IVA_RATES[String(product.ivaType || "10.5")] : 10.5) : 0;
      const subtotal = Number(item.quantity || 0) * nuevo;
      return { ...item, unitPrice: nuevo, subtotal, ivaRate, ivaAmount: subtotal * ivaRate / 100, totalWithIva: subtotal * (1 + ivaRate / 100), _tp: nowIso, _p: nuevo };
    });
    if (!cambio) return order;
    const envio = Math.max(0, Number(order.shippingFee || 0) || 0);
    let tasaEnvio = order.shippingIvaRate;
    if (tasaEnvio == null || tasaEnvio === "") tasaEnvio = conIva ? 10.5 : 0;
    const out = { ...order, items, updatedAt: nowIso };
    out.subtotalAmount = items.reduce((sum, it) => sum + Number((it && it.subtotal) || 0), 0);
    out.ivaAmount = items.reduce((sum, it) => sum + Number((it && it.ivaAmount) || 0), 0) + envio * (Number(tasaEnvio) || 0) / 100;
    out.totalAmount = out.subtotalAmount + out.ivaAmount + envio;
    cambiados.set(String(out.id), out);
    return out;
  });
  if (cambiados.size && Array.isArray(nextData.saldos)) {
    nextData.saldos = nextData.saldos.map((entry) => {
      const order = entry && entry.relatedEntityType === "order" && entry.type === "pedido" ? cambiados.get(String(entry.relatedEntityId)) : null;
      return order ? { ...entry, amount: Number(order.totalAmount || 0) } : entry;
    });
  }
  if (cambiados.size) console.log("Reprecio en el servidor: " + cambiados.size + " pedido(s) actualizados.");
  return cambiados.size;
}

// Numeros repetidos: las versiones anteriores a la v36 numeraban los registros contando lo que
// tenia cada navegador, asi que dos equipos podian generar el mismo id y el segundo pisaba al
// primero. Si llega un registro NUEVO con el id de otro que ya existe (distinta fecha de creacion),
// se le cambia el id en vez de reemplazar, y se actualizan las referencias dentro del mismo envio.
const COLLISION_KEYS = ["purchases", "orders", "payments", "attendance", "cashClosings", "employeeReimbursements",
  "employeePayments", "stockMovements", "clientTransfers", "providerPayments", "replacements", "remitos"];
const REFERENCE_FIELDS = ["relatedEntityId", "orderId", "purchaseId", "sourceOrderId", "remitoId", "paymentId"];
function renameCollidingIds(data, arrays) {
  const renombres = new Map();
  COLLISION_KEYS.forEach((key) => {
    const changes = arrays[key];
    if (!changes || !Array.isArray(changes.upsert)) return;
    const existentes = new Map((Array.isArray(data[key]) ? data[key] : []).filter((r) => r && r.id).map((r) => [String(r.id), r]));
    changes.upsert = changes.upsert.map((item) => {
      if (!item || !item.id) return item;
      const previo = existentes.get(String(item.id));
      if (!previo || !previo.createdAt || !item.createdAt || String(previo.createdAt) === String(item.createdAt)) return item;
      const nuevoId = String(item.id) + "-S" + Math.random().toString(36).slice(2, 6).toUpperCase();
      renombres.set(String(item.id), nuevoId);
      console.warn("Id repetido " + key + " " + item.id + " (otro registro): se guarda como " + nuevoId);
      return { ...item, id: nuevoId };
    });
  });
  if (!renombres.size) return;
  // Referencias de los registros del mismo envio que apuntan al id renombrado.
  Object.keys(arrays).forEach((key) => {
    const changes = arrays[key];
    if (!changes || !Array.isArray(changes.upsert)) return;
    changes.upsert = changes.upsert.map((item) => {
      if (!item || typeof item !== "object") return item;
      let out = item;
      REFERENCE_FIELDS.forEach((campo) => {
        if (typeof out[campo] === "string" && renombres.has(out[campo])) out = { ...out, [campo]: renombres.get(out[campo]) };
      });
      if (Array.isArray(out.orderIds) && out.orderIds.some((id) => renombres.has(String(id)))) out = { ...out, orderIds: out.orderIds.map((id) => renombres.get(String(id)) || id) };
      return out;
    });
  });
}

// Totales, IVA y saldo de cada pedido que llega: los calcula el servidor a partir de sus productos
// (el equipo pudo calcularlos con datos viejos). El saldo "pedido" del cliente queda igual al total
// del pedido; si el pedido no tiene su movimiento de saldo, se crea.
function normalizeOrdersOnServer(beforeData, nextData, nowIso) {
  if (!nextData || !Array.isArray(nextData.orders)) return 0;
  const antes = new Map(((beforeData && beforeData.orders) || []).filter(Boolean).map((o) => [String(o.id), JSON.stringify(o)]));
  const clientes = new Map((nextData.clients || []).filter(Boolean).map((c) => [String(c.id), c]));
  const productos = new Map((nextData.products || []).filter(Boolean).map((p) => [String(p.id), p]));
  const tocados = new Map();
  let cambios = 0;
  const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;
  nextData.orders = nextData.orders.map((order) => {
    if (!order || !order.id || antes.get(String(order.id)) === JSON.stringify(order) || !Array.isArray(order.items)) return order;
    if (["cancelado", "anulado"].includes(order.status)) return order;
    const client = clientes.get(String(order.clientId));
    const conIva = !!client && (client.priceTier === "con_factura" || client.needsInvoice);
    let distinto = false;
    const items = order.items.map((item) => {
      if (!item) return item;
      const product = productos.get(String(item.productId));
      const tasa = conIva ? (IVA_RATES[String((product && product.ivaType) || "10.5")] != null ? IVA_RATES[String((product && product.ivaType) || "10.5")] : 10.5) : 0;
      const subtotal = Number(item.quantity || 0) * Number(item.unitPrice || 0);
      const iva = subtotal * tasa / 100;
      if (r2(item.subtotal) === r2(subtotal) && Number(item.ivaRate || 0) === tasa && r2(item.ivaAmount) === r2(iva)) return item;
      distinto = true;
      return { ...item, subtotal, ivaRate: tasa, ivaAmount: iva, totalWithIva: subtotal + iva };
    });
    const envio = Math.max(0, Number(order.shippingFee || 0) || 0);
    let tasaEnvio = order.shippingIvaRate;
    if (tasaEnvio == null || tasaEnvio === "") tasaEnvio = conIva ? 10.5 : 0;
    const subtotalAmount = items.reduce((s, it) => s + Number((it && it.subtotal) || 0), 0);
    const ivaAmount = items.reduce((s, it) => s + Number((it && it.ivaAmount) || 0), 0) + envio * (Number(tasaEnvio) || 0) / 100;
    const totalAmount = subtotalAmount + ivaAmount + envio;
    const out = (distinto || r2(order.subtotalAmount) !== r2(subtotalAmount) || r2(order.ivaAmount) !== r2(ivaAmount) || r2(order.totalAmount) !== r2(totalAmount))
      ? { ...order, items, subtotalAmount, ivaAmount, totalAmount, updatedAt: nowIso }
      : order;
    if (out !== order) cambios += 1;
    tocados.set(String(out.id), out);
    return out;
  });
  if (tocados.size) {
    nextData.saldos = Array.isArray(nextData.saldos) ? nextData.saldos : [];
    const conSaldo = new Set();
    nextData.saldos = nextData.saldos.map((entry) => {
      const order = entry && entry.relatedEntityType === "order" && entry.type === "pedido" ? tocados.get(String(entry.relatedEntityId)) : null;
      if (!order) return entry;
      conSaldo.add(String(order.id));
      if (r2(entry.amount) === r2(order.totalAmount) && entry.clientId === order.clientId && entry.date === order.date) return entry;
      cambios += 1;
      return { ...entry, amount: Number(order.totalAmount || 0), clientId: order.clientId, date: order.date };
    });
    tocados.forEach((order, id) => {
      if (conSaldo.has(id) || order.exampleOnly) return;
      cambios += 1;
      nextData.saldos.push({ id: "SAL-SRV-" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase(), date: order.date, clientId: order.clientId, type: "pedido", description: "Pedido " + order.id, amount: Number(order.totalAmount || 0), balance: 0, relatedEntityId: order.id, relatedEntityType: "order", notes: "Deuda generada por pedido.", createdAt: nowIso });
    });
  }
  if (cambios) console.log("Servidor normalizo " + cambios + " dato(s) de pedidos (totales/IVA/saldo).");
  return cambios;
}

function applyStatePatch(data, patch) {
  mergedOrderTotals = new Map();
  const next = stripHistoryFromState(data || {});
  const arrays = patch && patch.arrays && typeof patch.arrays === "object" ? patch.arrays : {};
  renameCollidingIds(next, arrays);
  ARRAY_PATCH_KEYS.forEach((key) => {
    if (arrays[key]) applyArrayPatch(next, key, arrays[key]);
  });
  const objects = patch && patch.objects && typeof patch.objects === "object" ? patch.objects : {};
  OBJECT_PATCH_KEYS.forEach((key) => {
    if (objects[key] && typeof objects[key] === "object") {
      next[key] = { ...(next[key] || {}), ...objects[key] };
    }
  });
  const scalars = patch && patch.scalars && typeof patch.scalars === "object" ? patch.scalars : {};
  Object.keys(scalars).forEach((key) => {
    if (!HISTORY_KEYS.includes(key)) next[key] = scalars[key];
  });
  // El saldo de un pedido es su total: si el total cambio al juntar copias, se alinea.
  if (mergedOrderTotals.size && Array.isArray(next.saldos)) {
    next.saldos = next.saldos.map((entry) => {
      const order = entry && entry.relatedEntityType === "order" && entry.type === "pedido" ? mergedOrderTotals.get(String(entry.relatedEntityId)) : null;
      return order ? { ...entry, amount: Number(order.totalAmount || 0) } : entry;
    });
  }
  return next;
}

function canApplyStaleEmployeePatch(patch) {
  if (!patch || typeof patch !== "object") return false;
  if (patch.objects && Object.keys(patch.objects).length) return false;
  if (patch.scalars && Object.keys(patch.scalars).length) return false;
  const arrays = patch.arrays && typeof patch.arrays === "object" ? patch.arrays : {};
  return Object.keys(arrays).every((key) => {
    if (!EMPLOYEE_STALE_PATCH_ARRAY_KEYS.has(key)) return false;
    const entry = arrays[key] || {};
    return !Array.isArray(entry.delete) || entry.delete.length === 0;
  });
}

// Parche desactualizado que NO entra en canApplyStaleEmployeePatch (tipicamente una compra: trae
// precios, el producto con su costo nuevo y el proveedor con sus productos). Antes se rechazaba y el
// equipo tenia que bajar TODO el estado, fusionar y reenviar: en el celular eso tardaba y, si en el
// medio se bloqueaba la pantalla (la ultima compra del dia, justo al terminar), la compra se perdia.
// Ahora se aplica de forma conservadora, sin pisar lo que otros cambiaron mientras tanto:
//  - registros operativos (compras, caja, saldos, pedidos...): como siempre, gana el mas nuevo;
//  - precios: producto por producto (lo que cambio este equipo);
//  - productos existentes: solo costo y precio; proveedores existentes: se suman sus productos;
//    relaciones de costo existentes: solo el divisor;
//  - cualquier otra lista: solo se agregan registros nuevos; configuracion: solo claves nuevas.
// Si el parche borra algo, sigue el camino de siempre (conflicto y fusion en el equipo).
const STALE_FIELD_MERGE = { products: ["baseCost", "salePrice"], costRelations: ["divisor"] };
function conservativeStalePatch(current, patch) {
  if (!patch || typeof patch !== "object") return null;
  const arrays = patch.arrays && typeof patch.arrays === "object" ? patch.arrays : {};
  const out = { arrays: {}, objects: {} };
  const omitidos = [];
  for (const key of Object.keys(arrays)) {
    const entry = arrays[key] || {};
    if (Array.isArray(entry.delete) && entry.delete.length) return null;
    const upsert = Array.isArray(entry.upsert) ? entry.upsert : [];
    if (EMPLOYEE_STALE_PATCH_ARRAY_KEYS.has(key)) { out.arrays[key] = { upsert }; continue; }
    const existentes = new Map((Array.isArray(current[key]) ? current[key] : []).map((item) => [patchKeyForItem(key, item), item]));
    const filas = [];
    upsert.forEach((item) => {
      const id = patchKeyForItem(key, item);
      const existente = id ? existentes.get(id) : null;
      if (!existente) { filas.push(item); return; }
      if (key === "providers") {
        const union = Array.from(new Set([...(existente.productsSupplied || []), ...(item.productsSupplied || [])]));
        if (union.length !== (existente.productsSupplied || []).length) filas.push({ ...existente, productsSupplied: union });
        return;
      }
      const campos = STALE_FIELD_MERGE[key];
      if (campos) {
        const cambio = {};
        campos.forEach((campo) => { if (item[campo] !== undefined) cambio[campo] = item[campo]; });
        if (Object.keys(cambio).length) filas.push({ ...existente, ...cambio });
        return;
      }
      omitidos.push(key + ":" + id);
    });
    if (filas.length) out.arrays[key] = { upsert: filas };
  }
  const objects = patch.objects && typeof patch.objects === "object" ? patch.objects : {};
  if (objects.prices && typeof objects.prices === "object") out.objects.prices = objects.prices;
  if (objects.appSettings && typeof objects.appSettings === "object") {
    const actuales = current.appSettings || {};
    const nuevas = {};
    Object.keys(objects.appSettings).forEach((k) => { if (actuales[k] === undefined) nuevas[k] = objects.appSettings[k]; else omitidos.push("appSettings." + k); });
    if (Object.keys(nuevas).length) out.objects.appSettings = nuevas;
  }
  if (patch.scalars && Object.keys(patch.scalars).length) omitidos.push("scalars:" + Object.keys(patch.scalars).join(","));
  return { patch: out, omitidos };
}

// ---------- Estado por ventana de fechas ----------
// El estado completo son decenas de MB y se descargaba entero en cada carga, en cada dispositivo.
// El grueso es historico (pedidos con sus items, saldos, caja, compras) que en el celular no se
// usa para operar. Se manda una VENTANA de dias por coleccion y, para todo lo que se calcula
// sumando (saldo de cliente, caja, cuenta del proveedor), una fila de APERTURA con el acumulado
// anterior al corte: asi los saldos dan exactamente igual que con el estado completo.
// El historial viejo sigue entero en la base y se pide cuando hace falta (?window=full).
const WINDOW_COLLECTIONS = [
  "orders", "saldos", "caja", "purchases", "payments", "remitos", "providerLedger", "providerPayments",
  "clientTransfers", "vendorLedger", "attendance", "employeePayments", "employeeReimbursements",
  "performanceAdjustments", "stockMovements", "cashClosings", "priceAutoLog", "replacements",
  "billingLog", "checklistLog", "deletedOrders"
];

const STATE_WINDOW_PRESETS = {
  liviano: {
    itemsOrders: 8, itemsPurchases: 5,
    days: { orders: 15, saldos: 7, caja: 7, purchases: 15, payments: 7, remitos: 7, providerLedger: 10,
      providerPayments: 10, clientTransfers: 15, vendorLedger: 7, attendance: 30, employeePayments: 30,
      employeeReimbursements: 30, performanceAdjustments: 30, stockMovements: 7, cashClosings: 15,
      priceAutoLog: 7, replacements: 7, billingLog: 45, checklistLog: 7, deletedOrders: 3 }
  },
  equilibrado: {
    itemsOrders: 7, itemsPurchases: 7,
    days: { orders: 30, saldos: 30, caja: 30, purchases: 30, payments: 30, remitos: 15, providerLedger: 45,
      providerPayments: 45, clientTransfers: 30, vendorLedger: 15, attendance: 45, employeePayments: 45,
      employeeReimbursements: 45, performanceAdjustments: 45, stockMovements: 15, cashClosings: 30,
      priceAutoLog: 15, replacements: 15, billingLog: 90, checklistLog: 15, deletedOrders: 7 }
  },
  conservador: {
    itemsOrders: 10, itemsPurchases: 10,
    days: { orders: 60, saldos: 60, caja: 60, purchases: 60, payments: 60, remitos: 30, providerLedger: 60,
      providerPayments: 60, clientTransfers: 60, vendorLedger: 30, attendance: 60, employeePayments: 60,
      employeeReimbursements: 60, performanceAdjustments: 60, stockMovements: 30, cashClosings: 60,
      priceAutoLog: 30, replacements: 30, billingLog: 120, checklistLog: 30, deletedOrders: 15 }
  }
};
const STATE_WINDOW_DEFAULT = String(process.env.STATE_WINDOW_PRESET || "liviano").trim().toLowerCase();
// Piso de borrado: ninguna fila mas vieja que esto se puede borrar por un patch, porque ningun
// dispositivo con vista rapida la tiene cargada.
const MAX_WINDOW_DAYS = Math.max(...Object.values(STATE_WINDOW_PRESETS)
  .flatMap((preset) => Object.values(preset.days))) + 30;

function recordDate(row) {
  if (!row) return "";
  // billingLog usa emittedAt/from y no tiene date: sin esto quedaba sin fecha y se filtraba entero,
  // por eso el "Historial de emisiones" de Facturacion aparecia vacio en los dispositivos.
  return String(row.date || row.dayKey || row.from || String(row.emittedAt || row.createdAt || row.timestamp || row.at || "").slice(0, 10) || "").slice(0, 10);
}

function cutoffDate(days) {
  return new Date(Date.now() - Number(days || 0) * 86400000).toISOString().slice(0, 10);
}

// Quita las filas de apertura: son un resumen que arma el servidor, nunca datos reales.
function stripOpeningRows(data) {
  const clean = { ...(data || {}) };
  WINDOW_COLLECTIONS.forEach((key) => {
    if (Array.isArray(clean[key])) clean[key] = clean[key].filter((row) => !isOpeningRow(row));
  });
  return clean;
}

// Ventana pareja de N dias para todas las colecciones, con los items incluidos: es la que pide
// "Cargar historial parcial" desde la app.
function windowPresetForDays(days) {
  const n = Math.max(1, Math.min(3650, Math.round(Number(days) || 0)));
  const uniform = {};
  WINDOW_COLLECTIONS.forEach((key) => { uniform[key] = n; });
  return { itemsOrders: n, itemsPurchases: n, days: uniform, custom: n };
}

// ---------- Compactado de pedidos ----------
// Cada item repite datos que YA estan en el catalogo de productos (nombre, unidad, IVA, a quien
// esta asignado) y valores que se recalculan solos (subtotal, IVA del renglon). A 200 pedidos por
// dia eso son megas de texto repetido. Se sacan del envio SOLO cuando el valor coincide EXACTO
// con lo que el dispositivo puede reconstruir, asi la reconstruccion es identica y no se pierde
// nada; si algun valor difiere (un precio a mano, un nombre viejo), viaja tal cual.
const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;
// Campos de texto que viajan solo si tienen contenido; el cliente los repone como "".
const ORDER_EMPTY_STRING_FIELDS = ["notes", "priceTier", "deliveryVehicleId"];

function compactOrderItem(item, product) {
  if (!item || !product) return item;
  const out = { ...item };
  if (out.productName === product.name) delete out.productName;
  if (out.unitType === product.unitType) delete out.unitType;
  if ((out.assignedToType || "") === (product.assignedToType || "")) delete out.assignedToType;
  if ((out.assignedToId || "") === (product.assignedToId || "")) delete out.assignedToId;
  if (out.ivaRate != null && Number(out.ivaRate) === Number(product.ivaType)) delete out.ivaRate;
  const subtotal = round2(Number(out.quantity || 0) * Number(out.unitPrice || 0));
  if (out.subtotal != null && round2(out.subtotal) === subtotal) delete out.subtotal;
  const rate = item.ivaRate != null ? Number(item.ivaRate) : Number(product.ivaType || 0);
  if (out.ivaAmount != null && round2(out.ivaAmount) === round2(subtotal * rate / 100)) delete out.ivaAmount;
  if (out.note === "") delete out.note;
  return out;
}

function compactOrder(order, productsById, clientsById) {
  const out = { ...order };
  const client = clientsById.get(String(out.clientId || ""));
  if (client) {
    if ((out.deliveryVehicleId || "") === (client.vehicleId || "")) delete out.deliveryVehicleId;
    if ((out.priceTier || "") === (client.priceTier || "")) delete out.priceTier;
    if (out.priceAdjustmentPct != null && Number(out.priceAdjustmentPct) === Number(client.priceAdjustmentPct || 0)) delete out.priceAdjustmentPct;
  }
  // Solo se saca lo que el cliente sabe reconstruir (ver expandCompactOrders en app.js). Nada de
  // borrar campos vacios en general: cualquier campo que el cliente no restaure volveria como
  // undefined en vez de "" y el pedido dejaria de ser identico.
  ORDER_EMPTY_STRING_FIELDS.forEach((key) => { if (out[key] === "") delete out[key]; });
  if (Array.isArray(out.items) && out.items.length) {
    out.items = out.items.map((item) => compactOrderItem(item, productsById.get(String(item && item.productId))));
  }
  return out;
}

function compactOrders(orders, data) {
  const productsById = new Map((data.products || []).map((p) => [String(p && p.id), p]));
  const clientsById = new Map((data.clients || []).map((c) => [String(c && c.id), c]));
  return (orders || []).map((order) => compactOrder(order, productsById, clientsById));
}

function buildWindowedState(data, presetName, customDays) {
  const preset = customDays ? windowPresetForDays(customDays) : STATE_WINDOW_PRESETS[presetName];
  if (!preset) return { data, window: { preset: "full", full: true } };
  const source = data || {};
  const out = {};
  const cutoffs = {};
  Object.keys(source).forEach((key) => {
    const days = preset.days[key];
    if (days == null || !Array.isArray(source[key])) { out[key] = source[key]; return; }
    cutoffs[key] = cutoffDate(days);
    // Una fila sin fecha reconocible viaja siempre entera: es preferible mandar de mas a que
    // desaparezca del sistema sin que nadie se entere.
    out[key] = source[key].filter((row) => { const d = recordDate(row); return !isOpeningRow(row) && (!d || d >= cutoffs[key]); });
  });
  // Las filas sin fecha tampoco cuentan para los saldos de apertura: ya viajan enteras.
  const before = (key) => (source[key] || []).filter((row) => { const d = recordDate(row); return !isOpeningRow(row) && d && d < cutoffs[key]; });

  // Saldo de cada cliente anterior al corte, en una sola fila.
  const byClient = {};
  before("saldos").forEach((row) => { byClient[row.clientId] = (byClient[row.clientId] || 0) + Number(row.amount || 0); });
  out.saldos = Object.keys(byClient)
    .filter((clientId) => Math.abs(byClient[clientId]) > 0.001)
    .map((clientId) => ({
      id: "SAL-APERTURA-" + clientId, date: cutoffs.saldos, clientId, type: "apertura",
      description: "Saldo anterior al " + cutoffs.saldos, amount: byClient[clientId], balance: byClient[clientId],
      relatedEntityType: "apertura", __opening: true
    })).concat(out.saldos || []);

  const byBox = {};
  before("caja").forEach((row) => {
    const boxId = row.cashBoxId || "";
    byBox[boxId] = byBox[boxId] || { in: 0, out: 0 };
    byBox[boxId].in += Number(row.amountIngreso || 0);
    byBox[boxId].out += Number(row.amountEgreso || 0);
  });
  out.caja = Object.keys(byBox).map((boxId) => ({
    id: "CAJ-APERTURA-" + (boxId || "sin-caja"), date: cutoffs.caja, type: "apertura",
    concept: "Saldo de caja anterior al " + cutoffs.caja, amountIngreso: byBox[boxId].in,
    amountEgreso: byBox[boxId].out, cashBoxId: boxId, relatedEntityType: "apertura", __opening: true
  })).concat(out.caja || []);

  const byProvider = {};
  before("providerLedger").forEach((row) => { byProvider[row.providerId] = (byProvider[row.providerId] || 0) + Number(row.amount || 0); });
  out.providerLedger = Object.keys(byProvider)
    .filter((providerId) => Math.abs(byProvider[providerId]) > 0.001)
    .map((providerId) => ({
      id: "PLED-APERTURA-" + providerId, date: cutoffs.providerLedger, providerId, type: "apertura",
      description: "Saldo anterior al " + cutoffs.providerLedger, amount: byProvider[providerId],
      balance: byProvider[providerId], relatedEntityType: "apertura", __opening: true
    })).concat(out.providerLedger || []);

  // Los pedidos y compras mas viejos viajan sin el detalle de items (los totales ya estan en la
  // cabecera). Se piden aparte si se necesita el detalle.
  const stripItems = (rows, days) => (rows || []).map((row) => (
    recordDate(row) < cutoffDate(days) && Array.isArray(row.items) && row.items.length
      ? { ...row, items: [], itemsCount: row.items.length, __itemsStripped: true }
      : row
  ));
  out.orders = compactOrders(stripItems(out.orders, preset.itemsOrders), source);
  out.purchases = stripItems(out.purchases, preset.itemsPurchases);

  return {
    data: out,
    window: {
      preset: preset.custom ? "dias-" + preset.custom : presetName,
      days: preset.custom || null,
      full: false,
      cutoffs,
      itemsFrom: cutoffDate(preset.itemsOrders)
    }
  };
}

// Une lo que manda un cliente con ventana contra lo guardado: NUNCA borra lo que quedo afuera de
// su ventana ni pierde los items que no viajaron. Sin esto, un PUT completo desde un celular
// borraria todo el historial.
function mergeWindowedState(stored, incoming) {
  const base = stored || {};
  const next = stripOpeningRows(incoming || {});
  WINDOW_COLLECTIONS.forEach((key) => {
    const incomingRows = Array.isArray(next[key]) ? next[key] : null;
    const storedRows = Array.isArray(base[key]) ? base[key] : [];
    if (!incomingRows) { if (storedRows.length) next[key] = storedRows; return; }
    const incomingIds = new Set(incomingRows.map((row) => row && row.id).filter(Boolean));
    const storedById = new Map(storedRows.map((row) => [row && row.id, row]));
    // Los items que el cliente no recibio se recuperan de lo guardado.
    const restored = incomingRows.map((row) => {
      if (!row) return row;
      const previous = storedById.get(row.id);
      if (row.__itemsStripped) {
        const merged = { ...row, items: previous && Array.isArray(previous.items) ? previous.items : [] };
        delete merged.__itemsStripped;
        delete merged.itemsCount;
        return merged;
      }
      return previous ? keepStoredItems(key, row, previous) : row;
    });
    const kept = storedRows.filter((row) => row && row.id && !incomingIds.has(row.id));
    next[key] = kept.concat(restored);
  });
  return next;
}

// Solo la fecha del ultimo cambio (unos pocos bytes). El sondeo automatico pregunta por aca y
// baja el estado unicamente si hay algo nuevo; antes se descargaba el estado ENTERO cada 25
// segundos y recien despues se comparaba la fecha, aunque no hubiera cambiado nada.
app.get("/state/version", authenticate, requireRole(...STATE_READ_ROLES), async (req, res) => {
  const { rows } = await pool.query("SELECT updated_at FROM app_state WHERE id = 'main'");
  if (!rows.length) return res.status(404).json({ error: "Sin datos guardados todavía." });
  res.json({ updatedAt: rows[0].updated_at.toISOString() });
});

app.get("/state", authenticate, requireRole(...STATE_READ_ROLES), async (req, res) => {
  const { rows } = await pool.query("SELECT data, updated_at FROM app_state WHERE id = 'main'");
  if (!rows.length) return res.status(404).json({ error: "Sin datos guardados todavía." });
  const clean = stripHistoryFromState(rows[0].data);
  const requested = String(req.query.window || "").trim().toLowerCase();
  const customDays = Number(req.query.days || 0) > 0 ? Number(req.query.days) : 0;
  const presetName = requested === "full" ? "" : (requested || STATE_WINDOW_DEFAULT);
  const built = buildWindowedState(clean, presetName, customDays);
  res.json({ data: stripPasswordsForClient(built.data), window: built.window, updatedAt: rows[0].updated_at.toISOString() });
});

app.get("/product-history", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const history = await loadProductHistoryState(pool);
  if (String(req.query.mode || "") === "matrix") {
    const stateRow = await pool.query("SELECT data, updated_at FROM app_state WHERE id = 'main'");
    const stateUpdatedAt = stateRow.rows[0] && stateRow.rows[0].updated_at ? stateRow.rows[0].updated_at.toISOString() : "";
    const cacheKey = [
      String(req.query.from || ""),
      String(req.query.to || ""),
      String(history.updatedAt || ""),
      stateUpdatedAt
    ].join("|");
    if (historyMatrixCache.has(cacheKey)) return res.json(historyMatrixCache.get(cacheKey));
    const stateData = stateRow.rows[0] ? stateRow.rows[0].data : {};
    const derivado = historyRecordsFromState(stateData, req.query.from, req.query.to);
    const listPriceHistory = filterHistoryByRange(history.listPriceHistory, req.query.from, req.query.to);
    const salesQuantityHistory = filterHistoryByRange(history.salesQuantityHistory, req.query.from, req.query.to);
    const purchaseHistory = filterHistoryByRange(history.purchaseHistory, req.query.from, req.query.to);
    const productMap = productLookupFromState(stateData);
    return res.json(rememberHistoryMatrixCache(cacheKey, {
      purchaseRows: buildPurchaseHistoryMatrix(purchaseHistory.length ? purchaseHistory : derivado.purchaseHistory, productMap),
      salesRows: buildSalesHistoryMatrix(
        salesQuantityHistory.length ? salesQuantityHistory : derivado.salesQuantityHistory,
        listPriceHistory.length ? listPriceHistory : derivado.listPriceHistory,
        productMap
      ),
      updatedAt: history.updatedAt
    }));
  }
  const stateRowPlain = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  const derivadoPlain = historyRecordsFromState(stateRowPlain.rows[0] ? stateRowPlain.rows[0].data : {}, req.query.from, req.query.to);
  const listPriceHistory = filterHistoryByRange(history.listPriceHistory, req.query.from, req.query.to);
  const salesQuantityHistory = filterHistoryByRange(history.salesQuantityHistory, req.query.from, req.query.to);
  const purchaseHistory = filterHistoryByRange(history.purchaseHistory, req.query.from, req.query.to);
  res.json({
    listPriceHistory: listPriceHistory.length ? listPriceHistory : derivadoPlain.listPriceHistory,
    salesQuantityHistory: salesQuantityHistory.length ? salesQuantityHistory : derivadoPlain.salesQuantityHistory,
    purchaseHistory: purchaseHistory.length ? purchaseHistory : derivadoPlain.purchaseHistory,
    updatedAt: history.updatedAt
  });
});

app.put("/state", authenticate, requireRole(...SYNC_ROLES), async (req, res) => {
  const body = req.body || {};
  if (!body.data || typeof body.data !== "object") {
    return res.status(400).json({ error: "Cuerpo inválido: se espera { data: { ... } }." });
  }
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const current = await clientDb.query("SELECT updated_at, data FROM app_state WHERE id = 'main' FOR UPDATE");
    const beforeData = current.rows.length ? current.rows[0].data : {};
    const beforeCounts = {
      orders: Array.isArray(beforeData.orders) ? beforeData.orders.length : 0,
      clients: Array.isArray(beforeData.clients) ? beforeData.clients.length : 0,
      products: Array.isArray(beforeData.products) ? beforeData.products.length : 0
    };
    if (current.rows.length) {
      if (body.baseUpdatedAt === undefined || body.baseUpdatedAt === null) {
        await clientDb.query("ROLLBACK");
        return res.status(409).json({ error: "conflicto: el cliente no tiene la última version. Descargue primero.", updatedAt: current.rows[0].updated_at.toISOString() });
      }
      const storedIso = current.rows[0].updated_at.toISOString();
      if (storedIso !== String(body.baseUpdatedAt)) {
        await clientDb.query("ROLLBACK");
        return res.status(409).json({ error: "conflicto: el servidor tiene una version mas nueva", updatedAt: storedIso });
      }
    }
    await upsertProductHistoryState(clientDb, body.data, req.user.username);
    // El cliente pudo haber descargado solo una ventana: se preserva el historial que no tiene.
    const cleanData = protectManualBalanceAdjustments(beforeData, stripHistoryFromState(mergeWindowedState(beforeData, body.data)), req.user.role);
    const margenPut = enforceMinMarginOnServer(beforeData, cleanData);
    const repreciadosPut = margenPut + repriceOrdersOnServer(beforeData, cleanData, new Date().toISOString())
      + normalizeOrdersOnServer(beforeData, cleanData, new Date().toISOString());
    alignChangedOrderSaldos(beforeData, cleanData);
    const reparoPut = repairAccounting(cleanData);
    if (reparoPut.changed) await logRepair(clientDb, "escritura", req.user.username, reparoPut.report);
    const clavesPut = takeUserPasswords(cleanData, beforeData);
    const saved = await clientDb.query(
      `INSERT INTO app_state (id, data, updated_at, updated_by) VALUES ('main', $1, now(), $2)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
       RETURNING updated_at`,
      [cleanData, req.user.username]
    );
    await clientDb.query("INSERT INTO state_history (data, updated_by) VALUES ($1, $2)", [cleanData, req.user.username]);
    await clientDb.query(
      "DELETE FROM state_history WHERE id NOT IN (SELECT id FROM state_history ORDER BY id DESC LIMIT $1)",
      [STATE_HISTORY_KEEP]
    );
    // Reemplazo completo del estado (restaurar un backup, subir todo): el espejo se rehace entero.
    await mirrorStateToTables(clientDb, cleanData);
    await syncUsersFromState(clientDb, cleanData, clavesPut);
    const afterCounts = {
      orders: Array.isArray(cleanData.orders) ? cleanData.orders.length : 0,
      clients: Array.isArray(cleanData.clients) ? cleanData.clients.length : 0,
      products: Array.isArray(cleanData.products) ? cleanData.products.length : 0
    };
    await clientDb.query(
      "INSERT INTO state_writes (updated_by, orders_before, orders_after, clients_before, clients_after, products_before, products_after, diff_orders) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [req.user.username, beforeCounts.orders, afterCounts.orders, beforeCounts.clients, afterCounts.clients, beforeCounts.products, afterCounts.products, afterCounts.orders - beforeCounts.orders]
    );
    await clientDb.query("COMMIT");
    syncSheetsFromStateDiff(beforeData, cleanData);
    res.json({ ok: true, updatedAt: saved.rows[0].updated_at.toISOString(), serverChanged: repreciadosPut > 0 || reparoPut.changed, repriced: repreciadosPut });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("PUT /state:", error);
    res.status(500).json({ error: "No se pudo guardar el estado: " + error.message });
  } finally {
    clientDb.release();
  }
});

// Aplica la lista de precios ACTUAL a todos los pedidos de un dia (salvo precios cargados a mano,
// reposiciones y carga historica). Lo hace el servidor sobre todos los pedidos, no un equipo sobre
// los que tiene: asi el resultado es el mismo en todos los dispositivos.
// ---------- Control: clientes con mas deuda que lo habitual ----------
// Los dispositivos bajan pocos dias de saldos y pagos (vista rapida), asi que el promedio de 8
// semanas solo se puede calcular aca, con el historial completo. Misma regla que muestra la web.
function controlClientDebts(data, today) {
  const addDays = (iso, n) => new Date(new Date(iso + "T12:00:00Z").getTime() + n * 86400000).toISOString().slice(0, 10);
  const muestras = [];
  for (let k = 1; k <= 8; k += 1) muestras.push(addDays(today, -7 * k));
  const porCliente = new Map();
  (data.saldos || []).forEach((e) => {
    if (!e || !e.clientId) return;
    if (!porCliente.has(e.clientId)) porCliente.set(e.clientId, []);
    porCliente.get(e.clientId).push(e);
  });
  const desde = addDays(today, -56);
  const compras = new Map();
  (data.orders || []).forEach((o) => {
    if (!o || ["cancelado", "anulado"].includes(o.status) || String(o.date || "") < desde || String(o.date || "") > today) return;
    compras.set(o.clientId, (compras.get(o.clientId) || 0) + Number(o.totalAmount || 0));
  });
  const ultimoPago = new Map();
  (data.payments || []).forEach((p) => {
    if (!p || p.status === "anulado") return;
    const ids = Array.isArray(p.groupClientIds) && p.groupClientIds.length ? p.groupClientIds : [p.clientId];
    ids.forEach((id) => { if (String(p.date || "") > String(ultimoPago.get(id) || "")) ultimoPago.set(id, p.date); });
  });
  const out = [];
  (data.clients || []).filter((c) => c && c.isActive !== false).forEach((client) => {
    const movs = porCliente.get(client.id) || [];
    const saldoAl = (d) => movs.reduce((s, e) => s + (String(e.date || "") <= d ? Number(e.amount || 0) : 0), 0);
    const actual = movs.reduce((s, e) => s + Number(e.amount || 0), 0);
    if (!(actual > 1000)) return;
    const semanal = (compras.get(client.id) || 0) / 8;
    const primerMov = movs.reduce((min, e) => (!min || String(e.date || "") < min ? String(e.date || "") : min), "");
    const validas = muestras.filter((d) => primerMov && d >= primerMov);
    const habitual = validas.length >= 3 ? validas.reduce((s, d) => s + Math.max(0, saldoAl(d)), 0) / validas.length : null;
    const pago = ultimoPago.get(client.id) || "";
    const diasSinPagar = pago ? Math.round((new Date(today + "T12:00:00Z") - new Date(pago + "T12:00:00Z")) / 86400000) : null;
    const motivos = [];
    if (habitual !== null && actual > habitual * 1.5 && actual - habitual > Math.max(semanal * 0.5, 5000)) motivos.push({ tipo: "habitual", monto: actual - habitual });
    if (habitual === null && semanal > 0 && actual > semanal * 3) motivos.push({ tipo: "semanas" });
    if ((diasSinPagar === null || diasSinPagar > 14) && actual > Math.max(semanal, 5000)) motivos.push({ tipo: "sin_pago", dias: diasSinPagar });
    if (!motivos.length) return;
    out.push({ clientId: client.id, actual, habitual, semanal, diasSinPagar, motivos, exceso: habitual !== null ? actual - habitual : actual });
  });
  return out.sort((a, b) => b.exceso - a.exceso);
}

// Diferencias de caja de cada empleado en los ultimos 30 dias: un faltante chico que se repite
// no se ve mirando un solo dia.
function controlCashHistory(data, today) {
  const desde = new Date(new Date(today + "T12:00:00Z").getTime() - 30 * 86400000).toISOString().slice(0, 10);
  const cierres = (data.cashClosings || []).filter((c) => c && String(c.date || "") >= desde && String(c.date || "") <= today);
  const asistencia = (data.attendance || []).filter((a) => a && a.present && String(a.date || "") >= desde && String(a.date || "") < today);
  return (data.users || []).filter((u) => u && u.role === "employee" && u.isActive !== false).map((u) => {
    const mios = cierres.filter((c) => c.userId === u.id);
    const conCierre = new Set(mios.map((c) => c.date));
    const sinCierre = Array.from(new Set(asistencia.filter((a) => a.userId === u.id && !conCierre.has(a.date)).map((a) => a.date))).sort();
    const conDif = mios.filter((c) => Math.abs(Number(c.cashDiff || 0)) >= 1 || Math.abs(Number(c.collectDiff || 0)) >= 1);
    return {
      userId: u.id, name: u.name, cierres: mios.length, sinCierre,
      difCaja: mios.reduce((s, c) => s + Number(c.cashDiff || 0), 0),
      difCobro: mios.reduce((s, c) => s + Number(c.collectDiff || 0), 0),
      diasConDiferencia: conDif.length,
      faltantes: mios.filter((c) => Number(c.cashDiff || 0) <= -1).length
    };
  }).filter((x) => x.cierres || x.sinCierre.length);
}

app.get("/control/client-debts", authenticate, requireRole("manager", "admin"), async (req, res) => {
  try {
    const row = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
    const data = row.rows.length ? row.rows[0].data || {} : {};
    const today = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || "")) ? String(req.query.date) : today;
    res.json({ ok: true, today, date, clients: controlClientDebts(data, today), cash: controlCashHistory(data, today), checks: controlPaymentChecks(data, date) });
  } catch (error) {
    console.error("control/client-debts:", error.message);
    res.status(500).json({ error: "No se pudo calcular." });
  }
});

// ---------- Control: resumen diario por correo al gerente ----------
function controlEmailRecipients(data) {
  const settings = data.appSettings || {};
  const extra = String(settings.controlEmailTo || "").split(/[,;\s]+/).filter((x) => /@/.test(x));
  if (extra.length) return extra;
  const managers = (data.users || []).filter((u) => u && u.role === "manager" && u.isActive !== false && u.email).map((u) => u.email);
  return managers.length ? managers : [process.env.MANAGER_EMAIL].filter(Boolean);
}

async function sendControlDailyEmail(date, opciones = {}) {
  const row = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  const data = row.rows.length ? row.rows[0].data || {} : {};
  const settings = data.appSettings || {};
  const to = controlEmailRecipients(data);
  if (opciones.soloWhatsapp || !to.length || settings.mailingEnabled === false) {
    const today0 = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    const whatsapp = await sendControlWhatsapp(data, controlDailySummary(data, date, controlClientDebts(data, today0)).linea);
    return { sent: false, whatsapp, reason: opciones.soloWhatsapp ? "El correo del resumen esta desactivado." : !to.length ? "No hay correo del gerente (cargalo en Usuarios o en Configuracion)." : "Los correos automaticos estan desactivados en Configuracion." };
  }
  const today = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const summary = controlDailySummary(data, date, controlClientDebts(data, today));
  const fecha = date.split("-").reverse().join("/");
  const subject = (summary.problemas ? "⚠ Control " + fecha + ": " + summary.problemas + " punto(s) para revisar" : "✔ Control " + fecha + ": todo en orden");
  // Resumen del dia (pedidos, kilos, ventas, cobros, saldo de clientes) y los mensajes de WhatsApp.
  const ventas = dailySalesSummary(data, date);
  let mensajes = [];
  try {
    mensajes = (await pool.query("SELECT chat_id, chat_name, is_group, sender_phone, sender_name, from_me, text, ts FROM whatsapp_archive WHERE (ts AT TIME ZONE 'America/Argentina/Buenos_Aires')::date = $1::date ORDER BY chat_id, ts", [date])).rows;
  } catch (e) { console.warn("Correo diario: no se pudieron leer los mensajes de WhatsApp:", e.message); }
  const html = summary.html.replace(/<\/div>\s*$/, "") + dailySalesHtml(ventas) + archiveEmailHtml(mensajes, clientNameByPhone(data)) + "</div>";
  const sent = await sendMail(to.join(","), subject, html);
  const whatsapp = await sendControlWhatsapp(data, summary.linea);
  return { sent, to, problemas: summary.problemas, counts: summary.counts, whatsapp, ventas: dailySalesLine(ventas), mensajes: mensajes.length };
}

// Resumen de Control por WhatsApp (plantilla de Meta con una variable) a los numeros elegidos o al
// telefono del gerente.
async function botRequest(path, body) {
  const botUrl = process.env.BOT_BROADCAST_URL || "";
  if (!botUrl) return { ok: false, error: "Falta BOT_BROADCAST_URL en el servidor." };
  const url = path === "/broadcast" ? botUrl : botUrl.replace(/\/broadcast\/?$/, "") + path;
  try {
    const r = await fetch(url, { headers: { "content-type": "application/json", "x-broadcast-key": process.env.BROADCAST_KEY || "" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) return { ok: false, error: "El bot rechazo la clave: BROADCAST_KEY falta o no coincide entre la API y el bot." };
    if (!r.ok) return { ok: false, status: r.status, error: (j && j.error) || "HTTP " + r.status };
    return { ok: true, ...j };
  } catch (e) {
    return { ok: false, error: "No se pudo conectar con el bot (" + e.message + ")." };
  }
}

function controlWhatsappNumbers(data) {
  const settings = data.appSettings || {};
  const propios = String(settings.controlWhatsappTo || "").split(/[,;\s]+/).map((x) => x.replace(/\D/g, "")).filter((x) => x.length >= 10);
  if (propios.length) return propios;
  return (data.users || []).filter((u) => u && u.role === "manager" && u.isActive !== false && u.phone).map((u) => String(u.phone).replace(/\D/g, "")).filter((x) => x.length >= 10);
}

async function sendControlWhatsapp(data, linea) {
  const settings = data.appSettings || {};
  const templateName = String(settings.controlWhatsappTemplate || "").trim();
  if (!templateName || settings.controlWhatsappEnabled === false || whatsappOff(settings)) return { sent: 0, skipped: "sin plantilla configurada" };
  const numbers = controlWhatsappNumbers(data);
  if (!numbers.length) return { sent: 0, skipped: "sin numero (cargalo en Configuracion o en el telefono del gerente)" };
  const r = await botRequest("/broadcast", { numbers, templateName, lang: settings.controlWhatsappLang || "es", params: [linea] });
  return r.ok ? { sent: r.sent || 0, failed: r.failed || 0, errors: r.errors || [], numbers } : { sent: 0, error: r.error };
}

app.get("/whatsapp/status", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const health = await botRequest("/health");
  const row = await pool.query("SELECT data->'appSettings' AS s FROM app_state WHERE id = 'main'").catch(() => ({ rows: [] }));
  const s = (row.rows[0] && row.rows[0].s) || {};
  res.json({
    ok: true,
    botUrl: !!process.env.BOT_BROADCAST_URL,
    broadcastKey: !!process.env.BROADCAST_KEY,
    bot: health.ok ? health.configured || {} : null,
    botError: health.ok ? "" : health.error,
    webhookUrl: (process.env.API_DOMAIN ? "https://" + process.env.API_DOMAIN : "https://<dominio de la API>") + "/wa/webhook",
    templates: {
      mora: s.dunningWhatsappTemplate || "", feriado: s.holidayTemplateName || "", cambioPedido: s.orderChangeTemplateName || "",
      subaPrecio: s.priceIncreaseTemplateName || "", resumenControl: s.controlWhatsappTemplate || ""
    }
  });
});

// Gestión de plantillas: el token de Meta permanece en el bot, detrás de la clave interna.
const templateProxy = (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = req.params.id;
  if (id && !/^\d+$/.test(id)) return res.status(400).json({ error: "ID de plantilla inválido." });
  return botRequest("/templates" + (id ? "/" + id : ""), req.method === "POST" ? (req.body || {}) : undefined)
    .then(r => res.status(r.ok ? 200 : (r.status || 502)).json(r));
};
app.get("/whatsapp/templates", authenticate, requireRole("manager", "admin"), templateProxy);
app.post("/whatsapp/templates", authenticate, requireRole("manager", "admin"), templateProxy);
app.post("/whatsapp/templates/:id", authenticate, requireRole("manager", "admin"), templateProxy);

app.post("/whatsapp/test", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const number = String((req.body && req.body.number) || "").replace(/\D/g, "");
  const templateName = String((req.body && req.body.templateName) || "").trim();
  if (number.length < 10) return res.status(400).json({ error: "Numero invalido: usa 549 + caracteristica + numero (ej. 5493871234567)." });
  if (!templateName) return res.status(400).json({ error: "Elegi la plantilla a probar." });
  const r = await botRequest("/broadcast", { numbers: [number], templateName, lang: (req.body && req.body.lang) || "es", params: ["Prueba de Pare Carrito: si te llega este mensaje, el bot de WhatsApp esta vinculado."] });
  if (!r.ok) return res.status(502).json({ error: r.error });
  res.json({ ok: true, sent: r.sent || 0, failed: r.failed || 0, errors: r.errors || [] });
});

// Alta, cambio de contraseña, vencimiento y baja del acceso del revisor (gerente/admin).
app.get("/admin/meta-reviewer", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query("SELECT u.is_active, r.expires_at, r.last_login_at, r.tests_sent, r.updated_at FROM users u JOIN reviewer_access r ON r.user_id = u.id WHERE u.id = $1", [REVIEWER_USER_ID]);
  const r = rows[0];
  res.json({ ok: true, username: REVIEWER_USERNAME, exists: !!r, active: !!(r && r.is_active && new Date(r.expires_at).getTime() > Date.now()), enabled: !!(r && r.is_active), expiresAt: r ? r.expires_at : null, lastLoginAt: r ? r.last_login_at : null, testsSent: r ? r.tests_sent : 0 });
});

app.post("/admin/meta-reviewer", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const body = req.body || {};
  const password = typeof body.password === "string" ? body.password : "";
  const enabled = body.enabled !== false;
  const days = Math.max(1, Math.min(60, Math.round(Number(body.days) || 30)));
  if (password && password.length < 10) return res.status(400).json({ error: "La contraseña del revisor tiene que tener al menos 10 caracteres." });
  const existing = await pool.query("SELECT 1 FROM users WHERE id = $1", [REVIEWER_USER_ID]);
  if (!existing.rows.length && !password) return res.status(400).json({ error: "Poné una contraseña para crear el acceso." });
  const taken = await pool.query("SELECT 1 FROM users WHERE lower(username) = lower($1) AND id <> $2", [REVIEWER_USERNAME, REVIEWER_USER_ID]);
  if (taken.rows.length) return res.status(409).json({ error: "Ya existe otro usuario llamado " + REVIEWER_USERNAME + "." });
  const hash = password ? await bcrypt.hash(password, 10) : null;
  await pool.query(
    `INSERT INTO users (id, username, name, email, role, password_hash, password_fingerprint, is_active, updated_at)
     VALUES ($1, $2, 'Revisor Meta', '', $3, $4, '', $5, now())
     ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, is_active = EXCLUDED.is_active, password_hash = COALESCE($6, users.password_hash), updated_at = now()`,
    [REVIEWER_USER_ID, REVIEWER_USERNAME, REVIEWER_ROLE, hash || "", enabled, hash]
  );
  await pool.query(
    `INSERT INTO reviewer_access (user_id, expires_at, created_by, updated_at) VALUES ($1, now() + ($2 || ' days')::interval, $3, now())
     ON CONFLICT (user_id) DO UPDATE SET expires_at = CASE WHEN $4 THEN now() + ($2 || ' days')::interval ELSE reviewer_access.expires_at END, created_by = EXCLUDED.created_by, updated_at = now()`,
    [REVIEWER_USER_ID, String(days), req.user.username, enabled]
  );
  console.log("Acceso del revisor de Meta " + (enabled ? "activado por " + days + " dias" : "desactivado") + " por " + req.user.username + (password ? " (contraseña nueva)" : "") + ".");
  res.json({ ok: true });
});

// Lo que ve el revisor: si el bot esta conectado (sin datos secretos), las plantillas y ejemplos
// con datos ficticios de los avisos que manda el sistema.
const REVIEWER_DEMO = {
  negocio: "Pare Carrito SAS (distribuidora de frutas y verduras)",
  clientes: [
    { nombre: "Almacén Demo Norte", telefono: "+54 9 387 000-0001" },
    { nombre: "Verdulería Ejemplo", telefono: "+54 9 387 000-0002" }
  ],
  avisos: [
    { clave: "pedido", titulo: "Pedido recibido por WhatsApp", texto: "El cliente escribe su pedido (\"2 kg de tomate, 1 cajón de banana\"), el sistema lo interpreta y responde con el resumen para confirmar." },
    { clave: "cambioPedido", titulo: "Cambio en un pedido", texto: "Si al preparar el pedido se agrega o se quita un producto, el cliente recibe un aviso con el cambio." },
    { clave: "mora", titulo: "Recordatorio de saldo", texto: "Recordatorio amable al cliente con saldo pendiente, con el monto adeudado." },
    { clave: "feriado", titulo: "Aviso de feriado", texto: "Aviso a los clientes de los días sin reparto." },
    { clave: "subaPrecio", titulo: "Aviso de cambio de precios", texto: "Aviso cuando cambia el precio de productos que el cliente compra seguido." },
    { clave: "resumenControl", titulo: "Resumen diario para el gerente", texto: "Resumen nocturno para el gerente: pedidos entregados, caja y transferencias por revisar." }
  ]
};

const reviewerTests = [];
app.get("/revisor/info", authenticate, requireRole(REVIEWER_ROLE), async (req, res) => {
  const health = await botRequest("/health");
  const list = await botRequest("/templates");
  const templates = list.ok && Array.isArray(list.templates)
    ? list.templates.filter((t) => t && t.name).map((t) => ({ name: t.name, language: t.language, category: t.category, status: t.status, body: t.body, variables: (String(t.body || "").match(/\{\{[^{}]*\}\}/g) || []).length }))
    : [];
  const c = health.ok ? health.configured || {} : {};
  res.json({ ok: true, demo: REVIEWER_DEMO, bot: { connected: !!health.ok, whatsapp: !!(c.token && c.phoneNumberId), webhook: !!c.appSecret }, templates, limits: { perHour: 5, perDay: 20 } });
});

// Plantillas y estados en Meta, solo lectura (mismo formato que /whatsapp/templates).
app.get("/revisor/templates", authenticate, requireRole(REVIEWER_ROLE), async (req, res) => {
  res.set("Cache-Control", "no-store");
  const r = await botRequest("/templates");
  res.status(r.ok ? 200 : (r.status || 502)).json(r);
});

// Crear una plantilla nueva (no editar las existentes, que usa el sistema): hasta 5 por dia.
const reviewerCreates = [];
app.post("/revisor/templates", authenticate, requireRole(REVIEWER_ROLE), async (req, res) => {
  res.set("Cache-Control", "no-store");
  const now = Date.now();
  while (reviewerCreates.length && now - reviewerCreates[0] > 24 * 3600 * 1000) reviewerCreates.shift();
  if (reviewerCreates.length >= 5) return res.status(429).json({ error: "Límite de 5 plantillas nuevas por día. / Limit of 5 new templates per day." });
  const body = req.body || {};
  const r = await botRequest("/templates", { name: body.name, language: body.language, category: body.category, body: body.body, sample: body.sample, footer: body.footer, accountId: body.accountId });
  if (r.ok) reviewerCreates.push(now);
  console.log("Revisor de Meta: plantilla nueva '" + String(body.name || "").slice(0, 60) + "' " + (r.ok ? "enviada a Meta" : "rechazada: " + (r.error || "")));
  res.status(r.ok ? 200 : (r.status || 502)).json(r);
});

app.post("/revisor/test", authenticate, requireRole(REVIEWER_ROLE), async (req, res) => {
  const number = String((req.body && req.body.number) || "").replace(/\D/g, "");
  const templateName = String((req.body && req.body.templateName) || "").trim();
  if (number.length < 10 || number.length > 15) return res.status(400).json({ error: "Enter the number with country code, digits only (e.g. 15551234567)." });
  const now = Date.now();
  while (reviewerTests.length && now - reviewerTests[0] > 24 * 3600 * 1000) reviewerTests.shift();
  if (reviewerTests.length >= 20 || reviewerTests.filter((t) => now - t < 3600 * 1000).length >= 5) return res.status(429).json({ error: "Test message limit reached (5 per hour, 20 per day). Please try again later." });
  const list = await botRequest("/templates");
  // Cualquier plantilla de la cuenta: Meta decide si la acepta (y la pagina muestra la respuesta).
  const t = list.ok && Array.isArray(list.templates) ? list.templates.find((x) => x && x.name === templateName) : null;
  if (!t) return res.status(400).json({ error: "Elegí una plantilla de la lista. / Choose a template from the list." });
  const n = (String(t.body || "").match(/\{\{[^{}]*\}\}/g) || []).length;
  const params = Array.from({ length: n }, () => "Mensaje de prueba de Pare Carrito para la revisión de Meta");
  reviewerTests.push(now);
  const r = await botRequest("/broadcast", { numbers: [number], templateName, lang: t.language || "es", params });
  await pool.query("UPDATE reviewer_access SET tests_sent = tests_sent + 1 WHERE user_id = $1", [req.user.sub]).catch(() => {});
  console.log("Revisor de Meta: prueba '" + templateName + "' a ..." + number.slice(-4) + (r.ok && r.sent ? " enviada" : " fallida: " + (r.error || (r.errors || []).join(" "))));
  if (!r.ok) return res.status(502).json({ error: r.error });
  res.json({ ok: true, sent: r.sent || 0, errors: r.errors || [] });
});

app.post("/control/daily-email", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const date = String((req.body && req.body.date) || new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "Fecha invalida." });
  try {
    const r = await sendControlDailyEmail(date);
    res.json({ ok: true, ...r });
  } catch (error) {
    console.error("control/daily-email:", error.message);
    res.status(500).json({ error: "No se pudo enviar el resumen." });
  }
});

// ---------- WhatsApp vinculado: aviso antes de que se desvincule ----------
// WhatsApp desvincula los dispositivos vinculados cuando el CELULAR principal pasa 14 dias sin
// conectarse. Se toma como actividad del celular el ultimo mensaje escrito desde el (sale en el
// archivo como propio; los que manda el sistema o la libreria tienen id "3EB0..." o "(sistema)").
// Al dia 13 sin actividad se manda un correo; tambien si el vinculado se desconecta y no vuelve.
async function linkedWatchCheck() {
  const st = await pool.query("SELECT data->'linkedWatch' AS w, data->'appSettings'->>'whatsappEnabled' AS on FROM app_state WHERE id = 'main'").catch(() => ({ rows: [] }));
  const w = (st.rows[0] && st.rows[0].w) || {};
  const guardar = (nuevo) => pool.query("UPDATE app_state SET data = jsonb_set(COALESCE(data, '{}'), '{linkedWatch}', $1::jsonb) WHERE id = 'main'", [JSON.stringify({ ...w, ...nuevo })]).catch(() => {});
  const status = await botRequest("/linked/status");
  if (!status.ok) return;
  const estado = String(status.status || "");
  const correo = async (asunto, html) => {
    const row = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
    const to = controlEmailRecipients((row.rows[0] && row.rows[0].data) || {});
    if (!to.length) { console.warn("Aviso WhatsApp vinculado sin destinatario de correo:", asunto); return false; }
    return sendMail(to.join(","), asunto, html);
  };
  // 1) Desconectado (y no por estar apagado a proposito) por mas de 30 minutos
  if (["desvinculado", "esperando_qr", "reconectando", "conectando", "error"].includes(estado)) {
    if (!w.caidoDesde) return guardar({ caidoDesde: new Date().toISOString(), caidoAvisado: false });
    if (!w.caidoAvisado && Date.now() - new Date(w.caidoDesde).getTime() > 30 * 60000) {
      await correo("WhatsApp vinculado desconectado - Pare Carrito", `<p>El WhatsApp vinculado del sistema está <strong>${estado === "esperando_qr" || estado === "desvinculado" ? "desvinculado: hay que escanear el QR de nuevo" : "desconectado" + (status.lastError ? " (" + String(status.lastError).replace(/[<>&]/g, "") + ")" : "")}</strong> desde las ${new Date(w.caidoDesde).toLocaleTimeString("es-AR", { timeZone: "America/Argentina/Salta", hour: "2-digit", minute: "2-digit" })}.</p><p>Mientras tanto no entran los pedidos ni los mensajes de ese número. Entrá a Configuración → "WhatsApp vinculado por QR".</p>`);
      return guardar({ caidoAvisado: true });
    }
    return;
  }
  if (w.caidoDesde) await guardar({ caidoDesde: null, caidoAvisado: false });
  if (estado !== "conectado") return;
  // 2) Celular sin actividad 13 dias
  const q = await pool.query("SELECT max(ts) AS t FROM whatsapp_archive WHERE from_me AND wa_id NOT LIKE '3EB0%' AND COALESCE(sender_name, '') NOT LIKE '%(sistema)'").catch(() => ({ rows: [] }));
  const ultimo = q.rows[0] && q.rows[0].t ? new Date(q.rows[0].t) : (status.connectedAt ? new Date(status.connectedAt) : null);
  if (!ultimo) return;
  const dias = (Date.now() - ultimo.getTime()) / 86400000;
  const clave = ultimo.toISOString().slice(0, 10);
  if (dias >= 13 && w.celularAvisado !== clave) {
    const ok = await correo("Abrí WhatsApp en el celular del negocio - Pare Carrito", `<p>El celular del WhatsApp vinculado${status.me ? " (..." + String(status.me).slice(-4) + ")" : ""} no se usa desde el <strong>${ultimo.toLocaleDateString("es-AR", { timeZone: "America/Argentina/Salta" })}</strong>.</p><p>WhatsApp desvincula el sistema si el celular pasa <strong>14 días sin conectarse</strong>. Abrí WhatsApp en ese celular con internet (y mandá un mensaje cualquiera) hoy para que no se corte.</p>`);
    if (ok !== false) await guardar({ celularAvisado: clave });
  }
}
function initLinkedWatch() {
  setInterval(() => { linkedWatchCheck().catch((e) => console.warn("Aviso WhatsApp vinculado:", e.message)); }, 60 * 60 * 1000);
  setTimeout(() => { linkedWatchCheck().catch(() => {}); }, 120000);
}

let controlEmailLastRunDate = "";
async function initControlEmailScheduler() {
  try { const { rows } = await pool.query("SELECT data->>'controlEmailLastRunDate' AS d FROM app_state WHERE id = 'main'"); controlEmailLastRunDate = (rows[0] && rows[0].d) || ""; }
  catch (e) { console.warn("No se pudo cargar controlEmailLastRunDate:", e.message); }
  setInterval(async () => {
    try {
      const art = nowArt();
      const cfg = await pool.query("SELECT data->'appSettings'->>'controlEmailEnabled' AS e, data->'appSettings'->>'controlEmailHour' AS h FROM app_state WHERE id = 'main'").catch(() => ({ rows: [] }));
      const r0 = cfg.rows[0] || {};
      const hora = Number(r0.h) >= 0 && Number(r0.h) <= 23 && r0.h !== null && r0.h !== "" ? Number(r0.h) : 21;
      if (art.hour < hora || controlEmailLastRunDate === art.dateISO) return;
      controlEmailLastRunDate = art.dateISO;
      await pool.query("UPDATE app_state SET data = jsonb_set(COALESCE(data, '{}'), '{controlEmailLastRunDate}', to_jsonb($1::text)) WHERE id = 'main'", [art.dateISO]).catch(() => {});
      const r = await sendControlDailyEmail(art.dateISO, { soloWhatsapp: r0.e === "false" });
      console.log("Resumen de Control", art.dateISO, r.sent ? "enviado a " + r.to.join(",") : "correo no enviado: " + (r.reason || "error de correo"), "| WhatsApp:", JSON.stringify(r.whatsapp || {}));
    } catch (e) { console.error("Resumen de Control fallo:", e.message); }
  }, 5 * 60 * 1000);
}

// ---------- Movimientos del banco: archivo exportado o captura de pantalla ----------
// Se devuelven los ingresos (fecha, monto, descripcion) y la web los cruza con los remitos del
// reparto pagados por transferencia.
app.post("/bank/parse", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const today = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const body = req.body || {};
  if (typeof body.text === "string" && body.text.trim()) {
    return res.json({ ok: true, provider: "archivo", movements: parseBankText(body.text, today) });
  }
  const image = parseImageDataUrl(body.imageData);
  if (!image) return res.status(400).json({ error: "Mande el archivo exportado o una captura (PNG, JPG o WEBP)." });
  if (image.byteLength > 8 * 1024 * 1024) return res.status(413).json({ error: "La imagen supera el maximo de 8 MB." });
  const prompt = "Es una captura de movimientos de una cuenta bancaria o de Mercado Pago de Argentina. Extrae SOLO los INGRESOS (dinero recibido, transferencias recibidas), no los pagos ni egresos. "
    + "Responde UNICAMENTE un arreglo JSON, sin texto alrededor: [{\"fecha\":\"AAAA-MM-DD\",\"monto\":12345.5,\"descripcion\":\"nombre de quien transfirio o detalle\"}]. "
    + "El monto es un numero sin separador de miles y con punto decimal. Si no figura el anio usa " + today.slice(0, 4) + ". Si dice Hoy usa " + today + " y si dice Ayer el dia anterior.";
  const errors = [];
  const llms = [];
  if (OPENROUTER_API_KEY) llms.push(["OpenRouter", () => visionOcrRequest(OPENROUTER_API_URL, OPENROUTER_API_KEY, OPENROUTER_VISION_MODEL, image, prompt, { "HTTP-Referer": "https://parecarrito.app", "X-Title": "Pare Carrito" })]);
  if (MOONSHOT_API_KEY) llms.push(["Kimi", () => visionOcrRequest(MOONSHOT_API_URL, MOONSHOT_API_KEY, MOONSHOT_VISION_MODEL, image, prompt)]);
  for (const [nombre, fn] of llms) {
    try {
      const movs = parseBankJson(await fn());
      if (movs) return res.json({ ok: true, provider: nombre, movements: movs });
      errors.push(nombre + ": respuesta sin movimientos");
    } catch (error) { errors.push(nombre + ": " + error.message); }
  }
  // Sin IA de texto: se lee la imagen con OCR y se interpretan los renglones.
  if (GOOGLE_VISION_API_KEY) {
    try {
      const text = await googleVisionOcrRequest(GOOGLE_VISION_URL, GOOGLE_VISION_API_KEY, image, "es");
      return res.json({ ok: true, provider: "google-vision", movements: parseBankText(text, today), text });
    } catch (error) { errors.push("Google Vision: " + error.message); }
  }
  if (!llms.length && !GOOGLE_VISION_API_KEY) return res.status(503).json({ error: "La lectura de capturas no esta configurada en el servidor (falta OPENROUTER_API_KEY, MOONSHOT_API_KEY o GOOGLE_VISION_API_KEY)." });
  return res.status(502).json({ error: "No se pudo leer la captura. " + errors.join(" | ") });
});

app.post("/orders/reprice-day", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const fecha = String((req.body && req.body.date) || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return res.status(400).json({ error: "Fecha invalida." });
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const current = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!current.rows.length) { await clientDb.query("ROLLBACK"); return res.status(404).json({ error: "Sin datos guardados todavía." }); }
    const beforeData = current.rows[0].data || {};
    const nextData = JSON.parse(JSON.stringify(beforeData));
    const pedidosDelDia = (nextData.orders || []).filter((o) => o && o.date === fecha && !["cancelado", "anulado"].includes(o.status)).length;
    const cambiados = repriceOrdersOnServer(beforeData, nextData, new Date().toISOString(), new Set([fecha]));
    if (!cambiados) {
      await clientDb.query("ROLLBACK");
      return res.json({ ok: true, date: fecha, orders: pedidosDelDia, changed: 0 });
    }
    const saved = await clientDb.query(
      "UPDATE app_state SET data = $1, updated_at = now(), updated_by = $2 WHERE id = 'main' RETURNING updated_at",
      [nextData, req.user.username]
    );
    await clientDb.query("INSERT INTO state_history (data, updated_by) VALUES ($1, $2)", [nextData, req.user.username + " (precios del " + fecha + ")"]);
    await clientDb.query("DELETE FROM state_history WHERE id NOT IN (SELECT id FROM state_history ORDER BY id DESC LIMIT $1)", [STATE_HISTORY_KEEP]);
    await mirrorStateToTables(clientDb, nextData, beforeData);
    await clientDb.query("COMMIT");
    syncSheetsFromStateDiff(beforeData, nextData);
    res.json({ ok: true, date: fecha, orders: pedidosDelDia, changed: cambiados, updatedAt: saved.rows[0].updated_at.toISOString() });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("POST /orders/reprice-day:", error);
    res.status(500).json({ error: "No se pudieron recalcular los precios: " + error.message });
  } finally {
    clientDb.release();
  }
});

app.post("/state/patch", authenticate, requireRole(...PATCH_SYNC_ROLES), async (req, res) => {
  const body = req.body || {};
  if (!body.operationId || !body.patch || typeof body.patch !== "object") {
    return res.status(400).json({ error: "Cuerpo inválido: se espera { operationId, baseUpdatedAt, patch }." });
  }
  const clientDb = await pool.connect();
  const inicioPatch = Date.now();
  try {
    await clientDb.query("BEGIN");
    // Primero se bloquea el estado y DESPUES se mira si la operacion ya se aplico. Antes se miraba
    // antes de bloquear: si el mismo envio llegaba dos veces casi juntas (el celular reintenta
    // cuando se corta la conexion), las dos pasaban el control, la segunda chocaba al guardar
    // (duplicate key, error 500) y el celular descartaba el pedido aunque ya estuviera guardado.
    const current = await clientDb.query("SELECT updated_at, data FROM app_state WHERE id = 'main' FOR UPDATE");
    const existingOp = await clientDb.query("SELECT applied_at FROM state_operations WHERE operation_id = $1", [String(body.operationId)]);
    if (existingOp.rows.length) {
      await clientDb.query("COMMIT");
      console.warn("Envio repetido de " + req.user.username + " (" + String(body.operationId) + "): ya estaba aplicado, se confirma sin volver a aplicarlo.");
      return res.json({ ok: true, duplicate: true, updatedAt: current.rows[0] ? current.rows[0].updated_at.toISOString() : null });
    }
    if (!current.rows.length) {
      await clientDb.query("ROLLBACK");
      return res.status(404).json({ error: "Sin datos guardados todavía." });
    }
    // Sin version base (el navegador todavia no bajo el estado): se acepta igual si solo agrega o
    // modifica registros (horarios, cierres de caja, pedidos, pagos...). Antes se rechazaba y el
    // cierre de caja quedaba solo en ese navegador.
    if ((body.baseUpdatedAt === undefined || body.baseUpdatedAt === null) && !canApplyStaleEmployeePatch(body.patch)) {
      await clientDb.query("ROLLBACK");
      return res.status(409).json({ error: "conflicto: operación sin version base. Descargue primero.", updatedAt: current.rows[0].updated_at.toISOString() });
    }
    const storedIso = current.rows[0].updated_at.toISOString();
    let patchAplicado = body.patch;
    if (storedIso !== String(body.baseUpdatedAt)) {
      // Un parche que solo agrega o modifica registros (sin borrar, sin precios ni configuracion) se
      // aplica sobre una version mas nueva para cualquier rol: cada registro gana por fecha y los
      // pedidos se juntan producto por producto. Antes solo los empleados podian; el gerente/admin
      // recibia conflicto, el dispositivo bajaba TODO el estado para fusionar y reintentaba (lento en
      // el celular, y a veces habia que repetir el cambio).
      const allowEmployeeMerge = canApplyStaleEmployeePatch(body.patch);
      if (!allowEmployeeMerge) {
        const conservador = conservativeStalePatch(current.rows[0].data || {}, body.patch);
        if (!conservador) {
          await clientDb.query("ROLLBACK");
          return res.status(409).json({ error: "conflicto: el servidor tiene una version mas nueva", updatedAt: storedIso });
        }
        if (conservador.omitidos.length) console.warn("Parche desactualizado de " + req.user.username + ": no se aplicaron " + conservador.omitidos.slice(0, 20).join(", ") + " (ya habian cambiado en el servidor).");
        patchAplicado = conservador.patch;
      }
    }
    const beforeData = current.rows[0].data || {};
    const nextData = protectManualBalanceAdjustments(beforeData, applyStatePatch(beforeData, patchAplicado), req.user.role);
    const margenCorregidos = enforceMinMarginOnServer(beforeData, nextData);
    const repreciados = margenCorregidos + repriceOrdersOnServer(beforeData, nextData, new Date().toISOString())
      + normalizeOrdersOnServer(beforeData, nextData, new Date().toISOString());
    const alineados = alignChangedOrderSaldos(beforeData, nextData);
    const reparoPatch = repairAccounting(nextData);
    if (reparoPatch.changed) await logRepair(clientDb, "escritura", req.user.username, reparoPatch.report);
    const clavesPatch = takeUserPasswords(nextData, beforeData);
    const saved = await clientDb.query(
      "UPDATE app_state SET data = $1, updated_at = now(), updated_by = $2 WHERE id = 'main' RETURNING updated_at",
      [nextData, req.user.username]
    );
    await clientDb.query("INSERT INTO state_operations (operation_id, operation_type, base_updated_at, applied_by, patch) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (operation_id) DO NOTHING", [String(body.operationId), String(body.operationType || "patch"), body.baseUpdatedAt, req.user.username, patchWithoutPasswords(body.patch)]);
    await clientDb.query("INSERT INTO state_history (data, updated_by) VALUES ($1, $2)", [nextData, req.user.username]);
    await clientDb.query("DELETE FROM state_history WHERE id NOT IN (SELECT id FROM state_history ORDER BY id DESC LIMIT $1)", [STATE_HISTORY_KEEP]);
    await mirrorStateToTables(clientDb, nextData, beforeData);
    await syncUsersFromState(clientDb, nextData, clavesPatch);
    await clientDb.query("COMMIT");
    syncSheetsFromStateDiff(beforeData, nextData);
    const demora = Date.now() - inicioPatch;
    if (demora > 8000) console.warn("Envio lento de " + req.user.username + ": " + Math.round(demora / 1000) + " s (" + String(body.operationId) + ").");
    // staleBase: el parche se aplico sobre una version mas nueva que la que tenia el equipo. El
    // equipo NO queda al dia: tiene que bajar el estado (si se marcara al dia, nunca recibiria lo
    // que cargaron los demas).
    // Si el servidor reprecio pedidos, el equipo tampoco queda al dia: tiene que bajar el resultado.
    res.json({ ok: true, updatedAt: saved.rows[0].updated_at.toISOString(), staleBase: storedIso !== String(body.baseUpdatedAt) || repreciados > 0 || reparoPatch.changed || alineados > 0, repriced: repreciados });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("POST /state/patch:", error);
    res.status(500).json({ error: "No se pudo aplicar la operación: " + error.message });
  } finally {
    clientDb.release();
  }
});

// ---------- Pedidos envíados por clientes ----------
function parseLinkedClientIds(value) {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (!value) return [];
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.filter(Boolean).map(String) : [];
  } catch {
    return [];
  }
}

function nextStateId(prefix, records) {
  const suffix = Date.now().toString(36) + "-" + crypto.randomBytes(3).toString("hex");
  const id = prefix + "-" + suffix;
  return (Array.isArray(records) && records.some((item) => item && item.id === id)) ? prefix + "-" + suffix + "-2" : id;
}

app.post("/orders/customer", authenticate, requireRole("customer"), async (req, res) => {
  const body = req.body || {};
  if (!body.order || typeof body.order !== "object") {
    return res.status(400).json({ error: "Cuerpo inválido: se espera { order: { ... } }." });
  }
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const userRow = await clientDb.query("SELECT client_id, linked_client_ids FROM users WHERE id = $1 OR username = $2 LIMIT 1", [req.user.sub, req.user.username]);
    const userRecord = userRow.rows[0] || {};
    const allowedClientIds = new Set([String(userRecord.client_id || ""), ...parseLinkedClientIds(userRecord.linked_client_ids)].filter(Boolean));
    const orderClientId = String(body.order.clientId || "");
    if (!allowedClientIds.has(orderClientId)) {
      await clientDb.query("ROLLBACK");
      return res.status(403).json({ error: "El cliente del pedido no esta vinculado a este usuario." });
    }
    const row = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) {
      await clientDb.query("ROLLBACK");
      return res.status(404).json({ error: "Sin datos." });
    }
    const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const data = row.rows[0].data || {};
    const espejoAntes = { __mirrorMaps: mirrorMaps(data) };
    data.orders = Array.isArray(data.orders) ? data.orders : [];
    data.saldos = Array.isArray(data.saldos) ? data.saldos : [];
    data.caja = Array.isArray(data.caja) ? data.caja : [];
    const order = {
      ...body.order,
      id: body.order.id || nextStateId("ORD", data.orders),
      userId: req.user.sub,
      clientId: orderClientId,
      exampleOnly: false,
      status: body.order.status || "pendiente",
      paymentReceived: num(body.order.paymentReceived),
      paymentStatus: body.order.paymentStatus || "pending",
      createdAt: body.order.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (data.orders.some((existing) => existing && existing.id === order.id)) {
      await clientDb.query("COMMIT");
      return res.json({ ok: true, duplicate: true, order });
    }
    const client = (Array.isArray(data.clients) ? data.clients : []).find((item) => item && String(item.id) === orderClientId);
    data.orders.push(order);
    const total = num(order.totalAmount);
    const balance = data.saldos.filter((entry) => entry && String(entry.clientId) === orderClientId).reduce((sum, entry) => sum + num(entry.amount), 0) + total;
    data.saldos.push({
      id: nextStateId("SAL", data.saldos),
      date: order.date || new Date().toISOString().slice(0, 10),
      clientId: orderClientId,
      type: "pedido",
      description: "Pedido " + order.id,
      amount: total,
      balance,
      relatedEntityId: order.id,
      relatedEntityType: "order",
      paymentMethod: "",
      notes: "Deuda generada por pedido."
    });
    data.caja.push({
      id: nextStateId("TRX", data.caja),
      date: order.date || new Date().toISOString().slice(0, 10),
      timestamp: new Date().toISOString(),
      type: "order_created",
      concept: "Pedido creado - " + (client ? client.name : orderClientId) + " - " + order.id,
      relatedEntityId: order.id,
      relatedEntityType: "order",
      expectedAmount: total,
      amountIngreso: 0,
      amountEgreso: 0,
      balance: data.caja.reduce((sum, entry) => sum + num(entry.amountIngreso) - num(entry.amountEgreso), 0),
      cashBoxId: "",
      cashBoxName: "",
      paymentMethod: "",
      paymentStatus: "pending",
      recordedBy: req.user.name || req.user.username,
      userRole: req.user.role,
      transferProofFile: "",
      notes: "Registro de accountability. No suma caja hasta cobrar."
    });
    const saved = await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = $2 WHERE id = 'main' RETURNING updated_at", [data, req.user.username]);
    await clientDb.query("INSERT INTO state_history (data, updated_by) VALUES ($1, $2)", [data, req.user.username]);
    await clientDb.query("DELETE FROM state_history WHERE id NOT IN (SELECT id FROM state_history ORDER BY id DESC LIMIT $1)", [STATE_HISTORY_KEEP]);
    await mirrorStateToTables(clientDb, data, espejoAntes);
    await clientDb.query("COMMIT");
    res.json({ ok: true, order, updatedAt: saved.rows[0].updated_at.toISOString() });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("POST /orders/customer:", error);
    res.status(500).json({ error: "No se pudo guardar el pedido: " + error.message });
  } finally {
    clientDb.release();
  }
});

// ---------- Transferencias envíadas por clientes ----------
app.post("/transfers", authenticate, requireRole("customer", "example"), async (req, res) => {
  const body = req.body || {};
  if (!body.transfer || typeof body.transfer !== "object") {
    return res.status(400).json({ error: "Cuerpo inválido: se espera { transfer: { ... } }." });
  }
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    if (req.user.role === "customer") {
      const userRow = await clientDb.query("SELECT client_id, linked_client_ids FROM users WHERE id = $1 OR username = $2 LIMIT 1", [req.user.sub, req.user.username]);
      const userRecord = userRow.rows[0] || {};
      const allowedClientIds = new Set([String(userRecord.client_id || ""), ...parseLinkedClientIds(userRecord.linked_client_ids)].filter(Boolean));
      const transferClientIds = (Array.isArray(body.transfer.clientIds) ? body.transfer.clientIds : [body.transfer.clientId]).filter(Boolean).map(String);
      if (!transferClientIds.length || transferClientIds.some((id) => !allowedClientIds.has(id))) {
        await clientDb.query("ROLLBACK");
        return res.status(403).json({ error: "La transferencia contiene clientes no vinculados a este usuario." });
      }
    }
    const row = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) {
      await clientDb.query("ROLLBACK");
      return res.status(404).json({ error: "Sin datos." });
    }
    const data = row.rows[0].data;
    const transfer = {
      ...body.transfer,
      id: body.transfer.id || "TRF-" + Date.now(),
      status: "pending",
      createdByUserId: req.user.sub,
      createdByName: req.user.name || req.user.username,
      timestamp: new Date().toISOString()
    };
    data.clientTransfers = data.clientTransfers || [];
    if (data.clientTransfers.some((existing) => existing && existing.id === transfer.id)) {
      await clientDb.query("COMMIT");
      return res.json({ ok: true, duplicate: true, transfer });
    }
    data.clientTransfers.push(transfer);
    await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = $2 WHERE id = 'main'", [data, req.user.username]);
    await clientDb.query("COMMIT");
    res.json({ ok: true, transfer });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.error("POST /transfers:", error);
    res.status(500).json({ error: "No se pudo guardar la transferencia: " + error.message });
  } finally {
    clientDb.release();
  }
});

async function googleVisionOcrRequest(url, apiKey, image, lang) {
  const response = await fetch(url + (url.includes("?") ? "&" : "?") + "key=" + encodeURIComponent(apiKey), {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      requests: [
        {
          image: { content: image.base64 },
          features: [{ type: "DOCUMENT_TEXT_DETECTION" }],
          imageContext: lang ? { languageHints: [lang] } : undefined
        }
      ]
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload && payload.error && (payload.error.message || payload.error);
    throw new Error(sanitizeExternalApiError(detail) || ("HTTP " + response.status));
  }
  const first = payload && Array.isArray(payload.responses) ? payload.responses[0] : null;
  if (first && first.error && first.error.message) throw new Error(sanitizeExternalApiError(first.error.message) || first.error.message);
  const text = first && ((first.fullTextAnnotation && first.fullTextAnnotation.text)
    || (Array.isArray(first.textAnnotations) && first.textAnnotations[0] && first.textAnnotations[0].description))
    ? String((first.fullTextAnnotation && first.fullTextAnnotation.text) || first.textAnnotations[0].description).trim()
    : "";
  if (!text) throw new Error("sin texto interpretable");
  return text;
}

async function visionOcrRequest(url, apiKey, model, image, prompt, extraHeaders) {
  // Kimi K3 requires its default temperature.
  const generation = /^kimi-k3(?:[.-]|$)/.test(model)
    ? { thinking: { type: "disabled" } }
    : { temperature: 0 };
  if (model === "google/gemini-3.5-flash") {
    generation.reasoning = { effort: "minimal" };
  }
  const response = await fetch(url, {
    method: "POST",
    headers: Object.assign({ "content-type": "application/json", authorization: "Bearer " + apiKey }, extraHeaders || {}),
    body: JSON.stringify({
      model: model,
      ...generation,
      max_tokens: 1600,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: image.dataUrl } }
          ]
        }
      ]
    })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = payload && (payload.error && (payload.error.message || payload.error) || payload.message);
    throw new Error(sanitizeExternalApiError(detail) || ("HTTP " + response.status));
  }
  const text = payload && payload.choices && payload.choices[0] && payload.choices[0].message
    ? String(payload.choices[0].message.content || "").trim()
    : "";
  if (!text) throw new Error("sin texto interpretable");
  return text;
}

app.post("/ocr/order-image", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  if (!GOOGLE_VISION_API_KEY && !OPENROUTER_API_KEY && !MOONSHOT_API_KEY) {
    return res.status(503).json({ error: "OCR por IA no configurado (falta GOOGLE_VISION_API_KEY, OPENROUTER_API_KEY o MOONSHOT_API_KEY)." });
  }
  const image = parseImageDataUrl(req.body && req.body.imageData);
  if (!image) return res.status(400).json({ error: "Envíe una imagen PNG, JPG o WEBP en base64." });
  if (image.byteLength > 8 * 1024 * 1024) return res.status(413).json({ error: "La imagen supera el máximo de 8 MB." });
  const prompt = (req.body && typeof req.body.prompt === "string" && req.body.prompt.trim())
    ? req.body.prompt.trim()
    : "transcribe el texto de esta imagen, es un pedido de frutas y verduras";
  const errors = [];
  if (GOOGLE_VISION_API_KEY) {
    try {
      const text = await googleVisionOcrRequest(GOOGLE_VISION_URL, GOOGLE_VISION_API_KEY, image, GOOGLE_VISION_LANG);
      return res.json({ text, provider: "google-vision" });
    } catch (error) {
      errors.push("Google Vision: " + error.message);
    }
  }
  if (OPENROUTER_API_KEY) {
    try {
      const text = await visionOcrRequest(OPENROUTER_API_URL, OPENROUTER_API_KEY, OPENROUTER_VISION_MODEL, image, prompt, { "HTTP-Referer": "https://parecarrito.app", "X-Title": "Pare Carrito" });
      return res.json({ text });
    } catch (error) {
      errors.push("OpenRouter: " + error.message);
    }
  }
  if (MOONSHOT_API_KEY) {
    try {
      const text = await visionOcrRequest(MOONSHOT_API_URL, MOONSHOT_API_KEY, MOONSHOT_VISION_MODEL, image, prompt);
      return res.json({ text });
    } catch (error) {
      errors.push("Kimi: " + error.message);
    }
  }
  return res.status(502).json({ error: "No se pudo interpretar la imagen. " + errors.join(" | ") });
});

// Espejo relacional: refresco transaccional completo (estados chicos, robustez maxima)
// Espejo relacional (tablas clients, products, orders, payments...) para los reportes del servidor.
// Antes, cada vez que cambiaba UN pedido se borraban y volvian a escribir TODOS los pedidos de la
// historia, renglon por renglon: con meses de pedidos eso eran decenas de miles de escrituras y el
// guardado de un pedido tardaba 5-10 segundos. Ahora se escriben solo los registros que cambiaron
// (comparando con la version anterior). El espejo completo queda para el arranque del servidor.
const MIRROR_KEYS = ["clients", "products", "orders", "purchases", "payments"];

// id -> JSON de cada registro (el primero si hay ids repetidos, como hacia el ON CONFLICT DO NOTHING).
function mirrorMaps(data) {
  const out = {};
  MIRROR_KEYS.forEach((key) => {
    const map = new Map();
    (Array.isArray(data && data[key]) ? data[key] : []).forEach((item) => {
      if (item && item.id && !map.has(String(item.id))) map.set(String(item.id), JSON.stringify(item));
    });
    out[key] = map;
  });
  return out;
}

async function mirrorInsertRow(db, key, item) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  if (key === "clients") {
    await db.query(
      "INSERT INTO clients (id, name, address, phone, payment_type, price_tier, vehicle_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [item.id, item.name || "", item.address || "", item.phone || "", item.paymentType || "", item.priceTier || "", item.vehicleId || "", item.isActive !== false]
    );
  } else if (key === "products") {
    await db.query(
      "INSERT INTO products (id, name, category, unit_type, base_cost, sale_price, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING",
      [item.id, item.name || "", item.category || "", item.unitType || "", num(item.baseCost), num(item.salePrice), item.isActive !== false]
    );
  } else if (key === "orders") {
    if (!item.date) return;
    const o = item;
    await db.query(
      "INSERT INTO orders (id, date, client_id, vehicle_id, status, subtotal, iva, total, payment_received, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING",
      [o.id, o.date, o.clientId || "", o.deliveryVehicleId || "", o.status || "", num(o.subtotalAmount), num(o.ivaAmount), num(o.totalAmount), num(o.paymentReceived), o.userId || "", o.createdAt ? new Date(o.createdAt) : null]
    );
    let fallback = 0;
    for (const it of Array.isArray(o.items) ? o.items : []) {
      if (!it) continue;
      fallback += 1;
      await db.query(
        "INSERT INTO order_items (order_id, item_id, product_id, product_name, unit_type, quantity, unit_price, subtotal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",
        [o.id, it.id || "it-" + fallback, it.productId || "", it.productName || "", it.unitType || "", num(it.quantity), num(it.unitPrice), num(it.subtotal)]
      );
    }
  } else if (key === "purchases") {
    if (!item.date) return;
    const p = item;
    await db.query(
      "INSERT INTO purchases (id, date, expense_type, provider_id, provider_name, total_cost, payment_status, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [p.id, p.date, p.expenseType || "", p.providerId || "", p.providerName || "", num(p.totalCost), p.paymentStatus || "", p.recordedBy || ""]
    );
    let position = 0;
    for (const it of Array.isArray(p.items) ? p.items : []) {
      if (!it) continue;
      position += 1;
      await db.query(
        "INSERT INTO purchase_items (purchase_id, position, product_id, product_name, quantity, unit_cost, total_cost) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [p.id, position, it.productId || "", it.productName || "", num(it.quantity), num(it.unitCost), num(it.totalCost)]
      );
    }
  } else if (key === "payments") {
    const pay = item;
    await db.query(
      "INSERT INTO payments (id, date, client_id, amount, method, received_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
      [pay.id, pay.date || null, pay.clientId || "", num(pay.amount), pay.method || "", pay.receivedByUserId || ""]
    );
  }
}

// before: el estado anterior, o el resultado de mirrorMaps() tomado antes de modificar los datos
// (para los que cambian el estado en el lugar). Sin before se reconstruye todo.
async function mirrorStateToTables(db, data, before) {
  if (!before) return mirrorStateToTablesFull(db, data);
  const antes = before.__mirrorMaps ? before.__mirrorMaps : mirrorMaps(before);
  const despues = mirrorMaps(data);
  const hijos = { orders: ["order_items", "order_id"], purchases: ["purchase_items", "purchase_id"] };
  for (const key of MIRROR_KEYS) {
    const a = antes[key];
    const d = despues[key];
    const cambiados = [];
    d.forEach((json, id) => { if (a.get(id) !== json) cambiados.push(id); });
    const tocar = cambiados.slice();
    a.forEach((_, id) => { if (!d.has(id)) tocar.push(id); });
    if (!tocar.length) continue;
    if (hijos[key]) await db.query("DELETE FROM " + hijos[key][0] + " WHERE " + hijos[key][1] + " = ANY($1::text[])", [tocar]);
    await db.query("DELETE FROM " + key + " WHERE id = ANY($1::text[])", [tocar]);
    for (const id of cambiados) await mirrorInsertRow(db, key, JSON.parse(d.get(id)));
  }
}

// Al arrancar el servidor se rehace el espejo completo una vez, por si alguna vez quedo distinto
// del estado (es la red de seguridad del modo incremental). Bloquea el estado mientras tanto para
// no cruzarse con un guardado.
async function rebuildMirrorOnStartup() {
  const db = await pool.connect();
  const inicio = Date.now();
  try {
    await db.query("BEGIN");
    const row = await db.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (row.rows.length) await mirrorStateToTablesFull(db, row.rows[0].data || {});
    await db.query("COMMIT");
    console.log("Espejo de reportes rehecho al arrancar en " + Math.round((Date.now() - inicio) / 100) / 10 + " s.");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    console.error("No se pudo rehacer el espejo de reportes:", error.message);
  } finally {
    db.release();
  }
}

async function mirrorStateToTablesFull(db, data) {
  const beforeData = null;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // Solo reconstruye las tablas cuya seccion del estado cambio (evita reescribir miles de filas
  // en cada guardado chico). Si no se pasa beforeData, reconstruye todo (comportamiento previo).
  const changed = (key) => !beforeData || JSON.stringify(beforeData[key]) !== JSON.stringify(data[key]);
  const skipClients = !changed("clients");
  const skipProducts = !changed("products");
  const skipOrders = !changed("orders");
  const skipPurchases = !changed("purchases");
  const skipPayments = !changed("payments");
  if (!skipClients) await db.query("DELETE FROM clients");
  if (!skipProducts) await db.query("DELETE FROM products");
  if (!skipOrders) { await db.query("DELETE FROM order_items"); await db.query("DELETE FROM orders"); }
  if (!skipPurchases) { await db.query("DELETE FROM purchase_items"); await db.query("DELETE FROM purchases"); }
  if (!skipPayments) await db.query("DELETE FROM payments");
  for (const c of skipClients ? [] : (Array.isArray(data.clients) ? data.clients : [])) {
    if (!c || !c.id) continue;
    await db.query(
      "INSERT INTO clients (id, name, address, phone, payment_type, price_tier, vehicle_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [c.id, c.name || "", c.address || "", c.phone || "", c.paymentType || "", c.priceTier || "", c.vehicleId || "", c.isActive !== false]
    );
  }
  for (const p of skipProducts ? [] : (Array.isArray(data.products) ? data.products : [])) {
    if (!p || !p.id) continue;
    await db.query(
      "INSERT INTO products (id, name, category, unit_type, base_cost, sale_price, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING",
      [p.id, p.name || "", p.category || "", p.unitType || "", num(p.baseCost), num(p.salePrice), p.isActive !== false]
    );
  }
  for (const o of skipOrders ? [] : (Array.isArray(data.orders) ? data.orders : [])) {
    if (!o || !o.id || !o.date) continue;
    await db.query(
      "INSERT INTO orders (id, date, client_id, vehicle_id, status, subtotal, iva, total, payment_received, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (id) DO NOTHING",
      [o.id, o.date, o.clientId || "", o.deliveryVehicleId || "", o.status || "", num(o.subtotalAmount), num(o.ivaAmount), num(o.totalAmount), num(o.paymentReceived), o.userId || "", o.createdAt ? new Date(o.createdAt) : null]
    );
    let fallback = 0;
    for (const it of Array.isArray(o.items) ? o.items : []) {
      if (!it) continue;
      fallback += 1;
      await db.query(
        "INSERT INTO order_items (order_id, item_id, product_id, product_name, unit_type, quantity, unit_price, subtotal) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING",
        [o.id, it.id || "it-" + fallback, it.productId || "", it.productName || "", it.unitType || "", num(it.quantity), num(it.unitPrice), num(it.subtotal)]
      );
    }
  }
  for (const p of skipPurchases ? [] : (Array.isArray(data.purchases) ? data.purchases : [])) {
    if (!p || !p.id || !p.date) continue;
    await db.query(
      "INSERT INTO purchases (id, date, expense_type, provider_id, provider_name, total_cost, payment_status, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING",
      [p.id, p.date, p.expenseType || "", p.providerId || "", p.providerName || "", num(p.totalCost), p.paymentStatus || "", p.recordedBy || ""]
    );
    let position = 0;
    for (const it of Array.isArray(p.items) ? p.items : []) {
      if (!it) continue;
      position += 1;
      await db.query(
        "INSERT INTO purchase_items (purchase_id, position, product_id, product_name, quantity, unit_cost, total_cost) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [p.id, position, it.productId || "", it.productName || "", num(it.quantity), num(it.unitCost), num(it.totalCost)]
      );
    }
  }
  for (const pay of skipPayments ? [] : (Array.isArray(data.payments) ? data.payments : [])) {
    if (!pay || !pay.id) continue;
    await db.query(
      "INSERT INTO payments (id, date, client_id, amount, method, received_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING",
      [pay.id, pay.date || null, pay.clientId || "", num(pay.amount), pay.method || "", pay.receivedByUserId || ""]
    );
  }
}

// ---------- Contraseñas: solo cifradas en la tabla users, nunca en el estado ----------
// El estado viaja a los dispositivos del equipo (y se copia en el historial): antes llevaba la
// contraseña de cada usuario en texto. Ahora la contraseña solo existe como hash bcrypt en la tabla
// users. Cuando el gerente pone una contraseña en Usuarios/Empleados, llega en el parche, se cifra
// aca y se saca del estado antes de guardarlo.
const DEFAULT_PASSWORDS = ["gerente123", "admin123", "empleado123", "cliente123", "ejemplo123"];

// Saca las contraseñas de los usuarios del estado y devuelve las que hay que aplicar. Se acepta una
// contraseña solo si es un usuario nuevo o si viene marcada como puesta recien (passwordSetAt mas
// nuevo que el guardado): un dispositivo con una version vieja todavia tiene en su copia las
// contraseñas anteriores y no tiene que poder volverlas atras.
function takeUserPasswords(data, before) {
  const claves = new Map();
  const antes = new Map(((before && Array.isArray(before.users)) ? before.users : []).filter(Boolean).map((u) => [String(u.id), u]));
  for (const u of Array.isArray(data && data.users) ? data.users : []) {
    if (!u || typeof u !== "object" || !Object.prototype.hasOwnProperty.call(u, "password")) continue;
    const pw = String(u.password == null ? "" : u.password);
    delete u.password;
    if (!pw) continue;
    const prev = antes.get(String(u.id));
    const marcada = u.passwordSetAt && (!prev || String(u.passwordSetAt) > String(prev.passwordSetAt || ""));
    if (!prev || marcada) claves.set(String(u.id), pw);
  }
  if (data && Array.isArray(data.users)) data.usersSinClave = true;
  return claves;
}

// Copia sin contraseñas (para guardar el parche en el registro de operaciones).
function patchWithoutPasswords(patch) {
  const users = patch && patch.arrays && patch.arrays.users;
  if (!users || !Array.isArray(users.upsert)) return patch;
  return { ...patch, arrays: { ...patch.arrays, users: { ...users, upsert: users.upsert.map((u) => { if (!u || typeof u !== "object") return u; const { password, ...resto } = u; return resto; }) } } };
}

function stripPasswordsForClient(data) {
  if (!data || !Array.isArray(data.users)) return data;
  return { ...data, usersSinClave: true, users: data.users.map((u) => { if (!u || typeof u !== "object") return u; const { password, passwordHash, ...resto } = u; return resto; }) };
}

// Usuarios del ERP -> tabla users (acceso con hash bcrypt). claves: contraseñas a aplicar (de
// takeUserPasswords). Sin contraseña nueva se actualizan solo los datos y se conserva el hash.
async function syncUsersFromState(db, data, claves) {
  for (const u of Array.isArray(data.users) ? data.users : []) {
    if (!u || !u.id || !u.username) continue;
    // Compatibilidad: un usuario que todavia trae la contraseña adentro (estado viejo) la aporta.
    const pw = (claves && claves.get(String(u.id))) || (u.password ? String(u.password) : "");
    const fp = pw ? fingerprint(pw) : "";
    const existing = await db.query("SELECT password_fingerprint FROM users WHERE id = $1", [u.id]);
    if (!existing.rows.length && !pw) {
      console.warn("Usuario " + u.username + " sin contraseña y sin acceso creado: no puede iniciar sesion hasta que le pongan una.");
      continue;
    }
    const needsHash = !!pw && (!existing.rows.length || existing.rows[0].password_fingerprint !== fp);
    const hash = needsHash ? await bcrypt.hash(pw, 10) : null;
    await db.query(
      `INSERT INTO users (id, username, name, email, role, password_hash, password_fingerprint, client_id, linked_client_ids, is_active, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       ON CONFLICT (id) DO UPDATE SET
         username = EXCLUDED.username, name = EXCLUDED.name, email = EXCLUDED.email, role = EXCLUDED.role,
         password_hash = COALESCE($11, users.password_hash),
         password_fingerprint = CASE WHEN $11 IS NULL THEN users.password_fingerprint ELSE EXCLUDED.password_fingerprint END,
         client_id = EXCLUDED.client_id, linked_client_ids = EXCLUDED.linked_client_ids,
         is_active = EXCLUDED.is_active, updated_at = now()`,
      [u.id, u.username, u.name || "", u.email || "", u.role || "employee", hash || "", fp, u.clientId || null, JSON.stringify(u.linkedClientIds || []), u.isActive !== false, hash]
    );
  }
}

// Una sola vez: saca las contraseñas que quedaban en el estado, en el historial de copias y en el
// registro de operaciones. Antes crea el acceso de quien no lo tenga.
// ---------- Reparacion de la cuenta corriente (ver dataRepair.js) ----------
async function logRepair(db, kind, by, report) {
  const resumen = repairSummary(report);
  const { pedidosRepetidos, ...detalle } = report;
  await db.query("INSERT INTO maintenance_log (kind, updated_by, summary, detail) VALUES ($1, $2, $3, $4)", [kind, by || "sistema", resumen, detalle]);
  console.log("Reparacion de saldos (" + kind + (by ? ", " + by : "") + "): " + JSON.stringify(resumen));
}

async function repairAccountingOnStartup() {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const row = await db.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) { await db.query("ROLLBACK"); return; }
    const original = row.rows[0].data || {};
    const copia = JSON.parse(JSON.stringify(original));
    const result = repairAccounting(copia);
    if (!result.changed) { await db.query("ROLLBACK"); return; }
    // Copia de antes, por si hay que volver atras (queda en el historial del estado).
    await db.query("INSERT INTO state_history (data, updated_by) VALUES ($1, $2)", [original, "copia-antes-de-reparar-saldos"]);
    await db.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'reparacion-saldos' WHERE id = 'main'", [result.data]);
    await db.query("INSERT INTO state_history (data, updated_by) VALUES ($1, $2)", [result.data, "reparacion-saldos"]);
    await logRepair(db, "inicio", "reparacion-saldos", result.report);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    console.error("No se pudo reparar la cuenta corriente:", error.message);
  } finally {
    db.release();
  }
}

// Lo que se corrigio (para el gerente) y los pedidos que parecen cargados dos veces.
app.get("/admin/repairs", authenticate, requireRole("manager", "admin"), async (req, res) => {
  try {
    const logs = await pool.query("SELECT id, at, kind, updated_by, summary, detail FROM maintenance_log ORDER BY id DESC LIMIT 30");
    const row = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
    const data = row.rows.length ? row.rows[0].data || {} : {};
    const { report } = repairAccounting(JSON.parse(JSON.stringify({ orders: data.orders || [] })));
    res.json({ ok: true, logs: logs.rows, pedidosRepetidos: report.pedidosRepetidos });
  } catch (error) {
    console.error("admin/repairs:", error.message);
    res.status(500).json({ error: "No se pudo leer." });
  }
});

async function migratePasswordsOutOfState() {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const row = await db.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) { await db.query("ROLLBACK"); return; }
    const data = row.rows[0].data || {};
    const conClave = (data.users || []).filter((u) => u && u.password);
    if (conClave.length || !data.usersSinClave) {
      // Solo se crean los accesos que faltan: el hash de la tabla es el que vale para entrar.
      for (const u of conClave) {
        const ex = await db.query("SELECT 1 FROM users WHERE id = $1", [u.id]);
        if (!ex.rows.length) await syncUsersFromState(db, { users: [u] });
      }
      (data.users || []).forEach((u) => { if (u) delete u.password; });
      data.usersSinClave = true;
      await db.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'seguridad-claves' WHERE id = 'main'", [data]);
    }
    await db.query("COMMIT");
    if (conClave.length) console.log("Seguridad: se sacaron " + conClave.length + " contraseña(s) del estado.");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    console.error("No se pudieron sacar las contraseñas del estado:", error.message);
    return;
  } finally {
    db.release();
  }
  try {
    const h = await pool.query(`UPDATE state_history SET data = jsonb_set(data, '{users}', COALESCE((SELECT jsonb_agg(u - 'password') FROM jsonb_array_elements(data->'users') u), '[]'::jsonb))
      WHERE jsonb_typeof(data->'users') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(data->'users') u WHERE u ? 'password')`);
    const o = await pool.query(`UPDATE state_operations SET patch = jsonb_set(patch, '{arrays,users,upsert}', COALESCE((SELECT jsonb_agg(u - 'password') FROM jsonb_array_elements(patch->'arrays'->'users'->'upsert') u), '[]'::jsonb))
      WHERE jsonb_typeof(patch->'arrays'->'users'->'upsert') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(patch->'arrays'->'users'->'upsert') u WHERE u ? 'password')`);
    if (h.rowCount || o.rowCount) console.log("Seguridad: contraseñas sacadas de " + h.rowCount + " copia(s) del historial y " + o.rowCount + " operacion(es).");
  } catch (error) {
    console.error("No se pudieron limpiar las contraseñas del historial:", error.message);
  }
}

// ---------- Comprobantes (archivos en disco) ----------
app.post("/proofs", authenticate, express.raw({ type: "*/*", limit: "25mb" }), async (req, res) => {
  const fileName = String(req.headers["x-file-name"] || "comprobante").replace(/[^a-zA-Z0-9._-]/g, "_");
  const key = Date.now() + "-" + crypto.randomBytes(4).toString("hex") + "-" + fileName;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, key), req.body);
  await pool.query("INSERT INTO proofs (key, content_type, uploaded_by) VALUES ($1,$2,$3)", [key, req.headers["content-type"] || "application/octet-stream", req.user.username]);
  res.status(201).json({ ok: true, key });
});

// Fotos de producto: se guardan como archivo (no como base64 adentro del estado) y se sirven SIN
// login, igual que ya se veian en la lista de precios publica. El navegador las cachea, asi que
// dejan de viajar en cada carga del sistema.
const PRODUCT_IMAGE_TYPES = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp" };

app.post("/product-images", authenticate, requireRole("manager", "admin", "employee"), express.raw({ type: "*/*", limit: "8mb" }), async (req, res) => {
  const contentType = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  const ext = PRODUCT_IMAGE_TYPES[contentType];
  if (!ext) return res.status(400).json({ error: "Formato no soportado. Use JPG, PNG o WEBP." });
  if (!req.body || !req.body.length) return res.status(400).json({ error: "Imagen vacia." });
  const key = "prod-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + "." + ext;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, key), req.body);
  await pool.query(
    "INSERT INTO proofs (key, content_type, uploaded_by, public_read) VALUES ($1,$2,$3,TRUE)",
    [key, contentType, req.user.username]
  );
  res.status(201).json({ ok: true, key, url: "/api/public/product-image/" + key, bytes: req.body.length });
});

app.get("/public/product-image/:key", async (req, res) => {
  const key = String(req.params.key).replace(/[^a-zA-Z0-9._-]/g, "_");
  // El saneado ya saca las barras; ademas se descartan "." y ".." para no salir del directorio.
  if (!key || key === "." || key === "..") return res.status(404).json({ error: "Imagen no encontrada." });
  const { rows } = await pool.query("SELECT content_type FROM proofs WHERE key = $1 AND public_read = TRUE", [key]);
  const file = path.join(UPLOAD_DIR, key);
  if (!rows.length || !fs.existsSync(file)) return res.status(404).json({ error: "Imagen no encontrada." });
  res.set("content-type", rows[0].content_type || "image/jpeg");
  // El nombre del archivo es unico por subida: se puede cachear para siempre.
  res.set("cache-control", "public, max-age=31536000, immutable");
  fs.createReadStream(file).pipe(res);
});

app.get("/proofs/:key", authenticate, async (req, res) => {
  const key = String(req.params.key).replace(/[^a-zA-Z0-9._-]/g, "_");
  const { rows } = await pool.query("SELECT content_type FROM proofs WHERE key = $1", [key]);
  const file = path.join(UPLOAD_DIR, key);
  if (!rows.length || !fs.existsSync(file)) return res.status(404).json({ error: "Comprobante no encontrado." });
  res.set("content-type", rows[0].content_type || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
});

// ---------- Reportes pesados en SQL (gerente y admin) ----------
const REPORT_ROLES = ["manager", "admin"];

app.get("/reports/sales", authenticate, requireRole(...REPORT_ROLES), async (req, res) => {
  const from = req.query.from || "1900-01-01";
  const to = req.query.to || "2999-12-31";
  const { rows } = await pool.query(
    `SELECT o.date::text AS date,
            COUNT(DISTINCT o.id)::int AS orders,
            COALESCE(SUM(o.total), 0)::float AS sales,
            COALESCE((SELECT SUM(p.total_cost) FROM purchases p WHERE p.date = o.date AND p.expense_type NOT IN ('market_price','prepared','cash_movement')), 0)::float AS expenses
     FROM orders o
     WHERE o.date BETWEEN $1 AND $2 AND o.status NOT IN ('cancelado','anulado')
     GROUP BY o.date ORDER BY o.date`,
    [from, to]
  );
  res.json({ from, to, days: rows.map((r) => ({ ...r, result: r.sales - r.expenses })) });
});

app.get("/reports/top-products", authenticate, requireRole(...REPORT_ROLES), async (req, res) => {
  const from = req.query.from || "1900-01-01";
  const to = req.query.to || "2999-12-31";
  const limit = Math.min(100, Number(req.query.limit || 25));
  const { rows } = await pool.query(
    `SELECT oi.product_id, oi.product_name, oi.unit_type,
            SUM(oi.quantity)::float AS quantity,
            SUM(oi.subtotal)::float AS revenue,
            COUNT(DISTINCT oi.order_id)::int AS orders
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.date BETWEEN $1 AND $2 AND o.status NOT IN ('cancelado','anulado')
     GROUP BY oi.product_id, oi.product_name, oi.unit_type
     ORDER BY revenue DESC LIMIT $3`,
    [from, to, limit]
  );
  res.json({ from, to, products: rows });
});

app.get("/reports/top-clients", authenticate, requireRole(...REPORT_ROLES), async (req, res) => {
  const from = req.query.from || "1900-01-01";
  const to = req.query.to || "2999-12-31";
  const { rows } = await pool.query(
    `SELECT o.client_id, COALESCE(c.name, o.client_id) AS client_name,
            COUNT(o.id)::int AS orders, SUM(o.total)::float AS total
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id
     WHERE o.date BETWEEN $1 AND $2 AND o.status NOT IN ('cancelado','anulado')
     GROUP BY o.client_id, c.name ORDER BY total DESC LIMIT 100`,
    [from, to]
  );
  res.json({ from, to, clients: rows });
});

// ---------- Exportaciones masivas ----------
function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

app.get("/exports/orders.csv", authenticate, requireRole(...REPORT_ROLES), async (req, res) => {
  const from = req.query.from || "1900-01-01";
  const to = req.query.to || "2999-12-31";
  const { rows } = await pool.query(
    `SELECT o.id, o.date::text, COALESCE(c.name, o.client_id) AS client, o.status,
            oi.product_name, oi.quantity::float, oi.unit_type, oi.unit_price::float, oi.subtotal::float, o.total::float
     FROM orders o LEFT JOIN clients c ON c.id = o.client_id
     LEFT JOIN order_items oi ON oi.order_id = o.id
     WHERE o.date BETWEEN $1 AND $2
     ORDER BY o.date, o.id`,
    [from, to]
  );
  res.set("content-type", "text/csv; charset=utf-8");
  res.set("content-disposition", `attachment; filename="pedidos-${from}-a-${to}.csv"`);
  const header = "pedido,fecha,cliente,estado,producto,cantidad,unidad,precio_unitario,subtotal,total_pedido\n";
  res.send(header + rows.map((r) => [r.id, r.date, r.client, r.status, r.product_name, r.quantity, r.unit_type, r.unit_price, r.subtotal, r.total].map(csvCell).join(",")).join("\n"));
});

app.get("/exports/backup.json", authenticate, requireRole("manager"), async (req, res) => {
  const { rows } = await pool.query("SELECT data, updated_at FROM app_state WHERE id = 'main'");
  if (!rows.length) return res.status(404).json({ error: "Sin datos guardados todavía." });
  const history = await loadProductHistoryState(pool);
  res.set("content-disposition", `attachment; filename="pare-carrito-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json({
    exportedAt: new Date().toISOString(),
    updatedAt: rows[0].updated_at,
    data: rows[0].data,
    productHistory: {
      listPriceHistory: history.listPriceHistory,
      salesQuantityHistory: history.salesQuantityHistory,
      purchaseHistory: history.purchaseHistory,
      updatedAt: history.updatedAt
    }
  });
});

// ---------- Facturación automática (TusFacturasAPP) ----------
app.get("/billing/status", authenticate, requireRole("manager", "admin", "contador"), async (req, res) => {
  const cfg = billingConfig();
  const stateRow = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  const data = stateRow.rows.length ? stateRow.rows[0].data : { clients: [], orders: [], billingLog: [] };
  const art = nowArt();
  const preview = computeDueInvoices(data, art, true).map((d) => ({ clientId: d.clientId, clientName: d.client.name, freq: d.freq, from: d.from, to: d.to, total: d.total, iva: d.iva, orders: d.orders }));
  res.json({
    enabled: cfg.enabled,
    puntoVenta: cfg.puntoVenta,
    horaArgentina: art,
    pendientes: preview,
    log: (data.billingLog || []).slice(-50).reverse()
  });
});

app.post("/billing/run", authenticate, requireRole("manager", "admin", "contador"), async (req, res) => {
  const body = req.body || {};
  try {
    const clientIds = Array.isArray(body.clientIds)
      ? body.clientIds.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    const ivaOverrides = body.ivaOverrides && typeof body.ivaOverrides === "object" ? body.ivaOverrides : {};
    // Overrides de emision manual (fecha/vencimiento/periodo/concepto). Se aplican a los clientes
    // seleccionados. body.overrides = { fecha, vencimiento, periodoDesde, periodoHasta, concepto }.
    const invoiceOverrides = body.overrides && typeof body.overrides === "object" ? { all: body.overrides } : null;
    const result = await runBilling({ pool, force: true, simulate: body.simulate === true, onlyClientId: String(body.clientId || ""), onlyClientIds: clientIds, ivaOverrides, invoiceOverrides, manual: body.manual === true });
    try { await emailBillingResults(result.results); } catch (e) { console.error("emailBillingResults:", e.message); }
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: "Fallo la facturacion: " + error.message });
  }
});

// Nota de credito: cancela una factura ya emitida. Recibe el id de la entrada de billingLog,
// emite la nota contra TusFacturas citando ese comprobante, y deja en el log una entrada nueva
// (status "nota_credito") mas la marca de anulada en la factura original.
app.post("/billing/credit-note", authenticate, requireRole("manager", "admin", "contador"), async (req, res) => {
  const cfg = billingConfig();
  if (!cfg.enabled) return res.status(503).json({ error: "TusFacturas no esta configurado en el servidor." });
  const body = req.body || {};
  const logId = String(body.logId || "").trim();
  if (!logId) return res.status(400).json({ error: "Se espera { logId }." });
  const client_ = await pool.connect();
  try {
    await client_.query("BEGIN");
    const stateRow = await client_.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!stateRow.rows.length) throw new Error("No hay estado cargado.");
    const data = stateRow.rows[0].data;
    data.billingLog = Array.isArray(data.billingLog) ? data.billingLog : [];
    const log = data.billingLog.find((entry) => String(entry.id) === logId);
    if (!log) throw new Error("No se encontro esa factura en el historial.");
    if (log.status !== "ok") throw new Error("Solo se pueden anular facturas emitidas correctamente.");
    if (log.annulledBy) throw new Error("Esa factura ya tiene una nota de credito.");
    if (!creditNoteTypeFor(log.invoiceType)) throw new Error(`No se puede anular un comprobante de tipo "${log.invoiceType || "?"}".`);
    if (Array.isArray(log.partials) && log.partials.length > 1) {
      throw new Error("Esa factura se emitio en varios comprobantes: hay que anularlos de a uno desde TusFacturas.");
    }
    const cliente = (data.clients || []).find((c) => String(c.id) === String(log.clientId));
    if (!cliente) throw new Error("No se encontro el cliente de la factura.");

    const result = await emitCreditNote(log, cliente, cfg, {
      motivo: String(body.motivo || "").trim(),
      fecha: String(body.fecha || "").trim() || undefined,
      comprobanteFecha: String(body.comprobanteFecha || "").trim() || undefined
    });

    const entry = {
      id: `NC-${Date.now()}-${log.clientId}`,
      clientId: log.clientId,
      clientName: log.clientName || log.clientId,
      invoiceType: result.tipo || creditNoteTypeFor(log.invoiceType),
      from: log.from,
      to: log.to,
      total: Number(log.total || 0),
      neto: Number(log.neto || 0),
      iva: Number(log.iva || 0),
      orders: 0,
      orderIds: [],
      creditNoteFor: log.id,
      creditNoteForNumero: log.numero || "",
      motivo: String(body.motivo || "").trim(),
      emittedAt: new Date().toISOString(),
      emittedBy: (req.user && (req.user.username || req.user.id)) || ""
    };
    if (!result.ok) {
      entry.status = "error";
      entry.detail = (result.errors || ["TusFacturas rechazo la nota de credito"]).join(" | ");
      data.billingLog.push(entry);
      await client_.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'nota-credito' WHERE id = 'main'", [data]);
      await client_.query("COMMIT");
      return res.status(502).json({ error: entry.detail, entry });
    }
    entry.status = "nota_credito";
    entry.cae = result.cae;
    entry.numero = result.numero;
    entry.pdf = result.pdf;
    entry.detail = result.rta;
    entry.comprobanteFecha = result.fecha;
    data.billingLog.push(entry);
    log.annulledBy = entry.id;
    log.annulledAt = entry.emittedAt;
    log.annulledNumero = entry.numero;
    await client_.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'nota-credito' WHERE id = 'main'", [data]);
    await client_.query("COMMIT");
    res.json({ ok: true, entry });
  } catch (error) {
    await client_.query("ROLLBACK").catch(() => {});
    res.status(502).json({ error: error.message });
  } finally {
    client_.release();
  }
});

// ---------- API externa para sistemas de terceros ----------
// Autenticacion: header  x-api-key: <EXTERNAL_API_KEY>  (definido en .env)
function externalAuth(req, res, next) {
  const key = process.env.EXTERNAL_API_KEY || "";
  if (!key) return res.status(503).json({ error: "API externa deshabilitada: configure EXTERNAL_API_KEY en el .env." });
  if (String(req.headers["x-api-key"] || "") !== key) return res.status(401).json({ error: "x-api-key inválida." });
  next();
}

async function loadStateData() {
  const row = await pool.query("SELECT data, updated_at FROM app_state WHERE id = 'main'");
  if (!row.rows.length) return null;
  return { data: row.rows[0].data, updatedAt: row.rows[0].updated_at.toISOString() };
}

function clientBalanceFromState(data, clientId) {
  return (data.saldos || []).filter((e) => e.clientId === clientId).reduce((sum, e) => sum + Number(e.amount || 0), 0);
}

// ---------- Lista de precios PUBLICA (sin login) ----------
// Devuelve nombre + precio de lista (general) + IVA de los productos activos. Se mantiene al dia
// sola porque lee el estado actual. La columna "con IVA" usa la tasa real del producto, salvo el
// 10,5% que se calcula al 12% (buffer para venta con factura).
function publicIvaSurcharge(ivaType) {
  // Recargo total para la lista "con IVA": IVA real del producto (10,5% o 21%) MAS un 2% extra
  // por gastos bancarios (multiplicativo sobre el precio con IVA). No se discrimina en la pagina.
  const s = String(ivaType == null ? "10.5" : ivaType).toLowerCase().replace(",", ".");
  let rate;
  if (s === "exento" || s === "no_gravado") rate = 0;
  else { const n = parseFloat(s); rate = Number.isFinite(n) ? n : 10.5; }
  const factor = (1 + rate / 100) * 1.02;
  return Math.round((factor - 1) * 10000) / 100; // porcentaje con 2 decimales
}
function publicIvaLabel(ivaType) {
  const s = String(ivaType == null ? "10.5" : ivaType).toLowerCase().replace(",", ".");
  if (s === "exento" || s === "no_gravado") return "Exento";
  const n = parseFloat(s);
  const rate = Number.isFinite(n) ? n : 10.5;
  return (rate === 10.5 ? 12 : rate).toString().replace(".", ",") + "%";
}
app.get("/public/price-list", async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.json({ businessName: "Pare Carrito", updatedAt: null, items: [] });
  const d = stored.data || {};
  const settings = d.appSettings || {};
  if (settings.publicPriceListEnabled === false) return res.status(404).json({ error: "Lista no disponible." });
  const prices = d.prices || {};
  // Unidades marcadas como "por mayor" (jaula, cajon, bolsa, etc.) segun la config del sistema.
  const DEF_UNITS = [
    { name: "kg", wholesale: false }, { name: "docena", wholesale: false }, { name: "jaula", wholesale: true },
    { name: "cajon", wholesale: true }, { name: "bolsa", wholesale: true }, { name: "unidad", wholesale: false },
    { name: "maple", wholesale: false }, { name: "ristra", wholesale: false }, { name: "cabeza", wholesale: false },
    { name: "bandeja", wholesale: false }, { name: "atado", wholesale: false }
  ];
  const unitCfg = Array.isArray((d.appSettings || {}).unitTypes) && d.appSettings.unitTypes.length ? d.appSettings.unitTypes : DEF_UNITS;
  const wholesaleSet = new Set(unitCfg.filter((u) => u && u.wholesale).map((u) => String(u.name || "").toLowerCase()));
  const categoryRank = (c) => ({ FRUTAS: 1, VERDURAS: 2, HUEVOS: 3, OTROS: 4 }[String(c || "").toUpperCase()] || 99);
  // Ultima compra directa por producto (para la fecha de "ultima actualizacion").
  const EXCL_P = ["other_expense", "freight", "market_price", "provider_payment", "provider_return", "cash_movement", "prepared"];
  const lastPurchaseByProduct = {};
  (d.purchases || []).forEach((p) => {
    if (!p || p.status === "anulado" || EXCL_P.includes(p.expenseType || "purchase") || !p.date) return;
    const items = Array.isArray(p.items) && p.items.length ? p.items : (p.productId ? [{ productId: p.productId }] : []);
    items.forEach((it) => {
      if (it && it.productId && (!lastPurchaseByProduct[it.productId] || p.date > lastPurchaseByProduct[it.productId])) {
        lastPurchaseByProduct[it.productId] = p.date;
      }
    });
  });
  const items = (d.products || [])
    .filter((p) => p && p.isActive !== false)
    .map((p) => {
      const rec = prices[p.id] || {};
      const price = Number(rec.price || p.salePrice || 0);
      const unitType = String(p.unitType || "");
      // Imagen: misma que en el sistema. imageUrl "./assets/..." -> "/assets/..." (ruta absoluta
      // servida por Caddy). Si el producto tiene imagen propia (imageData), se manda esa.
      let image = null;
      if (p.imageKey) image = "/api/public/product-image/" + String(p.imageKey).replace(/[^a-zA-Z0-9._-]/g, "_");
      else if (p.imageUrl) image = String(p.imageUrl).replace(/^\.\//, "/");
      else if (p.imageData) image = p.imageData;
      return {
        name: p.name,
        category: (p.category || "OTROS").toUpperCase(),
        unitType,
        wholesale: wholesaleSet.has(unitType.toLowerCase()),
        price,
        ivaSurcharge: publicIvaSurcharge(p.ivaType),
        ivaLabel: publicIvaLabel(p.ivaType),
        image,
        date: (function () {
          const rd = rec.date || "";
          const lp = lastPurchaseByProduct[p.id] || "";
          const best = rd > lp ? rd : lp;
          return best || null;
        })()
      };
    })
    .filter((it) => it.price > 0)
    .sort((a, b) => (categoryRank(a.category) - categoryRank(b.category)) || String(a.category).localeCompare(String(b.category)) || String(a.name).localeCompare(String(b.name)));
  const categories = [];
  items.forEach((it) => { if (!categories.includes(it.category)) categories.push(it.category); });
  res.set("Cache-Control", "public, max-age=120");
  res.json({ businessName: "Pare Carrito", updatedAt: stored.updatedAt, categories, items });
});

app.get("/external/summary", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const d = stored.data;
  const today = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const todays = (d.orders || []).filter((o) => o.date === today && !["cancelado", "anulado"].includes(o.status));
  const balances = (d.clients || []).map((c) => ({ clientId: c.id, name: c.name, balance: clientBalanceFromState(d, c.id) }));
  const providerDebt = {};
  for (const e of d.providerLedger || []) providerDebt[e.providerId] = (providerDebt[e.providerId] || 0) + Number(e.amount || 0);
  const caja = (d.caja || []).reduce((sum, e) => sum + Number(e.amountIngreso || 0) - Number(e.amountEgreso || 0), 0);
  res.json({
    updatedAt: stored.updatedAt,
    pedidosHoy: todays.length,
    ventasHoy: todays.reduce((sum, o) => sum + Number(o.totalAmount || 0), 0),
    cajaTotal: caja,
    saldosClientes: balances.reduce((sum, b) => sum + Math.max(0, b.balance), 0),
    deudaProveedores: Object.values(providerDebt).reduce((sum, v) => sum + Math.max(0, v), 0),
    transferenciasPendientes: (d.clientTransfers || []).filter((t) => t.status === "pending").length
  });
});

app.get("/external/balances", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const d = stored.data;
  res.json({ updatedAt: stored.updatedAt, balances: (d.clients || []).map((c) => ({ clientId: c.id, name: c.name, cuit: c.cuit || "", balance: clientBalanceFromState(d, c.id) })) });
});

app.get("/external/cash", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const d = stored.data;
  const byBox = {};
  for (const e of d.caja || []) {
    const box = e.cashBoxId || "cash-general";
    byBox[box] = (byBox[box] || 0) + Number(e.amountIngreso || 0) - Number(e.amountEgreso || 0);
  }
  res.json({ updatedAt: stored.updatedAt, cajas: byBox, movimientos: (d.caja || []).slice(-200) });
});

app.get("/external/providers", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const d = stored.data;
  const debt = {};
  for (const e of d.providerLedger || []) debt[e.providerId] = (debt[e.providerId] || 0) + Number(e.amount || 0);
  res.json({ updatedAt: stored.updatedAt, providers: (d.providers || []).map((p) => ({ id: p.id, name: p.name, phone: p.phone || "", isActive: p.isActive !== false, balance: debt[p.id] || 0 })) });
});

app.get("/external/transfers", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  res.json({ updatedAt: stored.updatedAt, transfers: stored.data.clientTransfers || [] });
});

app.get("/external/payments", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const from = String(req.query.from || "0000-01-01");
  const to = String(req.query.to || "9999-12-31");
  res.json({ updatedAt: stored.updatedAt, payments: (stored.data.payments || []).filter((p) => String(p.date || "") >= from && String(p.date || "") <= to) });
});

app.get("/external/performance", externalAuth, async (req, res) => {
  const from = String(req.query.from || "1900-01-01");
  const to = String(req.query.to || "2999-12-31");
  const { rows } = await pool.query(
    `SELECT o.date::text AS date, COUNT(DISTINCT o.id)::int AS orders, COALESCE(SUM(o.total), 0)::float AS sales,
            COALESCE((SELECT SUM(p.total_cost) FROM purchases p WHERE p.date = o.date AND p.expense_type NOT IN ('market_price','prepared','cash_movement')), 0)::float AS expenses
     FROM orders o WHERE o.date BETWEEN $1 AND $2 AND o.status NOT IN ('cancelado','anulado')
     GROUP BY o.date ORDER BY o.date`,
    [from, to]
  );
  res.json({ from, to, days: rows.map((r) => ({ ...r, result: r.sales - r.expenses })) });
});

app.post("/external/transfers/:id/:action", externalAuth, async (req, res) => {
  const action = req.params.action;
  if (!["approve", "reject"].includes(action)) return res.status(400).json({ error: "Accion inválida (approve|reject)." });
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const row = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) {
      await clientDb.query("ROLLBACK");
      return res.status(404).json({ error: "Sin datos." });
    }
    const data = row.rows[0].data;
    const transfer = (data.clientTransfers || []).find((t) => t.id === req.params.id);
    if (!transfer || transfer.status !== "pending") {
      await clientDb.query("ROLLBACK");
      return res.status(404).json({ error: "Transferencia no encontrada o ya revisada." });
    }
    transfer.reviewedBy = "API externa";
    transfer.reviewedAt = new Date().toISOString();
    if (action === "reject") {
      transfer.status = "rejected";
    } else {
      transfer.status = "accepted";
      const today = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
      const payment = { id: "PAY-EXT-" + Date.now(), date: today, clientId: transfer.clientId, amount: Number(transfer.amount || 0), method: "transferencia", receivedByUserId: "external-api", notes: "Transferencia aprobada vía API externa - " + transfer.id };
      data.payments = data.payments || [];
      data.payments.push(payment);
      const lastBalance = clientBalanceFromState(data, transfer.clientId);
      data.saldos = data.saldos || [];
      data.saldos.push({ id: "SAL-EXT-" + Date.now(), date: today, clientId: transfer.clientId, type: "pago", description: "Pago transferencia (API externa) " + transfer.id, amount: -payment.amount, balance: lastBalance - payment.amount, relatedEntityId: payment.id, relatedEntityType: "payment" });
      data.caja = data.caja || [];
      data.caja.push({ id: "CAJ-EXT-" + Date.now(), date: today, type: "payment", concept: "Pago transferencia (API externa) - " + transfer.id, amountIngreso: payment.amount, amountEgreso: 0, cashBoxId: "cash-banco", relatedEntityId: payment.id, relatedEntityType: "payment" });
    }
    await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'api-externa' WHERE id = 'main'", [data]);
    await clientDb.query("COMMIT");
    res.json({ ok: true, id: transfer.id, status: transfer.status });
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    res.status(500).json({ error: error.message });
  } finally {
    clientDb.release();
  }
});

// ---------- API externa: pedidos por WhatsApp (bot) ----------
function normTxt(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const UNIT_WORDS = /\b(kg|kilo|kilos|docena|cajon|unidad|unid|uni|atado|bolsa|jaula|caja|paquete|paq)\b/g;

// Busca un producto activo que coincida con el texto del cliente.
function findProductByText(data, text) {
  const products = (data.products || []).filter((p) => p.isActive !== false);
  const qRaw = normTxt(text);
  if (!qRaw) return null;
  // 1) alias exacto (sobre texto crudo: hay alias que incluyen unidades, ej. "pepino uni")
  for (const a of data.productAliases || []) {
    if (normTxt(a.alias) === qRaw) {
      const p = products.find((x) => x.id === a.productId);
      if (p) return p;
    }
  }
  // 2) nombre exacto
  let best = products.find((p) => normTxt(p.name) === qRaw);
  if (best) return best;
  // 3) limpiar numeros y unidades sueltas (ej. "2 kg tomate" -> "tomate")
  const q = qRaw.replace(/\b\d+([.,]\d+)?\b/g, " ").replace(UNIT_WORDS, " ").replace(/\s+/g, " ").trim();
  if (!q) return null;
  best = products.find((p) => normTxt(p.name).replace(UNIT_WORDS, " ").replace(/\s+/g, " ").trim() === q);
  if (best) return best;
  // 4) coincidencia parcial: el nombre empieza con lo pedido, o comparten la primera palabra
  const first = q.split(" ")[0];
  const cands = products.filter((p) => {
    const n = normTxt(p.name);
    const nNoUnit = n.replace(UNIT_WORDS, " ").replace(/\s+/g, " ").trim();
    return nNoUnit.startsWith(q) || q.startsWith(nNoUnit) || (first && n.split(" ")[0] === first);
  });
  if (cands.length === 1) return cands[0];
  if (cands.length > 1) {
    cands.sort((a, b) => a.name.length - b.name.length);
    return cands[0];
  }
  return null;
}

function productUnitPrice(data, product, client) {
  const priced = (data.prices && data.prices[product.id]) || null;
  let base = Number((priced && priced.price) || product.salePrice || 0);
  const adj = Number((client && client.priceAdjustmentPct) || 0);
  if (adj) base = base * (1 + adj / 100);
  return Math.round(base * 100) / 100;
}

function newItemIdExt() {
  return "ITEM-" + Math.random().toString(36).slice(2, 9).toUpperCase();
}

function buildOrderItemExt(data, product, qty, note, client, round) {
  const unitPrice = productUnitPrice(data, product, client);
  const quantity = Number(qty) || 0;
  const needsInvoice = !!(client && client.needsInvoice);
  const ivaRate = needsInvoice ? Number(product.ivaType) || 0 : 0;
  const subtotal = Math.round(unitPrice * quantity * 100) / 100;
  const ivaAmount = Math.round(subtotal * ivaRate) / 100;
  const item = {
    id: newItemIdExt(),
    productId: product.id,
    productName: product.name,
    unitType: product.unitType || "",
    quantity,
    unitPrice,
    subtotal,
    ivaRate,
    ivaAmount,
    totalWithIva: Math.round((subtotal + ivaAmount) * 100) / 100,
    note: note || "",
    assignedToId: product.assignedToId || "",
    assignedToType: product.assignedToType || "",
    assignedProviderId: ""
  };
  if (Number(round) === 2) item.segundaRonda = true;
  return item;
}

function recomputeOrderTotalsExt(order) {
  const items = order.items || [];
  order.subtotalAmount = Math.round(items.reduce((s, i) => s + Number(i.subtotal || 0), 0) * 100) / 100;
  order.ivaAmount = Math.round(items.reduce((s, i) => s + Number(i.ivaAmount || 0), 0) * 100) / 100;
  order.totalAmount = Math.round((order.subtotalAmount + order.ivaAmount) * 100) / 100;
  order.updatedAt = new Date().toISOString();
}

function genOrderIdExt(data, dateISO) {
  // Mismo formato que la web: ORD-2026.10.23-019-XXX (fecha con puntos).
  const compact = dateISO.replace(/-/g, ".");
  let n = (data.orders || []).filter((o) => o.date === dateISO).length + 1;
  let id;
  do {
    id = "ORD-" + compact + "-" + String(n).padStart(3, "0");
    n++;
  } while ((data.orders || []).some((o) => o.id === id));
  return id;
}

// Ejecuta un update transaccional sobre app_state y re-espeja a las tablas.
async function withStateExt(updater) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const row = await db.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) {
      await db.query("ROLLBACK");
      return { error: "Sin datos.", status: 404 };
    }
    const data = row.rows[0].data;
    const espejoAntes = { __mirrorMaps: mirrorMaps(data) };
    const result = await updater(data);
    if (result && result.error) {
      await db.query("ROLLBACK");
      return result;
    }
    await db.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'whatsapp-bot' WHERE id = 'main'", [data]);
    await mirrorStateToTables(db, data, espejoAntes);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    return { error: error.message, status: 500 };
  } finally {
    db.release();
  }
}

app.get("/external/clients/by-phone/:phone", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const digits = String(req.params.phone || "").replace(/\D/g, "");
  const tail = digits.slice(-8);
  // Grupo de WhatsApp vinculado a un cliente (el grupo "Factory" es del cliente Factory).
  const group = String(req.query.group || "");
  const client = group ? (stored.data.clients || []).find((c) => c && Array.isArray(c.waGroups) && c.waGroups.includes(group)) : (stored.data.clients || []).find((c) => {
    const candidates = [c.phone].concat(Array.isArray(c.phones) ? c.phones : []);
    return candidates.some((ph) => {
      const cd = String(ph || "").replace(/\D/g, "");
      return cd && (cd === digits || (tail && cd.slice(-8) === tail));
    });
  });
  if (!client) return res.json({ client: null });
  res.json({
    client: {
      id: client.id,
      name: client.name,
      needsInvoice: !!client.needsInvoice,
      priceTier: client.priceTier || "general",
      priceAdjustmentPct: Number(client.priceAdjustmentPct || 0),
      isActive: client.isActive !== false
    }
  });
});

app.get("/external/orders/today/:clientId", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const today = nowArt().dateISO;
  const order = (stored.data.orders || []).find(
    (o) => o.clientId === req.params.clientId && o.date === today && !["cancelado", "anulado"].includes(o.status) && !o.exampleOnly
  );
  if (!order) return res.json({ order: null });
  res.json({
    order: {
      id: order.id,
      date: order.date,
      status: order.status,
      totalAmount: order.totalAmount,
      items: (order.items || []).map((i) => ({ productId: i.productId, productName: i.productName, quantity: i.quantity, unitType: i.unitType }))
    }
  });
});

app.get("/external/products/names", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  res.json({ products: (stored.data.products || []).filter((p) => p.isActive !== false).map((p) => p.name) });
});

// ---------- Bandeja de WhatsApp ----------
const INBOX_KINDS = new Set(["pedido", "agregar", "cancelar", "identificar"]);
const phoneDigits = (v) => String(v || "").replace(/\D/g, "");

// El bot deja lo que llega (pedido, agregar, cancelar, o un numero a identificar).
app.post("/external/inbox", externalAuth, async (req, res) => {
  const b = req.body || {};
  const phone = phoneDigits(b.phone);
  const kind = String(b.kind || "");
  if (!phone || !INBOX_KINDS.has(kind) || !String(b.text || "").trim()) return res.status(400).json({ error: "Se espera { phone, kind, text }." });
  // Mensaje corto del celular que reenvia comprobantes ("31", "charrua"): es el cliente de los
  // comprobantes que reenvio en los ultimos 10 minutos, no un pedido.
  try {
    const stored = await loadStateData();
    const data = (stored && stored.data) || {};
    if (receiptForwarder(data, phone)) {
      const c = clientFromShortText(b.text, data.clients);
      if (c) {
        const u = await pool.query("UPDATE wa_receipts SET client_id = $2, note = NULL WHERE right(regexp_replace(COALESCE(phone,''), '\\D', '', 'g'), 8) = $1 AND client_id IS NULL AND status IN ('leyendo','pendiente') AND created_at > now() - interval '10 minutes' RETURNING id", [phone.slice(-8), c.id]);
        return res.json({ ok: true, comprobantes: u.rowCount, clientId: c.id });
      }
    }
  } catch (e) { /* sigue como mensaje normal */ }
  const { rows } = await pool.query(
    "INSERT INTO whatsapp_inbox (phone, profile_name, client_id, kind, text, items, order_id, candidates, channel) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
    [phone, String(b.profileName || "").slice(0, 120), b.clientId ? String(b.clientId) : null, kind, String(b.text).slice(0, 4000), JSON.stringify(Array.isArray(b.items) ? b.items : []), b.orderId ? String(b.orderId) : null, JSON.stringify(Array.isArray(b.candidates) ? b.candidates : []), b.channel === "linked" ? "linked" : "cloud"]
  );
  res.json({ ok: true, id: rows[0].id });
});

// ---------- Comprobantes de transferencia por WhatsApp ----------
// El bot manda cada imagen que llega al WhatsApp vinculado. La IA dice si es un comprobante y saca
// monto, fecha, banco, numero de operacion y las cuentas de origen y destino. El pago lo registra la
// app (a mano con un toque, o solo si esta prendido el modo automatico).
const RECEIPT_PROMPT = [
  "Esta imagen la mandó un cliente por WhatsApp a una verdulería mayorista de Argentina.",
  "Decí si es un comprobante de transferencia o de pago (banco, Mercado Pago, Ualá, Brubank, cuenta DNI, etc.).",
  "Respondé SOLO un JSON, sin texto alrededor, con estas claves:",
  '{"es_comprobante": true/false, "monto": número en pesos (ej. 45300.5; en Argentina "45.300,50" es 45300.5) o null, "fecha": "AAAA-MM-DD" o null, "hora": "HH:MM" o null,',
  '"banco": nombre del banco o billetera o null, "operacion": número de operación/transacción/comprobante/código de identificación o null,',
  '"origen_nombre": quien pagó o null, "origen_cuit": CUIT/CUIL de quien pagó o null,',
  '"destino_nombre": a quien le pagaron o null, "destino_cuit": CUIT/CUIL del destino o null, "destino_cbu": CBU/CVU del destino o null, "destino_alias": alias del destino o null,',
  '"confianza": "alta" si el monto se lee clarito y es un comprobante real, "media" o "baja" si hay dudas}'
].join(" ");

function parseReceiptJson(text) {
  const t = String(text || "").replace(/```(?:json)?/gi, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const j = JSON.parse(t.slice(a, b + 1));
    let monto = j.monto;
    if (typeof monto === "string") monto = Number(monto.replace(/[^\d.,]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    j.monto = Number.isFinite(Number(monto)) && Number(monto) > 0 ? Math.round(Number(monto) * 100) / 100 : null;
    if (j.fecha && !/^\d{4}-\d{2}-\d{2}$/.test(String(j.fecha))) j.fecha = null;
    j.es_comprobante = !!j.es_comprobante;
    j.confianza = ["alta", "media", "baja"].includes(j.confianza) ? j.confianza : "baja";
    ["banco", "operacion", "origen_nombre", "origen_cuit", "destino_nombre", "destino_cuit", "destino_cbu", "destino_alias", "hora"].forEach((k) => { j[k] = j[k] == null ? null : String(j[k]).slice(0, 120); });
    return j;
  } catch (e) { return null; }
}

async function readReceiptImage(image) {
  const errors = [];
  const llms = [];
  if (OPENROUTER_API_KEY) llms.push(["OpenRouter", () => visionOcrRequest(OPENROUTER_API_URL, OPENROUTER_API_KEY, OPENROUTER_VISION_MODEL, image, RECEIPT_PROMPT, { "HTTP-Referer": "https://parecarrito.app", "X-Title": "Pare Carrito" })]);
  if (MOONSHOT_API_KEY) llms.push(["Moonshot", () => visionOcrRequest(MOONSHOT_API_URL, MOONSHOT_API_KEY, MOONSHOT_VISION_MODEL, image, RECEIPT_PROMPT)]);
  for (const [name, fn] of llms) {
    try {
      const j = parseReceiptJson(await fn());
      if (j) return j;
      errors.push(name + ": respuesta sin JSON");
    } catch (e) { errors.push(name + ": " + e.message); }
  }
  throw new Error(errors.join(" | ") || "La lectura con IA no está configurada (falta OPENROUTER_API_KEY).");
}

async function processReceipt(id, image) {
  try {
    const ai = await readReceiptImage(image);
    if (!ai.es_comprobante) {
      await pool.query("UPDATE wa_receipts SET status = 'no_es', ai = $2 WHERE id = $1", [id, JSON.stringify(ai)]);
      return;
    }
    let dupOf = null;
    const op = String(ai.operacion || "").replace(/\s/g, "");
    if (op.length >= 4) {
      const { rows } = await pool.query("SELECT id FROM wa_receipts WHERE id <> $1 AND status IN ('pendiente','procesando','registrado') AND regexp_replace(COALESCE(ai->>'operacion',''), '\\s', '', 'g') = $2 ORDER BY id LIMIT 1", [id, op]);
      if (rows.length) dupOf = rows[0].id;
    }
    await pool.query("UPDATE wa_receipts SET status = 'pendiente', ai = $2, dup_of = $3 WHERE id = $1", [id, JSON.stringify(ai), dupOf]);
  } catch (e) {
    await pool.query("UPDATE wa_receipts SET status = 'pendiente', note = $2 WHERE id = $1", [id, ("No se pudo leer con IA: " + e.message).slice(0, 400)]).catch(() => {});
  }
}

// PDF (comprobante que mandan como archivo): la primera pagina se pasa a imagen, como una captura,
// y la IA la lee igual que una foto. Usa pdftoppm (poppler).
function pdfFirstPageToJpeg(buffer) {
  const { execFile } = require("child_process");
  const os = require("os");
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-"));
    const entrada = path.join(dir, "in.pdf");
    fs.writeFileSync(entrada, buffer);
    // JPEG (calidad 75): pesa alrededor de un 30% menos que PNG y la IA lo lee igual.
    execFile("pdftoppm", ["-jpeg", "-jpegopt", "quality=75", "-r", "130", "-f", "1", "-l", "1", "-singlefile", entrada, path.join(dir, "out")], { timeout: 30000 }, (err) => {
      try {
        if (err) return reject(new Error(err.code === "ENOENT" ? "falta pdftoppm en el servidor" : "no se pudo abrir el PDF"));
        resolve(fs.readFileSync(path.join(dir, "out.jpg")));
      } catch (e) { reject(new Error("no se pudo pasar el PDF a imagen")); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  });
}

// Numeros que REENVIAN comprobantes (el celular personal del dueño): el cliente no es ese numero,
// sale del texto de la foto ("31", "charrua") o de un mensaje corto que se manda justo despues.
function receiptForwarder(data, tel) {
  const lista = (data && data.appSettings && data.appSettings.receipts && data.appSettings.receipts.forwarders) || [];
  const t = phoneDigits(tel);
  if (t.length < 8) return null;
  return lista.find((f) => phoneDigits(f.phone).length >= 8 && phoneDigits(f.phone).slice(-8) === t.slice(-8)) || null;
}
function clientFromShortText(text, clientes) {
  const t = String(text || "").trim();
  if (!t || t.length > 40) return null;
  const activos = (clientes || []).filter((c) => c && c.isActive !== false);
  const num = t.match(/(?:^|[^\d])(\d{1,4})(?![\d.,])/);
  if (num) { const c = activos.find((x) => /^\d+$/.test(String(x.id)) && Number(x.id) === Number(num[1])); if (c) return c; }
  const n = normTxt(t).replace(/[^a-z0-9n ]/g, " ").replace(/\s+/g, " ").trim();
  if (n.length < 4) return null;
  const cand = activos.filter((c) => { const cn = normTxt(c.name || "").replace(/[^a-z0-9n ]/g, " ").replace(/\s+/g, " ").trim(); return cn && (cn.includes(n) || n.split(" ").some((w) => w.length >= 5 && cn.split(" ").includes(w))); });
  return cand.length === 1 ? cand[0] : null;
}

// La IA lee de a pocos comprobantes a la vez (un chat exportado puede traer cientos de fotos).
const receiptQueue = [];
let receiptRunning = 0;
function enqueueReceipt(id, image) {
  receiptQueue.push([id, image]);
  const next = () => {
    while (receiptRunning < 3 && receiptQueue.length) {
      const [i, img] = receiptQueue.shift();
      receiptRunning += 1;
      processReceipt(i, img).catch(() => {}).finally(() => { receiptRunning -= 1; next(); });
    }
  };
  next();
}

async function intakeReceipt(b, origen) {
  const pdf = String(b.pdfData || "").match(/^data:application\/pdf;base64,([a-z0-9+/=\s]+)$/i);
  if (pdf) {
    const buf = Buffer.from(pdf[1].replace(/\s/g, ""), "base64");
    if (buf.length > 10 * 1024 * 1024) return [413, { error: "PDF muy grande." }];
    try {
      const jpg = await pdfFirstPageToJpeg(buf);
      b.imageData = "data:image/jpeg;base64," + jpg.toString("base64");
    } catch (e) { return [422, { error: "PDF: " + e.message }]; }
  }
  let note = null;
  if (origen === "whatsapp") {
    // Chats excluidos en Configuracion (ej. el grupo del equipo): no se leen, asi no se gasta IA.
    try {
      const stored = await loadStateData();
      const data = (stored && stored.data) || {};
      const excl = ((data.appSettings && data.appSettings.receipts && data.appSettings.receipts.excludedChats) || []).map((x) => String(x.chat || ""));
      const chat = String(b.chatId || "");
      const tel = phoneDigits(b.phone);
      if (excl.some((c) => c && (c === chat || (tel.length >= 8 && phoneDigits(c).length >= 8 && !c.endsWith("@g.us") && phoneDigits(c).slice(-8) === tel.slice(-8))))) return [200, { ok: true, excluido: true }];
      const fw = !b.isGroup && receiptForwarder(data, tel);
      if (fw) {
        let c = clientFromShortText(b.caption, data.clients);
        // El numero (mandado DESPUES de la foto) pudo llegar al servidor antes que ella, que tarda en
        // bajar: mensaje corto de ese chat en los 10 minutos siguientes a la foto.
        if (!c) {
          const t0 = Number(b.ts) > 0 ? new Date(Number(b.ts)) : new Date();
          const q = await pool.query("SELECT text FROM whatsapp_archive WHERE right(regexp_replace(chat_id, '\\D', '', 'g'), 8) = $1 AND NOT is_group AND NOT from_me AND length(COALESCE(text,'')) BETWEEN 1 AND 40 AND ts BETWEEN $2::timestamptz AND $2::timestamptz + interval '10 minutes' ORDER BY ts", [tel.slice(-8), t0.toISOString()]).catch(() => ({ rows: [] }));
          for (const x of q.rows) { c = clientFromShortText(x.text, data.clients); if (c) break; }
        }
        b.clientId = c ? c.id : null;
        b.senderName = "Reenviado por " + (fw.name || "vos");
        if (!c) note = "reenviado sin número de cliente (escribilo en la foto o en un mensaje justo después)";
      }
    } catch (e) { /* si no se puede leer la configuracion, se procesa */ }
  }
  const image = parseImageDataUrl(b.imageData);
  if (!image) return [400, { error: "Se espera imageData (PNG, JPG o WEBP en base64)." }];
  if (image.byteLength > 8 * 1024 * 1024) return [413, { error: "Imagen muy grande." }];
  const waId = String(b.waId || "").slice(0, 120) || null;
  if (waId) {
    const ya = await pool.query("SELECT id FROM wa_receipts WHERE wa_id = $1", [waId]);
    if (ya.rows.length) return [200, { ok: true, id: ya.rows[0].id, repetido: true }];
  }
  const ext = image.mimeType.includes("png") ? "png" : image.mimeType.includes("webp") ? "webp" : "jpg";
  const key = Date.now() + "-" + crypto.randomBytes(4).toString("hex") + "-comprobante-whatsapp." + ext;
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, key), Buffer.from(image.base64, "base64"));
  await pool.query("INSERT INTO proofs (key, content_type, uploaded_by) VALUES ($1,$2,$3)", [key, image.mimeType, origen === "whatsapp" ? "whatsapp" : String(origen).slice(0, 60)]);
  const { rows } = await pool.query(
    "INSERT INTO wa_receipts (wa_id, phone, chat_id, is_group, client_id, sender_name, caption, image_key, historic, msg_ts, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (wa_id) DO NOTHING RETURNING id",
    [waId, phoneDigits(b.phone) || null, String(b.chatId || "").slice(0, 80) || null, !!b.isGroup, b.clientId ? String(b.clientId) : null, String(b.senderName || "").slice(0, 120), String(b.caption || "").slice(0, 500), key, !!b.historic, Number(b.ts) > 0 ? new Date(Number(b.ts)) : null, note]
  );
  if (!rows.length) return [200, { ok: true, repetido: true }];
  enqueueReceipt(rows[0].id, image);
  return [200, { ok: true, id: rows[0].id }];
}

app.post("/external/wa-receipt", externalAuth, async (req, res) => {
  const [st, j] = await intakeReceipt(req.body || {}, "whatsapp");
  res.status(st).json(j);
});

// Comprobantes subidos a mano (fotos/PDF sueltos o los de un chat exportado del celular personal).
// Entran como "comprobantes viejos", con el cliente elegido.
app.post("/receipts/upload", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const b = req.body || {};
  const body = { imageData: b.imageData, pdfData: b.pdfData, clientId: b.clientId || null, senderName: String(b.senderName || "").slice(0, 100) + " (chat exportado)", caption: String(b.fileName || "").slice(0, 200), historic: true, ts: b.ts, waId: b.waId ? "subido:" + String(b.waId).slice(0, 100) : null, chatId: "subido", phone: "" };
  const [st, j] = await intakeReceipt(body, "subido " + (req.user && (req.user.username || req.user.name) || ""));
  res.status(st).json(j);
});

const RECEIPT_COLS = "id, created_at, phone, chat_id, is_group, client_id, sender_name, caption, image_key, status, ai, dup_of, note, payment_id, handled_by, handled_at, historic, msg_ts";
app.get("/receipts", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  // Los que quedaron "procesando" mas de 10 minutos (un equipo se colgo) vuelven a pendientes.
  await pool.query("UPDATE wa_receipts SET status = 'pendiente', claimed_at = NULL WHERE status = 'procesando' AND claimed_at < now() - interval '10 minutes'");
  const estado = String(req.query.status || "pendiente");
  const { rows } = estado === "todos"
    ? await pool.query("SELECT " + RECEIPT_COLS + " FROM wa_receipts WHERE status <> 'no_es' AND created_at > now() - interval '60 days' ORDER BY id DESC LIMIT 300")
    : await pool.query("SELECT " + RECEIPT_COLS + " FROM wa_receipts WHERE status = ANY($1) AND historic = $2 ORDER BY COALESCE(msg_ts, created_at) DESC LIMIT 1000", [estado.split(","), req.query.historic === "1"]);
  // Quien lo mando: nombre del chat (agenda o grupo) del archivo y, si no estaba vinculado al llegar,
  // el cliente que hoy tiene ese telefono o grupo (o el numero "NN)" con que esta agendado).
  if (rows.length) {
    try {
      const chats = [...new Set(rows.map((r) => r.chat_id).filter(Boolean))];
      const nombres = new Map();
      if (chats.length) {
        const q = await pool.query("SELECT DISTINCT ON (chat_id) chat_id, chat_name FROM whatsapp_archive WHERE chat_id = ANY($1) AND COALESCE(chat_name, '') <> '' ORDER BY chat_id, ts DESC", [chats]);
        q.rows.forEach((x) => nombres.set(x.chat_id, x.chat_name));
      }
      const sinCliente = rows.filter((r) => !r.client_id);
      const stored = sinCliente.length ? await loadStateData() : null;
      const clientes = ((stored && stored.data && stored.data.clients) || []).filter((c) => c && c.isActive !== false);
      rows.forEach((r) => {
        r.chat_name = nombres.get(r.chat_id) || "";
        if (r.client_id) return;
        const chat = String(r.chat_id || "");
        let c = null;
        if (chat.endsWith("@g.us")) c = clientes.find((x) => Array.isArray(x.waGroups) && x.waGroups.includes(chat));
        const tel = phoneDigits(r.phone || (chat.endsWith("@g.us") ? "" : chat));
        if (!c && tel.length >= 8) c = clientes.find((x) => (x.phones || [x.phone]).some((ph) => phoneDigits(ph).length >= 8 && phoneDigits(ph).slice(-8) === tel.slice(-8)));
        const fw = receiptForwarder(stored && stored.data, r.phone);
        const k = r.chat_name.match(/^\s*(\d{1,4})\s*[)\-.:]/);
        if (!c && k && !fw) c = clientes.find((x) => /^\d+$/.test(String(x.id)) && Number(x.id) === Number(k[1]));
        if (fw) c = null;
        // Quien transfirio (CUIT o nombre del comprobante), aprendido de los pagos ya registrados.
        if (!c && r.ai) {
          const mapa = (stored && stored.data && stored.data.appSettings && stored.data.appSettings.payerMap) || {};
          const cuit = phoneDigits(r.ai.origen_cuit);
          const nom = bankImport.nombrePagador(r.ai.origen_nombre || "");
          const id = (cuit.length === 11 && mapa["cuit:" + cuit]) || (nom.length >= 4 && mapa["nom:" + nom]) || "";
          if (id) { c = clientes.find((x) => String(x.id) === String(id)) || null; if (c) r.client_por_pagador = true; }
          // El nombre del cliente en quien transfirio (sugerencia: no se registra solo).
          if (!c && r.ai.origen_nombre) { c = clientByPayerText(r.ai.origen_nombre, clientes); if (c) r.client_por_nombre = true; }
        }
        if (c) r.client_id = c.id;
      });
    } catch (e) { /* sin nombres */ }
  }
  // Esta en un resumen del banco ya subido (mismo monto +-1, fecha a 3 dias, mismo cliente o sin
  // cliente, y uno solo): la transferencia esta confirmada.
  if (rows.length) {
    try {
      const movs = (await pool.query("SELECT id, account, fecha::text AS fecha, monto::float AS monto, client_id FROM bank_movements WHERE status = 'pendiente'")).rows;
      const dias = (a, b2) => Math.abs(new Date(a + "T00:00:00") - new Date(b2 + "T00:00:00")) / 86400000;
      const fechaDe = (r) => (r.ai && r.ai.fecha) || new Date(new Date(r.msg_ts || r.created_at).getTime() - 3 * 3600000).toISOString().slice(0, 10);
      const usados = new Set();
      rows.forEach((r) => {
        const monto = Number((r.ai && r.ai.monto) || 0);
        if (!(monto > 0) || !["pendiente", "procesando"].includes(r.status)) return;
        const t = movs.filter((m) => !usados.has(m.id) && Math.abs(m.monto - monto) <= 1 && dias(m.fecha, fechaDe(r)) <= 3 && (!m.client_id || !r.client_id || m.client_id === r.client_id));
        if (t.length === 1) { usados.add(t[0].id); r.bank = { id: t[0].id, account: t[0].account, fecha: t[0].fecha }; }
      });
    } catch (e) { /* sin banco */ }
  }
  // Comprobantes viejos: se buscan los pagos que ya estan cargados con TODO el historial del
  // servidor (en el celular solo estan los ultimos dias): mismo cliente, monto +-1 peso, fecha a 5
  // dias o menos, y cada pago se usa para un solo comprobante.
  if (req.query.historic === "1" && rows.length) {
    try {
      const stored = await loadStateData();
      const pagos = ((stored && stored.data && stored.data.payments) || []).filter((p) => p && p.status !== "anulado");
      const usados = new Set(pagos.filter((p) => p.receiptId).map((p) => p.id));
      const fechaDe = (r) => (r.ai && r.ai.fecha) || new Date(new Date(r.msg_ts || r.created_at).getTime() - 3 * 3600000).toISOString().slice(0, 10);
      const dias = (a, b2) => Math.abs(new Date(a + "T00:00:00") - new Date(b2 + "T00:00:00")) / 86400000;
      rows.forEach((r) => {
        const monto = Number((r.ai && r.ai.monto) || 0);
        if (!r.client_id || !(monto > 0)) return;
        const f = fechaDe(r);
        const m = pagos.filter((p) => !usados.has(p.id) && (p.clientId === r.client_id || (p.groupClientIds || []).includes(r.client_id)) && Math.abs(Number(p.amount || 0) - monto) <= 1 && dias(String(p.date || ""), f) <= 5)
          .sort((x, y) => dias(String(x.date), f) - dias(String(y.date), f))[0];
        if (m) { usados.add(m.id); r.match = { id: m.id, date: m.date, amount: Number(m.amount || 0) }; }
      });
    } catch (e) { /* sin comparacion */ }
  }
  res.json({ ok: true, items: rows });
});
app.post("/receipts/:id/claim", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  const { rows } = await pool.query("UPDATE wa_receipts SET status = 'procesando', claimed_at = now() WHERE id = $1 AND status = 'pendiente' RETURNING id", [req.params.id]);
  if (!rows.length) return res.status(409).json({ error: "Ya lo tomó otro equipo o una persona." });
  res.json({ ok: true });
});
app.post("/receipts/:id/release", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  const note = String((req.body && req.body.reason) || "").slice(0, 400);
  await pool.query("UPDATE wa_receipts SET status = 'pendiente', claimed_at = NULL, note = COALESCE(NULLIF($2, ''), note) WHERE id = $1 AND status = 'procesando'", [req.params.id, note]);
  res.json({ ok: true });
});
app.post("/receipts/:id/done", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  const paymentId = String((req.body && req.body.paymentId) || "");
  if (!paymentId) return res.status(400).json({ error: "Falta el pago." });
  const quien = (req.body && req.body.auto ? "Automático (" : "") + (req.user.name || req.user.username) + (req.body && req.body.auto ? ")" : "");
  const { rows } = await pool.query("UPDATE wa_receipts SET status = 'registrado', payment_id = $2, handled_by = $3, handled_at = now(), client_id = COALESCE($4, client_id) WHERE id = $1 AND status IN ('pendiente','procesando') RETURNING id, client_id", [req.params.id, paymentId, quien, (req.body && req.body.clientId) || null]);
  if (!rows.length) return res.status(409).json({ error: "Ese comprobante ya lo resolvió otra persona." });
  await closeBankTwinOfReceipt(req.params.id, paymentId, rows[0].client_id).catch(() => {});
  res.json({ ok: true });
});
app.post("/receipts/:id/discard", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  const estado = req.body && req.body.notReceipt ? "no_es" : "descartado";
  await pool.query("UPDATE wa_receipts SET status = $2, handled_by = $3, handled_at = now() WHERE id = $1 AND status IN ('pendiente','procesando')", [req.params.id, estado, req.user.name || req.user.username]);
  res.json({ ok: true });
});
// Lista de chats excluidos para el bot (asi no baja esas fotos).
app.get("/external/receipt-excluded", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  const excl = (stored && stored.data && stored.data.appSettings && stored.data.appSettings.receipts && stored.data.appSettings.receipts.excludedChats) || [];
  res.json({ ok: true, chats: excl.map((x) => String(x.chat || "")).filter(Boolean) });
});

// Al excluir un chat: lo que ya llego de ese chat y esta por revisar se descarta.
app.post("/receipts/discard-chat", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const chat = String((req.body && req.body.chat) || "").trim();
  if (!chat) return res.status(400).json({ error: "Falta el chat." });
  const { rowCount } = await pool.query("UPDATE wa_receipts SET status = 'descartado', handled_by = $2, handled_at = now(), note = 'chat excluido' WHERE status = 'pendiente' AND chat_id = $1", [chat, req.user.name || req.user.username]);
  res.json({ ok: true, descartados: rowCount });
});

// ---------- Comprobante de WhatsApp <-> movimiento del banco ----------
// Son el mismo pago si coinciden el monto (+-1 peso), la fecha (3 dias o menos) y el cliente (o uno
// de los dos no tiene cliente). Cuando se registra el pago por un lado, el otro se cierra solo con ese
// mismo pago, siempre que haya UNO solo que coincida (si hay dudas, queda para revisar).
const RECEIPT_DATE_SQL = "COALESCE(NULLIF(ai->>'fecha',''), to_char((COALESCE(msg_ts, created_at) AT TIME ZONE 'America/Argentina/Buenos_Aires'), 'YYYY-MM-DD'))";
async function closeBankTwinOfReceipt(receiptId, paymentId, clientId) {
  const r = (await pool.query("SELECT (ai->>'monto')::numeric AS monto, " + RECEIPT_DATE_SQL + " AS fecha FROM wa_receipts WHERE id = $1", [receiptId])).rows[0];
  if (!r || !(Number(r.monto) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(r.fecha || "")) return;
  const { rows } = await pool.query("SELECT id FROM bank_movements WHERE status = 'pendiente' AND abs(monto - $1) <= 1 AND abs(fecha - $2::date) <= 3 AND (client_id IS NULL OR client_id = $3)", [r.monto, r.fecha, clientId || null]);
  if (rows.length === 1) await pool.query("UPDATE bank_movements SET status = 'registrado', payment_id = $2, client_id = COALESCE(client_id, $3), handled_by = 'Automático (mismo pago que el comprobante de WhatsApp)', handled_at = now() WHERE id = $1 AND status = 'pendiente'", [rows[0].id, paymentId, clientId || null]);
}
async function closeReceiptTwinOfBank(bankId, paymentId, clientId) {
  const m = (await pool.query("SELECT monto, fecha::text AS fecha FROM bank_movements WHERE id = $1", [bankId])).rows[0];
  if (!m) return;
  const { rows } = await pool.query("SELECT id FROM wa_receipts WHERE status = 'pendiente' AND abs((ai->>'monto')::numeric - $1) <= 1 AND abs(" + RECEIPT_DATE_SQL + "::date - $2::date) <= 3 AND (client_id IS NULL OR client_id = $3) AND ai ? 'monto' AND ai->>'monto' IS NOT NULL", [m.monto, m.fecha, clientId || null]);
  if (rows.length === 1) await pool.query("UPDATE wa_receipts SET status = 'registrado', payment_id = $2, client_id = COALESCE(client_id, $3), handled_by = 'Automático (mismo pago que el resumen del banco)', handled_at = now() WHERE id = $1 AND status = 'pendiente'", [rows[0].id, paymentId, clientId || null]);
}

// ---------- Resumenes bancarios (Brubank, Galicia Office...) ----------
// Se sube el archivo (CSV, Excel .xlsx o PDF). Quedan solo los creditos. Cada uno se empareja con los
// pagos ya cargados; los que faltan se registran desde la app con la fecha del banco.
const bankImport = require("./bankImport");
const BANK_PDF_PROMPT = [
  "Este es el texto de un resumen o extracto de cuenta bancaria de Argentina.",
  "Devolvé SOLO un JSON (sin texto alrededor) con la lista de los CRÉDITOS (plata que ENTRÓ a la cuenta; ignorá débitos, saldos, impuestos y comisiones):",
  '[{"fecha":"AAAA-MM-DD","monto":número (ej. "45.300,50" es 45300.5),"descripcion":"texto del movimiento tal cual, con nombre y CUIT de quien pagó si figuran"}]',
  "Si no hay créditos devolvé []."
].join(" ");
async function textLlm(prompt, text) {
  if (!OPENROUTER_API_KEY) throw new Error("falta OPENROUTER_API_KEY para leer el PDF");
  const r = await fetch(OPENROUTER_API_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + OPENROUTER_API_KEY, "HTTP-Referer": "https://parecarrito.app", "X-Title": "Pare Carrito" },
    body: JSON.stringify({ model: OPENROUTER_VISION_MODEL, temperature: 0, max_tokens: 6000, messages: [{ role: "user", content: prompt + "\n\n" + text }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(sanitizeExternalApiError(j && j.error && (j.error.message || j.error)) || "HTTP " + r.status);
  return String((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "");
}
async function pdfBankCredits(buf, progreso) {
  const { execFile } = require("child_process");
  const os = require("os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bank-"));
  try {
    fs.writeFileSync(path.join(dir, "in.pdf"), buf);
    const texto = await new Promise((resolve, reject) => execFile("pdftotext", ["-layout", path.join(dir, "in.pdf"), "-"], { timeout: 60000, maxBuffer: 20 * 1024 * 1024 }, (err, out) => err ? reject(new Error(err.code === "ENOENT" ? "falta pdftotext en el servidor" : "no se pudo leer el PDF")) : resolve(out)));
    if (!texto.trim()) throw new Error("el PDF no tiene texto (¿es una foto escaneada?)");
    // Resumen con columnas (Brubank y similares): se lee renglon por renglon, sin IA, y se controla
    // contra el total de creditos del resumen. La IA queda para los formatos que no se entienden.
    const directo = bankImport.parseBankText(texto);
    if (directo && directo.creditos.length) {
      const out2 = directo.creditos;
      out2.control = { metodo: "columnas", suma: directo.suma, totalResumen: directo.totalResumen, cuadra: directo.cuadra };
      return out2;
    }
    const out = [];
    const lineas = texto.split("\n");
    // Partes de 200 renglones, de a 3 a la vez (un resumen largo tardaba mas de un minuto).
    const partes = [];
    for (let i = 0; i < lineas.length; i += 200) partes.push(lineas.slice(i, i + 200).join("\n"));
    const respuestas = new Array(partes.length);
    let hechas = 0;
    if (progreso) progreso(0, partes.length);
    let siguiente = 0;
    const trabajador = async () => {
      while (siguiente < partes.length) {
        const k = siguiente++;
        try { respuestas[k] = await textLlm(BANK_PDF_PROMPT, partes[k]); } catch (e) { respuestas[k] = ""; if (!respuestas.error) respuestas.error = e.message; }
        hechas += 1;
        if (progreso) progreso(hechas, partes.length);
      }
    };
    await Promise.all([trabajador(), trabajador(), trabajador()]);
    if (respuestas.every((r) => !r) && respuestas.error) throw new Error("la IA no respondió: " + respuestas.error);
    for (const resp of respuestas) {
      if (!resp) continue;
      const a = resp.indexOf("["), b = resp.lastIndexOf("]");
      if (a < 0 || b < a) continue;
      let lista = [];
      try { lista = JSON.parse(resp.slice(a, b + 1)); } catch (e) { continue; }
      lista.forEach((x) => {
        const monto = bankImport.parseMonto(x.monto);
        const fecha = bankImport.parseFecha(x.fecha);
        if (!(monto > 0) || !fecha) return;
        const desc = String(x.descripcion || "").slice(0, 500);
        const c = desc.match(bankImport.CUIT_RE);
        out.push({ fecha, monto: Math.round(monto * 100) / 100, descripcion: desc, cuit: c ? c[1] + c[2] + c[3] : "", nombre: bankImport.nombrePagador(desc), saldo: null });
      });
    }
    out.control = { metodo: "ia", suma: Math.round(out.reduce((t, x) => t + x.monto, 0) * 100) / 100 };
    const tot = bankImport.totalCreditosResumen(texto);
    if (tot != null) { out.control.totalResumen = tot; out.control.cuadra = Math.abs(tot - out.control.suma) < 0.01; }
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// La subida contesta enseguida con un numero de trabajo; la lectura (la IA puede tardar varios
// minutos en un PDF largo) sigue en segundo plano y la app consulta el avance.
const bankJobs = new Map();
app.get("/bank/import/:job", authenticate, requireRole("manager", "admin"), (req, res) => {
  const j = bankJobs.get(String(req.params.job));
  if (!j) return res.status(404).json({ error: "No encuentro esa subida (¿se reinició el servidor?). Subí el archivo de nuevo: no se duplica." });
  res.json({ ok: true, ...j });
});
app.post("/bank/import", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const b = req.body || {};
  const fileName = String(b.fileName || "resumen").slice(0, 120);
  const account = String(b.account || "").slice(0, 80);
  const m = String(b.data || "").match(/^data:[^;]*;base64,(.+)$/);
  const buf = Buffer.from(m ? m[1] : String(b.data || ""), "base64");
  if (!buf.length) return res.status(400).json({ error: "Archivo vacío." });
  if (buf.length > 15 * 1024 * 1024) return res.status(413).json({ error: "Archivo muy grande." });
  const id = Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
  const job = { estado: "leyendo", fileName, hechas: 0, partes: 0, at: Date.now() };
  bankJobs.set(id, job);
  for (const [k, v] of bankJobs) if (Date.now() - v.at > 6 * 3600000) bankJobs.delete(k);
  res.json({ ok: true, job: id });
  try {
    const r = await importBankFile(buf, fileName, account, req.user.username, (h, t) => { job.hechas = h; job.partes = t; });
    Object.assign(job, { estado: "listo" }, r);
  } catch (e) { Object.assign(job, { estado: "error", error: "No se pudo leer el archivo: " + e.message }); }
});
async function importBankFile(buf, fileName, account, username, progreso) {
  const creditos = /\.pdf$/i.test(fileName) || buf.slice(0, 4).toString() === "%PDF" ? await pdfBankCredits(buf, progreso) : bankImport.parseBankFile(buf, fileName);
  const req = { user: { username } };
  let nuevos = 0;
  const vistos = new Map();
  const vistosFM = new Map();
  for (const c of creditos) {
    // Ya subido antes (quizas leido de otra forma, con otro texto): mismo dia y monto en esa cuenta,
    // tantas veces como aparece en este archivo.
    const fm = c.fecha + "|" + c.monto.toFixed(2);
    const kfm = (vistosFM.get(fm) || 0) + 1;
    vistosFM.set(fm, kfm);
    const ya = await pool.query("SELECT count(*)::int AS n FROM bank_movements WHERE lower(COALESCE(account,'')) = lower($1) AND fecha = $2 AND monto = $3", [account || "", c.fecha, c.monto]);
    if (ya.rows[0].n >= kfm) continue;
    // Dos movimientos iguales el mismo dia (mismo monto y texto) son dos pagos: se numeran.
    const base = [account, c.fecha, c.monto.toFixed(2), bankImport.nombrePagador(c.descripcion), c.saldo == null ? "" : c.saldo].join("|");
    const k = (vistos.get(base) || 0) + 1;
    vistos.set(base, k);
    const hash = crypto.createHash("sha1").update(base + "|" + k).digest("hex");
    const r = await pool.query("INSERT INTO bank_movements (hash, account, fecha, monto, descripcion, cuit, nombre, file_name, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (hash) DO NOTHING RETURNING id", [hash, account || null, c.fecha, c.monto, c.descripcion, c.cuit || null, c.nombre || null, fileName, req.user.username]);
    if (r.rows.length) nuevos += 1;
  }
  return { creditos: creditos.length, nuevos, repetidos: creditos.length - nuevos, control: creditos.control || { metodo: "archivo", suma: Math.round(creditos.reduce((t, x) => t + x.monto, 0) * 100) / 100 } };
}

// Cliente cuyo nombre aparece en el texto del banco o del comprobante (palabras distintivas de 4+
// letras: todas, o una de 5+). Gana el que mas palabras coincide; solo si queda uno.
const NOMBRE_COMUN = new Set(["salta", "local", "verduleria", "restaurante", "resto", "cafe", "kiosco", "despensa", "panaderia", "almacen", "hotel", "club", "casa", "comedor", "rotiseria", "sucursal", "centro", "norte", "plaza", "parada"]);
function clientByPayerText(texto, clientes) {
  const t = new Set(normTxt(texto).replace(/[^a-z0-9n ]/g, " ").split(/\s+/).filter(Boolean));
  if (!t.size) return null;
  let mejor = 0, cand = [];
  (clientes || []).forEach((c) => {
    if (!c || c.isActive === false) return;
    const w = normTxt(c.name || "").replace(/[^a-z0-9n ]/g, " ").split(/\s+/).filter((x) => x.length >= 4 && !NOMBRE_COMUN.has(x) && !/^\d+$/.test(x));
    const hits = w.filter((x) => t.has(x));
    if (!hits.length || !(hits.length === w.length || hits.some((x) => x.length >= 5))) return;
    if (hits.length > mejor) { mejor = hits.length; cand = [c]; } else if (hits.length === mejor) cand.push(c);
  });
  // Empate (ej. "Charrua" y "Charrua GyT"): el de nombre mas corto, si es uno solo.
  if (cand.length > 1) {
    const largo = (c) => normTxt(c.name || "").split(" ").length;
    const min = Math.min(...cand.map(largo));
    cand = cand.filter((c) => largo(c) === min);
  }
  return cand.length === 1 ? cand[0] : null;
}
app.get("/bank/movements", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const estado = String(req.query.status || "pendiente");
  const { rows } = await pool.query("SELECT id, account, fecha::text AS fecha, monto::float AS monto, descripcion, cuit, nombre, file_name, status, client_id, payment_id, handled_by, handled_at FROM bank_movements WHERE status = ANY($1) ORDER BY fecha DESC, id DESC LIMIT 2000", [estado.split(",")]);
  // Cliente: por lo aprendido (CUIT o nombre de quien paga -> cliente). Pago ya cargado: mismo
  // cliente (o, sin cliente, cualquier transferencia) con monto +-1 peso y fecha a 3 dias o menos.
  try {
    const stored = await loadStateData();
    const data = (stored && stored.data) || {};
    const mapa = (data.appSettings && data.appSettings.payerMap) || {};
    const pagos = (data.payments || []).filter((p) => p && p.status !== "anulado");
    const usados = new Set(pagos.filter((p) => p.bankMovementId).map((p) => p.id));
    const dias = (a, b2) => Math.abs(new Date(a + "T00:00:00") - new Date(b2 + "T00:00:00")) / 86400000;
    rows.filter((r) => r.status === "pendiente").sort((a, b2) => String(a.fecha).localeCompare(String(b2.fecha))).forEach((r) => {
      const sug = (r.cuit && mapa["cuit:" + r.cuit]) || (r.nombre && mapa["nom:" + r.nombre]) || "";
      if (!r.client_id && sug) r.client_id = sug;
      r.propia = /de una cuenta tuya|cuenta propia|entre cuentas propias/i.test(r.descripcion || "");
      // Si no se aprendio todavia: el nombre del cliente esta en la descripcion del banco
      // ("EL CHARRUA SRL", "PISTACCHIO S A S"). Es una sugerencia: no se registra solo.
      if (!r.client_id && !r.propia) { const c = clientByPayerText(r.descripcion, data.clients); if (c) { r.client_id = c.id; r.client_por_nombre = true; } }
      const cand = pagos.filter((p) => !usados.has(p.id) && Math.abs(Number(p.amount || 0) - r.monto) <= 1 && dias(String(p.date || ""), r.fecha) <= 3 && (r.client_id ? (p.clientId === r.client_id || (p.groupClientIds || []).includes(r.client_id)) : p.method === "transferencia"))
        .sort((x, y) => dias(String(x.date), r.fecha) - dias(String(y.date), r.fecha));
      if (cand.length) { usados.add(cand[0].id); r.match = { id: cand[0].id, date: cand[0].date, amount: Number(cand[0].amount || 0), clientId: cand[0].clientId, seguro: !!r.client_id }; }
    });
    // Comprobante de WhatsApp pendiente que parece el mismo pago: se muestra y da el cliente.
    const pend = (await pool.query("SELECT id, client_id, sender_name, (ai->>'monto')::float AS monto, " + RECEIPT_DATE_SQL + " AS fecha FROM wa_receipts WHERE status = 'pendiente' AND ai ? 'monto' AND ai->>'monto' IS NOT NULL")).rows;
    rows.filter((r) => r.status === "pendiente").forEach((r) => {
      const t = pend.filter((x) => Math.abs(Number(x.monto) - r.monto) <= 1 && dias(String(x.fecha), r.fecha) <= 3 && (!r.client_id || !x.client_id || x.client_id === r.client_id));
      if (t.length === 1) { r.receipt = { id: t[0].id, client_id: t[0].client_id, sender: t[0].sender_name || "" }; if (!r.client_id && t[0].client_id) r.client_id = t[0].client_id; }
    });
  } catch (e) { /* sin sugerencias */ }
  res.json({ ok: true, items: rows });
});
app.post("/bank/movements/:id/done", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const paymentId = String((req.body && req.body.paymentId) || "");
  if (!paymentId) return res.status(400).json({ error: "Falta el pago." });
  const quien = (req.body && req.body.auto ? "Automático (" : "") + (req.user.name || req.user.username) + (req.body && req.body.auto ? ")" : "");
  const { rows } = await pool.query("UPDATE bank_movements SET status = 'registrado', payment_id = $2, client_id = COALESCE($3, client_id), handled_by = $4, handled_at = now() WHERE id = $1 AND status = 'pendiente' RETURNING id, client_id", [req.params.id, paymentId, (req.body && req.body.clientId) || null, quien]);
  if (!rows.length) return res.status(409).json({ error: "Ese movimiento ya lo resolvió otra persona." });
  await closeReceiptTwinOfBank(req.params.id, paymentId, rows[0].client_id).catch(() => {});
  res.json({ ok: true });
});
// Todo lo registrado por comprobantes de WhatsApp y resumenes del banco (para chequearlo).
app.get("/payments/from-sources", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const dias = Math.max(1, Math.min(400, Number(req.query.days || 90)));
  const a = await pool.query("SELECT 'whatsapp' AS origen, id, client_id, payment_id, handled_by, handled_at, historic, (ai->>'monto')::float AS monto, " + RECEIPT_DATE_SQL + " AS fecha, image_key, sender_name FROM wa_receipts WHERE status = 'registrado' AND handled_at > now() - ($1 || ' days')::interval", [String(dias)]);
  const b = await pool.query("SELECT 'banco' AS origen, id, client_id, payment_id, handled_by, handled_at, false AS historic, monto::float AS monto, fecha::text AS fecha, account, descripcion FROM bank_movements WHERE status = 'registrado' AND handled_at > now() - ($1 || ' days')::interval", [String(dias)]);
  const items = a.rows.concat(b.rows).sort((x, y) => String(y.handled_at).localeCompare(String(x.handled_at)));
  res.json({ ok: true, items });
});
app.post("/bank/movements/:id/discard", authenticate, requireRole("manager", "admin"), async (req, res) => {
  await pool.query("UPDATE bank_movements SET status = 'descartado', handled_by = $2, handled_at = now() WHERE id = $1 AND status = 'pendiente'", [req.params.id, req.user.name || req.user.username]);
  res.json({ ok: true });
});

// Volver a leer con IA todos los que fallaron (por ejemplo, despues de arreglar la clave de la IA).
// Se hace de a uno, en segundo plano.
let rereadRunning = false;
app.post("/receipts/reread-failed", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query("SELECT id, image_key FROM wa_receipts WHERE status = 'pendiente' AND ai IS NULL AND note IS NOT NULL ORDER BY id");
  res.json({ ok: true, total: rows.length, yaCorriendo: rereadRunning });
  if (rereadRunning) return;
  rereadRunning = true;
  try {
    for (const r of rows) {
      const file = path.join(UPLOAD_DIR, String(r.image_key || "").replace(/[^a-zA-Z0-9._-]/g, "_"));
      if (!fs.existsSync(file)) continue;
      const mime = /\.png$/.test(file) ? "image/png" : /\.webp$/.test(file) ? "image/webp" : "image/jpeg";
      const b64 = fs.readFileSync(file).toString("base64");
      await pool.query("UPDATE wa_receipts SET note = NULL WHERE id = $1", [r.id]);
      await processReceipt(r.id, { mimeType: mime, base64: b64, byteLength: b64.length, dataUrl: "data:" + mime + ";base64," + b64 });
    }
  } finally { rereadRunning = false; }
});

// Volver a leer con IA (por ejemplo, si al llegar la IA no estaba configurada).
app.post("/receipts/:id/reread", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query("SELECT image_key FROM wa_receipts WHERE id = $1", [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: "No existe." });
  const file = path.join(UPLOAD_DIR, String(rows[0].image_key || "").replace(/[^a-zA-Z0-9._-]/g, "_"));
  if (!fs.existsSync(file)) return res.status(404).json({ error: "No está la imagen." });
  const mime = /\.png$/.test(file) ? "image/png" : /\.webp$/.test(file) ? "image/webp" : "image/jpeg";
  const b64 = fs.readFileSync(file).toString("base64");
  await pool.query("UPDATE wa_receipts SET note = NULL WHERE id = $1", [req.params.id]);
  await processReceipt(req.params.id, { mimeType: mime, base64: b64, byteLength: b64.length, dataUrl: "data:" + mime + ";base64," + b64 });
  const r = await pool.query("SELECT " + RECEIPT_COLS + " FROM wa_receipts WHERE id = $1", [req.params.id]);
  res.json({ ok: true, item: r.rows[0] });
});

// Estado de la conversacion para identificar un numero (vence a los 7 dias).
app.get("/external/identify/:phone", externalAuth, async (req, res) => {
  const { rows } = await pool.query("SELECT stage, candidate_id FROM whatsapp_identify WHERE phone = $1 AND updated_at > now() - interval '7 days'", [phoneDigits(req.params.phone)]);
  res.json({ ok: true, stage: rows[0] ? rows[0].stage : "", candidateId: rows[0] ? rows[0].candidate_id : "" });
});

app.post("/external/identify/:phone", externalAuth, async (req, res) => {
  const phone = phoneDigits(req.params.phone);
  const stage = String((req.body && req.body.stage) || "");
  if (!stage) await pool.query("DELETE FROM whatsapp_identify WHERE phone = $1", [phone]);
  else await pool.query("INSERT INTO whatsapp_identify (phone, stage, candidate_id, updated_at) VALUES ($1,$2,$3,now()) ON CONFLICT (phone) DO UPDATE SET stage = EXCLUDED.stage, candidate_id = EXCLUDED.candidate_id, updated_at = now()", [phone, stage, (req.body && req.body.candidateId) || null]);
  res.json({ ok: true });
});

// Clientes parecidos a lo que dijo ("vivre bar, belgrano 1234").
app.post("/external/clients/match", externalAuth, async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  res.json({ ok: true, candidates: matchClients(stored.data.clients || [], String((req.body && req.body.text) || "")) });
});

// Agrega el numero a los telefonos del cliente y le asigna los mensajes que esperaban.
async function linkPhoneToClient(phone, clientId, by) {
  const out = await withStateExt((data) => {
    const client = (data.clients || []).find((c) => c && c.id === clientId);
    if (!client) return { error: "Cliente no encontrado.", status: 404 };
    const tiene = [client.phone].concat(Array.isArray(client.phones) ? client.phones : []).some((ph) => { const d = phoneDigits(ph); return d && (d === phone || d.slice(-8) === phone.slice(-8)); });
    if (!tiene) {
      client.phones = (Array.isArray(client.phones) ? client.phones : []).concat([phone]);
      client.updatedAt = new Date().toISOString();
    }
    return { ok: true, clientId: client.id, name: client.name || client.id };
  });
  if (out.error) return out;
  await pool.query("UPDATE whatsapp_inbox SET client_id = $1 WHERE phone = $2 AND client_id IS NULL AND status = 'pendiente'", [clientId, phone]);
  await pool.query("UPDATE whatsapp_inbox SET status = 'resuelto', handled_by = $1, handled_at = now() WHERE phone = $2 AND kind = 'identificar' AND status = 'pendiente'", [by, phone]);
  await pool.query("DELETE FROM whatsapp_identify WHERE phone = $1", [phone]);
  console.log("WhatsApp: numero ..." + phone.slice(-4) + " vinculado al cliente " + clientId + " (" + by + ").");
  return out;
}

app.post("/external/clients/:id/link-phone", externalAuth, async (req, res) => {
  const out = await linkPhoneToClient(phoneDigits(req.body && req.body.phone), String(req.params.id), "el cliente por WhatsApp");
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  res.json(out);
});

// Mensaje de texto al cliente por el bot (dentro de las 24 h de su ultimo mensaje).
async function inboxNotify(phone, text, channel) {
  if (!phone) return false; // compartido a mano desde el celular: no hay a quien avisar
  const r = await botRequest("/send", { to: phone, text, channel: channel || "cloud" });
  if (!r.ok) console.warn("WhatsApp: no se pudo avisar al cliente ..." + String(phone).slice(-4) + ": " + r.error);
  return r.ok;
}

// Para el personal (gerente, admin y empleados): lo pendiente y lo resuelto en las ultimas horas.
const INBOX_ROLES = ["manager", "admin", "employee"];
app.get("/inbox", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id, created_at, phone, profile_name, client_id, kind, text, items, order_id, candidates, status, handled_by, handled_at, result_order_id, channel, auto_note
     FROM whatsapp_inbox WHERE (status = 'pendiente' AND created_at > now() - interval '7 days') OR handled_at > now() - interval '12 hours'
     ORDER BY created_at ASC LIMIT 200`
  );
  // Un equipo que tomo un mensaje para cargarlo solo y no termino (se cerro, sin internet): vuelve a la bandeja.
  pool.query("UPDATE whatsapp_inbox SET status = 'pendiente', auto_note = 'El equipo automático no terminó de cargarlo.' WHERE status = 'procesando' AND claimed_at < now() - interval '10 minutes'").catch(() => {});
  res.json({ ok: true, items: rows });
});

// ---- Equipo de carga automatica en el servidor (robot) ----
// El robot (contenedor "autocarga": un navegador sin pantalla) entra al sistema como el usuario
// "carga-automatica" (empleado). Pide su acceso por la red interna con la clave del bot; la
// contraseña se genera al azar en cada pedido y nunca la ve nadie.
const ROBOT_USER_ID = "USR-CARGA-AUTOMATICA";
const ROBOT_USERNAME = "carga-automatica";
app.post("/external/robot-login", externalAuth, async (req, res) => {
  const taken = await pool.query("SELECT 1 FROM users WHERE lower(username) = lower($1) AND id <> $2", [ROBOT_USERNAME, ROBOT_USER_ID]);
  if (taken.rows.length) return res.status(409).json({ error: "Ya existe otro usuario llamado " + ROBOT_USERNAME + "." });
  const password = crypto.randomBytes(24).toString("base64url");
  const hash = await bcrypt.hash(password, 10);
  await pool.query(
    `INSERT INTO users (id, username, name, email, role, password_hash, password_fingerprint, is_active, updated_at)
     VALUES ($1, $2, 'Carga automática', '', 'employee', $3, '', true, now())
     ON CONFLICT (id) DO UPDATE SET role = 'employee', is_active = true, password_hash = EXCLUDED.password_hash, updated_at = now()`,
    [ROBOT_USER_ID, ROBOT_USERNAME, hash]
  );
  res.json({ ok: true, username: ROBOT_USERNAME, password });
});

// Aviso de pedido de ultimo momento (carga automatica entre 5:30 y 8:00): a los chats/grupos elegidos
// en Configuracion, por el WhatsApp vinculado.
app.post("/inbox/auto-late-notify", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const text = String((req.body && req.body.text) || "").trim().slice(0, 1500);
  if (!text) return res.status(400).json({ error: "Falta el texto." });
  const stored = await loadStateData();
  const dest = (((stored && stored.data.appSettings) || {}).autoInbox || {}).lateNotify || [];
  if (!dest.length) return res.status(400).json({ error: "No hay a quién avisar (Configuración > Carga automática)." });
  let sent = 0;
  const errores = [];
  for (const d of dest.slice(0, 5)) {
    const r = await botRequest("/send", { to: String(d.chat || ""), text, channel: "linked", notice: true });
    if (r.ok) sent += 1; else errores.push((d.name || d.chat) + ": " + (r.error || "error"));
  }
  console.log("Aviso de pedido tarde: " + sent + " enviado(s)" + (errores.length ? ", errores: " + errores.join("; ") : "") + ".");
  res.status(sent ? 200 : 502).json({ ok: sent > 0, sent, errores, error: sent ? "" : errores.join("; ") });
});

// Aviso al cliente de un mensaje de la bandeja (p. ej. "tu pedido queda para mañana"), por donde
// escribio. Lo pide la carga automatica cuando esta prendido en Configuracion; sale aunque el
// WhatsApp vinculado este en "solo recibir" (es una respuesta a quien nos escribio).
app.post("/inbox/:id/notify-client", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const text = String((req.body && req.body.text) || "").trim().slice(0, 600);
  if (!text) return res.status(400).json({ error: "Falta el texto." });
  const { rows } = await pool.query("SELECT phone, channel FROM whatsapp_inbox WHERE id = $1", [req.params.id]);
  if (!rows.length || !rows[0].phone) return res.status(404).json({ error: "Ese mensaje no tiene a quién contestar." });
  const r = rows[0].channel === "linked"
    ? await botRequest("/send", { to: rows[0].phone, text, channel: "linked", notice: true })
    : await botRequest("/send", { to: rows[0].phone, text, channel: "cloud" });
  res.status(r.ok ? 200 : 502).json(r.ok ? { ok: true } : { error: r.error || "No se pudo enviar." });
});

// Latido de los equipos que hacen la carga automatica (para ver en Configuracion si andan).
const autoInboxBeats = new Map();
app.post("/inbox/auto-heartbeat", authenticate, requireRole(...INBOX_ROLES), (req, res) => {
  const b = req.body || {};
  const key = String(b.device || req.user.username).slice(0, 80);
  autoInboxBeats.set(key, { device: key, robot: !!b.robot, user: req.user.name || req.user.username, estado: String(b.estado || "").slice(0, 120), version: String(b.version || "").slice(0, 20), datos: String(b.datos || "").slice(0, 40), at: new Date().toISOString() });
  res.json({ ok: true });
});
app.get("/inbox/auto-status", authenticate, requireRole("manager", "admin"), (req, res) => {
  const lim = Date.now() - 24 * 3600 * 1000;
  res.json({ ok: true, equipos: Array.from(autoInboxBeats.values()).filter((x) => new Date(x.at).getTime() > lim).sort((a, b) => String(b.at).localeCompare(String(a.at))) });
});

// Carga automatica: un solo equipo toma cada mensaje (si dos equipos lo intentan, gana uno).
app.post("/inbox/:id/claim", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const { rows } = await pool.query("UPDATE whatsapp_inbox SET status = 'procesando', claimed_at = now() WHERE id = $1 AND status = 'pendiente' RETURNING id", [req.params.id]);
  if (!rows.length) return res.status(409).json({ error: "Ya lo tomó otro equipo o una persona." });
  res.json({ ok: true });
});
// No se pudo cargar solo: vuelve a la bandeja con el motivo, para que lo cargue una persona.
app.post("/inbox/:id/release", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const note = String((req.body && req.body.reason) || "").slice(0, 500);
  await pool.query("UPDATE whatsapp_inbox SET status = 'pendiente', auto_note = $2, claimed_at = NULL WHERE id = $1 AND status = 'procesando'", [req.params.id, note || null]);
  res.json({ ok: true });
});

app.post("/inbox/:id/done", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const orderId = String((req.body && req.body.orderId) || "");
  const { rows } = await pool.query("UPDATE whatsapp_inbox SET status = 'cargado', handled_by = $1, handled_at = now(), result_order_id = $2 WHERE id = $3 AND status IN ('pendiente', 'procesando') RETURNING phone, kind, channel", [(req.body && req.body.auto ? "Carga automática (" : "") + (req.user.name || req.user.username) + (req.body && req.body.auto ? ")" : ""), orderId || null, req.params.id]);
  if (!rows.length) return res.status(409).json({ error: "Ese mensaje ya lo resolvio otra persona." });
  if (req.body && req.body.notify !== false) {
    const texto = rows[0].kind === "pedido" ? "¡Listo! Tu pedido quedó cargado. Gracias." : "¡Listo! Ya hicimos el cambio en tu pedido. Gracias.";
    await inboxNotify(rows[0].phone, texto, rows[0].channel);
  }
  res.json({ ok: true });
});

app.post("/inbox/:id/discard", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const { rows } = await pool.query("UPDATE whatsapp_inbox SET status = 'descartado', handled_by = $1, handled_at = now() WHERE id = $2 AND status = 'pendiente' RETURNING id", [req.user.name || req.user.username, req.params.id]);
  if (!rows.length) return res.status(409).json({ error: "Ese mensaje ya lo resolvio otra persona." });
  res.json({ ok: true });
});

app.post("/inbox/:id/link", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const clientId = String((req.body && req.body.clientId) || "");
  const { rows } = await pool.query("SELECT phone, channel FROM whatsapp_inbox WHERE id = $1", [req.params.id]);
  if (!rows.length || !clientId) return res.status(400).json({ error: "Falta el cliente." });
  // Compartido a mano (sin numero): solo se le asigna el cliente a ese mensaje.
  if (!rows[0].phone) {
    await pool.query("UPDATE whatsapp_inbox SET client_id = $1 WHERE id = $2", [clientId, req.params.id]);
    return res.json({ ok: true, clientId, phone: "" });
  }
  const out = await linkPhoneToClient(rows[0].phone, clientId, req.user.name || req.user.username);
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  await inboxNotify(rows[0].phone, "¡Gracias! Ya registramos este número para " + out.name + ".", rows[0].channel);
  res.json({ ok: true, clientId: out.clientId, name: out.name, phone: rows[0].phone });
});

// Mensaje compartido desde WhatsApp en el celular ("Compartir" -> Pare Carrito): entra a la bandeja.
app.post("/inbox/manual", authenticate, requireRole(...INBOX_ROLES), async (req, res) => {
  const text = String((req.body && req.body.text) || "").trim();
  if (!text) return res.status(400).json({ error: "No llegó ningún texto." });
  const clientId = req.body && req.body.clientId ? String(req.body.clientId) : null;
  const { rows } = await pool.query(
    "INSERT INTO whatsapp_inbox (phone, profile_name, client_id, kind, text, channel) VALUES ('', $1, $2, 'pedido', $3, 'compartido') RETURNING id",
    [String((req.body && req.body.sender) || "Compartido por " + (req.user.name || req.user.username)).slice(0, 120), clientId, text.slice(0, 4000)]
  );
  res.json({ ok: true, id: rows[0].id });
});

// WhatsApp vinculado por QR (gerente/admin): estado con el QR, vincular y desvincular.
app.get("/whatsapp/linked", authenticate, requireRole("manager", "admin"), async (req, res) => {
  res.set("Cache-Control", "no-store");
  const r = await botRequest("/linked/status");
  if (r.ok) {
    // Lo de hoy: mensajes de chats individuales que llegaron y cuantos entraron a la bandeja.
    try {
      const a = await pool.query("SELECT count(*)::int AS n FROM whatsapp_archive WHERE NOT is_group AND NOT from_me AND ts >= date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') AT TIME ZONE 'America/Argentina/Buenos_Aires'");
      const b = await pool.query("SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'pendiente')::int AS pend FROM whatsapp_inbox WHERE channel = 'linked' AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') AT TIME ZONE 'America/Argentina/Buenos_Aires'");
      r.hoy = { mensajes: a.rows[0].n, bandeja: b.rows[0].n, pendientes: b.rows[0].pend };
    } catch (e) { /* sin datos */ }
  }
  res.status(r.ok ? 200 : 502).json(r);
});
// Buscar comprobantes viejos: se prende en el bot antes de volver a vincular (ver linked.js).
app.get("/whatsapp/history-receipts", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const r = await botRequest("/linked/history-receipts");
  try {
    const c = await pool.query("SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'leyendo')::int AS leyendo, count(*) FILTER (WHERE status IN ('pendiente','procesando'))::int AS pendientes, count(*) FILTER (WHERE status = 'registrado')::int AS registrados, count(*) FILTER (WHERE status = 'no_es')::int AS no_es FROM wa_receipts WHERE historic");
    r.servidor = c.rows[0];
  } catch (e) { /* sin datos */ }
  res.status(r.ok ? 200 : 502).json(r);
});
app.post("/whatsapp/history-receipts", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const days = Math.max(0, Math.min(400, Number((req.body && req.body.days) || 0)));
  const r = await botRequest("/linked/history-receipts", { days });
  console.log("Comprobantes viejos: " + (days ? "buscar " + days + " días" : "apagado") + " por " + req.user.username + ".");
  res.status(r.ok ? 200 : 502).json(r);
});
app.post("/whatsapp/linked/:action", authenticate, requireRole("manager", "admin"), async (req, res) => {
  if (!["start", "stop", "mode"].includes(req.params.action)) return res.status(404).json({ error: "Ruta no encontrada." });
  const body = req.params.action === "mode" ? { receiveOnly: !!(req.body && req.body.receiveOnly) } : {};
  const r = await botRequest("/linked/" + req.params.action, body);
  console.log("WhatsApp vinculado: " + (req.params.action === "start" ? "vincular" : req.params.action === "stop" ? "desvincular" : "solo recibir " + (body.receiveOnly ? "prendido" : "apagado")) + " por " + req.user.username + ".");
  res.status(r.ok ? 200 : 502).json(r);
});

// Vincular telefonos a clientes desde la agenda (del WhatsApp vinculado o de un archivo .vcf). El
// gerente revisa las sugerencias antes de guardar; los contactos que no son clientes no se guardan.
// Chats guardados con el identificador oculto de WhatsApp (@lid): cuando el bot ya sabe el numero real,
// se pasan a ese numero para que se puedan vincular con el cliente.
async function remapArchiveLids(lids) {
  const pares = (Array.isArray(lids) ? lids : []).map((x) => [String(x.lid || "").replace(/\D/g, ""), String(x.phone || "").replace(/\D/g, "")]).filter(([l, ph]) => l && ph && l !== ph);
  let n = 0;
  for (const [lid, phone] of pares) {
    // El mismo mensaje puede estar guardado con los dos (historial + en vivo): se deja uno solo.
    await pool.query("DELETE FROM whatsapp_archive a WHERE a.chat_id = $1 AND EXISTS (SELECT 1 FROM whatsapp_archive b WHERE b.chat_id = $2 AND b.wa_id = a.wa_id)", [lid, phone]);
    const a = await pool.query("UPDATE whatsapp_archive SET chat_id = $2 WHERE chat_id = $1 AND NOT is_group", [lid, phone]);
    const b = await pool.query("UPDATE whatsapp_archive SET sender_phone = $2 WHERE sender_phone = $1", [lid, phone]);
    n += a.rowCount + b.rowCount;
  }
  // Clientes vinculados a mano con el identificador oculto: pasan a tener el numero real.
  if (pares.length) {
    const mapa = new Map(pares);
    const stored = await loadStateData();
    const hay = stored && (stored.data.clients || []).some((c) => c && Array.isArray(c.phones) && c.phones.some((ph) => mapa.has(phoneDigits(ph))));
    if (hay) {
      await withStateExt((data) => {
        (data.clients || []).forEach((c) => {
          if (!c || !Array.isArray(c.phones) || !c.phones.some((ph) => mapa.has(phoneDigits(ph)))) return;
          c.phones = Array.from(new Set(c.phones.map((ph) => mapa.get(phoneDigits(ph)) || ph)));
          c.updatedAt = new Date().toISOString();
        });
        return { ok: true };
      });
    }
  }
  return n;
}

async function remapLidsFromBot() {
  try {
    const r = await botRequest("/linked/contacts");
    if (r && r.ok && Array.isArray(r.lids) && r.lids.length) return await remapArchiveLids(r.lids);
  } catch (e) { /* el bot puede no estar */ }
  return 0;
}

app.get("/whatsapp/linked/contacts", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const r = await botRequest("/linked/contacts");
  if (!r.ok) return res.status(502).json({ error: r.error || "El bot no respondió." });
  await remapArchiveLids(r.lids).catch((e) => console.error("No se pudieron traducir los chats ocultos:", e.message));
  const stored = await loadStateData();
  res.json({ ok: true, connected: !!r.connected, total: (r.contacts || []).length, ...phoneSuggestions(stored ? stored.data.clients || [] : [], r.contacts || []) });
});

app.post("/clients/phone-suggestions", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const contacts = Array.isArray(req.body && req.body.contacts) ? req.body.contacts.slice(0, 5000) : [];
  const stored = await loadStateData();
  res.json({ ok: true, total: contacts.length, ...phoneSuggestions(stored ? stored.data.clients || [] : [], contacts) });
});

app.post("/clients/link-phones", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const links = (Array.isArray(req.body && req.body.links) ? req.body.links : []).map((l) => ({ clientId: String(l.clientId || ""), phone: normalizeArPhone(l.phone) })).filter((l) => l.clientId && l.phone);
  if (!links.length) return res.status(400).json({ error: "No hay teléfonos para vincular." });
  const out = await withStateExt((data) => {
    let n = 0;
    const stamp = new Date().toISOString();
    for (const l of links) {
      const client = (data.clients || []).find((c) => c && c.id === l.clientId);
      if (!client) continue;
      const tiene = [client.phone].concat(Array.isArray(client.phones) ? client.phones : []).some((ph) => { const d = phoneDigits(ph); return d && d.slice(-8) === l.phone.slice(-8); });
      if (tiene) continue;
      client.phones = (Array.isArray(client.phones) ? client.phones : []).concat([l.phone]);
      client.updatedAt = stamp;
      n += 1;
    }
    return { ok: true, linked: n };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  // Los mensajes de la bandeja que esperaban con esos numeros pasan a su cliente.
  for (const l of links) await pool.query("UPDATE whatsapp_inbox SET client_id = $1 WHERE client_id IS NULL AND status = 'pendiente' AND right(phone, 8) = right($2, 8) AND phone <> ''", [l.clientId, l.phone]);
  console.log("Telefonos vinculados a clientes desde la agenda: " + out.linked + " (" + req.user.username + ").");
  res.json(out);
});

// ---------- Archivo de mensajes del WhatsApp vinculado ----------
const ARCHIVE_DAYS = 90;
let archiveLastCleanup = 0;
app.post("/external/wa-archive", externalAuth, async (req, res) => {
  const list = Array.isArray(req.body && req.body.messages) ? req.body.messages.slice(0, 2000) : [];
  let n = 0;
  const limite = Date.now() - ARCHIVE_DAYS * 86400000;
  let fwData = null;
  for (const m of list) {
    const ts = new Date(Number(m.ts) || m.ts);
    if (!m || !m.waId || !m.chatId || isNaN(ts) || ts.getTime() < limite) continue;
    const r = await pool.query(
      `INSERT INTO whatsapp_archive (wa_id, chat_id, chat_name, is_group, sender_phone, sender_name, from_me, msg_type, text, ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (chat_id, wa_id) DO NOTHING`,
      [String(m.waId).slice(0, 120), String(m.chatId).slice(0, 120), String(m.chatName || "").slice(0, 200), !!m.isGroup, phoneDigits(m.senderPhone).slice(0, 20), String(m.senderName || "").slice(0, 120), !!m.fromMe, String(m.type || "texto").slice(0, 30), String(m.text || "").slice(0, 4000), ts]
    );
    n += r.rowCount;
    // Mensaje corto del celular que reenvia comprobantes ("31", "charrua"): es el cliente de los
    // comprobantes que reenvio en los 10 minutos anteriores.
    if (r.rowCount && !m.isGroup && !m.fromMe && String(m.text || "").trim() && String(m.text).length <= 40) {
      try {
        if (!fwData) { const st = await loadStateData(); fwData = (st && st.data) || {}; }
        const tel = phoneDigits(m.senderPhone || m.chatId);
        if (receiptForwarder(fwData, tel)) {
          const c = clientFromShortText(m.text, fwData.clients);
          if (c) await pool.query("UPDATE wa_receipts SET client_id = $2, note = NULL WHERE right(regexp_replace(COALESCE(phone,''), '\\D', '', 'g'), 8) = $1 AND client_id IS NULL AND status IN ('leyendo','pendiente') AND COALESCE(msg_ts, created_at) BETWEEN $3::timestamptz - interval '10 minutes' AND $3::timestamptz", [tel.slice(-8), c.id, ts.toISOString()]);
        }
      } catch (e) { /* sigue */ }
    }
  }
  // Una vez por hora se borra lo de mas de 90 dias.
  if (Date.now() - archiveLastCleanup > 3600000) {
    archiveLastCleanup = Date.now();
    pool.query("DELETE FROM whatsapp_archive WHERE ts < now() - ($1 || ' days')::interval", [String(ARCHIVE_DAYS)]).catch((e) => console.warn("archivo WhatsApp, limpieza:", e.message));
  }
  res.json({ ok: true, saved: n });
});

// Nombre del cliente por los ultimos 8 digitos del telefono (los numeros vienen en formatos distintos).
function clientNameByPhone(data) {
  const map = new Map();
  (data.clients || []).forEach((c) => [c && c.phone].concat(c && Array.isArray(c.phones) ? c.phones : []).forEach((ph) => { const t = phoneDigits(ph).slice(-8); if (t.length === 8 && !map.has(t)) map.set(t, c.id + " - " + (c.name || "")); }));
  const grupos = new Map();
  (data.clients || []).forEach((c) => (c && Array.isArray(c.waGroups) ? c.waGroups : []).forEach((g) => grupos.set(String(g), c.id + " - " + (c.name || ""))));
  return (phone) => grupos.get(String(phone)) || (String(phone).endsWith("@g.us") ? "" : map.get(phoneDigits(phone).slice(-8)) || "");
}

// Quien ve Mensajes de WhatsApp: gerente y admin siempre; empleados y contador segun la lista de
// Configuracion (appSettings.waArchiveAccess.userIds). Sin lista: todos los empleados.
async function canSeeWaArchive(req, res, next) {
  if (["manager", "admin"].includes(req.user.role)) return next();
  try {
    const { rows } = await pool.query("SELECT data->'appSettings'->'waArchiveAccess' AS a FROM app_state WHERE id = 'main'");
    const acceso = rows[0] && rows[0].a;
    const ids = acceso && Array.isArray(acceso.userIds) ? acceso.userIds.map(String) : null;
    const ok = ids ? ids.includes(String(req.user.sub)) : req.user.role === "employee";
    if (ok) return next();
  } catch (e) { /* sin acceso */ }
  res.status(403).json({ error: "No tenés acceso a los mensajes de WhatsApp. Lo habilita el gerente en Configuración." });
}

// Grupos de WhatsApp (del archivo) y a que cliente pertenecen.
app.get("/whatsapp/groups", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT chat_id, max(chat_name) FILTER (WHERE chat_name <> '') AS chat_name, count(*)::int AS total
     FROM whatsapp_archive WHERE is_group GROUP BY chat_id ORDER BY max(ts) DESC LIMIT 500`);
  const stored = await loadStateData();
  res.json({ ok: true, total: rows.length, ...groupSuggestions(stored ? stored.data.clients || [] : [], rows.map((r) => ({ chatId: r.chat_id, name: r.chat_name || "", total: r.total }))) });
});

// links: [{ chatId, clientId }]; clientId vacio desvincula el grupo.
app.post("/clients/link-groups", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const links = (Array.isArray(req.body && req.body.links) ? req.body.links : []).map((l) => ({ chatId: String(l.chatId || ""), clientId: String(l.clientId || "") })).filter((l) => /@g\.us$/.test(l.chatId));
  if (!links.length) return res.status(400).json({ error: "No hay grupos para vincular." });
  const out = await withStateExt((data) => {
    let n = 0;
    const stamp = new Date().toISOString();
    for (const l of links) {
      (data.clients || []).forEach((c) => {
        if (c && Array.isArray(c.waGroups) && c.waGroups.includes(l.chatId) && c.id !== l.clientId) { c.waGroups = c.waGroups.filter((g) => g !== l.chatId); c.updatedAt = stamp; n += 1; }
      });
      const client = l.clientId ? (data.clients || []).find((c) => c && c.id === l.clientId) : null;
      if (client && !(client.waGroups || []).includes(l.chatId)) { client.waGroups = (client.waGroups || []).concat([l.chatId]); client.updatedAt = stamp; n += 1; }
    }
    return { ok: true, changed: n };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  console.log("Grupos de WhatsApp vinculados a clientes: " + links.length + " por " + req.user.username + ".");
  res.json(out);
});

app.get("/whatsapp/archive/chats", authenticate, requireRole("manager", "admin", "employee", "contador"), canSeeWaArchive, async (req, res) => {
  const q = String(req.query.q || "").trim();
  const params = [];
  let where = "";
  if (q) { params.push("%" + q + "%"); where = "WHERE chat_id IN (SELECT chat_id FROM whatsapp_archive WHERE text ILIKE $1 OR chat_name ILIKE $1 OR sender_name ILIKE $1 OR chat_id ILIKE $1)"; }
  const { rows } = await pool.query(
    `SELECT chat_id, max(chat_name) FILTER (WHERE chat_name <> '') AS chat_name, bool_or(is_group) AS is_group, count(*)::int AS total, max(ts) AS last_ts,
       (array_agg(text ORDER BY ts DESC))[1] AS last_text, (array_agg(from_me ORDER BY ts DESC))[1] AS last_from_me
     FROM whatsapp_archive ${where} GROUP BY chat_id ORDER BY max(ts) DESC LIMIT 300`, params);
  const stored = await loadStateData();
  const cliente = clientNameByPhone(stored ? stored.data : {});
  res.json({ ok: true, chats: rows.map((r) => ({ ...r, client: cliente(r.chat_id) })) });
});

// Mensajes recibidos de chats individuales entre dos fechas (para comprobar los alias contra los pedidos).
app.get("/whatsapp/archive/range", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? String(req.query.from) : new Date(Date.now() - 31 * 86400000).toISOString().slice(0, 10);
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || "")) ? String(req.query.to) : new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  await remapLidsFromBot();
  const { rows } = await pool.query(
    `SELECT chat_id, is_group, chat_name, text, ts FROM whatsapp_archive WHERE NOT from_me AND msg_type = 'texto'
     AND ts >= ($1::date - interval '2 days') AND ts < ($2::date + interval '1 day') ORDER BY chat_id, ts LIMIT 50000`, [from, to]);
  const total = await pool.query("SELECT count(*)::int AS n, min(ts) AS desde FROM whatsapp_archive");
  res.json({ ok: true, messages: rows, archivo: total.rows[0] });
});

// Responder desde Mensajes de WhatsApp: lo escribe una persona y sale por el WhatsApp vinculado (aunque
// el bot este en "solo recibir", que apaga solo las respuestas automaticas). Queda en el archivo con el
// nombre de quien lo escribio.
const waReplyTimes = new Map();
// Pedido a un proveedor (Miriam, Mario, Chicho) desde Mi recorrido / checklist: sale por el WhatsApp
// vinculado al chat o grupo elegido en Configuracion (o a su telefono). El destino lo decide el
// servidor con la configuracion guardada, no el celular.
const PROVIDER_WA_DEFAULT = { miriam: "5493876340895", mario: "5493874662116", chicho: "5493874630413" };
app.post("/whatsapp/provider-send", authenticate, requireRole("manager", "admin", "employee"), async (req, res) => {
  const key = String((req.body && req.body.key) || "").toLowerCase();
  const text = String((req.body && req.body.text) || "").trim();
  if (!PROVIDER_WA_DEFAULT[key]) return res.status(400).json({ error: "Proveedor desconocido." });
  if (!text) return res.status(400).json({ error: "No hay nada para mandar." });
  if (text.length > 8000) return res.status(400).json({ error: "El mensaje es muy largo." });
  const stored = await loadStateData();
  const cfg = (stored && stored.data && stored.data.appSettings && stored.data.appSettings.providerWa && stored.data.appSettings.providerWa[key]) || {};
  const chat = String(cfg.chat || PROVIDER_WA_DEFAULT[key]);
  if (!/^\d{6,20}$/.test(chat) && !/^[\d-]+@g\.us$/.test(chat)) return res.status(400).json({ error: "El destino configurado no es válido." });
  const r = await botRequest("/send", { to: chat, text, channel: "linked", manual: true });
  if (!r.ok) return res.status(502).json({ error: r.error || "No se pudo enviar por el WhatsApp vinculado." });
  const quien = String(req.user.name || req.user.username || "").slice(0, 80) + " (sistema)";
  await pool.query(
    `INSERT INTO whatsapp_archive (wa_id, chat_id, chat_name, is_group, sender_phone, sender_name, from_me, msg_type, text, ts)
     VALUES ($1,$2,$3,$4,'',$5,TRUE,'texto',$6,now()) ON CONFLICT (chat_id, wa_id) DO NOTHING`,
    [String(r.id || "SIS-" + Date.now()), chat, String(cfg.name || ""), chat.endsWith("@g.us"), quien, text]).catch(() => {});
  console.log("WhatsApp: pedido a " + key + " enviado por " + req.user.username + ".");
  res.json({ ok: true, destino: cfg.name || chat });
});

app.post("/whatsapp/archive/reply", authenticate, requireRole("manager", "admin", "employee"), canSeeWaArchive, async (req, res) => {
  const chat = String((req.body && req.body.chat) || "").trim();
  const text = String((req.body && req.body.text) || "").trim();
  if (!chat || !text) return res.status(400).json({ error: "Falta el chat o el texto." });
  if (text.length > 4000) return res.status(400).json({ error: "El mensaje es muy largo." });
  if (!/^\d{6,20}$/.test(chat) && !/^[\d-]+@g\.us$/.test(chat)) return res.status(400).json({ error: "Ese chat no se puede responder desde acá." });
  const { rows } = await pool.query("SELECT chat_name, is_group FROM whatsapp_archive WHERE chat_id = $1 ORDER BY ts DESC LIMIT 1", [chat]);
  if (!rows.length) return res.status(404).json({ error: "Chat no encontrado." });
  // Freno contra envios en masa (cuidar el numero): hasta 20 por minuto por usuario.
  const ahora = Date.now();
  const recientes = (waReplyTimes.get(req.user.id) || []).filter((t) => t > ahora - 60000);
  if (recientes.length >= 20) return res.status(429).json({ error: "Demasiados mensajes seguidos. Esperá un minuto." });
  recientes.push(ahora);
  waReplyTimes.set(req.user.id, recientes);
  const r = await botRequest("/send", { to: chat, text, channel: "linked", manual: true });
  if (!r.ok) return res.status(r.status === 409 ? 409 : 502).json({ error: r.error || "No se pudo enviar." });
  const quien = String(req.user.name || req.user.username || "").slice(0, 80) + " (sistema)";
  await pool.query(
    `INSERT INTO whatsapp_archive (wa_id, chat_id, chat_name, is_group, sender_phone, sender_name, from_me, msg_type, text, ts)
     VALUES ($1,$2,$3,$4,'',$5,TRUE,'texto',$6,now()) ON CONFLICT (chat_id, wa_id) DO NOTHING`,
    [String(r.id || "SIS-" + ahora), chat, rows[0].chat_name || "", !!rows[0].is_group, quien, text]);
  console.log("WhatsApp: respuesta manual de " + req.user.username + " a " + (rows[0].is_group ? "un grupo" : "..." + chat.slice(-4)) + ".");
  res.json({ ok: true });
});

// Vincular a mano un chat del archivo con un cliente: un numero (o un identificador oculto de WhatsApp,
// que queda guardado tal cual como telefono del cliente) o un grupo. Si estaba en otro cliente, se mueve.
app.post("/whatsapp/archive/link", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const chat = String((req.body && req.body.chat) || "").trim();
  const clientId = String((req.body && req.body.clientId) || "").trim();
  if (!chat || !clientId) return res.status(400).json({ error: "Falta el chat o el cliente." });
  const esGrupo = /^[\d-]+@g\.us$/.test(chat);
  const phone = esGrupo ? "" : normalizeArPhone(chat) || (/^\d{10,20}$/.test(chat) ? chat : "");
  if (!esGrupo && !phone) return res.status(400).json({ error: "Ese chat no se puede vincular." });
  const out = await withStateExt((data) => {
    const client = (data.clients || []).find((c) => c && c.id === clientId);
    if (!client) return { error: "Cliente no encontrado.", status: 404 };
    const stamp = new Date().toISOString();
    (data.clients || []).forEach((c) => {
      if (!c || c.id === clientId) return;
      if (esGrupo && Array.isArray(c.waGroups) && c.waGroups.includes(chat)) { c.waGroups = c.waGroups.filter((g) => g !== chat); c.updatedAt = stamp; }
      if (!esGrupo && Array.isArray(c.phones) && c.phones.some((ph) => phoneDigits(ph).slice(-8) === phone.slice(-8))) { c.phones = c.phones.filter((ph) => phoneDigits(ph).slice(-8) !== phone.slice(-8)); c.updatedAt = stamp; }
    });
    if (esGrupo) {
      if (!(client.waGroups || []).includes(chat)) { client.waGroups = (client.waGroups || []).concat([chat]); client.updatedAt = stamp; }
    } else {
      const tiene = [client.phone].concat(Array.isArray(client.phones) ? client.phones : []).some((ph) => phoneDigits(ph).slice(-8) === phone.slice(-8));
      if (!tiene) { client.phones = (Array.isArray(client.phones) ? client.phones : []).concat([phone]); client.updatedAt = stamp; }
    }
    return { ok: true, clientId: client.id, name: client.name || "", phone, group: esGrupo ? chat : "" };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  if (!esGrupo) {
    await pool.query("UPDATE whatsapp_inbox SET client_id = $1 WHERE right(phone, 8) = right($2, 8) AND client_id IS NULL AND status = 'pendiente' AND phone <> ''", [clientId, phone]);
    await pool.query("DELETE FROM whatsapp_identify WHERE phone = $1", [phone]);
  }
  console.log("WhatsApp: chat " + (esGrupo ? "de grupo" : "..." + phone.slice(-4)) + " vinculado a mano al cliente " + clientId + " por " + req.user.username + ".");
  res.json(out);
});

// Todos los chats del archivo que no tienen cliente, con el cliente probable: para vincularlos de a muchos.
app.get("/whatsapp/archive/unlinked", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT chat_id, max(chat_name) FILTER (WHERE chat_name <> '' AND NOT from_me) AS chat_name, max(sender_name) FILTER (WHERE NOT from_me AND sender_name <> '') AS sender_name,
       bool_or(is_group) AS is_group, count(*) FILTER (WHERE NOT from_me)::int AS recibidos, count(*)::int AS total, max(ts) AS last_ts,
       (array_agg(text ORDER BY ts DESC) FILTER (WHERE NOT from_me))[1] AS last_text
     FROM whatsapp_archive GROUP BY chat_id ORDER BY max(ts) DESC LIMIT 2000`);
  const stored = await loadStateData();
  const clients = stored ? stored.data.clients || [] : [];
  const porTel = new Set();
  const grupos = new Set();
  clients.forEach((c) => {
    [c && c.phone].concat(c && Array.isArray(c.phones) ? c.phones : []).forEach((ph) => { const t = phoneDigits(ph).slice(-8); if (t.length === 8) porTel.add(t); });
    (c && Array.isArray(c.waGroups) ? c.waGroups : []).forEach((g) => grupos.add(String(g)));
  });
  const sinVincular = rows.filter((r) => (r.is_group ? !grupos.has(r.chat_id) : !porTel.has(phoneDigits(r.chat_id).slice(-8))) && r.recibidos > 0);
  const lista = chatSuggestions(clients, sinVincular.map((r) => ({ chatId: r.chat_id, name: r.chat_name || r.sender_name || "", isGroup: !!r.is_group, recibidos: r.recibidos, lastTs: r.last_ts, lastText: String(r.last_text || "").slice(0, 120) })));
  res.json({ ok: true, chats: lista, vinculados: rows.length - sinVincular.length, total: rows.length });
});

// Vincular varios chats a la vez: [{ chat, clientId }] (numeros, identificadores ocultos o grupos).
app.post("/whatsapp/archive/link-bulk", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const links = (Array.isArray(req.body && req.body.links) ? req.body.links : []).slice(0, 2000).map((l) => {
    const chat = String(l.chat || "").trim();
    const esGrupo = /^[\d-]+@g\.us$/.test(chat);
    return { chat, clientId: String(l.clientId || "").trim(), esGrupo, phone: esGrupo ? "" : normalizeArPhone(chat) || (/^\d{10,20}$/.test(chat) ? chat : "") };
  }).filter((l) => l.clientId && (l.esGrupo || l.phone));
  if (!links.length) return res.status(400).json({ error: "No hay chats para vincular." });
  const out = await withStateExt((data) => {
    const stamp = new Date().toISOString();
    let n = 0;
    for (const l of links) {
      const client = (data.clients || []).find((c) => c && c.id === l.clientId);
      if (!client) continue;
      (data.clients || []).forEach((c) => {
        if (!c || c.id === l.clientId) return;
        if (l.esGrupo && Array.isArray(c.waGroups) && c.waGroups.includes(l.chat)) { c.waGroups = c.waGroups.filter((g) => g !== l.chat); c.updatedAt = stamp; }
        if (!l.esGrupo && Array.isArray(c.phones) && c.phones.some((ph) => phoneDigits(ph).slice(-8) === l.phone.slice(-8))) { c.phones = c.phones.filter((ph) => phoneDigits(ph).slice(-8) !== l.phone.slice(-8)); c.updatedAt = stamp; }
      });
      if (l.esGrupo) {
        if (!(client.waGroups || []).includes(l.chat)) { client.waGroups = (client.waGroups || []).concat([l.chat]); client.updatedAt = stamp; }
      } else if (![client.phone].concat(Array.isArray(client.phones) ? client.phones : []).some((ph) => phoneDigits(ph).slice(-8) === l.phone.slice(-8))) {
        client.phones = (Array.isArray(client.phones) ? client.phones : []).concat([l.phone]);
        client.updatedAt = stamp;
      }
      n += 1;
    }
    return { ok: true, linked: n, links: links.map((l) => ({ chat: l.chat, clientId: l.clientId, phone: l.phone, group: l.esGrupo ? l.chat : "" })) };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  for (const l of links) {
    if (l.esGrupo) continue;
    await pool.query("UPDATE whatsapp_inbox SET client_id = $1 WHERE right(phone, 8) = right($2, 8) AND client_id IS NULL AND status = 'pendiente' AND phone <> ''", [l.clientId, l.phone]);
    await pool.query("DELETE FROM whatsapp_identify WHERE phone = $1", [l.phone]);
  }
  console.log("WhatsApp: " + out.linked + " chat(s) vinculados a clientes de una vez por " + req.user.username + ".");
  res.json(out);
});

// "Mandar a la bandeja" desde Mensajes de WhatsApp: uno o varios mensajes recibidos de un chat pasan a
// la bandeja de Nuevo Pedido como un pedido (para los que llegaron antes o que el bot no reconocio).
app.post("/whatsapp/archive/to-inbox", authenticate, requireRole(...INBOX_ROLES), canSeeWaArchive, async (req, res) => {
  const chat = String((req.body && req.body.chat) || "").trim();
  const ids = (Array.isArray(req.body && req.body.waIds) ? req.body.waIds : []).map(String).slice(0, 50);
  if (!chat || !ids.length) return res.status(400).json({ error: "Elegí al menos un mensaje." });
  const { rows } = await pool.query("SELECT wa_id, chat_name, is_group, sender_phone, sender_name, text, ts FROM whatsapp_archive WHERE chat_id = $1 AND wa_id = ANY($2) AND NOT from_me ORDER BY ts", [chat, ids]);
  if (!rows.length) return res.status(404).json({ error: "No se encontraron esos mensajes." });
  const text = rows.map((r) => String(r.text || "").trim()).filter(Boolean).join("\n");
  const esGrupo = !!rows[0].is_group;
  const phone = esGrupo ? phoneDigits(rows[0].sender_phone) : phoneDigits(chat);
  // Cliente: por el grupo, el telefono o el numero de agenda ("15) Hotel ...").
  const stored = await loadStateData();
  const clients = stored ? stored.data.clients || [] : [];
  let client = esGrupo ? clients.find((c) => c && Array.isArray(c.waGroups) && c.waGroups.includes(chat)) : clients.find((c) => c && [c.phone].concat(Array.isArray(c.phones) ? c.phones : []).some((ph) => { const d = phoneDigits(ph); return d && d.slice(-8) === phone.slice(-8); }));
  if (!client) {
    const pref = String(rows[0].chat_name || "").match(/^\s*(\d{1,4})\s*[)\-.:]/);
    if (pref) client = clients.find((c) => c && c.isActive !== false && /^\d+$/.test(String(c.id)) && Number(c.id) === Number(pref[1]));
  }
  const ya = await pool.query("SELECT id FROM whatsapp_inbox WHERE status = 'pendiente' AND text = $1 AND created_at > now() - interval '3 days' LIMIT 1", [text.slice(0, 4000)]);
  if (ya.rows.length) return res.status(409).json({ error: "Ese pedido ya está en la bandeja." });
  const nombre = [rows[0].sender_name || rows[0].chat_name || "", esGrupo ? "grupo " + (rows[0].chat_name || "") : ""].filter(Boolean).join(" · ");
  const ins = await pool.query(
    "INSERT INTO whatsapp_inbox (phone, profile_name, client_id, kind, text, channel) VALUES ($1,$2,$3,'pedido',$4,'linked') RETURNING id",
    [phone || "", String(nombre).slice(0, 120), client ? client.id : null, text.slice(0, 4000)]
  );
  console.log("WhatsApp: " + rows.length + " mensaje(s) a la bandeja a mano por " + req.user.username + (client ? " (cliente " + client.id + ")" : " (sin cliente)") + ".");
  res.json({ ok: true, id: ins.rows[0].id, clientId: client ? client.id : "", clientName: client ? client.name || "" : "" });
});

app.get("/whatsapp/archive/messages", authenticate, requireRole("manager", "admin", "employee", "contador"), canSeeWaArchive, async (req, res) => {
  const chat = String(req.query.chat || "");
  if (!chat) return res.status(400).json({ error: "Falta el chat." });
  // Las fotos y PDF que mandan los clientes quedan guardados (se leen para buscar comprobantes): la
  // conversacion muestra la imagen (el PDF, su primera pagina).
  const { rows } = await pool.query(
    `SELECT a.wa_id, a.chat_name, a.is_group, a.sender_phone, a.sender_name, a.from_me, a.msg_type, a.text, a.ts, r.image_key
       FROM whatsapp_archive a LEFT JOIN LATERAL (SELECT image_key FROM wa_receipts WHERE wa_id = a.wa_id AND image_key IS NOT NULL LIMIT 1) r ON true
      WHERE a.chat_id = $1 ORDER BY a.ts DESC LIMIT 1000`, [chat]);
  res.json({ ok: true, messages: rows.reverse() });
});

// ---------- Remitos pagos / parciales / pendientes por cliente ----------
const { computeRemitoStatus, accountGroup } = require("./remitoStatus");
app.get("/clients/:id/remitos", authenticate, requireRole("manager", "admin", "employee", "contador"), async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  res.json({ ok: true, ...computeRemitoStatus(stored.data, String(req.params.id)) });
});
// Resumen de todos los clientes: cuantos remitos salteados y la deuda por remitos.
app.get("/clients/remitos-resumen", authenticate, requireRole("manager", "admin", "employee", "contador"), async (req, res) => {
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const out = {};
  const porGrupo = new Map(); // cuentas agrupadas: se calcula una vez por grupo
  (stored.data.clients || []).filter((c) => c && c.id && c.isActive !== false).forEach((c) => {
    const root = accountGroup(stored.data, c.id).root;
    if (!porGrupo.has(root)) porGrupo.set(root, computeRemitoStatus(stored.data, c.id));
    const r = porGrupo.get(root);
    const mios = r.grupo ? r.items.filter((it) => it.clientId === c.id) : r.items;
    const pend = mios.filter((it) => it.estado !== "pagado");
    const salteados = mios.filter((it) => it.salteado).length;
    if (salteados || pend.length) out[c.id] = { salteados, pendientes: pend.length, masViejo: pend.length ? pend[0].date : "", grupo: r.grupo ? root : undefined, deudaGrupo: r.grupo ? r.deuda : undefined };
  });
  res.json({ ok: true, clientes: out });
});

// ---------- A que hora empezo a trabajar cada usuario ----------
// Cada cambio que sube un equipo queda en state_operations con el usuario y la hora en que llego al
// servidor. El primer cambio "de trabajo" del dia (pedidos, pagos, compras, caja, stock, remitos,
// productos, clientes...) es la hora de inicio. No cuentan los ajustes de configuracion.
const WORK_KEYS = ["orders", "payments", "purchases", "caja", "stockMovements", "remitos", "saldos", "cashClosings", "replacements", "providerPayments", "providerLedger", "clientTransfers", "vendorLedger", "attendance", "employeePayments", "employeeReimbursements", "performanceAdjustments", "products", "clients", "providers"];
app.get("/users/activity", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const hoy = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? String(req.query.from) : hoy;
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || "")) ? String(req.query.to) : desde;
  // El inicio es el primer movimiento desde las 5 de la mañana (Salta): lo de antes (pedidos
  // cargados a la noche o de madrugada desde la casa) se muestra aparte.
  const { rows } = await pool.query(
    `WITH ops AS (
       SELECT applied_by, applied_at, (applied_at AT TIME ZONE 'America/Argentina/Salta')::date AS dia,
              extract(hour FROM applied_at AT TIME ZONE 'America/Argentina/Salta') >= 5 AS de_dia,
              ARRAY(SELECT k FROM jsonb_object_keys(CASE WHEN jsonb_typeof(patch->'arrays') = 'object' THEN patch->'arrays' ELSE '{}'::jsonb END) k WHERE k = ANY($3)) AS claves
         FROM state_operations
        WHERE applied_at >= ($1::text::date + interval '3 hours') AND applied_at < ($2::text::date + interval '1 day 3 hours') AND applied_by IS NOT NULL)
     SELECT applied_by AS username, dia::text AS dia,
            min(applied_at) FILTER (WHERE de_dia) AS primero, max(applied_at) AS ultimo, count(*)::int AS cambios,
            (array_agg(array_to_string(claves, ',') ORDER BY applied_at) FILTER (WHERE de_dia))[1] AS primero_que,
            count(*) FILTER (WHERE NOT de_dia)::int AS antes, min(applied_at) FILTER (WHERE NOT de_dia) AS antes_desde
       FROM ops WHERE cardinality(claves) > 0
      GROUP BY applied_by, dia ORDER BY dia DESC, primero`, [desde, hasta, WORK_KEYS]);
  // Entrada a "Mi recorrido" (la primera desde las 5)
  const ev = await pool.query(
    `SELECT username, (at AT TIME ZONE 'America/Argentina/Salta')::date::text AS dia, min(at) AS recorrido
       FROM user_events WHERE kind = 'recorrido' AND at >= ($1::text::date + interval '3 hours') AND at < ($2::text::date + interval '1 day 3 hours')
        AND extract(hour FROM at AT TIME ZONE 'America/Argentina/Salta') >= 5
      GROUP BY 1, 2`, [desde, hasta]).catch(() => ({ rows: [] }));
  const items = rows.map((r) => ({ ...r, primero_que: String(r.primero_que || "").split(",").filter(Boolean), recorrido: null }));
  ev.rows.forEach((e) => {
    const it = items.find((x) => x.username === e.username && x.dia === e.dia);
    if (it) it.recorrido = e.recorrido;
    else items.push({ username: e.username, dia: e.dia, primero: null, ultimo: null, cambios: 0, primero_que: [], antes: 0, antes_desde: null, recorrido: e.recorrido });
  });
  res.json({ ok: true, desde, hasta, items });
});
// La app avisa cuando el usuario entra a "Mi recorrido" (una vez por dia y equipo).
app.post("/users/event", authenticate, async (req, res) => {
  const kind = String((req.body || {}).kind || "");
  if (!["recorrido"].includes(kind)) return res.status(400).json({ error: "Evento desconocido." });
  await pool.query("INSERT INTO user_events (username, kind, device) VALUES ($1,$2,$3)", [req.user.username, kind, String((req.body || {}).device || "").slice(0, 80)]);
  res.json({ ok: true });
});

// ---------- Cambios en los pedidos despues de cargarlos ----------
// Cada cambio que sube un equipo queda en state_operations. De ahi sale la PRIMERA version de cada
// pedido (como se cargo) y se compara con la de hoy (la correcta, ya revisada): que producto se
// cambio por cual, que cantidades se corrigieron, que se agrego o saco, y quien lo hizo.
app.get("/orders/changes", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const desde = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || "")) ? String(req.query.from) : new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const hasta = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || "")) ? String(req.query.to) : new Date().toISOString().slice(0, 10);
  const { rows } = await pool.query(
    `SELECT o.applied_at, o.applied_by, elem
       FROM state_operations o, jsonb_array_elements(CASE WHEN jsonb_typeof(o.patch->'arrays'->'orders'->'upsert') = 'array' THEN o.patch->'arrays'->'orders'->'upsert' ELSE '[]'::jsonb END) elem
      WHERE o.applied_at >= ($1::text::date - interval '3 days') AND elem->>'date' BETWEEN $1::text AND $2::text
      ORDER BY o.applied_at`, [desde, hasta]);
  const versiones = new Map();
  rows.forEach((r) => {
    const o = r.elem || {};
    if (!o.id) return;
    const v = versiones.get(o.id) || { primera: null, primeraPor: "", primeraAt: null, editores: new Set() };
    if (!v.primera) { v.primera = o; v.primeraPor = r.applied_by || ""; v.primeraAt = r.applied_at; }
    else v.editores.add(r.applied_by || "");
    versiones.set(o.id, v);
  });
  const stored = await loadStateData();
  const actuales = new Map((((stored && stored.data) || {}).orders || []).filter((o) => o && o.id).map((o) => [o.id, o]));
  const clave = (it) => String(it.productId || it.productName || "");
  const out = [];
  let pesosOcultos = 0;
  versiones.forEach((v, id) => {
    const fin = actuales.get(id);
    if (!fin || ["cancelado", "anulado"].includes(fin.status)) return;
    const ini = new Map((v.primera.items || []).filter(Boolean).map((it) => [clave(it), it]));
    const fi = new Map((fin.items || []).filter(Boolean).map((it) => [clave(it), it]));
    const quitados = [], agregados = [], cantidades = [];
    let pesos = 0;
    ini.forEach((it, k) => {
      const f = fi.get(k);
      if (!f) quitados.push({ productId: it.productId, name: it.productName, qty: Number(it.quantity || 0) });
      else if (Math.abs(Number(f.quantity || 0) - Number(it.quantity || 0)) > 0.0001) {
        // Peso cargado en Unidades (5 unidades de zanahoria -> 0,7 kg): no es un error de carga.
        if (f.unitAdjusted) pesos += 1;
        else cantidades.push({ productId: it.productId, name: it.productName, de: Number(it.quantity || 0), a: Number(f.quantity || 0) });
      }
    });
    fi.forEach((it, k) => { if (!ini.has(k)) agregados.push({ productId: it.productId, name: it.productName, qty: Number(it.quantity || 0) }); });
    if (!quitados.length && !agregados.length && !cantidades.length) { if (pesos) pesosOcultos += pesos; return; }
    pesosOcultos += pesos;
    out.push({
      id, date: fin.date, clientId: fin.clientId, autoLoaded: !!(v.primera.autoLoaded || fin.autoLoaded),
      cargadoPor: v.primeraPor, cargadoAt: v.primeraAt, editores: Array.from(v.editores).filter((e) => e && e !== v.primeraPor).concat(v.editores.has(v.primeraPor) ? [v.primeraPor] : []),
      texto: (fin.whatsappText && fin.whatsappText.text) || (v.primera.whatsappText && v.primera.whatsappText.text) || "",
      quitados, agregados, cantidades
    });
  });
  out.sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(a.clientId).localeCompare(String(b.clientId)));
  res.json({ ok: true, desde, hasta, revisados: versiones.size, pesosOcultos, items: out });
});

// Mensajes nuevos (recibidos) desde un momento: para avisar en la app a quienes tienen acceso.
app.get("/whatsapp/archive/new", authenticate, requireRole("manager", "admin", "employee", "contador"), canSeeWaArchive, async (req, res) => {
  const since = new Date(String(req.query.since || ""));
  if (isNaN(since.getTime())) return res.json({ ok: true, now: new Date().toISOString(), messages: [] });
  const desde = new Date(Math.max(since.getTime(), Date.now() - 6 * 3600 * 1000));
  const { rows } = await pool.query(
    "SELECT chat_id, chat_name, is_group, sender_name, msg_type, text, ts FROM whatsapp_archive WHERE NOT from_me AND ts > $1 AND ts <= now() ORDER BY ts LIMIT 50",
    [desde]);
  res.json({ ok: true, now: new Date().toISOString(), messages: rows });
});

app.post("/external/orders", externalAuth, async (req, res) => {
  const { clientId, items, source } = req.body || {};
  if (!clientId || !Array.isArray(items)) return res.status(400).json({ error: "clientId e items son requeridos." });
  const out = await withStateExt((data) => {
    const client = (data.clients || []).find((c) => c.id === clientId);
    if (!client) return { error: "Cliente no encontrado.", status: 404 };
    const built = [];
    const unmatched = [];
    for (const it of items) {
      const p = findProductByText(data, it.producto || it.productName || "");
      if (!p) {
        unmatched.push(it.producto || it.productName || "");
        continue;
      }
      built.push(buildOrderItemExt(data, p, it.cantidad != null ? it.cantidad : it.quantity, it.nota || it.note, client, 1));
    }
    const today = nowArt().dateISO;
    const order = {
      id: genOrderIdExt(data, today),
      date: today,
      clientId,
      userId: "whatsapp-bot",
      status: "pendiente",
      items: built,
      notes: (source ? "[" + source + "] " : "") + (unmatched.length ? "Sin matchear: " + unmatched.join(", ") : ""),
      priceTier: client.priceTier || "general",
      priceAdjustmentPct: Number(client.priceAdjustmentPct || 0),
      deliveryVehicleId: client.vehicleId || "",
      exampleOnly: false,
      paymentStatus: "pending",
      paymentReceived: 0,
      remitoPrinted: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    recomputeOrderTotalsExt(order);
    data.orders = data.orders || [];
    data.orders.push(order);
    return { ok: true, orderId: order.id, matched: built.length, unmatched };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  res.json(out);
});

app.post("/external/orders/:orderId/items", externalAuth, async (req, res) => {
  const { items, round } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: "items son requeridos." });
  const out = await withStateExt((data) => {
    const order = (data.orders || []).find((o) => o.id === req.params.orderId);
    if (!order) return { error: "Pedido no encontrado.", status: 404 };
    const client = (data.clients || []).find((c) => c.id === order.clientId) || {};
    const unmatched = [];
    let added = 0;
    order.items = order.items || [];
    for (const it of items) {
      const p = findProductByText(data, it.producto || it.productName || "");
      if (!p) {
        unmatched.push(it.producto || it.productName || "");
        continue;
      }
      order.items.push(buildOrderItemExt(data, p, it.cantidad != null ? it.cantidad : it.quantity, it.nota || it.note, client, Number(round) === 2 ? 2 : 1));
      added++;
    }
    recomputeOrderTotalsExt(order);
    return { ok: true, added, unmatched, round: Number(round) === 2 ? 2 : 1 };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  res.json(out);
});

app.post("/external/orders/:orderId/cancel", externalAuth, async (req, res) => {
  const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
  const out = await withStateExt((data) => {
    const order = (data.orders || []).find((o) => o.id === req.params.orderId);
    if (!order) return { error: "Pedido no encontrado.", status: 404 };
    if (!items.length) {
      order.status = "anulado";
      order.updatedAt = new Date().toISOString();
      return { ok: true, cancelledOrder: true };
    }
    const before = (order.items || []).length;
    const targets = items.map((it) => normTxt(it.producto || it.productName || "")).filter(Boolean);
    order.items = (order.items || []).filter((i) => {
      const n = normTxt(i.productName);
      return !targets.some((t) => n === t || n.includes(t) || t.includes(n.split(" ")[0]));
    });
    recomputeOrderTotalsExt(order);
    return { ok: true, removed: before - order.items.length };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  res.json(out);
});


// ---------- Sheets -> ERP: "Compra Hoy" actualiza el costo del producto ----------
const SHEET_NOISE = new Set(["por", "x", "de", "del"]);
function sheetNormFlat(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s\/]/g, " ").replace(/\//g, " ")
    .split(/\s+/).filter((w) => w && !SHEET_NOISE.has(w)).join(" ");
}
function sheetNormSet(s) {
  return sheetNormFlat(s).split(" ").filter(Boolean).sort().join(" ");
}
// erp (nombre normalizado plano) -> encabezado del sheet. Igual que en el Apps Script.
const SHEET_OVERRIDES = {
  "champinon": "Champignones",
  "albahaca seca kg": "Albahaca seca",
  "laurel atado": "Laurel",
  "tanjarina jaula": "Tanjarina",
  "quinoa kg": "Quinoa",
  "nabos atado": "Nabos",
  "maracuya unidad": "Maracuya",
  "hongos pino kg": "Hongos de Pino",
  "esparragos kg": "Esparragos",
  "repollos brucelas kg": "Repollos de Brucelas",
  "habas kg": "Habas",
  "garbanzo kg": "Garbanzo",
  "lentejas kg": "Lenteja por Kg",
  "oregano kg": "Oregano",
  "uva rosa kg": "Uva Rosa",
  "zapallo amarillo": "Zapallo Amarillo Kg",
  "lechuga mantecosa": "Lechuga Mantecosa unidad",
  "papines": "Papines por kg"
};
function matchProductBySheetName(data, sheetName) {
  const target = sheetNormSet(sheetName);
  if (!target) return null;
  const active = (data.products || []).filter((p) => p.isActive !== false);
  let p = active.find((pr) => sheetNormSet(pr.name) === target);
  if (p) return p;
  for (const erpFlat in SHEET_OVERRIDES) {
    if (sheetNormSet(SHEET_OVERRIDES[erpFlat]) === target) {
      const prod = active.find((pr) => sheetNormFlat(pr.name) === erpFlat);
      if (prod) return prod;
    }
  }
  return null;
}

// El valor de "Compra Hoy" del sheet actualiza el costo del producto (cost + marketPrice),
// igual que el efecto de una compra/gasto sobre el precio del producto.
app.post("/external/compra-hoy", externalAuth, async (req, res) => {
  // DESVINCULADO: la planilla de Google Sheets ya NO actualiza los precios del sistema.
  // Desde ahora el sistema es la unica fuente de verdad de precios (una compra/gasto define el
  // costo/precio) y solo el sistema actualiza la planilla (salida via syncSheetsFromStateDiff /
  // pushPrecio). La planilla queda como control. Para reactivar el sentido planilla->sistema,
  // setear SHEETS_INBOUND_PRICES=on en el entorno.
  if (String(process.env.SHEETS_INBOUND_PRICES || "").toLowerCase() !== "on") {
    return res.json({ ok: true, skipped: "sheets->sistema desactivado: la planilla ya no actualiza precios" });
  }
  const body = req.body || {};
  const value = Number(body.costo != null ? body.costo : body.compraHoy);
  if (!body.producto || !Number.isFinite(value) || value <= 0) {
    return res.status(400).json({ error: "Se espera { producto, costo }." });
  }
  const out = await withStateExt((data) => {
    const product = matchProductBySheetName(data, body.producto);
    if (!product) return { error: "Producto no encontrado: " + body.producto, status: 404 };
    data.prices = data.prices || {};
    const rec = data.prices[product.id] || { productId: product.id, price: Number(product.salePrice || 0), cost: Number(product.baseCost || 0), marketPrice: 0, marginPct: 25 };
    const calcMargin = (c, pr) => { c = Number(c || 0); pr = Number(pr || 0); return c ? ((pr - c) / c) * 100 : 0; };
    const round1 = (v) => Math.round(Number(v || 0) * 10) / 10;
    // Mantener el margen del producto y recalcular el precio de venta, igual que una compra.
    const margin = Number.isFinite(Number(rec.marginPct)) ? Number(rec.marginPct) : calcMargin(rec.cost, rec.price);
    rec.cost = value;
    rec.marketPrice = value;
    rec.marginPct = round1(margin);
    rec.price = Math.ceil(value * (1 + margin / 100));
    rec.date = new Date().toISOString().slice(0, 10);
    // El precio final lo define el motor de precios en el frontend (modo simulacion/activado).
    // Se deja un precio provisional con el margen vigente y se marca pendingReprice para que
    // el frontend lo recalcule al cargar (bajo modo "off" el resultado es el mismo).
    rec.pendingReprice = true;
    data.prices[product.id] = rec;
    product.baseCost = rec.cost;
    product.salePrice = rec.price;
    return { ok: true, productId: product.id, productName: product.name, cost: rec.cost, venta: rec.price };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  // Reflejar el Costo actualizado en el sheet (NO toca la columna Compra Hoy).
  pushPrecio(out.productName, out.venta, out.cost);
  res.json(out);
});

// Avisos a clientes por el WhatsApp vinculado por QR (mientras Meta no aprueba el bot oficial). Se
// elige en Configuracion cuales salen por ahi; si el vinculado no esta conectado, va por el bot oficial.
const LINKED_NOTICE_DEFAULTS = { cambioPedido: true, feriado: true, subaPrecio: true, mora: false };
function linkedNoticeOn(settings, kind) {
  const m = (settings && settings.waLinkedNotices) || {};
  return m[kind] === undefined ? !!LINKED_NOTICE_DEFAULTS[kind] : !!m[kind];
}
async function linkedNoticeReady(settings, kind) {
  if (!linkedNoticeOn(settings, kind)) return false;
  const r = await botRequest("/linked/status");
  return !!(r.ok && r.status === "conectado");
}
async function sendLinkedNotice(phone, text) {
  const r = await botRequest("/send", { to: String(phone).replace(/\D/g, ""), text, channel: "linked", notice: true });
  if (!r.ok) console.warn("Aviso por WhatsApp vinculado a ..." + String(phone).slice(-4) + ": " + r.error);
  return !!r.ok;
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// Aviso de feriado: junta los telefonos de clientes activos y los manda por el bot (plantilla).
// Fecha del feriado para el mensaje: "martes 08/12".
function holidayDateText(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(iso || "");
  const dias = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  return dias[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()] + " " + m[3] + "/" + m[2];
}
// Manda el aviso de feriado a los clientes. Devuelve [httpStatus, respuesta]. Lo usan el boton
// "Avisar a clientes" y los avisos automaticos (al aprobar y 2 dias habiles antes).
async function sendHolidayBroadcast(date, name) {
  const botUrl = process.env.BOT_BROADCAST_URL || "";
  const botKey = process.env.BROADCAST_KEY || "";
  if (!botUrl) return [503, { error: "Aviso por WhatsApp no configurado (BOT_BROADCAST_URL)." }];
  const stored = await loadStateData();
  if (!stored) return [404, { error: "Sin datos." }];
  const d = stored.data || {};
  const settings = d.appSettings || {};
  if (whatsappOff(settings)) return [200, { ok: true, skipped: process.env.WHATSAPP_DISABLED ? "Los WhatsApp automáticos están apagados en el servidor (WHATSAPP_DISABLED)." : "Los WhatsApp automáticos están desactivados: Configuración → tildá \"Enviar WhatsApp automáticos\"." }];
  const porVinculado = await linkedNoticeReady(settings, "feriado");
  const templateName = settings.holidayTemplateName || "";
  if (!templateName && !porVinculado) return [400, { error: "Configura el nombre de la plantilla de Meta en Configuracion (o vinculá el WhatsApp por QR)." }];
  const lang = settings.holidayTemplateLang || "es";
  let msg = settings.holidayMessage || "Te recordamos que el {fecha} ({feriado}) no hay reparto por feriado.";
  msg = msg.replace(/{fecha}/g, holidayDateText(date)).replace(/{feriado}/g, String(name || ""));
  const numbers = [];
  (d.clients || []).filter((c) => c.isActive !== false).forEach((c) => {
    [c.phone].concat(Array.isArray(c.phones) ? c.phones : []).forEach((ph) => {
      const cd = String(ph || "").replace(/\D/g, "");
      if (cd) numbers.push(cd);
    });
  });
  const unique = Array.from(new Set(numbers));
  if (!unique.length) return [200, { ok: true, sent: 0, failed: 0, total: 0, skipped: "Ningún cliente activo tiene teléfono cargado." }];
  if (porVinculado) {
    // Por el WhatsApp comun: solo a los clientes que escribieron en los ultimos 60 dias (no a toda la
    // agenda) y de a uno, con pausas largas, para no parecer un envio masivo.
    const { rows } = await pool.query("SELECT DISTINCT right(chat_id, 8) AS t FROM whatsapp_archive WHERE NOT is_group AND NOT from_me AND ts > now() - interval '60 days'");
    const activos = new Set(rows.map((r) => r.t));
    const vistos = new Set();
    const destino = unique.filter((n) => { const t = n.slice(-8); if (!activos.has(t) || vistos.has(t)) return false; vistos.add(t); return true; });
    (async () => {
      let ok = 0;
      for (let i = 0; i < destino.length; i += 1) {
        if (i) await sleepMs(20000 + Math.floor(Math.random() * 25000));
        if (await sendLinkedNotice(destino[i], msg)) ok += 1;
      }
      console.log("Aviso de feriado por WhatsApp vinculado: " + ok + " de " + destino.length + ".");
    })().catch((e) => console.error("Aviso de feriado:", e.message));
    return [200, { ok: true, via: "linked", total: destino.length, omitidos: unique.length - destino.length }];
  }
  try {
    const r = await fetch(botUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-broadcast-key": botKey },
      body: JSON.stringify({ numbers: unique, templateName, lang, params: [msg] })
    });
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) return [502, { error: payload.error || "El bot no pudo enviar." }];
    return [200, { ok: true, sent: payload.sent || 0, failed: payload.failed || 0, total: unique.length }];
  } catch (error) {
    return [502, { error: "No se pudo contactar al bot: " + error.message }];
  }
}
app.post("/clients/holiday-broadcast", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const [st, j] = await sendHolidayBroadcast(String((req.body || {}).date || ""), String((req.body || {}).name || ""));
  if (j.ok && !j.skipped && (req.body || {}).holidayId) await pool.query("INSERT INTO holiday_notices (holiday_id, kind, result) VALUES ($1, 'manual-' || extract(epoch from now())::bigint, $2)", [String(req.body.holidayId), JSON.stringify(j)]).catch(() => {});
  res.status(st).json(j);
});

// ---------- Avisos automaticos de feriado ----------
// Dos avisos por feriado aprobado: (1) al aprobarlo y (2) 2 dias habiles antes (los domingos no
// cuentan) a las 17 hs de Salta. Si se aprobo despues de la hora del recordatorio, va uno solo.
// Lo que se mando queda en holiday_notices (no en el estado, que lo pisan los equipos).
const HOLIDAY_AUTO_DESDE = "2026-12-02T15:00:00Z"; // los aprobados antes de esta version no reciben el "al aprobar"
function holidayReminderAt(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  let t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  let habiles = 0;
  while (habiles < 2) { t -= 86400000; if (new Date(t).getUTCDay() !== 0) habiles += 1; }
  return new Date(t + 20 * 3600000); // 17:00 Salta = 20:00 UTC
}
async function holidayAutoCheck() {
  const stored = await loadStateData();
  const data = (stored && stored.data) || {};
  const hoy = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
  // Solo de 8 a 21 (si se aprueba de noche, el aviso sale a la mañana siguiente).
  const horaSalta = new Date(Date.now() - 3 * 3600000).getUTCHours();
  if (horaSalta < 8 || horaSalta >= 21) return;
  const feriados = (Array.isArray(data.holidays) ? data.holidays : []).filter((h) => h && h.id && h.status === "aprobado" && String(h.date || "") > hoy);
  if (!feriados.length) return;
  const { rows } = await pool.query("SELECT holiday_id, kind, sent_at FROM holiday_notices WHERE holiday_id = ANY($1)", [feriados.map((h) => String(h.id))]);
  const enviado = (id, kind) => rows.find((r) => r.holiday_id === String(id) && r.kind === kind);
  for (const h of feriados) {
    const tomar = async (kind) => (await pool.query("INSERT INTO holiday_notices (holiday_id, kind) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING holiday_id", [String(h.id), kind])).rows.length > 0;
    const mandar = async (kind) => {
      if (!(await tomar(kind))) return;
      const [, j] = await sendHolidayBroadcast(h.date, h.name);
      await pool.query("UPDATE holiday_notices SET result = $3 WHERE holiday_id = $1 AND kind = $2", [String(h.id), kind, JSON.stringify(j)]).catch(() => {});
      console.log("Aviso de feriado " + h.date + " (" + kind + "):", JSON.stringify(j));
    };
    const aprobadoEn = h.approvedAt ? new Date(h.approvedAt) : null;
    if (aprobadoEn && aprobadoEn.toISOString() >= HOLIDAY_AUTO_DESDE && !enviado(h.id, "aprobado")) { await mandar("aprobado"); continue; }
    const rec = holidayReminderAt(h.date);
    if (!rec || Date.now() < rec.getTime() || enviado(h.id, "recordatorio")) continue;
    const ap = enviado(h.id, "aprobado");
    if (ap && new Date(ap.sent_at).getTime() >= rec.getTime()) { await tomar("recordatorio"); continue; } // se aprobo tarde: ya se aviso
    await mandar("recordatorio");
  }
}
function initHolidayAuto() {
  setInterval(() => { holidayAutoCheck().catch((e) => console.warn("Avisos de feriado:", e.message)); }, 5 * 60 * 1000);
  setTimeout(() => { holidayAutoCheck().catch(() => {}); }, 90000);
}
app.get("/holidays/notices", authenticate, requireRole("manager", "admin"), async (req, res) => {
  const { rows } = await pool.query("SELECT holiday_id, kind, sent_at, result FROM holiday_notices ORDER BY sent_at");
  res.json({ ok: true, items: rows });
});

// Aviso al cliente cuando se agrega/quita un producto de su pedido (plantilla editable en Configuracion).
app.post("/clients/order-change-notify", authenticate, async (req, res) => {
  const botUrl = process.env.BOT_BROADCAST_URL || "";
  const botKey = process.env.BROADCAST_KEY || "";
  if (!botUrl) return res.status(503).json({ error: "Aviso por WhatsApp no configurado (BOT_BROADCAST_URL)." });
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const d = stored.data || {};
  const settings = d.appSettings || {};
  if (whatsappOff(settings)) return res.json({ ok: true, skipped: "whatsapp desactivado" });
  if (!settings.orderChangeNotifyEnabled) return res.json({ ok: true, skipped: "deshabilitado" });
  const porVinculado = await linkedNoticeReady(settings, "cambioPedido");
  const templateName = settings.orderChangeTemplateName || "";
  if (!templateName && !porVinculado) return res.status(400).json({ error: "Configura la plantilla de aviso de cambios en Configuracion." });
  const lang = settings.orderChangeTemplateLang || "es";
  const clientId = String((req.body || {}).clientId || "");
  const detail = String((req.body || {}).detail || "");
  const client = (d.clients || []).find((c) => c.id === clientId);
  if (!client) return res.status(404).json({ error: "Cliente no encontrado." });
  const phone = String(client.phone || (Array.isArray(client.phones) ? client.phones[0] : "") || "").replace(/\D/g, "");
  if (!phone) return res.json({ ok: true, sent: 0, note: "El cliente no tiene celular principal." });
  let msg = settings.orderChangeMessage || "Hola {cliente}, actualizamos tu pedido de hoy: {detalle}. Cualquier cosa avisanos.";
  msg = msg.replace(/{cliente}/g, client.name || "").replace(/{detalle}/g, detail);
  if (porVinculado) {
    // Al numero desde el que el cliente escribe (el ultimo con mensajes), si no al principal.
    const tels = [client.phone].concat(Array.isArray(client.phones) ? client.phones : []).map((ph) => String(ph || "").replace(/\D/g, "")).filter(Boolean);
    const { rows } = tels.length ? await pool.query("SELECT chat_id FROM whatsapp_archive WHERE NOT is_group AND NOT from_me AND right(chat_id, 8) = ANY($1) ORDER BY ts DESC LIMIT 1", [tels.map((t) => t.slice(-8))]) : { rows: [] };
    const to = rows[0] ? rows[0].chat_id : phone;
    const ok = await sendLinkedNotice(to, msg);
    return res.json({ ok: true, via: "linked", sent: ok ? 1 : 0, failed: ok ? 0 : 1 });
  }
  try {
    const r = await fetch(botUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "x-broadcast-key": botKey },
      body: JSON.stringify({ numbers: [phone], templateName, lang, params: [msg] })
    });
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ error: payload.error || "El bot no pudo enviar." });
    res.json({ ok: true, sent: payload.sent || 0, failed: payload.failed || 0 });
  } catch (error) {
    res.status(502).json({ error: "No se pudo contactar al bot: " + error.message });
  }
});

// Aviso de suba de precio: manda WhatsApp (plantilla aprobada) a los clientes indicados con
// su propio precio anterior/nuevo. El frontend arma "notices" con clientId + precios ya calculados.
app.post("/clients/price-increase-notify", authenticate, async (req, res) => {
  const botUrl = process.env.BOT_BROADCAST_URL || "";
  const botKey = process.env.BROADCAST_KEY || "";
  if (!botUrl) return res.status(503).json({ error: "Aviso por WhatsApp no configurado (BOT_BROADCAST_URL)." });
  const stored = await loadStateData();
  if (!stored) return res.status(404).json({ error: "Sin datos." });
  const d = stored.data || {};
  const settings = d.appSettings || {};
  if (whatsappOff(settings)) return res.json({ ok: true, skipped: "whatsapp desactivado" });
  const porVinculado = await linkedNoticeReady(settings, "subaPrecio");
  const templateName = settings.priceIncreaseTemplateName || "";
  if (!templateName && !porVinculado) return res.status(400).json({ error: "Configura la plantilla de aviso de suba en Configuracion." });
  const lang = settings.priceIncreaseTemplateLang || "es";
  const tpl = settings.priceIncreaseMessage || "El producto {producto} tuvo una suba de un {porcentaje}%, paso de valer {precioAnterior} a valer {precioNuevo}, si se desea cancelar la compra avisar, de caso contrario no hace falta contestar, gracias";
  const money = (v) => "$" + Number(v || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const clients = d.clients || [];
  const notices = Array.isArray((req.body || {}).notices) ? req.body.notices : [];
  let sent = 0;
  let failed = 0;
  for (const n of notices) {
    const client = clients.find((c) => c.id === String(n.clientId));
    if (!client) continue;
    const phone = String(client.phone || (Array.isArray(client.phones) ? client.phones[0] : "") || "").replace(/\D/g, "");
    if (!phone) continue;
    const msg = tpl
      .replace(/{producto}/g, String(n.productName || ""))
      .replace(/{porcentaje}/g, String(n.pct != null ? n.pct : ""))
      .replace(/{precioAnterior}/g, money(n.oldPrice))
      .replace(/{precioNuevo}/g, money(n.newPrice));
    if (porVinculado) {
      if (sent + failed) await sleepMs(8000 + Math.floor(Math.random() * 12000));
      if (await sendLinkedNotice(phone, msg)) sent += 1; else failed += 1;
      continue;
    }
    try {
      const r = await fetch(botUrl, { method: "POST", headers: { "content-type": "application/json", "x-broadcast-key": botKey }, body: JSON.stringify({ numbers: [phone], templateName, lang, params: [msg] }) });
      if (r.ok) sent += 1; else failed += 1;
    } catch (e) { failed += 1; }
  }
  res.json({ ok: true, sent, failed });
});

// Regenera (URL fresca) el PDF de una factura ya emitida en TusFacturas. La URL del alta caduca.
app.post("/billing/regenerate-pdf", authenticate, requireRole("manager", "admin", "contador"), async (req, res) => {
  const cfg = billingConfig();
  if (!cfg.enabled) return res.status(503).json({ error: "TusFacturas no esta configurado en el servidor." });
  const body = req.body || {};
  const tComp = String(body.tipo || body.invoiceType || "").trim();
  const numero = String(body.numero || "").trim();
  if (!tComp || !numero) return res.status(400).json({ error: "Se espera { invoiceType (o tipo), numero }." });
  try {
    const url = await regeneratePdf(cfg, { tipo: tComp, operacion: "V", numeroCompleto: numero });
    if (!url) return res.status(502).json({ error: "TusFacturas no devolvio un PDF." });
    res.json({ ok: true, url });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

async function loadBillingLastRunDate() {
  try {
    const { rows } = await pool.query("SELECT data->>'billingLastRunDate' AS d FROM app_state WHERE id = 'main'");
    return rows[0]?.d || "";
  } catch (error) {
    console.warn("No se pudo cargar billingLastRunDate:", error.message);
    return "";
  }
}

async function saveBillingLastRunDate(value) {
  if (!value) return;
  try {
    await pool.query("UPDATE app_state SET data = jsonb_set(COALESCE(data, '{}'), '{billingLastRunDate}', to_jsonb($1::text)), updated_at = now(), updated_by = 'facturacion-automatica' WHERE id = 'main'", [value]);
  } catch (error) {
    console.warn("No se pudo guardar billingLastRunDate:", error.message);
  }
}

let billingLastRunDate = "";
async function initBillingScheduler() {
  billingLastRunDate = await loadBillingLastRunDate();
  startBillingScheduler();
}

function startBillingScheduler() {
  setInterval(async () => {
    try {
      const art = nowArt();
      if (art.hour >= 23 && billingLastRunDate !== art.dateISO) {
        const bcfg = await pool.query("SELECT data->'appSettings'->>'billingEnabled' AS b FROM app_state WHERE id = 'main'").catch(() => ({ rows: [] }));
        if (bcfg.rows[0] && bcfg.rows[0].b === "false") { return; }
        const result = await runBilling({ pool, lastRunDate: billingLastRunDate });
        try { await emailBillingResults(result.results); } catch (e) { console.error("emailBillingResults:", e.message); }
        if (result.lastRunDate) {
          billingLastRunDate = result.lastRunDate;
          await saveBillingLastRunDate(billingLastRunDate);
        }
        if (result.count) console.log("Facturación automática:", result.count, "comprobante(s) procesado(s)", result.simulate ? "(simulada)" : "");
      }
    } catch (error) {
      console.error("Facturación automática falló:", error.message);
    }
  }, 5 * 60 * 1000);
}

// ---------- Recordatorios de pago (dunning) ----------
async function runDunning({ pool, now = new Date() }) {
  const botUrl = process.env.BOT_BROADCAST_URL || "";
  const botKey = process.env.BROADCAST_KEY || "";
  const stateRow = await pool.query("SELECT data FROM app_state WHERE id = 'main'");
  if (!stateRow.rows.length) return { ran: false };
  const d = stateRow.rows[0].data || {};
  const settings = d.appSettings || {};
  if (!settings.dunningEnabled) return { ran: false, reason: "deshabilitado" };
  const art = nowArt(now);
  const today = art.dateISO;
  const addN = (iso, n) => { const x = new Date(iso + "T12:00:00"); x.setDate(x.getDate() + n); return x.toISOString().slice(0, 10); };
  const addMonthClamp = (iso) => { const x = new Date(iso + "T12:00:00"); const dd = x.getDate(); x.setMonth(x.getMonth() + 1); if (x.getDate() < dd) x.setDate(0); return x.toISOString().slice(0, 10); };
  const yesterday = addN(today, -1);
  const clients = d.clients || [];
  const payments = (d.payments || []).filter((p) => p && p.status !== "anulado");
  const saldos = d.saldos || [];
  const orders = d.orders || [];
  const balanceOf = (cid) => saldos.filter((s) => s.clientId === cid).reduce((a, s) => a + Number(s.amount || 0), 0);
  const paymentDatesOf = (cid) => {
    const set = new Set();
    payments.filter((p) => p.clientId === cid).forEach((p) => set.add(String(p.date || "")));
    saldos.filter((s) => s.clientId === cid && s.type === "pago").forEach((s) => set.add(String(s.date || "")));
    return set;
  };
  const lastPayOf = (cid) => { const arr = [...paymentDatesOf(cid)].filter(Boolean).sort(); return arr.length ? arr[arr.length - 1] : ""; };
  const firstDebtOf = (cid) => (saldos.filter((s) => s.clientId === cid).map((s) => String(s.date || "")).sort()[0]) || today;
  const hasPaymentOnOrAfter = (cid, dateISO) => [...paymentDatesOf(cid)].some((dt) => dt && dt >= dateISO);
  const pagoEn = (cid, dateISO) => paymentDatesOf(cid).has(dateISO);
  const managerEmail = ((d.users || []).find((u) => u && u.role === "manager" && u.email) || {}).email || process.env.MANAGER_EMAIL || "";
  const isoWeekday = (iso) => { const g = new Date(iso + "T12:00:00").getDay(); return g === 0 ? 7 : g; };
  const daysBetween = (a, b) => Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 86400000);
  const expectedDueFor = (c) => {
    const anchor = lastPayOf(c.id) || firstDebtOf(c.id);
    const t = c.paymentType;
    if (t === "dias_10") return addN(anchor, 10);
    if (t === "dias_15") return addN(anchor, 15);
    if (t === "dias_20") return addN(anchor, 20);
    if (t === "mensual") return addMonthClamp(anchor);
    return "";
  };
  const isExpectedDay = (c, dateISO) => {
    const t = c.paymentType;
    if (t === "contado" || t === "contra_factura") return orders.some((o) => o && o.clientId === c.id && o.date === dateISO && !["anulado", "cancelado"].includes(o.status));
    if (t === "semanal" || t === "cuenta_corriente") { const pd = Number(c.paymentDay || 0); if (!pd) return false; return isoWeekday(dateISO) === pd; }
    if (["dias_10", "dias_15", "dias_20", "mensual"].includes(t)) return expectedDueFor(c) === dateISO;
    return false;
  };
  const money = (v) => "$" + Number(v || 0).toLocaleString("es-AR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const waTpl = settings.dunningWhatsappMessage || "Hola {cliente}, ayer no registramos el pago correspondiente, su saldo es {saldo} por favor regularizar su deuda";
  const mailTpl = settings.dunningMailMessage || "El cliente {cliente} tiene una demora de pago de {diassinpago} y su saldo es {saldo}.";
  const mailSubject = settings.dunningMailSubject || "Demora de pago: {cliente}";
  const templateName = settings.dunningWhatsappTemplate || "";
  const lang = settings.dunningWhatsappLang || "es";
  const dunningState = await loadDunningState();
  const moraVinculado = !whatsappOff(settings) && await linkedNoticeReady(settings, "mora").catch(() => false);
  const enviarMora = async (phone, msg) => {
    if (moraVinculado) { await sleepMs(10000 + Math.floor(Math.random() * 20000)); if (!(await sendLinkedNotice(phone, msg))) throw new Error("no salio por el vinculado"); return; }
    await fetch(botUrl, { method: "POST", headers: { "content-type": "application/json", "x-broadcast-key": botKey }, body: JSON.stringify({ numbers: [phone], templateName, lang, params: [msg] }) });
  };
  let waSent = 0;
  let mailsSent = 0;
  for (const c of clients) {
    try {
      if (!c || c.isActive === false) continue;
      const bal = balanceOf(c.id);
      if (bal <= 0) { delete dunningState[c.id]; continue; }
      let st = dunningState[c.id];
      // Si pago en o despues del dia esperado registrado, se sale de mora.
      if (st && st.dueDate && hasPaymentOnOrAfter(c.id, st.dueDate)) { delete dunningState[c.id]; st = null; }
      if (!st) {
        // Inicio de mora: ayer era dia esperado y no pago.
        if (isExpectedDay(c, yesterday) && !pagoEn(c.id, yesterday)) {
          st = dunningState[c.id] = { dueDate: yesterday, daysWithoutPayment: 1, lastWhatsappDate: "", emailSent: false };
        } else continue;
      } else {
        st.daysWithoutPayment = Math.max(1, daysBetween(st.dueDate, today));
      }
      const phone = String(c.phone || (Array.isArray(c.phones) ? c.phones[0] : "") || "").replace(/\D/g, "");
      // WhatsApp: una vez por dia.
      if (botUrl && (templateName || moraVinculado) && phone && st.lastWhatsappDate !== today && !whatsappOff(settings)) {
        const msg = waTpl.replace(/{cliente}/g, c.name || "").replace(/{saldo}/g, money(bal));
        try {
          await enviarMora(phone, msg);
          st.lastWhatsappDate = today; waSent += 1;
        } catch (e) { console.error("dunning whatsapp:", e.message); }
      }
      // Correo: UNA sola vez al llegar a 3 dias de mora.
      if (st.daysWithoutPayment >= 3 && !st.emailSent && settings.mailingEnabled !== false) {
        const to = [c.billingEmail || c.email, managerEmail].filter(Boolean).join(",");
        if (to) {
          const subj = mailSubject.replace(/{cliente}/g, c.name || "");
          const mail = mailTpl.replace(/{cliente}/g, c.name || "").replace(/{diassinpago}/g, String(st.daysWithoutPayment) + " dias").replace(/{saldo}/g, money(bal));
          try { await sendMail(to, subj, "<p>" + mail + "</p>"); st.emailSent = true; mailsSent += 1; } catch (e) { console.error("dunning mail:", e.message); }
        }
      }
    } catch (e) { console.error("dunning cliente:", e.message); }
  }
  // Clientes que deben bastante mas que lo habitual (aunque no esten "en mora" por su forma de
  // pago): un recordatorio por semana, por los mismos canales.
  if (settings.dunningUnusualEnabled !== false) {
    const unusualTpl = settings.dunningUnusualMessage || "Hola {cliente}, te escribimos de Pare Carrito: tu saldo es {saldo}, mas alto que lo habitual. Cuando puedas regularizalo. Gracias!";
    for (const x of controlClientDebts(d, today)) {
      try {
        if (!x.motivos.some((m) => m.tipo === "habitual")) continue;
        if (dunningState[x.clientId]) continue; // ya recibe los avisos de mora
        const key = "inusual:" + x.clientId;
        const prev = dunningState[key];
        if (prev && prev.lastSent && daysBetween(prev.lastSent, today) < 7) continue;
        const c = clients.find((cl) => cl.id === x.clientId);
        if (!c) continue;
        const msg = unusualTpl.replace(/{cliente}/g, c.name || "").replace(/{saldo}/g, money(x.actual));
        let enviado = false;
        const phone = String(c.phone || (Array.isArray(c.phones) ? c.phones[0] : "") || "").replace(/\D/g, "");
        if (botUrl && (templateName || moraVinculado) && phone && !whatsappOff(settings)) {
          try {
            await enviarMora(phone, msg);
            waSent += 1; enviado = true;
          } catch (e) { console.error("dunning inusual whatsapp:", e.message); }
        }
        const to = [c.billingEmail || c.email, managerEmail].filter(Boolean).join(",");
        if (to && settings.mailingEnabled !== false) {
          try { if (await sendMail(to, "Saldo pendiente: " + (c.name || ""), "<p>" + msg + "</p>")) { mailsSent += 1; enviado = true; } } catch (e) { console.error("dunning inusual mail:", e.message); }
        }
        if (enviado) dunningState[key] = { lastSent: today, saldo: x.actual };
      } catch (e) { console.error("dunning inusual:", e.message); }
    }
  }
  await saveDunningState(dunningState);
  return { ran: true, waSent, mailsSent };
}

async function loadDunningState() {
  try { const { rows } = await pool.query("SELECT data->'dunningState' AS s FROM app_state WHERE id = 'main'"); return (rows[0] && rows[0].s) || {}; }
  catch (e) { console.warn("No se pudo cargar dunningState:", e.message); return {}; }
}
async function saveDunningState(obj) {
  try { await pool.query("UPDATE app_state SET data = jsonb_set(COALESCE(data, '{}'), '{dunningState}', $1::jsonb) WHERE id = 'main'", [JSON.stringify(obj || {})]); }
  catch (e) { console.warn("No se pudo guardar dunningState:", e.message); }
}

let dunningLastRunDate = "";
async function loadDunningLastRunDate() {
  try { const { rows } = await pool.query("SELECT data->>'dunningLastRunDate' AS d FROM app_state WHERE id = 'main'"); return rows[0]?.d || ""; }
  catch (e) { console.warn("No se pudo cargar dunningLastRunDate:", e.message); return ""; }
}
async function saveDunningLastRunDate(value) {
  if (!value) return;
  try { await pool.query("UPDATE app_state SET data = jsonb_set(COALESCE(data, '{}'), '{dunningLastRunDate}', to_jsonb($1::text)) WHERE id = 'main'", [value]); }
  catch (e) { console.warn("No se pudo guardar dunningLastRunDate:", e.message); }
}
async function initDunningScheduler() {
  dunningLastRunDate = await loadDunningLastRunDate();
  startDunningScheduler();
}
function startDunningScheduler() {
  setInterval(async () => {
    try {
      const art = nowArt();
      if (art.hour >= 8 && dunningLastRunDate !== art.dateISO) {
        const r = await runDunning({ pool });
        dunningLastRunDate = art.dateISO;
        await saveDunningLastRunDate(dunningLastRunDate);
        if (r && (r.waSent || r.mailsSent)) console.log("Dunning:", r.waSent, "whatsapp,", r.mailsSent, "correos");
      }
    } catch (e) { console.error("Dunning fallo:", e.message); }
  }, 5 * 60 * 1000);
}

// ---------- Conector MCP para IA (consultas, con login OAuth de gerente) ----------
const mcp = require("./mcp").installMcp(app, { pool, loadStateData, bcrypt, computeRemitoStatus, version: require("../package.json").version });
app.get("/ai/connections", authenticate, requireRole("manager"), async (req, res) => res.json({ ok: true, ...(await mcp.listConnections()) }));
app.post("/ai/connections/:client/revoke", authenticate, requireRole("manager"), async (req, res) => res.json({ ok: true, revocados: await mcp.revoke(req.params.client) }));

app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada." }));

// ---------- Arranque: esquema + usuario administrador inicial ----------
// ---------- Migracion de adjuntos que quedaron en base64 adentro del estado ----------
// El boton de la app solo puede mover lo que el dispositivo tiene cargado, y desde que existe la
// vista rapida los registros viejos ya no viajan: quedarian en base64 para siempre, pesando en
// cada descarga. Esta migracion corre en el servidor, que si tiene todo.
const ATTACHMENT_FIELDS = [
  { collection: "purchases", name: "comprobante-egreso", read: (r) => r.proofFile,
    write: (r, key) => { r.proofKey = key; r.proofFile = ""; } },
  { collection: "payments", name: "comprobante-pago", read: (r) => r.transferProofFile,
    write: (r, key) => { r.transferProofKey = key; r.transferProofFile = ""; } },
  { collection: "clientTransfers", name: "comprobante-transferencia", read: (r) => r.proofFile,
    write: (r, key) => { r.proofKey = key; r.proofFile = ""; } },
  { collection: "orders", name: "remito", read: (r) => r.deliveryRemitoPhoto && r.deliveryRemitoPhoto.data,
    write: (r, key) => { r.deliveryRemitoPhoto.key = key; r.deliveryRemitoPhoto.data = ""; } },
  { collection: "orders", name: "manuscrito", read: (r) => r.handwrittenImage && r.handwrittenImage.data,
    write: (r, key) => { r.handwrittenImage.key = key; r.handwrittenImage.data = ""; } }
];

function parseDataUrl(value) {
  const match = /^data:([^;,]+);base64,(.*)$/i.exec(String(value || ""));
  if (!match) return null;
  return { contentType: match[1], buffer: Buffer.from(match[2], "base64") };
}

function extensionForType(contentType) {
  return { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp",
    "application/pdf": "pdf" }[String(contentType || "").toLowerCase()] || "bin";
}

async function storeAttachment(clientDb, dataUrl, label, publicRead) {
  const parsed = parseDataUrl(dataUrl);
  if (!parsed || !parsed.buffer.length) return "";
  const prefix = publicRead ? "prod-" : "mig-";
  const key = prefix + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + "-" + label + "." + extensionForType(parsed.contentType);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, key), parsed.buffer);
  await clientDb.query(
    "INSERT INTO proofs (key, content_type, uploaded_by, public_read) VALUES ($1,$2,$3,$4)",
    [key, parsed.contentType, "migracion", !!publicRead]
  );
  return key;
}

async function migrateStateAttachments() {
  const clientDb = await pool.connect();
  try {
    await clientDb.query("BEGIN");
    const row = await clientDb.query("SELECT data FROM app_state WHERE id = 'main' FOR UPDATE");
    if (!row.rows.length) { await clientDb.query("ROLLBACK"); return; }
    const data = row.rows[0].data || {};
    let moved = 0;
    let bytes = 0;

    for (const field of ATTACHMENT_FIELDS) {
      const rows = Array.isArray(data[field.collection]) ? data[field.collection] : [];
      for (const record of rows) {
        const value = record && field.read(record);
        if (!value || !String(value).startsWith("data:")) continue;
        const key = await storeAttachment(clientDb, value, field.name, false);
        if (!key) continue;
        bytes += String(value).length;
        field.write(record, key);
        moved++;
      }
    }
    // Fotos de recambio (anidadas en items) y fotos de producto (publicas).
    for (const replacement of (Array.isArray(data.replacements) ? data.replacements : [])) {
      for (const item of (Array.isArray(replacement && replacement.items) ? replacement.items : [])) {
        if (!item || !String(item.photo || "").startsWith("data:")) continue;
        const key = await storeAttachment(clientDb, item.photo, "recambio", false);
        if (!key) continue;
        bytes += String(item.photo).length;
        item.photoKey = key;
        item.photo = "";
        moved++;
      }
    }
    for (const product of (Array.isArray(data.products) ? data.products : [])) {
      if (!product || !String(product.imageData || "").startsWith("data:")) continue;
      const key = await storeAttachment(clientDb, product.imageData, "producto", true);
      if (!key) continue;
      bytes += String(product.imageData).length;
      product.imageKey = key;
      product.imageData = "";
      moved++;
    }

    if (!moved) { await clientDb.query("ROLLBACK"); return; }
    await clientDb.query("UPDATE app_state SET data = $1, updated_at = now(), updated_by = 'migracion' WHERE id = 'main'", [data]);
    await clientDb.query("COMMIT");
    console.log("Migracion de adjuntos: " + moved + " archivos movidos del estado a disco (" + Math.round(bytes / 1024) + " KB liberados).");
  } catch (error) {
    await clientDb.query("ROLLBACK").catch(() => {});
    console.warn("Migracion de adjuntos: no se pudo completar:", error.message);
  } finally {
    clientDb.release();
  }
}

async function bootstrap() {
  const schema = fs.readFileSync(path.join(__dirname, "..", "schema.sql"), "utf8");
  await pool.query(schema);
  try {
    await pool.query("ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check");
    await pool.query("ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('manager','admin','employee','customer','contador','example','proveedor','revisor'))");
  } catch (error) {
    console.warn("No se pudo actualizar la restriccion de roles:", error.message);
  }
  await migrateStateAttachments();
  const { rows } = await pool.query("SELECT COUNT(*)::int AS count FROM users");
  if (!rows[0].count) {
    const hash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    await pool.query(
      "INSERT INTO users (id, username, name, role, password_hash, password_fingerprint) VALUES ('USR-000', $1, 'Gerente', 'manager', $2, $3)",
      [ADMIN_USERNAME, hash, fingerprint(ADMIN_PASSWORD)]
    );
    console.log("Usuario administrador inicial creado:", ADMIN_USERNAME);
  }
}

// Una sola vez: las estaciones (Belgrano, Belgrano 2, Terminal) y Belgrano Panaderia las paga
// Estacion Buenos Aires. Se agrupan con ella (cliente padre) para que sus pagos cubran los remitos
// de todas. Solo si el nombre coincide y no tienen ya otro padre.
async function agruparEstacionesUnaVez() {
  const out = await withStateExt((data) => {
    data.appSettings = data.appSettings || {};
    const hechas = data.appSettings.serverMigrations = data.appSettings.serverMigrations || {};
    if (hechas.grupoEstaciones) return { error: "ya", status: 200 };
    const clients = data.clients || [];
    const titular = clients.find((c) => c && c.id === "002" && /estaci[oó]n\s+buenos\s+aires/i.test(c.name || ""));
    if (!titular) return { error: "sin titular", status: 200 };
    const esperado = { "012": /belgrano\s*2/i, "018": /terminal/i, "021": /estaci[oó]n\s+belgrano/i, "022": /belgrano\s+panader/i };
    const stamp = new Date().toISOString();
    const hechos = [];
    Object.entries(esperado).forEach(([id, re]) => {
      const c = clients.find((x) => x && x.id === id);
      if (c && re.test(c.name || "") && !c.parentClientId) { c.parentClientId = "002"; c.updatedAt = stamp; hechos.push(id); }
    });
    hechas.grupoEstaciones = stamp;
    data.appSettings.updatedAt = stamp;
    return { ok: true, hechos };
  });
  if (out && out.ok) console.log("Cuenta agrupada de Estacion Buenos Aires: " + (out.hechos.join(", ") || "ninguna cuenta para agrupar") + ".");
}

// Una sola vez: los remitos de diciembre cargados a Moira Parrilla (050) eran de Nuevo Cerdo (077).
// Se pasan el pedido, su remito y sus movimientos de cuenta (y de caja si los hay) al otro cliente.
const MOVER_PEDIDOS = { clave: "moira-a-nuevo-cerdo-2026-12", de: "050", a: "077", pedidos: ["ORD-2026.12.18-010-0TQ", "ORD-2026.12.21-022-E7K"] };
async function moverPedidosUnaVez() {
  const m = MOVER_PEDIDOS;
  const out = await withStateExt((data) => {
    data.appSettings = data.appSettings || {};
    const hechas = data.appSettings.serverMigrations = data.appSettings.serverMigrations || {};
    if (hechas[m.clave]) return { error: "ya", status: 200 };
    const destino = (data.clients || []).find((c) => c && c.id === m.a);
    if (!destino) return { error: "sin cliente destino", status: 200 };
    const stamp = new Date().toISOString();
    const movidos = [];
    m.pedidos.forEach((id) => {
      const o = (data.orders || []).find((x) => x && x.id === id && x.clientId === m.de);
      if (!o) return;
      o.clientId = m.a; o.updatedAt = stamp;
      if (o.clientName !== undefined) o.clientName = destino.name;
      (data.remitos || []).filter((r) => r && r.orderId === id).forEach((r) => { r.clientId = m.a; r.clientName = destino.name; r.clientAddress = destino.address || ""; r.updatedAt = stamp; });
      (data.saldos || []).filter((e) => e && e.clientId === m.de && String(e.relatedEntityId) === id && /^order/.test(String(e.relatedEntityType || ""))).forEach((e) => { e.clientId = m.a; e.updatedAt = stamp; });
      (data.caja || []).filter((e) => e && String(e.relatedEntityId) === id && e.clientId === m.de).forEach((e) => { e.clientId = m.a; e.updatedAt = stamp; });
      movidos.push(id);
    });
    hechas[m.clave] = stamp;
    data.appSettings.updatedAt = stamp;
    return { ok: true, movidos };
  });
  if (out && out.ok) console.log("Pedidos pasados de " + m.de + " a " + m.a + ": " + (out.movidos.join(", ") || "ninguno") + ".");
}

if (require.main === module) {
  bootstrap()
    .then(() => {
      initBillingScheduler();
      initDunningScheduler();
      initControlEmailScheduler();
      initLinkedWatch();
      initHolidayAuto();
      migratePasswordsOutOfState().finally(() => repairAccountingOnStartup()).finally(() => rebuildMirrorOnStartup()).finally(() => agruparEstacionesUnaVez().catch((e) => console.warn("Agrupar estaciones:", e.message))).finally(() => moverPedidosUnaVez().catch((e) => console.warn("Mover pedidos:", e.message)));
      return app.listen(PORT, () => console.log("Pare Carrito SAS API escuchando en puerto " + PORT));
    })
    .catch((error) => {
      console.error("No se pudo iniciar:", error);
      process.exit(1);
    });
}

module.exports = { app, bootstrap, pool };
