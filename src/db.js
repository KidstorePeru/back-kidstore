// src/db.js
import pg from 'pg';
import dotenv from 'dotenv';
import { orderGames } from './lib/reviewGames.js';

dotenv.config();

const { Pool } = pg;

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Railway exige SSL. PGSSLMODE=disable solo para una base de datos local de desarrollo.
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    max: 20,
    // Nadie espera para siempre: ni por una conexión libre, ni por una consulta, ni una transacción a medias. Si algo se
    // atasca, esa petición falla y el resto de la tienda sigue.
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    idle_in_transaction_session_timeout: 30_000,
});

// Si la base de datos cierra una conexión inactiva del pool (Railway lo hace), pg emite 'error'.
// Sin este manejador Node lo trata como error no capturado y el backend se cae.
pool.on('error', (err) => {
    console.error('⚠️ Conexión inactiva de la BD cerrada:', err.message);
});

// Lo mismo con una conexión en uso (transacciones con pool.connect()): si la BD la corta a medias, la consulta en
// curso ya falla con su propio error y lo atiende quien la hizo; aquí solo se evita que el proceso se caiga.
pool.on('connect', (client) => client.on('error', () => {}));

/** Reseñas anteriores a la columna `games`: se calcula su juego a partir de los productos del pedido. */
async function backfillReviewGames(client) {
    const r = await client.query(
        `SELECT rv.id, COALESCE(json_agg(json_build_object('product_id', i.product_id, 'image', i.image) ORDER BY i.id)
                FILTER (WHERE i.id IS NOT NULL), '[]') AS items
           FROM order_reviews rv LEFT JOIN order_items i ON i.order_id = rv.order_id
          WHERE rv.games = '{}' GROUP BY rv.id`);
    for (const row of r.rows) {
        const games = orderGames(row.items);
        if (games.length) await client.query('UPDATE order_reviews SET games = $2 WHERE id = $1', [row.id, games]);
    }
}

// Preparar la base al arrancar: todo o nada, y sin frenar a la versión que sigue atendiendo. Cambiar una tabla pide tenerla
// un momento para una sola; si está ocupada (un respaldo, una consulta larga), quien llega después también se queda
// esperando. Por eso se suelta enseguida y se vuelve a intentar un poco más tarde.
const LOCK_WAIT = '800ms', RETRY_MS = 2_500, GIVE_UP_MS = 4 * 60_000;
const BUSY = new Set(['55P03', '40P01']); // no se consiguió la tabla a tiempo · dos se esperaban entre sí

