"use strict";

// WhatsApp vinculado como dispositivo (como WhatsApp Web, con codigo QR), para recibir pedidos en un
// numero comun mientras Meta no aprueba la API oficial. NO es oficial: WhatsApp puede bloquear el
// numero si detecta un bot, por eso solo se contesta a quien manda un pedido (ver inboxFlow.js) y
// con una pausa antes de cada respuesta.

const fs = require("fs");
const path = require("path");

const DIR = process.env.WA_LINKED_DIR || path.join(__dirname, "..", "data", "wa-linked");
const JIDS_FILE = path.join(path.dirname(DIR), "wa-linked-jids.json");
const ENABLED_FILE = path.join(path.dirname(DIR), "wa-linked-enabled");
// "Solo recibir": el sistema no manda NINGUN mensaje por este WhatsApp (menor riesgo de bloqueo). Los
// pedidos igual entran a la bandeja y todo se archiva. Prendido salvo que el gerente lo apague.
const SENDING_FILE = path.join(path.dirname(DIR), "wa-linked-send-enabled");
// "Buscar comprobantes viejos": al volver a vincular, WhatsApp manda el historial con las fotos. Si
// esta prendido, las fotos y PDF de los ultimos N dias se bajan y se mandan a leer (de a una).
const HISTORY_FILE = path.join(path.dirname(DIR), "wa-history-receipts.json");
let historyCfg = null;
try { historyCfg = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")); } catch (e) { historyCfg = null; }
const historyStats = { encolados: 0, procesados: 0, errores: 0, excluidos: 0, ultimoError: "" };
let historyQueue = [];
let historyRunning = false;
// La fila se guarda en disco: si el bot se reinicia (por ejemplo al publicar una version) sigue
// donde quedo. Antes estaba solo en memoria y un reinicio la perdia.
const HISTORY_QUEUE_FILE = path.join(path.dirname(DIR), "wa-history-queue.json");
let historySaveTimer = null;
function saveHistoryQueue() {
  clearTimeout(historySaveTimer);
  historySaveTimer = setTimeout(() => {
    try {
      const rep = Baileys && Baileys.BufferJSON ? Baileys.BufferJSON.replacer : undefined;
      fs.writeFileSync(HISTORY_QUEUE_FILE, JSON.stringify({ stats: historyStats, queue: historyQueue }, rep));
    } catch (e) { /* se reintenta en el proximo cambio */ }
  }, 3000);
}
function loadHistoryQueue() {
  try {
    const rev = Baileys && Baileys.BufferJSON ? Baileys.BufferJSON.reviver : undefined;
    const j = JSON.parse(fs.readFileSync(HISTORY_QUEUE_FILE, "utf8"), rev);
    if (Array.isArray(j.queue) && j.queue.length && !historyQueue.length) {
      historyQueue = j.queue;
      Object.assign(historyStats, j.stats || {});
    }
  } catch (e) { /* sin fila guardada */ }
}
// Chats que no se leen (Configuracion -> "No leer las fotos de estos chats"): se saltean antes de
// bajar la foto. La lista la da el servidor.
let excludedChats = [];
let excludedFetcher = null;
function setExcludedFetcher(fn) {
  excludedFetcher = fn;
  const traer = () => Promise.resolve(fn()).then((l) => { if (Array.isArray(l)) excludedChats = l.map(String); }).catch(() => {});
  traer();
  setInterval(traer, 5 * 60 * 1000);
}
function chatExcluded(jid, phone) {
  const tel = digits(phone || "");
  return excludedChats.some((c) => c && (c === jid || (tel.length >= 8 && !c.endsWith("@g.us") && digits(c).slice(-8) === tel.slice(-8))));
}
function setHistoryReceipts(days) {
  fs.mkdirSync(path.dirname(DIR), { recursive: true });
  if (!days) { historyCfg = null; try { fs.unlinkSync(HISTORY_FILE); } catch (e) { /* ya estaba */ } return historyStatus(); }
  historyCfg = { desde: Date.now() - Number(days) * 86400000, hasta: Date.now(), dias: Number(days), armadoAt: new Date().toISOString() };
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(historyCfg));
  Object.assign(historyStats, { encolados: 0, procesados: 0, errores: 0, ultimoError: "" });
  return historyStatus();
}
function historyStatus() {
  return { activo: !!historyCfg, dias: historyCfg ? historyCfg.dias : 0, armadoAt: historyCfg ? historyCfg.armadoAt : "", pendientes: historyQueue.length, ...historyStats };
}
function queueHistoryImage(m) {
  if (!historyCfg || !onImage) return;
  const key = m && m.key || {};
  const jid = String(key.remoteJid || "");
  if (key.fromMe || !jid || /@(broadcast|newsletter)$/.test(jid)) return;
  const ts = Number(m.messageTimestamp && m.messageTimestamp.low != null ? m.messageTimestamp.low : m.messageTimestamp || 0) * 1000;
  if (!ts || ts < historyCfg.desde || ts > historyCfg.hasta) return;
  const msg = m.message || {};
  const inner = innerOf(msg);
  const doc = inner.documentMessage || (inner.documentWithCaptionMessage && inner.documentWithCaptionMessage.message && inner.documentWithCaptionMessage.message.documentMessage);
  if (!inner.imageMessage && !(doc && /^(image\/|application\/pdf)/.test(doc.mimetype || ""))) return;
  if (chatExcluded(jid, jid.endsWith("@g.us") ? "" : phoneOf(jid, key))) { historyStats.excluidos += 1; return; }
  // Primero los chats con personas (clientes), los grupos al final.
  if (jid.endsWith("@g.us")) historyQueue.push(m); else historyQueue.splice(historyQueue.findIndex((x) => String((x.key || {}).remoteJid || "").endsWith("@g.us")) >>> 0, 0, m);
  historyStats.encolados += 1;
  saveHistoryQueue();
  if (!historyRunning) runHistoryQueue();
}
async function runHistoryQueue() {
  if (historyRunning) return;
  historyRunning = true;
  while (historyQueue.length) {
    if (!sock || info.status !== "conectado") break; // sin conexion: sigue al reconectar
    const m = historyQueue[0];
    const key = m.key || {};
    const jid = String(key.remoteJid || "");
    try {
      if (chatExcluded(jid, jid.endsWith("@g.us") ? "" : phoneOf(jid, key))) historyStats.excluidos += 1;
      else { await handleImage(m, jid, key, { historico: true }); historyStats.procesados += 1; }
    } catch (e) {
      historyStats.errores += 1;
      historyStats.ultimoError = e.message;
    }
    historyQueue.shift();
    saveHistoryQueue();
    await new Promise((r) => setTimeout(r, 1500));
  }
  historyRunning = false;
}

