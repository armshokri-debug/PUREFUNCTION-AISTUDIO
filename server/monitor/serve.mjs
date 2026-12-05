/*
 * Entry point for the self-hosted monitoring receiver.
 * Reads its configuration from the environment only: no token is committed.
 */
import { createMonitorReceiver } from './receiver.mjs';

const port = Number(process.env.MONITOR_PORT ?? 8099);
const host = process.env.MONITOR_HOST ?? '127.0.0.1';
const adminToken = process.env.MONITOR_ADMIN_TOKEN ?? '';
const ingestToken = process.env.MONITOR_INGEST_TOKEN ?? '';

try {
  const receiver = createMonitorReceiver({
    adminToken,
    allowedOrigins: (process.env.MONITOR_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean),
    ...(ingestToken ? { ingestToken } : {})
  });
  const listening = await receiver.listen(Number.isInteger(port) ? port : 8099, host);
  console.log(`monitor receiver listening on ${listening.url}`);
  const stop = async () => {
    await receiver.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    void stop();
  });
  process.on('SIGINT', () => {
    void stop();
  });
} catch (error) {
  const reason = error instanceof Error ? error.message : 'unknown error';
  console.error(`monitor receiver refused to start: ${reason}`);
  process.exit(1);
}
