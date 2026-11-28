const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const env = require('../config/env');
const { prisma } = require('../config/db');

// Mismo mensaje en ambos casos para no revelar qué usuarios existen
const CREDENCIALES_INVALIDAS = 'Usuario o clave incorrectos';

// Identidad para el log del datalake: en login sale del token emitido, nunca de encabezados
const identidadLog = (res, userId, role) => {
  res.locals.datalakeUserId = userId;
  res.locals.datalakeRole = role;
};

const login = async (req, res) => {
  const { usuario, clave } = req.body || {};
  identidadLog(res, null, null);

  if (typeof usuario !== 'string' || typeof clave !== 'string' || !usuario || !clave) {
    res.locals.errorType = 'CredencialesInvalidas';
    return res.status(400).json({ message: 'Los campos usuario y clave son obligatorios' });
  }

  try {
    const registro = await prisma.usuario.findUnique({ where: { usuario } });

    if (!registro) {
      res.locals.errorType = 'CredencialesInvalidas';
      return res.status(401).json({ message: CREDENCIALES_INVALIDAS });
    }

    const claveValida = await bcrypt.compare(clave, registro.clave_hash);

    if (!claveValida) {
      res.locals.errorType = 'CredencialesInvalidas';
      return res.status(401).json({ message: CREDENCIALES_INVALIDAS });
    }

    const payload = { id: registro.id, usuario: registro.usuario, rol: registro.rol };
    const token = jwt.sign(payload, env.jwtSecret, { expiresIn: env.jwtExpiresIn });
    identidadLog(res, String(payload.id), payload.rol);

    return res.status(200).json({ token });
  } catch (error) {
    console.error('Error en el login:', error);
    identidadLog(res, null, null);
    res.locals.errorType = 'ErrorInterno';
    return res.status(500).json({ message: 'Error interno al generar el token' });
  }
};

module.exports = { login };