function receiveOnly() {
  return !fs.existsSync(SENDING_FILE);
}

function setReceiveOnly(value) {
  fs.mkdirSync(path.dirname(DIR), { recursive: true });
  if (value) { try { fs.unlinkSync(SENDING_FILE); } catch (e) { /* ya estaba */ } }
  else fs.writeFileSync(SENDING_FILE, new Date().toISOString());
  console.log("WhatsApp vinculado: solo recibir " + (value ? "PRENDIDO" : "apagado (puede contestar)") + ".");
  return status();
}

const info = { status: "apagado", qr: "", qrAt: 0, me: "", connectedAt: "", lastError: "" };
let sock = null;
let connecting = false;
let onMessage = null;
let onImage = null;
let Baileys = null;
let jids = {};
try { jids = JSON.parse(fs.readFileSync(JIDS_FILE, "utf8")) || {}; } catch (e) { jids = {}; }

// Contactos de la agenda del celular vinculado (nombre como esta guardado). Se usan solo cuando el
// gerente pide vincular telefonos a clientes; se guardan en el servidor propio para no perderlos al
// reiniciar el bot.
const CONTACTS_FILE = path.join(path.dirname(DIR), "wa-linked-contacts.json");
let contacts = {};
try { contacts = JSON.parse(fs.readFileSync(CONTACTS_FILE, "utf8")) || {}; } catch (e) { contacts = {}; }
let contactsTimer = null;
// WhatsApp a veces oculta el numero de un contacto detras de un identificador (@lid). Cuando el contacto
// o un mensaje traen las dos cosas, se guarda la equivalencia para usar el numero real.
const LIDS_FILE = path.join(path.dirname(DIR), "wa-linked-lids.json");
let lids = {};
try { lids = JSON.parse(fs.readFileSync(LIDS_FILE, "utf8")) || {}; } catch (e) { lids = {}; }
let lidsTimer = null;
function rememberLid(lidJid, phoneJid) {
  const l = digits(lidJid), ph = digits(phoneJid);
  if (!l || !ph || !String(phoneJid).endsWith("@s.whatsapp.net") || lids[l] === ph) return;
  lids[l] = ph;
  clearTimeout(lidsTimer);
  lidsTimer = setTimeout(() => { try { fs.writeFileSync(LIDS_FILE, JSON.stringify(lids)); } catch (e) { /* se recalcula */ } }, 2000);
}

