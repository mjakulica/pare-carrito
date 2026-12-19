-- Pare Carrito SAS - Esquema PostgreSQL
-- Se aplica automaticamente al iniciar el servidor (idempotente).

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  email TEXT,
  role TEXT NOT NULL CHECK (role IN ('manager','admin','employee','customer','contador','example','proveedor','revisor')),
  password_hash TEXT NOT NULL,
  password_fingerprint TEXT NOT NULL DEFAULT '',
  client_id TEXT,
  linked_client_ids JSONB NOT NULL DEFAULT '[]',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Estado completo del ERP (transporte operativo) con control de versiones
CREATE TABLE IF NOT EXISTS app_state (
  id TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS state_history (
  id BIGSERIAL PRIMARY KEY,
  data JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

-- Historiales canonicos de productos fuera del app_state operativo.
CREATE TABLE IF NOT EXISTS product_history_state (
  id TEXT PRIMARY KEY,
  list_price_history JSONB NOT NULL DEFAULT '[]',
  sales_quantity_history JSONB NOT NULL DEFAULT '[]',
  purchase_history JSONB NOT NULL DEFAULT '[]',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

-- Operaciones chicas aplicadas al estado, con idempotencia para reintentos offline.
CREATE TABLE IF NOT EXISTS state_operations (
  operation_id TEXT PRIMARY KEY,
  operation_type TEXT NOT NULL DEFAULT 'patch',
  base_updated_at TIMESTAMPTZ,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_by TEXT,
  patch JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS state_operations_applied_at ON state_operations (applied_at);
-- Cuando cada usuario entra a "Mi recorrido" (inicio del trabajo en el mercado)
CREATE TABLE IF NOT EXISTS user_events (
  id BIGSERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  kind TEXT NOT NULL,
  device TEXT,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_events_at ON user_events (at);
-- Avisos de feriado ya mandados (al aprobar, recordatorio y manuales)
CREATE TABLE IF NOT EXISTS holiday_notices (
  holiday_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  result JSONB,
  PRIMARY KEY (holiday_id, kind)
);

-- Espejo relacional (se refresca en cada subida de estado; consultas y reportes pesados)
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  phone TEXT,
  payment_type TEXT,
  price_tier TEXT,
  vehicle_id TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT,
  unit_type TEXT,
  base_cost NUMERIC NOT NULL DEFAULT 0,
  sale_price NUMERIC NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  date DATE NOT NULL,
  client_id TEXT,
  vehicle_id TEXT,
  status TEXT,
  subtotal NUMERIC NOT NULL DEFAULT 0,
  iva NUMERIC NOT NULL DEFAULT 0,
  total NUMERIC NOT NULL DEFAULT 0,
  payment_received NUMERIC NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(date);
CREATE INDEX IF NOT EXISTS idx_orders_client ON orders(client_id);

CREATE TABLE IF NOT EXISTS order_items (
  order_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  product_id TEXT,
  product_name TEXT,
  unit_type TEXT,
  quantity NUMERIC NOT NULL DEFAULT 0,
  unit_price NUMERIC NOT NULL DEFAULT 0,
  subtotal NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (order_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items(product_id);

CREATE TABLE IF NOT EXISTS purchases (
  id TEXT PRIMARY KEY,
  date DATE NOT NULL,
  expense_type TEXT,
  provider_id TEXT,
  provider_name TEXT,
  total_cost NUMERIC NOT NULL DEFAULT 0,
  payment_status TEXT,
  recorded_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_purchases_date ON purchases(date);

CREATE TABLE IF NOT EXISTS purchase_items (
  purchase_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  product_id TEXT,
  product_name TEXT,
  quantity NUMERIC NOT NULL DEFAULT 0,
  unit_cost NUMERIC NOT NULL DEFAULT 0,
  total_cost NUMERIC NOT NULL DEFAULT 0,
  PRIMARY KEY (purchase_id, position)
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  date DATE,
  client_id TEXT,
  amount NUMERIC NOT NULL DEFAULT 0,
  method TEXT,
  received_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(date);

CREATE TABLE IF NOT EXISTS proofs (
  key TEXT PRIMARY KEY,
  content_type TEXT,
  uploaded_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Marca los archivos que se pueden servir SIN login. Solo se usa para las fotos de producto
-- (que ya son publicas en /precios). Los comprobantes de pagos y transferencias quedan en FALSE.
ALTER TABLE proofs ADD COLUMN IF NOT EXISTS public_read BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS password_resets (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS state_writes (
  id BIGSERIAL PRIMARY KEY,
  wrote_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT,
  orders_before INT NOT NULL DEFAULT 0,
  orders_after INT NOT NULL DEFAULT 0,
  clients_before INT NOT NULL DEFAULT 0,
  clients_after INT NOT NULL DEFAULT 0,
  products_before INT NOT NULL DEFAULT 0,
  products_after INT NOT NULL DEFAULT 0,
  diff_orders INT NOT NULL DEFAULT 0
);

-- Version de la app con la que trabaja cada usuario/navegador (para avisar al gerente de equipos
-- con versiones viejas). Se actualiza como mucho una vez por minuto por navegador.
CREATE TABLE IF NOT EXISTS device_versions (
  username TEXT NOT NULL,
  device TEXT NOT NULL,
  app_version TEXT NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (username, device)
);

-- Correcciones automaticas de datos (filas de saldo duplicadas, aperturas guardadas por error):
-- que se corrigio, cuando y en que escritura, para que el gerente lo pueda revisar.
CREATE TABLE IF NOT EXISTS maintenance_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL,
  updated_by TEXT,
  summary JSONB,
  detail JSONB
);

-- Acceso del revisor de Meta (rol "revisor"): solo ve la demo de WhatsApp y vence solo.
CREATE TABLE IF NOT EXISTS reviewer_access (
  user_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  created_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  tests_sent INT NOT NULL DEFAULT 0
);

-- Bandeja de WhatsApp: pedidos, agregados y cancelaciones que llegan al bot. No se cargan solos:
-- los carga una persona desde Nuevo Pedido (con el mismo "Pegar pedido como texto").
CREATE TABLE IF NOT EXISTS whatsapp_inbox (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  phone TEXT NOT NULL,
  profile_name TEXT,
  client_id TEXT,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  items JSONB,
  order_id TEXT,
  candidates JSONB,
  status TEXT NOT NULL DEFAULT 'pendiente',
  handled_by TEXT,
  handled_at TIMESTAMPTZ,
  result_order_id TEXT
);
CREATE INDEX IF NOT EXISTS whatsapp_inbox_status ON whatsapp_inbox (status, created_at);

-- Conversacion para identificar un numero que no esta en Clientes.
CREATE TABLE IF NOT EXISTS whatsapp_identify (
  phone TEXT PRIMARY KEY,
  stage TEXT NOT NULL,
  candidate_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE whatsapp_inbox ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'cloud';
ALTER TABLE whatsapp_inbox ADD COLUMN IF NOT EXISTS auto_note TEXT;
ALTER TABLE whatsapp_inbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;

-- Comprobantes de transferencia que llegan por WhatsApp: la IA los lee y quedan para registrar el
-- pago (a mano con un toque, o solo si esta prendido el modo automatico).
CREATE TABLE IF NOT EXISTS wa_receipts (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  wa_id TEXT UNIQUE,
  phone TEXT,
  chat_id TEXT,
  is_group BOOLEAN NOT NULL DEFAULT FALSE,
  client_id TEXT,
  sender_name TEXT,
  caption TEXT,
  image_key TEXT,
  status TEXT NOT NULL DEFAULT 'leyendo',
  ai JSONB,
  dup_of BIGINT,
  note TEXT,
  payment_id TEXT,
  handled_by TEXT,
  handled_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS wa_receipts_status ON wa_receipts (status, created_at);
-- Comprobantes viejos (del historial al volver a vincular): se revisan aparte.
ALTER TABLE wa_receipts ADD COLUMN IF NOT EXISTS historic BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE wa_receipts ADD COLUMN IF NOT EXISTS msg_ts TIMESTAMPTZ;

-- Movimientos de los resumenes bancarios (solo creditos): se emparejan con los pagos cargados y los
-- que faltan se registran con su fecha.
CREATE TABLE IF NOT EXISTS bank_movements (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  hash TEXT UNIQUE,
  account TEXT,
  fecha DATE NOT NULL,
  monto NUMERIC(14,2) NOT NULL,
  descripcion TEXT,
  cuit TEXT,
  nombre TEXT,
  file_name TEXT,
  status TEXT NOT NULL DEFAULT 'pendiente',
  client_id TEXT,
  payment_id TEXT,
  handled_by TEXT,
  handled_at TIMESTAMPTZ,
  uploaded_by TEXT
);
CREATE INDEX IF NOT EXISTS bank_movements_status ON bank_movements (status, fecha);

-- Archivo de mensajes del WhatsApp vinculado (chats individuales y grupos, recibidos y enviados).
-- Respaldo por si bloquean el numero; se borra solo a los 90 dias.
CREATE TABLE IF NOT EXISTS whatsapp_archive (
  id BIGSERIAL PRIMARY KEY,
  wa_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  chat_name TEXT,
  is_group BOOLEAN NOT NULL DEFAULT FALSE,
  sender_phone TEXT,
  sender_name TEXT,
  from_me BOOLEAN NOT NULL DEFAULT FALSE,
  msg_type TEXT,
  text TEXT,
  ts TIMESTAMPTZ NOT NULL,
  UNIQUE (chat_id, wa_id)
);
CREATE INDEX IF NOT EXISTS whatsapp_archive_ts ON whatsapp_archive (ts);
CREATE INDEX IF NOT EXISTS whatsapp_archive_chat ON whatsapp_archive (chat_id, ts);

-- Conector MCP para IA: clientes OAuth registrados, codigos de autorizacion, tokens (solo hash) y registro de consultas
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT,
  redirect_uris JSONB NOT NULL DEFAULT '[]',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS oauth_tokens_client ON oauth_tokens (client_id);
CREATE TABLE IF NOT EXISTS mcp_log (
  id BIGSERIAL PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  username TEXT,
  client_id TEXT,
  tool TEXT,
  args JSONB
);
