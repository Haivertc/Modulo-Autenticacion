const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// ---------- Entorno y doble de Prisma (antes de cargar la app) ----------
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://x:y@localhost:5432/test';
process.env.JWT_SECRET = 'secreto-de-prueba';
process.env.BCRYPT_SALT_ROUNDS = '4';
delete process.env.LOG_DIR;

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const USUARIOS = {
  admin: { id: 7, usuario: 'admin', clave_hash: bcrypt.hashSync('clave-buena', 4), rol: 'ADMIN' },
};

const dbPath = require.resolve('../src/config/db');
const dbFalso = new Module(dbPath);
dbFalso.filename = dbPath;
dbFalso.loaded = true;
dbFalso.exports = {
  prisma: {
    usuario: {
      findUnique: async ({ where }) => {
        // 'lento' simula una consulta demorada para distinguir hora de llegada y de fin
        if (where.usuario === 'lento') await new Promise((r) => setTimeout(r, 300));
        return USUARIOS[where.usuario] || null;
      },
    },
  },
  dbConnect: async () => {},
};
require.cache[dbPath] = dbFalso;

const app = require('../src/app');

// ---------- Captura de stdout ----------
const escribirOriginal = process.stdout.write.bind(process.stdout);
let lineas = [];
let stdoutRoto = false;

process.stdout.write = (chunk, ...resto) => {
  const texto = String(chunk);
  if (texto.startsWith('DLK ')) {
    if (stdoutRoto) throw new Error('stdout roto (simulado)');
    lineas.push(...texto.trim().split('\n'));
    return true;
  }
  return escribirOriginal(chunk, ...resto);
};

const consoleErrorOriginal = console.error;

let servidor;
let base;

before(async () => {
  console.error = () => {}; // el manejador de errores imprime trazas esperadas
  servidor = app.listen(0);
  await new Promise((r) => servidor.once('listening', r));
  base = `http://127.0.0.1:${servidor.address().port}`;
});

after(() => {
  process.stdout.write = escribirOriginal;
  console.error = consoleErrorOriginal;
  servidor.close();
});

beforeEach(() => {
  lineas = [];
  stdoutRoto = false;
  delete process.env.LOG_DIR;
});

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// El evento 'finish' puede llegar un instante después de que el cliente recibe la respuesta
const esperarLineas = async (n = 1) => {
  for (let i = 0; i < 100 && lineas.length < n; i += 1) await esperar(10);
  await esperar(20);
  return lineas.map((l) => JSON.parse(l.slice(4)));
};

const CAMPOS = [
  'ts', 'service', 'instance', 'trace_id', 'method', 'path', 'query', 'status', 'latency_ms',
  'user_id', 'role', 'idempotency_key', 'error_type', 'request_body',
];

const login = (cuerpo, encabezados = {}) =>
  fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...encabezados },
    body: JSON.stringify(cuerpo),
  });

// ---------- Pruebas ----------

test('una línea DLK por petición con todos los campos del contrato', async () => {
  const res = await fetch(`${base}/api/auth/desconocida?a=1&b=2`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-user-id': '42',
      'x-user-role': 'ESTUDIANTE',
      'idempotency-key': 'idem-123',
    },
    body: JSON.stringify({ x: 1 }),
  });
  assert.equal(res.status, 404);

  const registros = await esperarLineas();
  assert.equal(registros.length, 1, 'exactamente una línea');
  const r = registros[0];

  assert.deepEqual(Object.keys(r), CAMPOS);
  assert.match(r.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(r.service, 'auth');
  assert.equal(r.instance, process.env.HOSTNAME || 'local');
  assert.equal(r.method, 'PUT');
  assert.equal(r.path, '/api/auth/desconocida');
  assert.equal(r.query, 'a=1&b=2');
  assert.equal(r.status, 404);
  assert.ok(Number.isInteger(r.latency_ms) && r.latency_ms >= 0);
  assert.equal(r.user_id, '42');
  assert.equal(r.role, 'ESTUDIANTE');
  assert.equal(r.idempotency_key, 'idem-123');
  assert.equal(r.error_type, null);
  assert.deepEqual(r.request_body, { x: 1 });
});