// Numero real de un chat: si es un @lid, el que manda el mensaje o el de la tabla de equivalencias.
function phoneOf(jid, key) {
  const j = String(jid || "");
  if (!j.endsWith("@lid")) return digits(j);
  const alt = key && (key.senderPn || key.remoteJidAlt || key.participantPn || key.participantAlt);
  if (alt && String(alt).endsWith("@s.whatsapp.net")) { rememberLid(j, alt); return digits(alt); }
  return lids[digits(j)] || digits(j);
}

function addContacts(list) {
  let cambio = false;
  for (const c of list || []) {
    if (!c || !c.id) continue;
    const id = String(c.id);
    // La libreria 7 trae el numero en "phoneNumber" (la 6 en "jid").
    const pn = [c.phoneNumber, c.jid].map((x) => String(x || "")).find((x) => x.endsWith("@s.whatsapp.net")) || "";
    const phoneJid = id.endsWith("@s.whatsapp.net") ? id : pn;
    const lidJid = id.endsWith("@lid") ? id : c.lid ? String(c.lid) : "";
    if (phoneJid && lidJid) rememberLid(lidJid, phoneJid);
    if (!phoneJid) continue; // grupos, canales y contactos sin numero visible
    const phone = digits(phoneJid);
    const name = String(c.name || c.verifiedName || "").trim();
    const notify = String(c.notify || "").trim();
    const prev = contacts[phone] || {};
    const next = { phone, name: name || prev.name || "", notify: notify || prev.notify || "" };
    if (!next.name && !next.notify) continue;
    if (prev.name !== next.name || prev.notify !== next.notify) { contacts[phone] = next; cambio = true; }
  }
  if (cambio) {
    clearTimeout(contactsTimer);
    contactsTimer = setTimeout(() => { try { fs.writeFileSync(CONTACTS_FILE, JSON.stringify(contacts)); } catch (e) { /* se recalcula */ } }, 2000);
  }
}

function listLids() {
  return Object.keys(lids).map((lid) => ({ lid, phone: lids[lid] }));
}

function listContacts() {
  return Object.values(contacts).filter((c) => c.name || c.notify);
}

