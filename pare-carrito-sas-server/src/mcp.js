"use strict";

// ---------- Conector MCP para IA (Claude, etc.) ----------
// Permite consultar el sistema desde una IA ("¿cuánto me debe Charrúa?"). Solo CONSULTAS por ahora.
//
// Acceso protegido con OAuth 2.1 (lo que piden los conectores personalizados de Claude):
//  - /.well-known/oauth-protected-resource y /.well-known/oauth-authorization-server: dónde loguearse.
//  - /oauth/register: la IA se registra sola (registro dinámico de clientes).
//  - /oauth/authorize: página de login del sistema. Solo usuarios GERENTE activos. Con PKCE (S256).
//  - /oauth/token: cambia el código por un token (1 hora) y un token de renovación (30 días).
//  - /mcp: el servidor MCP (JSON-RPC por HTTP). Sin token válido contesta 401.
// Los tokens se guardan solo como hash. Cada consulta queda en mcp_log. Las conexiones se ven y se
// cortan desde Configuración ("Conexiones de IA").

const crypto = require("crypto");
const express = require("express");

const ACCESS_TTL = 3600 * 1000;
const REFRESH_TTL = 30 * 86400 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const ROLES_OK = ["manager"];
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const token = () => crypto.randomBytes(32).toString("base64url");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hoySalta = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
const addDays = (iso, n) => new Date(Date.parse(iso + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const isoOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9ñ ]/g, " ").replace(/\s+/g, " ").trim();
const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function validRedirect(uri) {
  try {
    const u = new URL(String(uri));
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch (e) { return false; }
}

function installMcp(app, { pool, loadStateData, bcrypt, computeRemitoStatus, version }) {
  const baseUrl = (req) => process.env.MCP_BASE_URL || ((req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0] + "://" + (req.headers["x-forwarded-host"] || req.headers.host));
  const form = express.urlencoded({ extended: false, limit: "100kb" });

  // ---------- Descubrimiento ----------
  const resourceMeta = (req, res) => {
    const b = baseUrl(req);
    res.json({ resource: b + "/mcp", authorization_servers: [b], bearer_methods_supported: ["header"], resource_name: "Pare Carrito" });
  };
  app.get("/.well-known/oauth-protected-resource", resourceMeta);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMeta);
  const asMeta = (req, res) => {
    const b = baseUrl(req);
    res.json({
      issuer: b,
      authorization_endpoint: b + "/oauth/authorize",
      token_endpoint: b + "/oauth/token",
      registration_endpoint: b + "/oauth/register",
      revocation_endpoint: b + "/oauth/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ["consultas"]
    });
  };
  app.get("/.well-known/oauth-authorization-server", asMeta);
  app.get("/.well-known/oauth-authorization-server/mcp", asMeta);

  // ---------- Registro dinámico de clientes ----------
  app.post("/oauth/register", express.json({ limit: "50kb" }), async (req, res) => {
    const b = req.body || {};
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String).slice(0, 10) : [];
    if (!uris.length || !uris.every(validRedirect)) return res.status(400).json({ error: "invalid_redirect_uri", error_description: "redirect_uris debe tener URLs https (o http://localhost)." });
    const clientId = "mcp_" + crypto.randomBytes(16).toString("hex");
    const name = String(b.client_name || "Cliente MCP").slice(0, 120);
    await pool.query("INSERT INTO oauth_clients (client_id, name, redirect_uris) VALUES ($1,$2,$3)", [clientId, name, JSON.stringify(uris)]);
    res.status(201).json({ client_id: clientId, client_name: name, redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", client_id_issued_at: Math.floor(Date.now() / 1000) });
  });

  // ---------- Autorización (página de login) ----------
  const intentos = new Map();
  const pagina = (params, cliente, error) => `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar IA - Pare Carrito</title>
<style>body{font-family:system-ui,sans-serif;background:#eef5f0;margin:0;padding:24px;color:#14261b}main{max-width:420px;margin:0 auto;background:#fff;border-radius:14px;padding:24px;box-shadow:0 4px 18px rgba(0,0,0,.08)}h1{font-size:20px;margin:0 0 8px}p{line-height:1.45}label{display:block;font-weight:600;margin:12px 0 4px}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #b7c9bd;border-radius:10px;font-size:16px}button{margin-top:18px;width:100%;padding:13px;border:0;border-radius:10px;background:#0f7a4f;color:#fff;font-size:16px;font-weight:700}.err{background:#fde2e1;color:#b42318;padding:10px;border-radius:8px}.muted{color:#5b6b61;font-size:13px}</style></head>
<body><main><h1>Conectar una IA al sistema</h1>
<p><strong>${esc(cliente)}</strong> quiere <strong>consultar</strong> los datos de Pare Carrito (pedidos, saldos, pagos, precios, mensajes). No puede modificar nada.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${Object.entries(params).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}
<label>Usuario (gerente)</label><input name="username" autocomplete="username" required>
<label>Contraseña</label><input name="password" type="password" autocomplete="current-password" required>
<button type="submit">Permitir acceso</button></form>
<p class="muted">Solo pueden autorizar usuarios gerente. La conexión se puede cortar desde Configuración → Conexiones de IA.</p></main></body></html>`;

  const leerParams = async (q) => {
    const params = {
      client_id: String(q.client_id || ""), redirect_uri: String(q.redirect_uri || ""), state: String(q.state || ""),
      code_challenge: String(q.code_challenge || ""), code_challenge_method: String(q.code_challenge_method || ""),
      response_type: String(q.response_type || ""), scope: String(q.scope || ""), resource: String(q.resource || "")
    };
    const { rows } = await pool.query("SELECT name, redirect_uris FROM oauth_clients WHERE client_id = $1", [params.client_id]);
    if (!rows.length) return { error: "La aplicación no está registrada (client_id desconocido)." };
    const uris = rows[0].redirect_uris || [];
    if (!uris.includes(params.redirect_uri)) return { error: "La dirección de retorno no coincide con la registrada." };
    return { params, cliente: rows[0].name, malParam: params.response_type !== "code" ? "unsupported_response_type" : !params.code_challenge || params.code_challenge_method !== "S256" ? "invalid_request" : "" };
  };
  const volver = (params, extra) => {
    const u = new URL(params.redirect_uri);
    Object.entries(extra).forEach(([k, v]) => u.searchParams.set(k, v));
    if (params.state) u.searchParams.set("state", params.state);
    return u.toString();
  };

  app.get("/oauth/authorize", async (req, res) => {
    const r = await leerParams(req.query || {});
    if (r.error) return res.status(400).type("html").send(`<p>${esc(r.error)}</p>`);
    if (r.malParam) return res.redirect(volver(r.params, { error: r.malParam, error_description: "Se requiere response_type=code y PKCE S256." }));
    res.set("Cache-Control", "no-store").set("X-Frame-Options", "DENY").type("html").send(pagina(r.params, r.cliente));
  });

  app.post("/oauth/authorize", form, async (req, res) => {
    const r = await leerParams(req.body || {});
    if (r.error) return res.status(400).type("html").send(`<p>${esc(r.error)}</p>`);
    if (r.malParam) return res.redirect(volver(r.params, { error: r.malParam }));
    const usuario = String((req.body || {}).username || "").trim();
    const clave = String((req.body || {}).password || "");
    const k = (req.ip || "") + "|" + usuario.toLowerCase();
    const it = intentos.get(k) || { n: 0, hasta: 0 };
    const enviar = (msg) => res.status(401).set("Cache-Control", "no-store").set("X-Frame-Options", "DENY").type("html").send(pagina(r.params, r.cliente, msg));
    if (it.hasta > Date.now()) return enviar("Demasiados intentos. Esperá unos minutos.");
    const { rows } = await pool.query("SELECT id, username, role, is_active, password_hash FROM users WHERE lower(username) = lower($1) OR lower(email) = lower($1)", [usuario]);
    const u = rows[0];
    const ok = u && u.password_hash && (await bcrypt.compare(clave, u.password_hash));
    if (!ok) {
      it.n += 1;
      if (it.n >= 5) { it.hasta = Date.now() + 15 * 60000; it.n = 0; }
      intentos.set(k, it);
      return enviar("Usuario o contraseña incorrectos.");
    }
    intentos.delete(k);
    if (!u.is_active || !ROLES_OK.includes(u.role)) return enviar("Solo un usuario gerente activo puede conectar una IA.");
    const code = token();
    await pool.query("INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [sha(code), r.params.client_id, String(u.id), r.params.redirect_uri, r.params.code_challenge, new Date(Date.now() + CODE_TTL)]);
    res.redirect(volver(r.params, { code }));
  });

  // ---------- Tokens ----------
  const emitir = async (clientId, userId) => {
    const access = token(), refresh = token();
    await pool.query("INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, expires_at) VALUES ($1,'access',$3,$4,$5), ($2,'refresh',$3,$4,$6)",
      [sha(access), sha(refresh), clientId, userId, new Date(Date.now() + ACCESS_TTL), new Date(Date.now() + REFRESH_TTL)]);
    return { access_token: access, token_type: "Bearer", expires_in: Math.floor(ACCESS_TTL / 1000), refresh_token: refresh, scope: "consultas" };
  };
  const clientDe = (req) => {
    let id = String((req.body || {}).client_id || "");
    const h = String(req.headers.authorization || "");
    if (!id && /^Basic /i.test(h)) { try { id = decodeURIComponent(Buffer.from(h.slice(6), "base64").toString().split(":")[0]); } catch (e) { /* nada */ } }
    return id;
  };
  app.post("/oauth/token", form, express.json({ limit: "50kb" }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    const b = req.body || {};
    const clientId = clientDe(req);
    const fail = (error, d) => res.status(400).json({ error, error_description: d });
    if (b.grant_type === "authorization_code") {
      const { rows } = await pool.query("DELETE FROM oauth_codes WHERE code_hash = $1 RETURNING *", [sha(b.code || "")]);
      const c = rows[0];
      if (!c || new Date(c.expires_at) < new Date()) return fail("invalid_grant", "Código inválido o vencido.");
      if (c.client_id !== clientId) return fail("invalid_grant", "El código es de otra aplicación.");
      if (b.redirect_uri && b.redirect_uri !== c.redirect_uri) return fail("invalid_grant", "redirect_uri no coincide.");
      const challenge = crypto.createHash("sha256").update(String(b.code_verifier || "")).digest("base64url");
      if (!b.code_verifier || challenge !== c.code_challenge) return fail("invalid_grant", "PKCE inválido.");
      return res.json(await emitir(c.client_id, c.user_id));
    }
    if (b.grant_type === "refresh_token") {
      const { rows } = await pool.query("UPDATE oauth_tokens SET revoked = true WHERE token_hash = $1 AND kind = 'refresh' AND NOT revoked AND expires_at > now() RETURNING *", [sha(b.refresh_token || "")]);
      const t = rows[0];
      if (!t || (clientId && t.client_id !== clientId)) return fail("invalid_grant", "Token de renovación inválido o vencido.");
      return res.json(await emitir(t.client_id, t.user_id));
    }
    return fail("unsupported_grant_type", "Solo authorization_code y refresh_token.");
  });
  app.post("/oauth/revoke", form, async (req, res) => {
    await pool.query("UPDATE oauth_tokens SET revoked = true WHERE token_hash = $1", [sha((req.body || {}).token || "")]).catch(() => {});
    res.status(200).end();
  });

  // Quién llama a /mcp (token válido + usuario gerente activo todavía)
  const usuarioDelToken = async (req) => {
    const t = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    if (!t) return null;
    const { rows } = await pool.query(
      `SELECT t.token_hash, t.client_id, u.id, u.username, u.name, u.role, u.is_active FROM oauth_tokens t JOIN users u ON u.id::text = t.user_id
        WHERE t.token_hash = $1 AND t.kind = 'access' AND NOT t.revoked AND t.expires_at > now()`, [sha(t)]);
    const u = rows[0];
    if (!u || !u.is_active || !ROLES_OK.includes(u.role)) return null;
    pool.query("UPDATE oauth_tokens SET last_used_at = now() WHERE token_hash = $1", [u.token_hash]).catch(() => {});
    return u;
  };

  // ---------- Herramientas (solo consultas) ----------
  const tools = buildTools({ pool, loadStateData, computeRemitoStatus });

  const handleRpc = async (msg, user) => {
    const id = msg && msg.id;
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return err(-32600, "Invalid Request");
    if (id === undefined || id === null) return null; // notificación
    switch (msg.method) {
      case "initialize": {
        const pedida = msg.params && msg.params.protocolVersion;
        return ok({
          protocolVersion: PROTOCOLS.includes(pedida) ? pedida : PROTOCOLS[1],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "pare-carrito", title: "Pare Carrito", version: version || "1" },
          instructions: "Sistema de gestión de Pare Carrito SAS (verdulería mayorista, Salta). Montos en pesos argentinos. Fechas AAAA-MM-DD, hora de Salta. Los clientes se identifican por número (ej. 031) o nombre. Herramientas solo de consulta."
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true, openWorldHint: false, title: t.title } })) });
      case "tools/call": {
        const name = msg.params && msg.params.name;
        const t = tools.find((x) => x.name === name);
        if (!t) return err(-32602, "Herramienta desconocida: " + name);
        const args = (msg.params && msg.params.arguments) || {};
        pool.query("INSERT INTO mcp_log (username, client_id, tool, args) VALUES ($1,$2,$3,$4)", [user.username, user.client_id, name, JSON.stringify(args).slice(0, 2000)]).catch(() => {});
        try {
          const out = await t.run(args);
          const text = typeof out === "string" ? out : JSON.stringify(out, null, 1);
          return ok({ content: [{ type: "text", text: text.length > 60000 ? text.slice(0, 60000) + "\n…(recortado: pedí un rango más chico)" : text }], isError: false });
        } catch (e) {
          return ok({ content: [{ type: "text", text: "Error: " + e.message }], isError: true });
        }
      }
      default: return err(-32601, "Método no soportado: " + msg.method);
    }
  };

  app.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
    const user = await usuarioDelToken(req);
    if (!user) {
      return res.status(401).set("WWW-Authenticate", `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource"`).json({ error: "unauthorized" });
    }
    const body = req.body;
    const lista = Array.isArray(body) ? body : [body];
    const respuestas = (await Promise.all(lista.map((m) => handleRpc(m, user)))).filter(Boolean);
    if (!respuestas.length) return res.status(202).end();
    res.json(Array.isArray(body) ? respuestas : respuestas[0]);
  });
  app.get("/mcp", (req, res) => res.status(405).set("Allow", "POST").json({ error: "Usar POST (MCP por HTTP, sin streaming)." }));
  app.delete("/mcp", (req, res) => res.status(405).end());

  // ---------- Conexiones (para Configuración) ----------
  return {
    async listConnections() {
      const { rows } = await pool.query(
        `SELECT c.client_id, c.name, u.username, max(t.created_at) AS desde, max(t.last_used_at) AS ultimo_uso
           FROM oauth_tokens t JOIN oauth_clients c ON c.client_id = t.client_id LEFT JOIN users u ON u.id::text = t.user_id
          WHERE NOT t.revoked AND t.expires_at > now() GROUP BY c.client_id, c.name, u.username ORDER BY max(t.created_at) DESC`);
      const log = await pool.query("SELECT at, username, tool FROM mcp_log ORDER BY at DESC LIMIT 30");
      return { conexiones: rows, consultas: log.rows };
    },
    async revoke(clientId) {
      const r = await pool.query("UPDATE oauth_tokens SET revoked = true WHERE client_id = $1 AND NOT revoked", [String(clientId)]);
      return r.rowCount;
    }
  };
}

