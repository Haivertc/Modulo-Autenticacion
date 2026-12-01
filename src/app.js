const express = require('express');
const cors = require('cors');
const morgan = require('morgan');

const authRoutes = require('./routes/auth.routes');
const datalakeLog = require('./middlewares/datalakeLog');

const app = express();

// Middlewares
app.use(datalakeLog.marcarLlegada);
app.use(cors());
app.use(express.json());
app.use(datalakeLog);
app.use(morgan('dev'));

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'autenticacion' });
});

// Rutas
app.use('/api/auth', authRoutes);

// 404
app.use((req, res) => {
  res.status(404).json({ message: `Ruta no encontrada: ${req.method} ${req.originalUrl}` });
});

// Manejador global de errores
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);

  // Si el error ocurrió antes del middleware del datalake (p. ej. al parsear el JSON),
  // se activa aquí para que la petición igual quede registrada y lleve x-trace-id.
  datalakeLog(req, res, () => {});

  if (err.type === 'entity.parse.failed') {
    res.locals.errorType = 'JsonInvalido';
    return res.status(400).json({ message: 'JSON inválido en el cuerpo de la petición' });
  }

  const status = err.status || 500;
  res.status(status).json({
    message: status === 500 ? 'Error interno del servidor' : err.message,
  });
});

module.exports = app;