const digits = (jid) => String(jid || "").split("@")[0].split(":")[0].replace(/\D/g, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rememberJid(phone, jid) {
  if (!phone || !jid || jids[phone] === jid) return;
  jids[phone] = jid;
  try { fs.writeFileSync(JIDS_FILE, JSON.stringify(jids)); } catch (e) { /* se recalcula */ }
}

// ---- Archivo de todos los mensajes (respaldo) ----
// Se guardan chats individuales y grupos, recibidos y enviados desde el celular. No se envia nada
// por WhatsApp: solo se copian al servidor propio, en tandas.
let archiveSink = null;
let archiveQueue = [];
let archiveTimer = null;
// Contenido real del mensaje, sacando los envoltorios de WhatsApp: mensajes temporales, de una sola
// vista, documentos con texto y EDITADOS (cuando el cliente corrige un mensaje llega como un aviso
// de edicion con el texto nuevo adentro; antes se descartaba y el pedido corregido no entraba).
function innerOf(msg) {
  let m = msg || {};
  for (let i = 0; i < 6 && m; i++) {
    const w = m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.viewOnceMessageV2Extension || m.documentWithCaptionMessage || m.editedMessage;
    if (w && w.message) { m = w.message; continue; }
    if (m.protocolMessage && m.protocolMessage.editedMessage) { m = m.protocolMessage.editedMessage; continue; }
    break;
  }
  return m || {};
}
function isEdit(msg) {
  const m = msg || {};
  return !!(m.editedMessage || (m.protocolMessage && m.protocolMessage.editedMessage) || (m.editedMessage && m.editedMessage.message && m.editedMessage.message.protocolMessage));
}
const groupNames = {};

function messageKind(m) {
  const msg = m && m.message ? m.message : {};
  const inner = innerOf(msg);
  const tipos = { imageMessage: "imagen", videoMessage: "video", audioMessage: "audio", documentMessage: "documento", stickerMessage: "sticker", locationMessage: "ubicacion", contactMessage: "contacto", pollCreationMessage: "encuesta", reactionMessage: "reaccion" };
  for (const k of Object.keys(tipos)) if (inner[k]) {
    const caption = (inner[k].caption || inner[k].fileName || (k === "reactionMessage" ? inner[k].text : "") || "").trim();
    return { type: tipos[k], text: "[" + tipos[k] + "]" + (caption ? " " + caption : "") };
  }
  const text = String(inner.conversation || (inner.extendedTextMessage && inner.extendedTextMessage.text) || "").trim();
  return text ? { type: "texto", text } : null;
}

async function groupName(jid) {
  if (groupNames[jid] !== undefined) return groupNames[jid];
  groupNames[jid] = "";
  try { const md = sock ? await sock.groupMetadata(jid) : null; groupNames[jid] = (md && md.subject) || ""; } catch (e) { /* sin nombre */ }
  return groupNames[jid];
}

async function archiveMessage(m) {
  if (!archiveSink) return;
  const key = m && m.key || {};
  const jid = String(key.remoteJid || "");
  if (!jid || jid === "status@broadcast" || /@(broadcast|newsletter)$/.test(jid)) return;
  const kind = messageKind(m);
  if (!kind) return;
  const isGroup = jid.endsWith("@g.us");
  const senderJid = isGroup ? key.participant || "" : key.fromMe ? "" : jid;
  const chatPhone = isGroup ? jid : phoneOf(jid, key);
  const contacto = !isGroup ? contacts[chatPhone] : null;
  const ts = Number(m.messageTimestamp && m.messageTimestamp.low != null ? m.messageTimestamp.low : m.messageTimestamp || 0) * 1000 || Date.now();
  archiveQueue.push({
    waId: key.id || String(ts), chatId: chatPhone, isGroup, fromMe: !!key.fromMe, type: kind.type, text: (isEdit(m.message) ? "(editado) " : "") + kind.text, ts,
    chatName: isGroup ? await groupName(jid) : (contacto && (contacto.name || contacto.notify)) || (!key.fromMe ? m.pushName || "" : ""),
    senderPhone: phoneOf(senderJid, { senderPn: key.participantPn || key.participantAlt }), senderName: key.fromMe ? "" : m.pushName || ""
  });
  if (archiveQueue.length >= 200) flushArchive();
  else if (!archiveTimer) archiveTimer = setTimeout(flushArchive, 5000);
}

async function flushArchive() {
  clearTimeout(archiveTimer);
  archiveTimer = null;
  if (!archiveQueue.length || !archiveSink) return;
  const lote = archiveQueue.splice(0, 500);
  try { await archiveSink(lote); info.lastArchiveOkAt = Date.now(); info.lastArchiveError = ""; } catch (e) {
    info.lastArchiveError = String((e && e.message) || e).slice(0, 200);
    // Si el servidor no responde se reintenta (hasta 5000 pendientes, para no llenar la memoria).
    archiveQueue = lote.concat(archiveQueue).slice(0, 5000);
    archiveTimer = setTimeout(flushArchive, 30000);
  }
}

function messageText(m) {
  const msg = m && m.message ? m.message : {};
  const inner = innerOf(msg);
  return String(inner.conversation || (inner.extendedTextMessage && inner.extendedTextMessage.text) || (inner.imageMessage && inner.imageMessage.caption) || "").trim();
}

// Mensajes ya pasados a la bandeja (ids), para no repetirlos si WhatsApp los entrega dos veces.
const PROCESSED_FILE = path.join(path.dirname(DIR), "wa-processed.json");
let procesados = [];
try { procesados = JSON.parse(fs.readFileSync(PROCESSED_FILE, "utf8")) || []; } catch (e) { procesados = []; }
const procesadosSet = new Set(procesados);
let procesadosTimer = null;
function yaProcesado(id) {
  if (procesadosSet.has(id)) return true;
  procesadosSet.add(id);
  procesados.push(id);
  if (procesados.length > 5000) procesadosSet.delete(procesados.shift());
  clearTimeout(procesadosTimer);
  procesadosTimer = setTimeout(() => { try { fs.writeFileSync(PROCESSED_FILE, JSON.stringify(procesados)); } catch (e) { /* nada */ } }, 2000);
  return false;
}
// Diagnostico: ultimos avisos de la libreria y conteo de mensajes recibidos / sin contenido.
const logRing = [];
function anotarLog(linea) {
  try {
    const j = JSON.parse(linea);
    const err = j.err || j.error || j.ackErr || {};
    if (j.level < 40 && !/pre-?key|prekey|stream|connect|logged|conflict|replaced/i.test(String(j.msg || ""))) return; // info: solo lo util
    const rn = j.reasonNode || (j.fullErrorNode && j.fullErrorNode.content && j.fullErrorNode.content[0]) || null;
    const motivo = rn ? (rn.tag || "") + (rn.attrs ? " " + JSON.stringify(rn.attrs) : "") : j.fullErrorNode && j.fullErrorNode.attrs ? JSON.stringify(j.fullErrorNode.attrs) : "";
    const texto = [j.msg, err.message || (typeof err === "string" ? err : ""), motivo, j.key && j.key.remoteJid ? "chat " + String(j.key.remoteJid).replace(/\d(?=\d{4})/g, "*") : ""].filter(Boolean).join(" · ");
    logRing.push({ at: new Date(j.time || Date.now()).toISOString(), nivel: j.level >= 50 ? "error" : j.level >= 40 ? "aviso" : "info", texto: String(texto).slice(0, 240) });
  } catch (e) { logRing.push({ at: new Date().toISOString(), nivel: "aviso", texto: String(linea).slice(0, 240) }); }
  if (logRing.length > 30) logRing.shift();
}
const diag = { recibidos: 0, sinContenido: 0, ultimoSinContenido: "", desde: new Date().toISOString() };
let rechazos405 = 0;
// Vigilancia: a veces la conexion queda "abierta" pero WhatsApp deja de mandar mensajes (sin avisar
// que se corto). Si de dia (7 a 23, Salta) pasan 25 minutos sin ningun mensaje, se reconecta; al
// volver, WhatsApp entrega lo que quedo pendiente. Como mucho una vez por hora.
setInterval(() => {
  if (!sock || info.status !== "conectado") return;
  const hora = new Date(Date.now() - 3 * 3600000).getUTCHours();
  if (hora < 7 || hora >= 23) return;
  if (Date.now() - (info.lastMsgAt || 0) < 25 * 60000 || Date.now() - (info.watchdogAt || 0) < 60 * 60000) return;
  info.watchdogAt = Date.now();
  console.warn("WhatsApp vinculado: 25 minutos sin mensajes, se reconecta.");
  try { sock.end(new Error("sin mensajes, reconexion")); } catch (e) { /* nada */ }
}, 5 * 60000).unref();
async function connect() {
  if (sock || connecting) return;
  connecting = true;
  try {
    const B = await import("@whiskeysockets/baileys");
    Baileys = B;
    const makeWASocket = B.default;
    const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion } = B;
    const QRCode = require("qrcode");
    fs.mkdirSync(DIR, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(DIR);
    // Version de WhatsApp Web: si es vieja, WhatsApp rechaza la conexion con el error 405. Se usa la
    // mas nueva entre la de web.whatsapp.com (la actual), la del repositorio de la libreria y la que
    // trae instalada.
    const candidatas = [];
    try { const r = fetchLatestWaWebVersion ? await fetchLatestWaWebVersion({ timeout: 10000 }) : null; if (r && r.isLatest) candidatas.push(r.version); } catch (e) { /* sigue */ }
    try { const r = await fetchLatestBaileysVersion({ timeout: 10000 }); if (r && r.version) candidatas.push(r.version); } catch (e) { /* sigue */ }
    let version = candidatas.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]) || (b[2] - a[2]))[0];
    info.waVersion = version ? version.join(".") : "";
    // Avisos y errores de la libreria (no se descifra un mensaje, sesion en conflicto, etc.): se
    // guardan los ultimos para verlos en Configuracion.
    const logger = (await import("pino")).default({ level: "info", base: undefined }, { write: (linea) => anotarLog(linea) });
    info.status = "conectando";
    // Se pide el historial completo al vincular (archivo de 90 dias y comprobar alias de 30 dias).
    // Ojo: presentarse como "Mac OS Desktop" junto con syncFullHistory hace que WhatsApp corte la
    // conexion (error 428) antes de dar el QR; como Chrome funciona.
    sock = makeWASocket({ auth: state, version, logger, browser: B.Browsers ? B.Browsers.ubuntu("Chrome") : ["Pare Carrito", "Chrome", "1.0"], markOnlineOnConnect: false, syncFullHistory: true });
    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", async (u) => {
      if (u.qr) {
        info.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 280 });
        info.qrAt = Date.now();
        info.status = "esperando_qr";
      }
      if (u.connection === "open") {
        rechazos405 = 0;
        clearInterval(info.preKeyTimer);
        const s0 = sock;
        info.preKeyTimer = setInterval(() => { if (sock === s0 && s0 && s0.uploadPreKeysToServerIfRequired) s0.uploadPreKeysToServerIfRequired().catch((e) => anotarLog(JSON.stringify({ level: 50, msg: "prekeys: " + e.message }))); }, 30 * 60000);
        info.lastMsgAt = Date.now();
        info.status = "conectado";
        info.qr = "";
        info.me = digits(sock.user && sock.user.id);
        info.connectedAt = new Date().toISOString();
        info.lastError = "";
        console.log("WhatsApp vinculado: conectado como ..." + info.me.slice(-4));
        // Fila de fotos del historial que habia quedado a medias (reinicio del bot): se sigue.
        loadHistoryQueue();
        if (historyQueue.length) setTimeout(() => runHistoryQueue().catch(() => {}), 10000);
      }
      if (u.connection === "close") {
        const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output ? u.lastDisconnect.error.output.statusCode : 0;
        sock = null;
        if (code === DisconnectReason.loggedOut) {
          // Lo desvincularon desde el celular: se borra la sesion y queda apagado.
          info.status = "desvinculado";
          info.qr = "";
          fs.rmSync(DIR, { recursive: true, force: true });
          try { fs.unlinkSync(ENABLED_FILE); } catch (e) { /* ya no estaba */ }
          console.warn("WhatsApp vinculado: se desvinculo desde el celular.");
        } else if (fs.existsSync(ENABLED_FILE)) {
          info.status = "reconectando";
          info.lastError = String(code || (u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.message) || "");
          // 405: WhatsApp rechaza la conexion (version vieja o sesion trabada). Se reintenta con mas
          // pausa y la version mas nueva; si sigue igual 4 veces, se empieza de cero con un QR nuevo.
          if (code === 405) {
            rechazos405 += 1;
            if (rechazos405 >= 4) {
              console.warn("WhatsApp vinculado: 405 repetido, se borra la sesion para vincular de nuevo con QR.");
              fs.rmSync(DIR, { recursive: true, force: true });
              rechazos405 = 0;
              info.lastError = "405: hay que escanear el QR de nuevo";
            }
          } else rechazos405 = 0;
          setTimeout(() => connect().catch(() => {}), code === 405 ? 20000 : 5000);
        } else info.status = "apagado";
      }
    });
    // WhatsApp manda avisos <status> (ej. estados con foto de los contactos) y espera que se confirme
    // que llegaron. La libreria no los confirma: WhatsApp corta la conexion ("stream errored out ·
    // ack status media") y deja de entregar los mensajes que vienen detras, aunque se reconecte (por
    // eso solo revincular lo arreglaba). Se confirman aca.
    if (sock.ws && sock.sendMessageAck) {
      sock.ws.on("CB:status", (node) => {
        diag.statusAcks = (diag.statusAcks || 0) + 1;
        sock.sendMessageAck(node).catch((e) => anotarLog(JSON.stringify({ level: 50, msg: "ack status: " + e.message })));
      });
    }
    sock.ev.on("contacts.upsert", (list) => addContacts(list));
    // Equivalencias LID -> numero que manda WhatsApp (libreria 7).
    sock.ev.on("lid-mapping.update", (m) => { for (const x of [].concat(m || [])) if (x && x.lid && x.pn) rememberLid(x.lid, x.pn); });
    sock.ev.on("contacts.update", (list) => addContacts(list));
    // Mensajes de clientes -> bandeja de Nuevo Pedido. Llegan por tres caminos:
    //  - "notify": en el momento;
    //  - "append": los que WhatsApp entrega al reconectar;
    //  - "history": el historial que manda WhatsApp al VINCULAR (por ejemplo despues de revincular
    //    por un corte). Antes solo iban al archivo y habia que mandarlos a mano a la bandeja.
    // Los dos ultimos solo si son de las ultimas 18 horas. Cada mensaje pasa una sola vez (por id).
    const entrantes = async (messages, type) => {
      const lista = (messages || []).slice();
      const tsDe = (m) => Number(m.messageTimestamp && m.messageTimestamp.low != null ? m.messageTimestamp.low : m.messageTimestamp || 0) * 1000;
      if (type !== "notify") lista.sort((x, y) => tsDe(x) - tsDe(y));
      for (const m of lista) {
        try {
          const key = m.key || {};
          const jid = String(key.remoteJid || "");
          const tsMsg = tsDe(m);
          if (type !== "notify" && (!tsMsg || Date.now() - tsMsg > 18 * 3600000)) continue;
          if (key.id && yaProcesado(key.id)) continue;
          // Chats con personas y grupos: ni estados, ni canales, ni lo que manda el propio celular.
          if (key.fromMe || !jid || /@(broadcast|newsletter)$/.test(jid) || jid === "status@broadcast") continue;
          // Fotos (comprobantes de transferencia): se bajan y se mandan al servidor para leerlas.
          if (onImage) handleImage(m, jid, key).catch((e) => console.error("WhatsApp vinculado, imagen:", e.message));
          const text = messageText(m);
          if (!text) continue;
          if (jid.endsWith("@g.us")) {
            // Grupo: si esta vinculado a un cliente, lo que se escribe es de ese cliente.
            const sender = phoneOf(key.participant || "", { senderPn: key.participantPn || key.participantAlt });
            if (onMessage) await onMessage({ from: sender, group: jid, groupName: await groupName(jid), name: m.pushName || "", text, id: key.id });
            continue;
          }
          // Contactos con identificador oculto (@lid): se usa el numero si WhatsApp lo manda.
          const phone = phoneOf(jid, key);
          rememberJid(phone, jid);
          if (onMessage) await onMessage({ from: phone, name: m.pushName || "", text, id: key.id });
        } catch (e) {
          console.error("WhatsApp vinculado, mensaje:", e.message);
        }
      }
    };
    sock.ev.on("messaging-history.set", (h) => {
      addContacts(h && h.contacts);
      // Historial que manda WhatsApp al vincular: tambien al archivo (lo de mas de 90 dias se descarta).
      (h && h.messages || []).forEach((m) => { archiveMessage(m).catch(() => {}); queueHistoryImage(m); });
      entrantes(h && h.messages, "history").catch(() => {});
    });
    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      info.lastMsgAt = Date.now();
      for (const m of messages || []) {
        if (m && m.key && m.key.fromMe) continue;
        diag.recibidos += 1;
        if (!messageKind(m)) { diag.sinContenido += 1; diag.ultimoSinContenido = new Date().toISOString() + " tipo " + (m.messageStubType || "-") + (m.messageStubParameters ? " " + String(m.messageStubParameters).slice(0, 80) : "") + " [" + Object.keys(m.message || {}).join(",").slice(0, 80) + "] (" + type + ")"; }
      }
      for (const m of messages || []) archiveMessage(m).catch(() => {});
      if (type !== "notify" && type !== "append") return;
      await entrantes(messages, type);
    });
  } catch (e) {
    sock = null;
    info.status = "error";
    info.lastError = e.message;
    console.error("WhatsApp vinculado: no se pudo iniciar:", e.message);
  } finally {
    connecting = false;
  }
}