async function prepare() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL lock_timeout = '${LOCK_WAIT}'`);
        await client.query("SELECT pg_advisory_xact_lock(hashtext('ks_init'))"); // dos servidores arrancando a la vez: uno tras otro
        await client.query(`
            -- Tabla de usuarios normales
            CREATE TABLE IF NOT EXISTS users (
                id          SERIAL PRIMARY KEY,
                username    VARCHAR(50)  UNIQUE NOT NULL,
                email       VARCHAR(255) UNIQUE NOT NULL,
                password    VARCHAR(255) NOT NULL,
                phone       VARCHAR(30)  DEFAULT NULL,
                verified    BOOLEAN DEFAULT TRUE,
                created_at  TIMESTAMP DEFAULT NOW()
            );

            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'users' AND column_name = 'phone'
                ) THEN
                    ALTER TABLE users ADD COLUMN phone VARCHAR(30) DEFAULT NULL;
                END IF;
            END $$;

            -- Nombre completo para "Datos de compra" (autorelleno del checkout).
            -- El username es solo un alias; el nombre real va aparte.
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'users' AND column_name = 'full_name'
                ) THEN
                    ALTER TABLE users ADD COLUMN full_name VARCHAR(120) DEFAULT NULL;
                END IF;
            END $$;

            -- Pedidos
            CREATE TABLE IF NOT EXISTS orders (
                id             SERIAL PRIMARY KEY,
                order_id       INTEGER      NOT NULL,
                user_email     VARCHAR(255) NOT NULL,
                total          NUMERIC(10,2) NOT NULL,
                currency       VARCHAR(5)   NOT NULL DEFAULT 'PEN',
                payment_method VARCHAR(50)  NOT NULL,
                status         VARCHAR(30)  NOT NULL DEFAULT 'pending',
                form_data      JSONB,
                created_at     TIMESTAMP DEFAULT NOW(),
                updated_at     TIMESTAMP DEFAULT NOW()
            );

            -- Añadir updated_at si la tabla ya existe sin esa columna
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'orders' AND column_name = 'updated_at'
                ) THEN
                    ALTER TABLE orders ADD COLUMN updated_at TIMESTAMP DEFAULT NOW();
                END IF;
            END $$;

            -- Idioma del cliente (ES / EN) para los correos de cambio de estado.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS lang VARCHAR(2) DEFAULT 'ES';

            -- Pedidos con comprobante (dic 2026): archivo del comprobante (R2 / disco), código
            -- para que el cliente siga su pedido en /mi-pedido y motivo de rechazo.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS proof_key    TEXT;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS proof_type   VARCHAR(40);
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS access_token VARCHAR(64);
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS status_note  TEXT;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_access_token ON orders(access_token);
            -- Hash de la clave de compra del navegador: un reintento del checkout recupera su enlace.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS checkout_key_hash VARCHAR(64);

            -- Chat del pedido (dic 2026): mensajes entre el cliente y el panel. secret_enc guarda
            -- el acceso a la cuenta CIFRADO y se vacía al terminar el pedido o a las 24 h.
            CREATE TABLE IF NOT EXISTS order_messages (
                id          BIGSERIAL    PRIMARY KEY,
                order_id    INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                sender      VARCHAR(10)  NOT NULL,
                kind        VARCHAR(10)  NOT NULL DEFAULT 'text',
                body        TEXT,
                meta        JSONB,
                image_key   TEXT,
                image_type  VARCHAR(40),
                secret_enc  TEXT,
                created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_order_messages_order ON order_messages(order_id, id);
            CREATE INDEX IF NOT EXISTS idx_order_messages_secret ON order_messages(created_at) WHERE secret_enc IS NOT NULL;
            -- Último mensaje visto por cada lado, última visita del cliente y último aviso por correo.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_seen_msg    BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_seen_msg BIGINT NOT NULL DEFAULT 0;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_seen_at  TIMESTAMPTZ;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS chat_emailed_at   TIMESTAMPTZ;
            -- El cliente confirmó que recibió su pedido (botón en Mi pedido).
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS received_at       TIMESTAMPTZ;
            -- Cierre del chat tras la entrega (ver lib/chat.js → chatClosure):
            --   delivered_at = cuándo se marcó entregado (cuenta las 48 h)
            --   chat_state   = NULL (automático) | 'open' (problema / reabierto) | 'closed' (cerrado por el admin)
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at      TIMESTAMPTZ;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS chat_state        VARCHAR(10);
            -- Reembolso (dic 2026): cuánto se devolvió y cuándo (la captura va en el chat).
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_amount     NUMERIC(10,2);
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at       TIMESTAMPTZ;

            -- Reseñas (dic 2026): una por pedido entregado. Solo se publican si el cliente lo
            -- aceptó (consent) y el administrador la aprobó (status = 'approved').
            CREATE TABLE IF NOT EXISTS order_reviews (
                id           SERIAL       PRIMARY KEY,
                order_id     INTEGER      NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
                rating       SMALLINT     NOT NULL CHECK (rating BETWEEN 1 AND 5),
                comment      TEXT,
                image_key    TEXT,
                image_type   VARCHAR(40),
                display_name VARCHAR(60),
                product      VARCHAR(200),
                consent      BOOLEAN      NOT NULL DEFAULT FALSE,
                status       VARCHAR(10)  NOT NULL DEFAULT 'pending',
                lang         VARCHAR(2)   DEFAULT 'ES',
                created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
                moderated_at TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_order_reviews_public ON order_reviews(status, created_at DESC);
            -- Juegos del pedido (slug de la web) para mostrar cada reseña en su juego, y reseñas
            -- destacadas por el equipo (salen primero).
            ALTER TABLE order_reviews ADD COLUMN IF NOT EXISTS games    TEXT[]  NOT NULL DEFAULT '{}';
            ALTER TABLE order_reviews ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT FALSE;
            CREATE INDEX IF NOT EXISTS idx_order_reviews_games ON order_reviews USING GIN (games);
            -- Dic 2026: las reseñas se publican solas si el cliente acepta; se retienen ('pending') solo las
            -- que podrían tener insultos o datos personales (flag = motivo). Sin permiso del cliente: 'private'.
            ALTER TABLE order_reviews ADD COLUMN IF NOT EXISTS flag VARCHAR(40);
            UPDATE order_reviews SET status = 'private' WHERE status = 'pending' AND consent = FALSE;

            -- Migración anti-duplicados: si aún no existe la restricción única,
            -- borrar los pedidos duplicados (mismo email + order_id, se conserva
            -- el más antiguo — order_items cae en cascada) y añadir la restricción.
            -- Sin esto, el ON CONFLICT del INSERT de pedidos nunca se dispara y
            -- cada reintento del checkout crea una fila nueva.
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint WHERE conname = 'orders_user_email_order_id_key'
                ) THEN
                    DELETE FROM orders a
                        USING orders b
                        WHERE a.id > b.id
                          AND a.user_email = b.user_email
                          AND a.order_id  = b.order_id;
                    ALTER TABLE orders
                        ADD CONSTRAINT orders_user_email_order_id_key UNIQUE (user_email, order_id);
                END IF;
            END $$;

            -- Items de pedidos
            CREATE TABLE IF NOT EXISTS order_items (
                id          SERIAL PRIMARY KEY,
                order_id    INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                product_id  VARCHAR(100) NOT NULL,
                name        VARCHAR(255) NOT NULL,
                price       NUMERIC(10,2) NOT NULL,
                quantity    INTEGER NOT NULL,
                image       TEXT
            );

            -- Datos de cuenta de cada producto (UID, usuario, servidor, enlace…): un pedido puede llevar
            -- productos para cuentas distintas. form_data guarda además los del primero (como antes).
            ALTER TABLE order_items ADD COLUMN IF NOT EXISTS details JSONB;
            -- Pedido con algo a mano y algo que sale solo: cuándo entregó el equipo ese producto (lib/handDelivery.js).
            ALTER TABLE order_items ADD COLUMN IF NOT EXISTS done_at TIMESTAMPTZ;

            CREATE INDEX IF NOT EXISTS idx_orders_user_email ON orders(user_email);
            CREATE INDEX IF NOT EXISTS idx_orders_order_id   ON orders(order_id);
            CREATE INDEX IF NOT EXISTS idx_orders_status     ON orders(status);

            -- Dic 2026 (revisión). Todo son columnas nuevas y opcionales: el código anterior sigue funcionando sin ellas.
            --   guest          = hecho sin iniciar sesión con el correo de una cuenta que ya existía (puede no ser suyo)
            --   proof_hash     = huella SHA-256 de la captura: la misma captura en otro pedido se avisa en el panel
            --   new_proof_at   = con el pago rechazado, el cliente mandó otra captura (se borra al cambiar el estado)
            --   chat_notice_at = cuándo comprobar si el cliente ya leyó; si no, sale el correo
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS guest          BOOLEAN;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS proof_hash     VARCHAR(64);
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS new_proof_at   TIMESTAMPTZ;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS chat_notice_at TIMESTAMPTZ;
            CREATE INDEX IF NOT EXISTS idx_orders_proof_hash  ON orders(proof_hash) WHERE proof_hash IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_orders_chat_notice ON orders(chat_notice_at) WHERE chat_notice_at IS NOT NULL;
            -- Recordatorio de la reseña (lib/reviewAsk.js): cuándo toca, cuándo salió y si el cliente dijo que no quiere dejarla.
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS review_ask_at      TIMESTAMPTZ;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS review_asked_at    TIMESTAMPTZ;
            ALTER TABLE orders ADD COLUMN IF NOT EXISTS review_declined_at TIMESTAMPTZ;
            CREATE INDEX IF NOT EXISTS idx_orders_review_ask ON orders(review_ask_at) WHERE review_ask_at IS NOT NULL;
            -- Código que pone el navegador a cada mensaje: un reintento no lo guarda dos veces.
            ALTER TABLE order_messages ADD COLUMN IF NOT EXISTS client_id  VARCHAR(64);
            ALTER TABLE order_messages ADD COLUMN IF NOT EXISTS image_hash VARCHAR(64);
            -- Hasta cuándo vale lo cifrado en secret_enc (el QR de TikTok dura segundos). Sin fecha, las 24 h de siempre.
            ALTER TABLE order_messages ADD COLUMN IF NOT EXISTS secret_until TIMESTAMPTZ;
            CREATE UNIQUE INDEX IF NOT EXISTS uq_order_messages_client ON order_messages(order_id, client_id) WHERE client_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_order_messages_hash ON order_messages(image_hash) WHERE image_hash IS NOT NULL;
            -- Cada devolución de dinero queda anotada (orders solo guarda la última).
            CREATE TABLE IF NOT EXISTS order_refunds (
                id         BIGSERIAL     PRIMARY KEY,
                order_id   INTEGER       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                amount     NUMERIC(10,2) NOT NULL,
                currency   VARCHAR(5)    NOT NULL,
                created_at TIMESTAMPTZ   NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_order_refunds_order ON order_refunds(order_id, id);
            INSERT INTO order_refunds (order_id, amount, currency, created_at)
                SELECT o.id, o.refund_amount, o.currency, o.refunded_at FROM orders o
                 WHERE o.refunded_at IS NOT NULL AND o.refund_amount IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_id = o.id);
            -- Desde dónde entró bien cada cuenta (huella de la IP, no la IP): si alguien prueba contraseñas desde fuera,
            -- su dueño puede seguir entrando.
            CREATE TABLE IF NOT EXISTS known_logins (
                user_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                source_hash VARCHAR(43) NOT NULL,
                last_ok_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                PRIMARY KEY (user_id, source_hash)
            );
            -- Búsquedas de todos los días.
            CREATE INDEX IF NOT EXISTS idx_orders_email_lower   ON orders(LOWER(user_email), created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_orders_created       ON orders(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_order_items_order    ON order_items(order_id);
            CREATE INDEX IF NOT EXISTS idx_users_email_lower    ON users(LOWER(email));
            CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username));

            -- Configuración de la tienda: visibilidad de juegos / pestañas /
            -- productos gestionada desde el panel de admin (clave → booleano).
            CREATE TABLE IF NOT EXISTS site_config (
                key        VARCHAR(160) PRIMARY KEY,
                value      JSONB       NOT NULL,
                updated_at TIMESTAMP   DEFAULT NOW()
            );

            -- Modo de temporada elegido en el panel (Encendida / Apagada). Una sola fila; sin
            -- fila = Automática (por fechas). until = fin de la temporada a la que se aplica.
            CREATE TABLE IF NOT EXISTS season_override (
                id         SMALLINT    PRIMARY KEY DEFAULT 1 CHECK (id = 1),
                mode       VARCHAR(8)  NOT NULL,
                season     VARCHAR(40) NOT NULL,
                set_at     TIMESTAMPTZ NOT NULL,
                until      TIMESTAMPTZ NOT NULL
            );

            -- Registro de auditoría de acciones del panel de administración.
            CREATE TABLE IF NOT EXISTS admin_audit (
                id         SERIAL      PRIMARY KEY,
                action     VARCHAR(60) NOT NULL,
                detail     JSONB       NOT NULL DEFAULT '{}',
                created_at TIMESTAMPTZ DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_admin_audit_created ON admin_audit(created_at DESC);

            -- Avisos push (dic 2026): dispositivos de administradores y de clientes (por pedido).
            CREATE TABLE IF NOT EXISTS push_subscriptions (
                id         SERIAL       PRIMARY KEY,
                audience   VARCHAR(10)  NOT NULL,               -- 'admin' | 'customer'
                order_id   INTEGER      REFERENCES orders(id) ON DELETE CASCADE,
                endpoint   TEXT         NOT NULL,
                p256dh     TEXT         NOT NULL,
                auth       TEXT         NOT NULL,
                lang       VARCHAR(2),
                label      VARCHAR(60),
                fails      SMALLINT     NOT NULL DEFAULT 0,
                created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
                last_ok_at TIMESTAMPTZ
            );
            CREATE UNIQUE INDEX IF NOT EXISTS uq_push_subscriptions
                ON push_subscriptions(audience, endpoint, (COALESCE(order_id, 0)));
            CREATE INDEX IF NOT EXISTS idx_push_subscriptions_order ON push_subscriptions(order_id) WHERE order_id IS NOT NULL;
            -- Última vez que ese equipo abrió la web (created_at es cuándo activó los avisos y ya no cambia).
            ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;

            -- Entregas automáticas (dic 2026, ver lib/autoDelivery.js): una fila por unidad comprada al proveedor.
            --   queued → sending → processing → completed | failed (no llegó y no se cobró)
            --   held = no se compró: necesita al equipo (reason dice por qué) · cancelled = se anuló antes de comprar
            CREATE TABLE IF NOT EXISTS supplier_orders (
                id                BIGSERIAL    PRIMARY KEY,
                order_id          INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
                item_id           INTEGER      NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
                unit              SMALLINT     NOT NULL DEFAULT 1,
                reference         VARCHAR(120) NOT NULL UNIQUE,  -- payment_reference: la misma nunca compra dos veces
                game              VARCHAR(30)  NOT NULL,
                product_id        VARCHAR(100) NOT NULL,
                user_id           VARCHAR(40),
                server            VARCHAR(20),
                package_id        VARCHAR(160),
                package_name      VARCHAR(200),
                max_usd           NUMERIC(10,2) NOT NULL DEFAULT 0,
                request           JSON,                          -- cuerpo exacto que se envió: un reintento lo repite igual (JSON y no JSONB, que reordena)
                status            VARCHAR(12)  NOT NULL DEFAULT 'queued',
                simulated         BOOLEAN      NOT NULL DEFAULT FALSE,
                supplier_order_id VARCHAR(80),
                charged_usd       NUMERIC(12,4),
                player_name       VARCHAR(80),
                reason            VARCHAR(300),
                attempts          INTEGER      NOT NULL DEFAULT 0,
                next_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
                sent_at           TIMESTAMPTZ,
                finished_at       TIMESTAMPTZ,
                announced_at      TIMESTAMPTZ,                   -- ya se le avisó al cliente
                alerted_at        TIMESTAMPTZ,                   -- último aviso al equipo de que tarda
                created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
                updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
            );
            -- Seguro contra compras dobles: una sola compra viva o completada por unidad de cada producto.
            CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_orders_live ON supplier_orders(item_id, unit)
                WHERE status IN ('queued', 'sending', 'processing', 'completed', 'manual');
            CREATE INDEX IF NOT EXISTS idx_supplier_orders_order ON supplier_orders(order_id, id);
            CREATE INDEX IF NOT EXISTS idx_supplier_orders_due ON supplier_orders(next_at) WHERE status IN ('queued', 'sending', 'processing');
            -- Regalos de la tienda de Fortnite (dic 2026, ver lib/gifts.js): también son filas de supplier_orders, con
            --   supplier = 'gift' · reference = el external_id de la API · supplier_order_id = el pedido en el panel de regalos
            --   (los que se piden juntos comparten los dos: su número está en info.ref, y reference sigue siendo única)
            --   server = plataforma del nombre (epic, psn, xbl) · info = lo que dice el panel de ese regalo
            --   wake_at = cuándo se vuelve a mirar (next_at queda en 'infinity': el motor de las recargas no las toca nunca).
            ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS supplier VARCHAR(8) NOT NULL DEFAULT 'eyad';
            ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS info     JSONB;
            ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS wake_at  TIMESTAMPTZ;
            CREATE INDEX IF NOT EXISTS idx_supplier_orders_wake ON supplier_orders(wake_at) WHERE wake_at IS NOT NULL;
            -- Avisos (webhooks) del panel de regalos que ya se atendieron: uno repetido se ignora.
            CREATE TABLE IF NOT EXISTS gift_events (
                id          VARCHAR(80)  PRIMARY KEY,
                type        VARCHAR(40)  NOT NULL,
                test        BOOLEAN      NOT NULL DEFAULT FALSE,
                external_id VARCHAR(120),
                received_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
            );
            -- Ajustes de las entregas automáticas (aparte de site_config, que es pública).
            CREATE TABLE IF NOT EXISTS supplier_config (
                key        VARCHAR(40) PRIMARY KEY,
                value      JSONB       NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            -- Libro de Reclamaciones (dic 2026, ver lib/complaints.js). Las hojas no se borran ni se editan: la ley pide
            -- conservarlas al menos 2 años. supplier = los datos del negocio tal como estaban ese día.
            CREATE TABLE IF NOT EXISTS complaints (
                id             BIGSERIAL    PRIMARY KEY,
                number         INTEGER      NOT NULL UNIQUE,         -- correlativo, sin huecos
                code           VARCHAR(20)  NOT NULL UNIQUE,         -- 000001-2026
                request_id     VARCHAR(64)  NOT NULL UNIQUE,         -- un reintento del mismo envío no crea otra hoja
                kind           VARCHAR(8)   NOT NULL,                -- reclamo | queja
                lang           VARCHAR(2)   NOT NULL DEFAULT 'ES',
                email          VARCHAR(120) NOT NULL,
                sheet          JSONB        NOT NULL,
                supplier       JSONB        NOT NULL DEFAULT '{}',
                due_on         DATE         NOT NULL,                -- 15 días hábiles
                copy_sent_at   TIMESTAMPTZ,                          -- copia enviada al cliente
                reply          TEXT,
                replied_at     TIMESTAMPTZ,
                reply_sent_at  TIMESTAMPTZ,                          -- constancia: cuándo salió la respuesta por correo
                reply_mail_id  VARCHAR(80),
                letter_sent_at TIMESTAMPTZ,                          -- solo si pidió la respuesta por carta
                reminded_on    DATE,
                created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
            );
            CREATE INDEX IF NOT EXISTS idx_complaints_email ON complaints(email, created_at);
            ALTER TABLE complaints ADD COLUMN IF NOT EXISTS copy_missed  TEXT;        -- correos a los que no les salió la copia
            ALTER TABLE complaints ADD COLUMN IF NOT EXISTS reply_missed TEXT;        -- ídem con la respuesta
            ALTER TABLE complaints ADD COLUMN IF NOT EXISTS reply_via    VARCHAR(10); -- mail | whatsapp | letter | email (otro correo)
            -- Datos del negocio que se editan en el panel (razón social, RUC y dirección de la hoja).
            CREATE TABLE IF NOT EXISTS shop_settings (
                key        VARCHAR(40) PRIMARY KEY,
                value      JSONB       NOT NULL,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            );

            -- Respaldos diarios (dic 2026, ver lib/backup.js): una fila por intento.
            CREATE TABLE IF NOT EXISTS backups (
                id          SERIAL      PRIMARY KEY,
                day         DATE        NOT NULL,                   -- día de Lima
                auto        BOOLEAN     NOT NULL DEFAULT TRUE,      -- automático o pedido desde el panel
                status      VARCHAR(8)  NOT NULL DEFAULT 'running', -- running | ok (comprobado) | failed
                storage_key TEXT,                                   -- NULL = no quedó ningún archivo
                size        BIGINT,
                counts      JSONB,                                  -- filas de cada tabla
                key_print   VARCHAR(16),                            -- huella de la clave con la que se cifró
                error       TEXT,                                   -- motivo, en palabras
                started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                finished_at TIMESTAMPTZ
            );
            CREATE INDEX IF NOT EXISTS idx_backups_started ON backups(started_at DESC);
        `);
        await client.query('COMMIT');
        await backfillReviewGames(client);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

export const initDB = async () => {
    for (const started = Date.now(); ;) {
        try {
            await prepare();
            console.log('✅ Base de datos inicializada correctamente');
            return;
        } catch (err) {
            if (!BUSY.has(err.code) || Date.now() - started > GIVE_UP_MS) {
                console.error('❌ Error inicializando la BD:', err.message);
                throw err;
            }
            console.log('⏳ La base está ocupada (¿un respaldo?): se vuelve a intentar en un momento.');
            await new Promise((r) => { setTimeout(r, RETRY_MS); });
        }
    }
};

export default pool;