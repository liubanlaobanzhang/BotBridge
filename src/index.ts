import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyClient } from './agyClient.js';
import { AiStudioClient } from './aiStudioClient.js';
import { AuthManager } from './authManager.js';
import { BotEngine } from './botEngine.js';
import { ConfigManager } from './config.js';
import { GeminiDecisionClient } from './decisionClient.js';
import { DshClient } from './dshClient.js';
import { GeminiLiveClient } from './geminiLiveClient.js';
import { BotLogger } from './logger.js';
import { createServer } from './server.js';
import { StateStore } from './stateStore.js';
import { WxClient } from './wxClient.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

async function main(): Promise<void> {
  const config = new ConfigManager(rootDir);
  const settings = config.getSettings();
  const logger = new BotLogger(settings.bot.maxLogEntries || 300);
  const store = new StateStore(rootDir);
  const wx = new WxClient(config, logger);
  const agy = new AgyClient(config, logger);
  const dsh = new DshClient(config, logger);
  const aiStudio = new AiStudioClient(config);
  const decision = new GeminiDecisionClient(config);
  const geminiLive = new GeminiLiveClient(config);
  const auth = new AuthManager(rootDir, config);
  const engine = new BotEngine(config, logger, wx, agy, dsh, aiStudio, decision, store, geminiLive);

  const app = createServer(rootDir, config, logger, wx, agy, decision, aiStudio, auth, engine, geminiLive);
  const { host, port } = settings.webUi;

  const server = app.listen(port, host, () => {
    logger.info(`Web UI 仪表盘已启动: http://${host}:${port}`);
  });

  await engine.initialize();

  const shutdown = () => {
    logger.info('收到退出信号，正在优雅关闭...');
    engine.shutdown();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('启动失败:', err);
  process.exit(1);
});