// Imagen o PDF recibido (foto, documento de imagen o comprobante en PDF): se baja y se pasa a onImage
// con el chat y quien lo manda. Hasta 6 MB. El servidor pasa el PDF a imagen para la IA.
async function handleImage(m, jid, key, extra) {
  const msg = m && m.message ? m.message : {};
  const inner = innerOf(msg);
  const doc = inner.documentMessage || (inner.documentWithCaptionMessage && inner.documentWithCaptionMessage.message && inner.documentWithCaptionMessage.message.documentMessage) || null;
  const media = inner.imageMessage || (doc && /^(image\/|application\/pdf)/.test(doc.mimetype || "") ? doc : null);
  if (!media || !Baileys || !sock) return;
  if (chatExcluded(jid, jid.endsWith("@g.us") ? "" : phoneOf(jid, key))) return;
  const esPdf = /pdf/.test(media.mimetype || "");
  const size = Number(media.fileLength && media.fileLength.low != null ? media.fileLength.low : media.fileLength || 0);
  if (size > 6 * 1024 * 1024) return;
  const logger = (await import("pino")).default({ level: "silent" });
  const buf = await Baileys.downloadMediaMessage(m, "buffer", {}, { logger, reuploadRequest: sock.updateMediaMessage });
  if (!buf || !buf.length) return;
  const mime = /png/.test(media.mimetype || "") ? "image/png" : /webp/.test(media.mimetype || "") ? "image/webp" : "image/jpeg";
  const isGroup = jid.endsWith("@g.us");
  const from = isGroup ? phoneOf(key.participant || "", { senderPn: key.participantPn || key.participantAlt }) : phoneOf(jid, key);
  const archivo = esPdf ? { pdfData: "data:application/pdf;base64," + buf.toString("base64") } : { imageData: "data:" + mime + ";base64," + buf.toString("base64") };
  const ts = Number(m.messageTimestamp && m.messageTimestamp.low != null ? m.messageTimestamp.low : m.messageTimestamp || 0) * 1000 || Date.now();
  await onImage({ ...(extra || {}), ts, waId: key.id, from, group: isGroup ? jid : "", name: m.pushName || "", caption: String(media.caption || media.fileName || "").trim(), ...archivo });
}

