require('dotenv').config();
const bcrypt = require('bcrypt');
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const saltRounds = Number(process.env.BCRYPT_SALT_ROUNDS) || 10;

// Las credenciales iniciales se leen del entorno, nunca del código fuente
const usuariosSemilla = [
  {
    usuario: process.env.SEED_ADMIN_USUARIO,
    clave: process.env.SEED_ADMIN_CLAVE,
    rol: 'ADMIN',
  },
  {
    usuario: process.env.SEED_ESTUDIANTE_USUARIO,
    clave: process.env.SEED_ESTUDIANTE_CLAVE,
    rol: 'ESTUDIANTE',
  },
];

const main = async () => {
  for (const { usuario, clave, rol } of usuariosSemilla) {
    if (!usuario || !clave) {
      throw new Error(`Faltan las variables SEED_* para el usuario con rol ${rol}`);
    }

    const clave_hash = await bcrypt.hash(clave, saltRounds);

    // upsert para que el seed pueda ejecutarse varias veces sin duplicar
    const registro = await prisma.usuario.upsert({
      where: { usuario },
      update: { clave_hash, rol },
      create: { usuario, clave_hash, rol },
    });

    console.log(`Usuario semilla listo: ${registro.usuario} (${registro.rol})`);
  }
};

main()
  .catch((error) => {
    console.error('Error ejecutando el seed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