test('reutiliza el x-trace-id recibido y lo devuelve', async () => {
  const res = await fetch(`${base}/api/auth/nada`, { headers: { 'x-trace-id': 'abc123traza' } });
  assert.equal(res.headers.get('x-trace-id'), 'abc123traza');
  const [r] = await esperarLineas();
  assert.equal(r.trace_id, 'abc123traza');
  assert.equal(r.query, null);
  assert.equal(r.request_body, null);
  assert.equal(r.user_id, null);
  assert.equal(r.role, null);
});

test('x-trace-id inválido se reemplaza por uno generado', async () => {
  const invalidos = ['con espacios', 'guion_bajo', 'a'.repeat(129), 'punto.x', 'a/b', '%C3%B1'];
  for (const malo of invalidos) {
    lineas = [];
    const res = await fetch(`${base}/api/auth/nada`, { headers: { 'x-trace-id': malo } });
    const devuelto = res.headers.get('x-trace-id');
    assert.match(devuelto, /^[0-9a-f]{16}$/, `debe reemplazar ${malo}`);
    const [r] = await esperarLineas();
    assert.equal(r.trace_id, devuelto);
  }
});

test('x-trace-id válido en el límite (128 caracteres con guiones) se conserva', async () => {
  const largo = `A-${'z9'.repeat(63)}`;
  assert.equal(largo.length, 128);
  const res = await fetch(`${base}/api/auth/nada`, { headers: { 'x-trace-id': largo } });
  assert.equal(res.headers.get('x-trace-id'), largo);
  const [r] = await esperarLineas();
  assert.equal(r.trace_id, largo);
});

test('ts es la hora de llegada de la petición, no la de fin', async () => {
  const antes = Date.now();
  const res = await login({ usuario: 'lento', clave: 'x' });
  const despues = Date.now();
  assert.equal(res.status, 401);
  assert.ok(despues - antes >= 290, 'la petición debe tardar ~300 ms');

  const [r] = await esperarLineas();
  const ts = Date.parse(r.ts);
  assert.ok(ts >= antes - 5 && ts <= antes + 100, `ts (${r.ts}) debe estar cerca de la llegada`);
  assert.ok(r.latency_ms >= 290, 'latency_ms cubre toda la petición');
});

test('genera un trace_id de 16 hex si no llega y lo devuelve', async () => {
  const res = await fetch(`${base}/api/auth/nada`);
  const devuelto = res.headers.get('x-trace-id');
  assert.match(devuelto, /^[0-9a-f]{16}$/);
  const [r] = await esperarLineas();
  assert.equal(r.trace_id, devuelto);
});

test('/api/auth/login nunca registra el cuerpo; 200 toma identidad del token', async () => {
  const res = await login(
    { usuario: 'admin', clave: 'clave-buena' },
    { 'x-user-id': 'falso', 'x-user-role': 'FALSO' },
  );
  assert.equal(res.status, 200);
  const { token } = await res.json();
  const payload = jwt.verify(token, process.env.JWT_SECRET);

  const [r] = await esperarLineas();
  assert.equal(r.request_body, '<omitido>');
  assert.equal(r.user_id, String(payload.id));
  assert.equal(r.role, 'ADMIN');
  assert.equal(r.error_type, null);
  assert.ok(!lineas[0].includes('clave-buena'), 'la clave no aparece en la línea');
});

test('login fallido: error_type = CredencialesInvalidas y user_id null', async () => {
  const res = await login({ usuario: 'admin', clave: 'mala' }, { 'x-user-id': '99' });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { message: 'Usuario o clave incorrectos' });

  const [r] = await esperarLineas();
  assert.equal(r.status, 401);
  assert.equal(r.error_type, 'CredencialesInvalidas');
  assert.equal(r.user_id, null);
  assert.equal(r.role, null);
  assert.equal(r.request_body, '<omitido>');
});