// Arranca solo si ya estaba vinculado (se reinicia el bot y sigue conectado).
function init(handler, archiver, imageHandler) {
  onMessage = handler;
  archiveSink = archiver || null;
  onImage = imageHandler || null;
  if (fs.existsSync(ENABLED_FILE)) connect().catch(() => {});
}

async function startLinking() {
  fs.mkdirSync(path.dirname(DIR), { recursive: true });
  fs.writeFileSync(ENABLED_FILE, new Date().toISOString());
  await connect();
  return status();
}

async function stop() {
  try { fs.unlinkSync(ENABLED_FILE); } catch (e) { /* ya no estaba */ }
  const s = sock;
  sock = null;
  if (s) { try { await s.logout(); } catch (e) { try { s.end(); } catch (e2) { /* cerrado */ } } }
  fs.rmSync(DIR, { recursive: true, force: true });
  // Al desvincular se borran tambien los contactos del celular.
  contacts = {};
  lids = {};
  try { fs.unlinkSync(CONTACTS_FILE); } catch (e) { /* no habia */ }
  try { fs.unlinkSync(LIDS_FILE); } catch (e) { /* no habia */ }
  Object.assign(info, { status: "apagado", qr: "", me: "", connectedAt: "" });
  return status();
}

function status() {
  return { status: info.status, qr: info.status === "esperando_qr" ? info.qr : "", me: info.me, connectedAt: info.connectedAt, lastError: info.lastError, waVersion: info.waVersion || "", receiveOnly: receiveOnly(),
    lastMsgAt: info.lastMsgAt ? new Date(info.lastMsgAt).toISOString() : "", lastArchiveOkAt: info.lastArchiveOkAt ? new Date(info.lastArchiveOkAt).toISOString() : "",
    archivePending: archiveQueue.length, lastArchiveError: info.lastArchiveError || "", watchdogAt: info.watchdogAt ? new Date(info.watchdogAt).toISOString() : "",
    diag: { ...diag, logs: logRing.slice(-12) } };
}

