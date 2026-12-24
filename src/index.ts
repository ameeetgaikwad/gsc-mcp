import { loadConfig } from './config.js';
import { createStore } from './store/index.js';
import { RealGoogleIdentity } from './oauth/google.js';
import { createApp, GOOGLE_CALLBACK_PATH } from './app.js';

async function main() {
  const config = loadConfig();
  const { store, kind } = createStore({ databaseUrl: config.databaseUrl, dataDir: config.dataDir, key: config.encryptionKey });
  await store.init();

  const google = new RealGoogleIdentity(
    config.googleClientId,
    config.googleClientSecret,
    `${config.publicUrl}${GOOGLE_CALLBACK_PATH}`,
    config.googleScopes
  );
  const { app } = createApp({ config, store, google });

  const cleanup = setInterval(() => {
    store.cleanup().catch(err => console.error('[store] cleanup failed:', (err as Error).message));
  }, 10 * 60 * 1000);
  cleanup.unref();

  const server = app.listen(config.port, () => {
    console.log(
      `[start] gsc-mcp listening on :${config.port} | store=${kind} | write tools=${config.enableWriteTools ? 'on' : 'off'} | bing=${config.bingApiKey ? 'on' : 'off'} | allowed accounts=${config.allowedEmails.size}`
    );
    console.log(`[start] MCP URL: ${config.mcpUrl}`);
  });

  const shutdown = () => {
    server.close(() => {
      store.close().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(err => {
  console.error(`[start] ${(err as Error).message}`);
  process.exit(1);
});
