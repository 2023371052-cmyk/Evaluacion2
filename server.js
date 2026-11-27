const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Base de datos SQLite
const dbFile = process.env.DB_PATH || path.join(__dirname, 'database.sqlite');
const db = new sqlite3.Database(dbFile);

// Sesiones simples en memoria (token -> usuario)
const sessions = new Map();

function hashPassword(password) {
    return crypto.createHash('sha256').update(password).digest('hex');
}

// Inicializar tablas y usuarios base
db.serialize(() => {
    db.run(`
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('admin', 'viewer')),
            created_at TEXT NOT NULL
        )
    `);

    const now = new Date().toISOString();
    const seedUsers = [
        { name: 'Administrador UTEQ', email: 'admin@uteq.edu.mx', pass: 'Admin123*', role: 'admin' },
        { name: 'Usuario Consulta', email: 'visor@uteq.edu.mx', pass: 'Visor123*', role: 'viewer' }
    ];

    seedUsers.forEach((u) => {
        db.run(
            `INSERT OR IGNORE INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)`,
            [u.name, u.email, hashPassword(u.pass), u.role, now]
        );
    });
});

// Envio de telemetria HTTP a OpenObserve (si esta configurado)
async function sendTelemetryToOpenObserve(payload) {
    const baseUrl = process.env.OPENOBSERVE_URL;
    const user = process.env.OPENOBSERVE_USER;
    const pass = process.env.OPENOBSERVE_PASS;
    const org = process.env.OPENOBSERVE_ORG || 'default';
    const stream = process.env.OPENOBSERVE_STREAM || 'app_requests';

    if (!baseUrl || !user || !pass) {
        return;
    }

    try {
        const auth = Buffer.from(`${user}:${pass}`).toString('base64');
        const url = `${baseUrl.replace(/\/$/, '')}/api/${org}/${stream}/_json`;
        await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Basic ${auth}`
            },
            body: JSON.stringify([payload])
        });
    } catch (err) {
        console.error('Error enviando telemetria a OpenObserve:', err.message);
    }
}

// Middleware de observabilidad (RT, endpoint, metodo, statusCode, timestamp)
app.use((req, res, next) => {
    const startTime = process.hrtime.bigint();
    const timestamp = new Date().toISOString();

    res.on('finish', () => {
        const endTime = process.hrtime.bigint();
        const responseTimeMs = Number(endTime - startTime) / 1e6;
        const endpoint = req.route ? req.route.path : req.originalUrl.split('?')[0];

        const event = {
            '@timestamp': timestamp,
            timestamp,
            method: req.method,
            endpoint,
            path: req.originalUrl,
            statusCode: res.statusCode,
            responseTimeMs: Number(responseTimeMs.toFixed(2)),
            userRole: req.user ? req.user.role : 'anonymous'
        };

        if (req.originalUrl.startsWith('/api/')) {
            console.log('[TELEMETRY]', JSON.stringify(event));
            sendTelemetryToOpenObserve(event);
        }
    });

    next();
});

// Middleware de autenticacion por token Bearer
function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    if (!token || !sessions.has(token)) {
        return res.status(401).json({ error: 'No autenticado. Inicia sesion primero.' });
    }

    req.user = sessions.get(token);
    next();
}

// Middleware de autorizacion solo para admin
function requireAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Acceso denegado: solo el rol admin puede realizar esta accion.' });
    }
    next();
}

// --- RUTAS DE SALUD Y LOGIN ---

app.get('/api/health', (req, res) => {
    res.status(200).json({ status: 'UP', timestamp: new Date().toISOString() });
});

app.post('/api/login', (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
        return res.status(400).json({ error: 'Correo y contrasena requeridos.' });
    }

    const passwordHash = hashPassword(password);
    db.get(
        `SELECT id, name, email, role FROM users WHERE email = ? AND password_hash = ?`,
        [email.trim().toLowerCase(), passwordHash],
        (err, user) => {
            if (err) {
                return res.status(500).json({ error: 'Error interno al validar credenciales.' });
            }
            if (!user) {
                return res.status(401).json({ error: 'Credenciales invalidas.' });
            }

            const token = crypto.randomBytes(24).toString('hex');
            sessions.set(token, user);
            return res.status(200).json({ token, user });
        }
    );
});

app.post('/api/logout', requireAuth, (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.slice(7);
    sessions.delete(token);
    res.status(200).json({ message: 'Sesion cerrada.' });
});

// --- CRUD DE USUARIOS (LECTURA PARA ADMIN Y VIEWER; ESCRITURA SOLO ADMIN) ---

app.get('/api/users', requireAuth, (req, res) => {
    db.all(
        `SELECT id, name, email, role, created_at FROM users ORDER BY id ASC`,
        [],
        (err, rows) => {
            if (err) {
                return res.status(500).json({ error: 'Error al consultar usuarios.' });
            }
            res.status(200).json({ data: rows });
        }
    );
});

app.post('/api/users', requireAuth, requireAdmin, (req, res) => {
    const { name, email, password, role } = req.body || {};
    if (!name || !email || !password) {
        return res.status(400).json({ error: 'Nombre, correo y contrasena son obligatorios.' });
    }

    const cleanRole = role === 'admin' ? 'admin' : 'viewer';
    const cleanEmail = email.trim().toLowerCase();
    const createdAt = new Date().toISOString();

    db.run(
        `INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)`,
        [name.trim(), cleanEmail, hashPassword(password), cleanRole, createdAt],
        function (err) {
            if (err) {
                if (err.message.includes('UNIQUE')) {
                    return res.status(409).json({ error: 'Ya existe un usuario con ese correo.' });
                }
                return res.status(500).json({ error: 'Error al crear usuario.' });
            }
            res.status(201).json({
                id: this.lastID,
                name: name.trim(),
                email: cleanEmail,
                role: cleanRole,
                created_at: createdAt
            });
        }
    );
});

app.put('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
    const userId = Number(req.params.id);
    const { name, role } = req.body || {};

    if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: 'ID de usuario invalido.' });
    }
    if (!name || !name.trim()) {
        return res.status(400).json({ error: 'El nombre es obligatorio.' });
    }

    const cleanRole = role === 'admin' ? 'admin' : 'viewer';

    db.run(
        `UPDATE users SET name = ?, role = ? WHERE id = ?`,
        [name.trim(), cleanRole, userId],
        function (err) {
            if (err) {
                return res.status(500).json({ error: 'Error al actualizar usuario.' });
            }
            if (this.changes === 0) {
                return res.status(404).json({ error: 'Usuario no encontrado.' });
            }
            res.status(200).json({ id: userId, name: name.trim(), role: cleanRole });
        }
    );
});

app.delete('/api/users/:id', requireAuth, requireAdmin, (req, res) => {
    const userId = Number(req.params.id);

    if (!Number.isInteger(userId) || userId <= 0) {
        return res.status(400).json({ error: 'ID de usuario invalido.' });
    }
    if (req.user.id === userId) {
        return res.status(400).json({ error: 'No puedes eliminar tu propio usuario activo.' });
    }

    db.run(`DELETE FROM users WHERE id = ?`, [userId], function (err) {
        if (err) {
            return res.status(500).json({ error: 'Error al eliminar usuario.' });
        }
        if (this.changes === 0) {
            return res.status(404).json({ error: 'Usuario no encontrado.' });
        }
        res.status(200).json({ deletedId: userId });
    });
});

app.listen(PORT, () => {
    console.log(`Servidor corriendo en http://localhost:${PORT}`);
});