function isConnected() {
  return !!sock && info.status === "conectado";
}

// Respuesta con una pausa corta (2 a 5 s), como una persona: baja el riesgo de bloqueo.
// opts.manual: lo escribe una persona desde el sistema (Mensajes de WhatsApp); se manda aunque el bot
// este en "solo recibir", que apaga solo las respuestas automaticas. Devuelve el id del mensaje.
// phone puede ser un grupo ("...@g.us").
async function sendText(phone, text, opts) {
  const manual = !!(opts && opts.manual);
  // opts.notice: aviso del sistema que el gerente eligio mandar por aca (cambio de pedido, feriado...):
  // sale aunque este en "solo recibir", con la pausa de siempre.
  const notice = !!(opts && opts.notice);
  if (!manual && !notice && receiveOnly()) { console.log("WhatsApp vinculado (solo recibir): no se envio a ..." + String(phone).slice(-4)); return false; }
  if (!isConnected()) { console.warn("WhatsApp vinculado: no conectado, no se envio a ..." + String(phone).slice(-4)); return false; }
  const jid = String(phone).endsWith("@g.us") ? String(phone) : jids[String(phone)] || String(phone).replace(/\D/g, "") + "@s.whatsapp.net";
  if (!manual) await sleep(2000 + Math.floor(Math.random() * 3000));
  try {
    const sent = await sock.sendMessage(jid, { text: String(text) });
    return manual ? { id: (sent && sent.key && sent.key.id) || "" } : true;
  } catch (e) {
    console.error("WhatsApp vinculado, envio:", e.message);
    return false;
  }
}

module.exports = { setExcludedFetcher, setHistoryReceipts, historyStatus, listLids, phoneOf, init, startLinking, stop, status, isConnected, sendText, addContacts, listContacts, archiveMessage, flushArchive, receiveOnly, setReceiveOnly };
