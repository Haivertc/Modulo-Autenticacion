const { PrismaClient } = require('@prisma/client');

// Instancia única compartida por todo el servicio
const prisma = new PrismaClient();

const dbConnect = async () => {
  try {
    await prisma.$connect();
    console.log('PostgreSQL conectado mediante Prisma');
  } catch (error) {
    console.error(`Error al conectar a PostgreSQL: ${error.message}`);
    throw error;
  }
};

module.exports = { prisma, dbConnect };
