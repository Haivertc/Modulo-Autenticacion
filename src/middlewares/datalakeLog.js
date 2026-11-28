const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Línea de log por petición para el datalake (contrato común a todos los módulos).
// Regla de oro: nada de lo que pase aquí puede romper ni demorar la petición.

const SERVICE = 'auth';
const PREFIJO = 'DLK ';
const MAX_BODY_BYTES = 16 * 1024;

// Rutas que no se registran
const RUTAS_EXCLUIDAS = [
  /^\/health(\/|$)/,
  /^\/actuator(\/|$)/,
  /^\/swagger/,
  /^\/api-docs/,
  /^\/v3\/api-docs/,
  /^\/docs(\/|$)/,
];

// Login, registro y cambio de clave: el cuerpo nunca se registra
const RUTA_CUERPO_OMITIDO = /^\/api\/auth\/(login|registro|register|signup|cambiar-clave|cambio-clave|clave|password)(\/|$)/i;

const TRACE_ID_VALIDO = /^[A-Za-z0-9-]{1,128}$/;

const directoriosCreados = new Set();

const generarTraceId = () => crypto.randomBytes(8).toString('hex');

const encabezado = (req, nombre) => {
  const valor = req.headers[nombre];
  const unico = Array.isArray(valor) ? valor[0] : valor;
  return typeof unico === 'string' && unico.length > 0 ? unico : null;
};

const separarUrl = (url) => {
  const i = url.indexOf('?');
  if (i === -1) return { ruta: url, query: null };
  const query = url.slice(i + 1);
  return { ruta: url.slice(0, i), query: query.length > 0 ? query : null };
};

const esRutaExcluida = (ruta) => RUTAS_EXCLUIDAS.some((re) => re.test(ruta));

const tieneCuerpo = (req) =>
  req.headers['transfer-encoding'] !== undefined ||
  (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');

const esJson = (req) => {
  const tipo = String(req.headers['content-type'] || '').toLowerCase();
  return /^application\/([\w.+-]+\+)?json\b/.test(tipo);
};

const cuerpoParaLog = (req, ruta) => {
  if (RUTA_CUERPO_OMITIDO.test(ruta)) return '<omitido>';
  if (!tieneCuerpo(req)) return null;

  const largoDeclarado = Number(req.headers['content-length']);
  if (Number.isFinite(largoDeclarado) && largoDeclarado > MAX_BODY_BYTES) return '<demasiado-grande>';

  if (!esJson(req)) return '<no-json>';
  // JSON que no se pudo parsear (o aún sin parsear): no hay objeto que registrar
  if (req.body === undefined) return '<no-json>';

  const serializado = JSON.stringify(req.body);
  if (serializado === undefined) return null;
  if (Buffer.byteLength(serializado, 'utf8') > MAX_BODY_BYTES) return '<demasiado-grande>';
  return req.body;
};

const nombreArchivo = (instancia, ts) => {
  // ts = AAAA-MM-DDTHH:mm:ss.sssZ (UTC)
  const fecha = ts.slice(0, 4) + ts.slice(5, 7) + ts.slice(8, 10);
  const hora = ts.slice(11, 13);
  const instanciaSegura = instancia.replace(/[^\w.-]/g, '_');
  return `${SERVICE}-${instanciaSegura}-${fecha}-${hora}.jsonl`;
};

const escribirArchivo = (dir, archivo, linea) => {
  try {
    const destino = path.join(dir, archivo);
    const anexar = () => fs.appendFile(destino, `${linea}\n`, () => {});
    if (directoriosCreados.has(dir)) {
      anexar();
      return;
    }
    fs.mkdir(dir, { recursive: true }, (err) => {
      if (err) return;
      directoriosCreados.add(dir);
      anexar();
    });
  } catch {
    // nunca propagar
  }
};

// ts = hora de LLEGADA de la petición; el archivo .jsonl se elige por esa hora
const emitir = (req, res, inicio, ts, ruta, query, traceId) => {
  try {
    const instancia = process.env.HOSTNAME || 'local';
    const locals = res.locals || {};
    const identidadPropia = Object.prototype.hasOwnProperty.call(locals, 'datalakeUserId');

    const registro = {
      ts,
      service: SERVICE,
      instance: instancia,
      trace_id: traceId,
      method: req.method,
      path: ruta,
      query,
      status: res.statusCode,
      latency_ms: Math.round(Number(process.hrtime.bigint() - inicio) / 1e6),
      user_id: identidadPropia ? locals.datalakeUserId ?? null : encabezado(req, 'x-user-id'),
      role: identidadPropia ? locals.datalakeRole ?? null : encabezado(req, 'x-user-role'),
      idempotency_key: encabezado(req, 'idempotency-key'),
      error_type: typeof locals.errorType === 'string' ? locals.errorType : null,
      request_body: cuerpoParaLog(req, ruta),
    };

    const linea = JSON.stringify(registro);

    try {
      process.stdout.write(`${PREFIJO}${linea}\n`);
    } catch {
      // stdout no disponible: se ignora
    }

    if (process.env.LOG_DIR) escribirArchivo(process.env.LOG_DIR, nombreArchivo(instancia, ts), linea);
  } catch {
    // nunca propagar
  }
};

const datalakeLog = (req, res, next) => {
  try {
    if (res.locals && res.locals.datalakeActivo) return next();

    const inicio = req.datalakeInicio || process.hrtime.bigint();
    const ts = new Date(req.datalakeLlegada || Date.now()).toISOString();
    const recibido = encabezado(req, 'x-trace-id');
    const traceId = recibido && TRACE_ID_VALIDO.test(recibido) ? recibido : generarTraceId();
    const { ruta, query } = separarUrl(req.originalUrl || req.url || '');

    res.locals.datalakeActivo = true;
    res.locals.traceId = traceId;
    res.setHeader('x-trace-id', traceId);

    if (!esRutaExcluida(ruta)) {
      res.once('finish', () => emitir(req, res, inicio, ts, ruta, query, traceId));
    }
  } catch {
    // nunca propagar
  }
  return next();
};

// Se registra ANTES de cualquier otro middleware: solo anota la hora de llegada,
// para que ts y latency_ms cuenten también el parseo del cuerpo.
datalakeLog.marcarLlegada = (req, res, next) => {
  try {
    req.datalakeLlegada = Date.now();
    req.datalakeInicio = process.hrtime.bigint();
  } catch {
    // nunca propagar
  }
  next();
};

module.exports = datalakeLog;