test('login con campos faltantes: error_type = ValidacionFallida', async () => {
  const res = await login({ usuario: 'admin' });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { message: 'Los campos usuario y clave son obligatorios' });
  const [r] = await esperarLineas();
  assert.equal(r.error_type, 'ValidacionFallida');
  assert.equal(r.user_id, null);
  assert.equal(r.request_body, '<omitido>');
});

test('login con usuario inexistente también marca CredencialesInvalidas', async () => {
  const res = await login({ usuario: 'nadie', clave: 'x' });
  assert.equal(res.status, 401);
  const [r] = await esperarLineas();
  assert.equal(r.error_type, 'CredencialesInvalidas');
});

test('JSON inválido: se registra igual, con x-trace-id y error_type JsonInvalido', async () => {
  const res = await fetch(`${base}/api/auth/otra`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-trace-id': 'traza-json-mala' },
    body: '{no es json',
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('x-trace-id'), 'traza-json-mala');
  const [r] = await esperarLineas();
  assert.equal(r.error_type, 'JsonInvalido');
  assert.equal(r.request_body, '<no-json>');
  assert.equal(r.trace_id, 'traza-json-mala');
});

test('cuerpo multipart se registra como <no-json>', async () => {
  const form = new FormData();
  form.append('archivo', new Blob(['contenido binario']), 'a.bin');
  await fetch(`${base}/api/auth/subida`, { method: 'POST', body: form });
  const [r] = await esperarLineas();
  assert.equal(r.request_body, '<no-json>');
});

test('cuerpo JSON mayor a 16 KB se registra como <demasiado-grande>', async () => {
  await fetch(`${base}/api/auth/grande`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ relleno: 'x'.repeat(17 * 1024) }),
  });
  const [r] = await esperarLineas();
  assert.equal(r.request_body, '<demasiado-grande>');
});

test('/health no se registra pero devuelve x-trace-id', async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('x-trace-id'));
  await esperar(80);
  assert.equal(lineas.length, 0);
});

test('con LOG_DIR agrega la línea sin prefijo al archivo horario', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlk-')), 'sub', 'carpeta');
  process.env.LOG_DIR = dir;
  await fetch(`${base}/api/auth/nada`, { headers: { 'x-trace-id': 'traza-archivo' } });
  const [r] = await esperarLineas();

  const instancia = (process.env.HOSTNAME || 'local').replace(/[^\w.-]/g, '_');
  const esperado = `auth-${instancia}-${r.ts.slice(0, 10).replace(/-/g, '')}-${r.ts.slice(11, 13)}.jsonl`;
  const archivo = path.join(dir, esperado);
  for (let i = 0; i < 50 && !fs.existsSync(archivo); i += 1) await esperar(10);
  await esperar(20);

  const contenido = fs.readFileSync(archivo, 'utf8');
  assert.ok(contenido.endsWith('\n'));
  assert.ok(!contenido.startsWith('DLK '));
  assert.deepEqual(JSON.parse(contenido.trim()), r);
});

test('un fallo al escribir el log no cambia la respuesta', async () => {
  // Referencia sin fallos
  const normal = await login({ usuario: 'admin', clave: 'mala' });
  const cuerpoNormal = await normal.json();
  await esperarLineas();

  // stdout lanza excepción y LOG_DIR apunta a un archivo (no se puede crear la carpeta)
  stdoutRoto = true;
  const archivoComoDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dlk-')), 'soy-archivo');
  fs.writeFileSync(archivoComoDir, 'x');
  process.env.LOG_DIR = path.join(archivoComoDir, 'logs');

  let excepcion = null;
  const capturar = (e) => { excepcion = e; };
  process.on('uncaughtException', capturar);
  try {
    const roto = await login({ usuario: 'admin', clave: 'mala' });
    assert.equal(roto.status, normal.status);
    assert.deepEqual(await roto.json(), cuerpoNormal);

    const ok = await login({ usuario: 'admin', clave: 'clave-buena' });
    assert.equal(ok.status, 200);
    assert.ok((await ok.json()).token);
    await esperar(100);
  } finally {
    process.off('uncaughtException', capturar);
  }
  assert.equal(excepcion, null, 'no debe haber excepciones no capturadas');
});