function buildTools({ pool, loadStateData, computeRemitoStatus }) {
  const { accountGroup } = require("./remitoStatus");
  const estado = async () => { const s = await loadStateData(); if (!s) throw new Error("Sin datos."); return s.data; };
  const saldoDe = (d, id) => r2((d.saldos || []).filter((e) => e.clientId === id && !e.annulledAt).reduce((t, e) => t + Number(e.amount || 0), 0));
  const clienteNombre = (d, id) => { const c = (d.clients || []).find((x) => x && x.id === id); return c ? c.id + " - " + c.name : id; };
  const buscarCliente = (d, txt) => {
    const t = String(txt || "").trim();
    if (!t) throw new Error("Falta el cliente.");
    const lista = (d.clients || []).filter((c) => c && c.id);
    const num = t.match(/^\d{1,4}$/);
    const porId = lista.find((c) => c.id === t || (num && /^\d+$/.test(c.id) && Number(c.id) === Number(t)));
    if (porId) return porId;
    const n = norm(t);
    const exacto = lista.filter((c) => norm(c.name) === n);
    if (exacto.length === 1) return exacto[0];
    const parcial = lista.filter((c) => norm(c.name).includes(n));
    if (parcial.length === 1) return parcial[0];
    if (parcial.length > 1) throw new Error("Hay varios clientes que coinciden: " + parcial.slice(0, 10).map((c) => c.id + " - " + c.name).join("; ") + ". Indicá el número.");
    throw new Error("No encontré el cliente \"" + t + "\".");
  };
  const rango = (a) => {
    const h = hoySalta();
    let desde = isoOk(a.desde) ? a.desde : isoOk(a.fecha) ? a.fecha : h;
    let hasta = isoOk(a.hasta) ? a.hasta : isoOk(a.fecha) ? a.fecha : desde;
    if (hasta < desde) [desde, hasta] = [hasta, desde];
    if (Date.parse(hasta) - Date.parse(desde) > 400 * 86400000) throw new Error("Rango muy largo (máximo ~13 meses).");
    return { desde, hasta };
  };
  const activos = (o) => o && !o.exampleOnly && !o.deletedAt && !["cancelado", "anulado"].includes(o.status);
  const fechaProps = { fecha: { type: "string", description: "Un día, AAAA-MM-DD (hora de Salta). Por defecto hoy." }, desde: { type: "string", description: "Desde, AAAA-MM-DD" }, hasta: { type: "string", description: "Hasta, AAAA-MM-DD" } };

  return [
    {
      name: "resumen_general", title: "Resumen general",
      description: "Resumen del negocio hoy: pedidos y ventas de hoy y de mañana, total adeudado por clientes, deuda con proveedores y saldo de cajas.",
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const d = await estado();
        const h = hoySalta(), m = addDays(h, 1);
        const del = (f) => (d.orders || []).filter((o) => activos(o) && o.date === f);
        const deudaCli = (d.clients || []).reduce((t, c) => t + Math.max(0, saldoDe(d, c.id)), 0);
        const prov = {};
        (d.providerLedger || []).forEach((e) => { prov[e.providerId] = (prov[e.providerId] || 0) + Number(e.amount || 0); });
        const cajas = {};
        (d.caja || []).forEach((e) => { const b = e.cashBoxId || "cash-general"; cajas[b] = r2((cajas[b] || 0) + Number(e.amountIngreso || 0) - Number(e.amountEgreso || 0)); });
        return { hoy: h, pedidosHoy: del(h).length, ventasHoy: r2(del(h).reduce((t, o) => t + Number(o.totalAmount || 0), 0)), pedidosManana: del(m).length, ventasManana: r2(del(m).reduce((t, o) => t + Number(o.totalAmount || 0), 0)), deudaTotalClientes: r2(deudaCli), deudaConProveedores: r2(Object.values(prov).reduce((t, v) => t + Math.max(0, v), 0)), cajas };
      }
    },
    {
      name: "buscar_clientes", title: "Buscar clientes",
      description: "Busca clientes por número, nombre o teléfono. Devuelve número, nombre, teléfonos, dirección y saldo actual (positivo = nos debe).",
      inputSchema: { type: "object", properties: { texto: { type: "string", description: "Número, parte del nombre o del teléfono. Vacío = todos." } } },
      run: async (a) => {
        const d = await estado();
        const n = norm(a.texto), dig = String(a.texto || "").replace(/\D/g, "");
        return (d.clients || []).filter((c) => c && c.id && (!n || norm(c.id + " " + c.name).includes(n) || (dig.length >= 4 && [c.phone].concat(c.phones || []).some((p) => String(p || "").replace(/\D/g, "").includes(dig)))))
          .slice(0, 100).map((c) => ({ numero: c.id, nombre: c.name, activo: c.isActive !== false, telefonos: [c.phone].concat(c.phones || []).filter(Boolean), direccion: c.address || "", saldo: saldoDe(d, c.id) }));
      }
    },
    {
      name: "estado_cuenta_cliente", title: "Estado de cuenta de un cliente",
      description: "Saldo de un cliente, sus remitos sin pagar o parciales (y los 'salteados': sin pagar pero con remitos posteriores pagados) y sus últimos movimientos de cuenta corriente.",
      inputSchema: { type: "object", properties: { cliente: { type: "string", description: "Número (ej. 031) o nombre del cliente" }, movimientos: { type: "number", description: "Cuántos movimientos recientes (por defecto 15)" } }, required: ["cliente"] },
      run: async (a) => {
        const d = await estado();
        const c = buscarCliente(d, a.cliente);
        const st = computeRemitoStatus(d, c.id);
        const ids = st.grupo ? st.grupo.cuentas.map((x) => x.id) : [c.id];
        const movs = (d.saldos || []).filter((e) => ids.includes(e.clientId) && !e.annulledAt).sort((x, y) => String(x.date).localeCompare(String(y.date))).slice(-Math.min(100, Number(a.movimientos) || 15));
        return {
          cliente: c.id + " - " + c.name, saldo: saldoDe(d, c.id),
          cuentaAgrupada: st.grupo ? { titular: clienteNombre(d, st.grupo.titular), saldoDelGrupo: r2(st.saldo), cuentas: st.grupo.cuentas.map((x) => ({ cliente: x.id + " - " + x.name, saldo: x.saldo, deudaPorRemitos: x.deuda })) } : undefined,
          deudaPorRemitos: st.deuda, remitosSalteados: st.salteados,
          remitosPendientes: st.items.filter((it) => it.estado !== "pagado").map((it) => ({ remito: it.tipo === "cargo" ? it.descripcion : it.id, cliente: st.grupo ? it.clientId : undefined, fecha: it.date, total: it.total, falta: it.pendiente, estado: it.estado, salteado: it.salteado })),
          ultimosMovimientos: movs.map((e) => ({ fecha: e.date, cliente: st.grupo ? e.clientId : undefined, tipo: e.type, descripcion: e.description, monto: r2(e.amount) }))
        };
      }
    },
    {
      name: "clientes_con_deuda", title: "Clientes con deuda",
      description: "Lista de clientes ordenados por lo que deben (saldo positivo), con la cantidad de remitos sin pagar y salteados. Las cuentas agrupadas (un cliente que paga lo de otros) salen sumadas en una fila.",
      inputSchema: { type: "object", properties: { minimo: { type: "number", description: "Deuda mínima a mostrar (por defecto 1)" }, limite: { type: "number", description: "Máximo de clientes (por defecto 30)" } } },
      run: async (a) => {
        const d = await estado();
        const min = Number(a.minimo) || 1;
        // Las cuentas agrupadas (un cliente que paga lo de otros) salen como una sola fila.
        const vistos = new Set();
        const filas = [];
        (d.clients || []).filter((c) => c && c.id).forEach((c) => {
          const g = accountGroup(d, c.id);
          if (vistos.has(g.root)) return;
          vistos.add(g.root);
          const saldo = r2(g.ids.reduce((t, id) => t + saldoDe(d, id), 0));
          if (saldo >= min) filas.push({ g, saldo });
        });
        return filas.sort((x, y) => y.saldo - x.saldo).slice(0, Math.min(200, Number(a.limite) || 30)).map(({ g, saldo }) => {
          const st = computeRemitoStatus(d, g.root);
          return { cliente: clienteNombre(d, g.root) + (g.ids.length > 1 ? " (cuenta agrupada: " + g.ids.slice(1).map((id) => clienteNombre(d, id)).join(", ") + ")" : ""), saldo, remitosSinPagar: st.items.filter((it) => it.estado !== "pagado").length, salteados: st.salteados };
        });
      }
    },
    {
      name: "pedidos", title: "Pedidos",
      description: "Pedidos de un día o rango (por fecha de entrega), opcionalmente de un cliente, con productos, cantidades, precios y total.",
      inputSchema: { type: "object", properties: { ...fechaProps, cliente: { type: "string", description: "Número o nombre del cliente (opcional)" }, detalle: { type: "boolean", description: "Incluir los productos de cada pedido (por defecto sí si es un solo día)" } } },
      run: async (a) => {
        const d = await estado();
        const { desde, hasta } = rango(a);
        const c = a.cliente ? buscarCliente(d, a.cliente) : null;
        const lista = (d.orders || []).filter((o) => activos(o) && o.date >= desde && o.date <= hasta && (!c || o.clientId === c.id)).sort((x, y) => String(x.date).localeCompare(String(y.date)) || String(x.clientId).localeCompare(String(y.clientId)));
        const det = a.detalle !== undefined ? !!a.detalle : desde === hasta || !!c;
        return { desde, hasta, cantidad: lista.length, total: r2(lista.reduce((t, o) => t + Number(o.totalAmount || 0), 0)),
          pedidos: lista.slice(0, 300).map((o) => ({ id: o.id, fecha: o.date, cliente: clienteNombre(d, o.clientId), estado: o.status, total: r2(o.totalAmount), ...(det ? { productos: (o.items || []).map((it) => ({ producto: it.productName, cantidad: it.quantity, unidad: it.unitType, precio: r2(it.unitPrice), subtotal: r2(it.subtotal), nota: it.note || undefined })) } : {}) })) };
      }
    },
    {
      name: "ventas", title: "Ventas",
      description: "Ventas de un rango agrupadas por producto, cliente o día: cantidades e importes (de los pedidos no anulados).",
      inputSchema: { type: "object", properties: { ...fechaProps, agrupar: { type: "string", enum: ["producto", "cliente", "dia"], description: "Cómo agrupar (por defecto producto)" }, limite: { type: "number", description: "Máximo de filas (por defecto 50)" } } },
      run: async (a) => {
        const d = await estado();
        const { desde, hasta } = rango(a);
        const g = ["producto", "cliente", "dia"].includes(a.agrupar) ? a.agrupar : "producto";
        const filas = {};
        let total = 0;
        (d.orders || []).filter((o) => activos(o) && o.date >= desde && o.date <= hasta).forEach((o) => {
          if (g === "producto") (o.items || []).forEach((it) => { const k = it.productName + " (" + (it.unitType || "") + ")"; const f = filas[k] || (filas[k] = { clave: k, cantidad: 0, importe: 0 }); f.cantidad += Number(it.quantity || 0); f.importe += Number(it.subtotal || 0); total += Number(it.subtotal || 0); });
          else { const k = g === "cliente" ? clienteNombre(d, o.clientId) : o.date; const f = filas[k] || (filas[k] = { clave: k, pedidos: 0, importe: 0 }); f.pedidos += 1; f.importe += Number(o.totalAmount || 0); total += Number(o.totalAmount || 0); }
        });
        const lista = Object.values(filas).map((f) => ({ ...f, importe: r2(f.importe), ...(f.cantidad !== undefined ? { cantidad: r2(f.cantidad) } : {}) }))
          .sort((x, y) => g === "dia" ? String(x.clave).localeCompare(String(y.clave)) : y.importe - x.importe);
        return { desde, hasta, agrupado: g, total: r2(total), filas: lista.slice(0, Math.min(500, Number(a.limite) || 50)) };
      }
    },
    {
      name: "productos_precios", title: "Productos y precios",
      description: "Productos con unidad, costo, precio de lista y margen, y a quién está asignada la compra.",
      inputSchema: { type: "object", properties: { texto: { type: "string", description: "Parte del nombre (vacío = todos los activos)" } } },
      run: async (a) => {
        const d = await estado();
        const n = norm(a.texto);
        const prov = (id) => { const p = (d.providers || []).find((x) => x.id === id); return p ? p.name : ""; };
        const usr = (id) => { const u = (d.users || []).find((x) => x.id === id); return u ? u.name : ""; };
        return (d.products || []).filter((p) => p && p.isActive !== false && (!n || norm(p.name).includes(n))).slice(0, 300).map((p) => {
          const rec = (d.prices || {})[p.id] || {};
          const costo = Number(rec.cost) > 0 ? Number(rec.cost) : Number(p.baseCost || 0);
          const precio = rec.price != null ? Number(rec.price) : Number(p.salePrice || 0);
          return { producto: p.name, unidad: p.unitType, costo: r2(costo), precio: r2(precio), margenPct: costo > 0 ? r2((precio / costo - 1) * 100) : null, precioMercado: rec.marketPrice != null ? r2(rec.marketPrice) : undefined, asignadoA: p.assignedToType === "provider" ? prov(p.assignedToId) : p.assignedToType === "employee" ? usr(p.assignedToId) : "" };
        });
      }
    },
    {
      name: "pagos", title: "Pagos de clientes",
      description: "Pagos recibidos de clientes en un rango (fecha, cliente, monto, medio, quién lo cargó y notas).",
      inputSchema: { type: "object", properties: { ...fechaProps, cliente: { type: "string", description: "Número o nombre del cliente (opcional)" } } },
      run: async (a) => {
        const d = await estado();
        const { desde, hasta } = rango(a);
        const c = a.cliente ? buscarCliente(d, a.cliente) : null;
        const lista = (d.payments || []).filter((p) => p && p.status !== "anulado" && String(p.date || "") >= desde && String(p.date || "") <= hasta && (!c || p.clientId === c.id)).sort((x, y) => String(x.date).localeCompare(String(y.date)));
        return { desde, hasta, cantidad: lista.length, total: r2(lista.reduce((t, p) => t + Number(p.amount || 0), 0)),
          pagos: lista.slice(0, 500).map((p) => ({ id: p.id, fecha: p.date, cliente: clienteNombre(d, p.clientId), monto: r2(p.amount), medio: p.method, cargadoPor: p.bankMovementId ? "resumen del banco" : p.receiptId ? "comprobante de WhatsApp" : (p.recordedBy || p.receivedByName || ""), notas: p.notes || "" })) };
      }
    },
    {
      name: "compras", title: "Compras y gastos",
      description: "Compras de mercadería (con el detalle de cada producto), pagos a proveedores, fletes y otros gastos de un rango, con totales separados. Con agrupar='producto' devuelve cuánto se compró de cada producto y a qué costo promedio.",
      inputSchema: { type: "object", properties: { ...fechaProps, texto: { type: "string", description: "Filtrar por proveedor, producto o descripción (opcional)" }, agrupar: { type: "string", enum: ["registro", "producto"], description: "registro (por defecto) o producto" } } },
      run: async (a) => {
        const d = await estado();
        const { desde, hasta } = rango(a);
        const n = norm(a.texto);
        const tipoDe = (p) => p.expenseType === "provider_payment" ? "pago a proveedor" : p.expenseType === "freight" ? "flete" : p.expenseType === "other_expense" ? "gasto" : p.expenseType === "cash_movement" ? "movimiento de caja" : p.expenseType === "market_price" ? "precio de mercado" : "mercaderia";
        const itemsDe = (p) => Array.isArray(p.items) && p.items.length ? p.items : p.productId || p.productName ? [{ productName: p.productName, quantity: p.quantity, unitCost: p.unitCost, totalCost: p.totalCost, unitType: p.unitType }] : [];
        const lista = (d.purchases || []).filter((p) => p && !p.deletedAt && p.status !== "anulado" && String(p.date || "") >= desde && String(p.date || "") <= hasta)
          .filter((p) => !n || norm([p.providerName, p.productName, p.description].concat(itemsDe(p).map((i) => i.productName)).join(" ")).includes(n));
        const totales = {};
        lista.forEach((p) => { const t = tipoDe(p); totales[t] = r2((totales[t] || 0) + Number(p.totalCost || 0)); });
        if (a.agrupar === "producto") {
          const prod = {};
          lista.filter((p) => tipoDe(p) === "mercaderia").forEach((p) => itemsDe(p).forEach((i) => {
            const k = (i.productName || "(sin producto)") + (i.unitType ? " (" + i.unitType + ")" : "");
            const f = prod[k] || (prod[k] = { producto: k, cantidad: 0, total: 0 });
            f.cantidad += Number(i.quantity || 0); f.total += Number(i.totalCost != null ? i.totalCost : Number(i.quantity || 0) * Number(i.unitCost || 0));
          }));
          return { desde, hasta, totales, productos: Object.values(prod).map((f) => ({ ...f, cantidad: r2(f.cantidad), total: r2(f.total), costoPromedio: f.cantidad ? r2(f.total / f.cantidad) : null })).sort((x, y) => y.total - x.total).slice(0, 300) };
        }
        return { desde, hasta, totales, registros: lista.slice(0, 400).map((p) => ({ fecha: p.date, tipo: tipoDe(p), proveedor: p.providerName || "", descripcion: p.description || "", total: r2(p.totalCost), productos: itemsDe(p).map((i) => ({ producto: i.productName, cantidad: i.quantity, unidad: i.unitType || undefined, costoUnitario: r2(i.unitCost), total: r2(i.totalCost != null ? i.totalCost : Number(i.quantity || 0) * Number(i.unitCost || 0)) })) })) };
      }
    },
    {
      name: "cajas", title: "Cajas",
      description: "Saldo de cada caja (general, banco y la de efectivo de cada usuario, con el nombre del usuario) y, si se indica la caja, sus movimientos de un rango.",
      inputSchema: { type: "object", properties: { caja: { type: "string", description: "Id de la caja (ej. cash-user-USR-006) o nombre del usuario (opcional)" }, ...fechaProps } },
      run: async (a) => {
        const d = await estado();
        const nombre = (id) => { if (String(id).startsWith("cash-user-")) { const u = (d.users || []).find((x) => x && "cash-user-" + x.id === id); return u ? "Efectivo de " + u.name + " (" + u.role + ")" : "Efectivo de usuario " + id.slice(10); } const b = (d.cashBoxes || []).find((x) => x && x.id === id); return b ? b.name : id === "cash-banco" ? "Banco" : id === "cash-general" ? "General" : id; };
        const caja = (e) => e.cashBoxId || "cash-general";
        const saldos = {};
        (d.caja || []).forEach((e) => { const c = caja(e); saldos[c] = r2((saldos[c] || 0) + Number(e.amountIngreso || 0) - Number(e.amountEgreso || 0)); });
        const res = { cajas: Object.entries(saldos).map(([id, saldo]) => ({ id, nombre: nombre(id), saldo })) };
        if (a.caja) {
          const t = norm(a.caja);
          const id = Object.keys(saldos).find((x) => x === a.caja) || Object.keys(saldos).find((x) => norm(nombre(x)).includes(t));
          if (!id) throw new Error("No encontré esa caja.");
          const { desde, hasta } = rango(a.desde || a.fecha ? a : { desde: addDays(hoySalta(), -30), hasta: hoySalta() });
          const movs = (d.caja || []).filter((e) => caja(e) === id && String(e.date || "") >= desde && String(e.date || "") <= hasta).sort((x, y) => String(x.date).localeCompare(String(y.date)));
          res.caja = { id, nombre: nombre(id), desde, hasta, ingresos: r2(movs.reduce((s2, e) => s2 + Number(e.amountIngreso || 0), 0)), egresos: r2(movs.reduce((s2, e) => s2 + Number(e.amountEgreso || 0), 0)),
            movimientos: movs.slice(-300).map((e) => ({ fecha: e.date, tipo: e.type, descripcion: e.description || "", ingreso: r2(e.amountIngreso), egreso: r2(e.amountEgreso), relacionado: e.relatedEntityId || "" })) };
        }
        return res;
      }
    },
    {
      name: "deuda_del_periodo", title: "Deuda generada en un período",
      description: "Por cliente (las cuentas agrupadas juntas): cuánto se le vendió y cuánto pagó en un rango (por fecha del pedido y del pago), y la diferencia (deuda que se sumó en ese período).",
      inputSchema: { type: "object", properties: { ...fechaProps } },
      run: async (a) => {
        const d = await estado();
        const { desde, hasta } = rango(a);
        const fila = {};
        const f = (id0) => { const g = accountGroup(d, id0); const id = g.root; return fila[id] || (fila[id] = { cliente: clienteNombre(d, id) + (g.ids.length > 1 ? " (cuenta agrupada: " + g.ids.slice(1).map((x) => clienteNombre(d, x)).join(", ") + ")" : ""), vendido: 0, pagado: 0 }); };
        (d.orders || []).filter((o) => activos(o) && o.date >= desde && o.date <= hasta).forEach((o) => { f(o.clientId).vendido += Number(o.totalAmount || 0); });
        (d.payments || []).filter((p) => p && p.status !== "anulado" && String(p.date || "") >= desde && String(p.date || "") <= hasta).forEach((p) => { f(p.clientId).pagado += Number(p.amount || 0); });
        const lista = Object.values(fila).map((x) => ({ ...x, vendido: r2(x.vendido), pagado: r2(x.pagado), diferencia: r2(x.vendido - x.pagado) })).sort((x, y) => y.diferencia - x.diferencia);
        return { desde, hasta, vendido: r2(lista.reduce((s2, x) => s2 + x.vendido, 0)), pagado: r2(lista.reduce((s2, x) => s2 + x.pagado, 0)), clientes: lista };
      }
    },
    {
      name: "comprobantes_whatsapp", title: "Comprobantes de transferencia por WhatsApp",
      description: "Comprobantes que llegaron por WhatsApp y qué pasó con cada uno: registrado (con el pago), pendiente de revisar (y por qué), descartado o no era comprobante. Filtrable por cliente, estado y días.",
      inputSchema: { type: "object", properties: { cliente: { type: "string", description: "Número o nombre del cliente (opcional)" }, estado: { type: "string", enum: ["todos", "pendiente", "registrado", "descartado", "no_es"], description: "Por defecto todos" }, dias: { type: "number", description: "Últimos N días (por defecto 30)" } } },
      run: async (a) => {
        const d = await estado();
        const c = a.cliente ? buscarCliente(d, a.cliente) : null;
        const dias = Math.min(400, Math.max(1, Number(a.dias) || 30));
        const params = [String(dias)];
        let where = "COALESCE(msg_ts, created_at) > now() - ($1 || ' days')::interval";
        if (a.estado && a.estado !== "todos") { params.push(a.estado); where += " AND status = $" + params.length; }
        const { rows } = await pool.query(`SELECT r.id, r.status, r.client_id, r.phone, r.chat_id, r.sender_name, r.note, r.dup_of, r.payment_id, r.historic, r.ai, to_char(COALESCE(r.msg_ts, r.created_at) AT TIME ZONE 'America/Argentina/Salta', 'YYYY-MM-DD HH24:MI') AS llego,
          (SELECT chat_name FROM whatsapp_archive w WHERE w.chat_id = r.chat_id AND COALESCE(w.chat_name,'') <> '' ORDER BY ts DESC LIMIT 1) AS chat_name
          FROM wa_receipts r WHERE ${where} ORDER BY COALESCE(r.msg_ts, r.created_at) DESC LIMIT 400`, params);
        const tel8 = (x) => String(x || "").replace(/\D/g, "").slice(-8);
        const clienteDe = (r) => {
          if (r.client_id) return r.client_id;
          const chat = String(r.chat_id || "");
          const g = chat.endsWith("@g.us") ? (d.clients || []).find((x) => (x.waGroups || []).includes(chat)) : null;
          if (g) return g.id;
          const t = tel8(r.phone || chat);
          const p = t.length === 8 ? (d.clients || []).find((x) => [x.phone].concat(x.phones || []).some((ph) => tel8(ph) === t)) : null;
          if (p) return p.id;
          const k = String(r.chat_name || "").match(/^\s*(\d{1,4})\s*[)\-.:]/);
          const n2 = k ? (d.clients || []).find((x) => /^\d+$/.test(String(x.id)) && Number(x.id) === Number(k[1])) : null;
          return n2 ? n2.id : "";
        };
        return rows.map((r) => ({ ...r, cliente_id: clienteDe(r) })).filter((r) => !c || r.cliente_id === c.id).slice(0, 200).map((r) => {
          const ai = r.ai || {};
          const motivos = [r.note, r.dup_of ? "nº de operación repetido (#" + r.dup_of + ")" : "", ai.confianza && ai.confianza !== "alta" ? "la IA no está segura (" + ai.confianza + ")" : "", !r.cliente_id ? "sin cliente vinculado" : ""].filter(Boolean);
          return { llego: r.llego, chat: r.chat_name || r.sender_name || r.chat_id, cliente: r.cliente_id ? clienteNombre(d, r.cliente_id) : "", estado: r.status, monto: ai.monto != null ? r2(ai.monto) : null, fechaComprobante: ai.fecha || null, banco: ai.banco || null, de: ai.origen_nombre || null, operacion: ai.operacion || null, pago: r.payment_id || null, viejo: r.historic || undefined, motivos: r.status === "pendiente" ? motivos : undefined };
        });
      }
    },
    {
      name: "movimientos_banco", title: "Movimientos de los resúmenes del banco",
      description: "Créditos de los resúmenes bancarios subidos: pendientes (sin registrar), registrados (con su pago) o descartados. Filtrable por texto y fechas.",
      inputSchema: { type: "object", properties: { ...fechaProps, estado: { type: "string", enum: ["todos", "pendiente", "registrado", "descartado"], description: "Por defecto todos" }, texto: { type: "string", description: "Parte de la descripción (ej. PISTACCHIO)" } } },
      run: async (a) => {
        const { desde, hasta } = rango(a.desde || a.fecha ? a : { desde: addDays(hoySalta(), -60), hasta: hoySalta() });
        const params = [desde, hasta];
        let where = "fecha BETWEEN $1::date AND $2::date";
        if (a.estado && a.estado !== "todos") { params.push(a.estado); where += " AND status = $" + params.length; }
        if (a.texto) { params.push("%" + a.texto + "%"); where += " AND descripcion ILIKE $" + params.length; }
        const { rows } = await pool.query(`SELECT fecha::text AS fecha, account AS cuenta, monto::float AS monto, descripcion, status AS estado, client_id AS cliente, payment_id AS pago FROM bank_movements WHERE ${where} ORDER BY fecha DESC LIMIT 400`, params);
        return { desde, hasta, cantidad: rows.length, total: r2(rows.reduce((s2, r) => s2 + r.monto, 0)), movimientos: rows };
      }
    },
    {
      name: "deuda_proveedores", title: "Deuda con proveedores",
      description: "Saldo que se le debe a cada proveedor.",
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        const d = await estado();
        const deuda = {};
        (d.providerLedger || []).forEach((e) => { deuda[e.providerId] = (deuda[e.providerId] || 0) + Number(e.amount || 0); });
        return (d.providers || []).filter((p) => p && p.isActive !== false).map((p) => ({ proveedor: p.name, saldo: r2(deuda[p.id] || 0) })).sort((x, y) => y.saldo - x.saldo);
      }
    },
    {
      name: "actividad_empleados", title: "Actividad de empleados",
      description: "A qué hora empezó a trabajar cada usuario (primer movimiento desde las 5 de la mañana), último movimiento y cantidad de cambios, por día.",
      inputSchema: { type: "object", properties: { ...fechaProps } },
      run: async (a) => {
        const { desde, hasta } = rango(a);
        const { rows } = await pool.query(
          `SELECT applied_by AS usuario, (applied_at AT TIME ZONE 'America/Argentina/Salta')::date::text AS dia,
                  to_char(min(applied_at) FILTER (WHERE extract(hour FROM applied_at AT TIME ZONE 'America/Argentina/Salta') >= 5) AT TIME ZONE 'America/Argentina/Salta', 'HH24:MI') AS primero,
                  to_char(max(applied_at) AT TIME ZONE 'America/Argentina/Salta', 'HH24:MI') AS ultimo, count(*)::int AS cambios
             FROM state_operations WHERE applied_at >= ($1::text::date + interval '3 hours') AND applied_at < ($2::text::date + interval '1 day 3 hours') AND applied_by IS NOT NULL AND applied_by NOT LIKE 'carga-automatica%'
            GROUP BY 1, 2 ORDER BY 2, 3`, [desde, hasta]);
        return { desde, hasta, filas: rows };
      }
    },
    {
      name: "buscar_mensajes_whatsapp", title: "Buscar mensajes de WhatsApp",
      description: "Busca en el archivo de mensajes del WhatsApp vinculado (últimos 90 días) por texto o por chat/cliente.",
      inputSchema: { type: "object", properties: { texto: { type: "string", description: "Texto a buscar (opcional)" }, chat: { type: "string", description: "Nombre del chat o teléfono (opcional)" }, dias: { type: "number", description: "Últimos N días (por defecto 7)" } } },
      run: async (a) => {
        if (!a.texto && !a.chat) throw new Error("Indicá un texto o un chat.");
        const dias = Math.min(90, Math.max(1, Number(a.dias) || 7));
        const params = [String(dias)];
        let where = "ts > now() - ($1 || ' days')::interval";
        if (a.texto) { params.push("%" + a.texto + "%"); where += " AND text ILIKE $" + params.length; }
        if (a.chat) { params.push("%" + a.chat + "%"); where += " AND (chat_name ILIKE $" + params.length + " OR chat_id ILIKE $" + params.length + ")"; }
        const { rows } = await pool.query(`SELECT chat_name, chat_id, is_group, sender_name, from_me, text, to_char(ts AT TIME ZONE 'America/Argentina/Salta', 'YYYY-MM-DD HH24:MI') AS hora FROM whatsapp_archive WHERE ${where} ORDER BY ts DESC LIMIT 200`, params);
        return rows.map((r) => ({ hora: r.hora, chat: r.chat_name || r.chat_id, de: r.from_me ? "nosotros" : r.sender_name || "", texto: r.text }));
      }
    }
  ];
}

module.exports = { installMcp };
