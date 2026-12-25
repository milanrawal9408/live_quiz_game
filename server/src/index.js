import { env } from './config/env.js';
import { connectDB, disconnectDB } from './db/connect.js';
import { createServerInstance } from './app.js';

async function main() {
  await connectDB(env.mongodbUri);
  const { server, stateStore, closeAll } = await createServerInstance(env);

  server.listen(env.port, () => {
    console.log(
      `[9PM Live Quiz] Server listening on http://localhost:${env.port} | StateStore=${stateStore.mode}`
    );
  });

  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}. Shutting down gracefully...`);
    await closeAll();
    await disconnectDB();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[9PM Live Quiz] Fatal startup error:', err);
  process.exit(1);
});
