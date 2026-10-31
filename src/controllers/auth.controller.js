const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const env = require('../config/env');
const { prisma } = require('../config/db');

// Mismo mensaje en ambos casos para no revelar qué usuarios existen
const CREDENCIALES_INVALIDAS = 'Usuario o clave incorrectos';

const login = async (req, res) => {
  const { usuario, clave } = req.body || {};

  if (typeof usuario !== 'string' || typeof clave !== 'string' || !usuario || !clave) {
    return res.status(400).json({ message: 'Los campos usuario y clave son obligatorios' });
  }

  try {
    const registro = await prisma.usuario.findUnique({ where: { usuario } });

    if (!registro) {
      return res.status(401).json({ message: CREDENCIALES_INVALIDAS });
    }

    const claveValida = await bcrypt.compare(clave, registro.clave_hash);

    if (!claveValida) {
      return res.status(401).json({ message: CREDENCIALES_INVALIDAS });
    }

    const payload = { id: registro.id, usuario: registro.usuario, rol: registro.rol };
    const token = jwt.sign(payload, env.jwtSecret, { expiresIn: env.jwtExpiresIn });

    return res.status(200).json({ token });
  } catch (error) {
    console.error('Error en el login:', error);
    return res.status(500).json({ message: 'Error interno al generar el token' });
  }
};

module.exports = { login };
