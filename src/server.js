const env = require('./config/env');
const app = require('./app');
const { prisma, dbConnect } = require('./config/db');

const start = async () => {
  try {
    await dbConnect();
    app.listen(env.port, () => {
      console.log(`Microservicio Autenticación escuchando en http://localhost:${env.port}`);
    });
  } catch (error) {
    console.error('No se pudo iniciar el servidor:', error.message);
    await prisma.$disconnect();
    process.exit(1);
  }
};

const shutdown = async () => {
  await prisma.$disconnect();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start();
