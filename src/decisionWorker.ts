import { parentPort, threadId, workerData } from 'node:worker_threads';
import { ConfigManager } from './config.js';
import { GeminiDecisionClient, type DecisionEvalRequest } from './decisionClient.js';

if (!parentPort) {
  throw new Error('decisionWorker.ts 只能在 worker_threads 中运行');
}

const port = parentPort;

interface DecisionWorkerInitData {
  rootDir: string;
  chatId: string;
  chatName: string;
}

const init = workerData as DecisionWorkerInitData;
const config = new ConfigManager(init.rootDir);
const decision = new GeminiDecisionClient(config);

port.postMessage({
  type: 'ready',
  threadId,
});

port.on('message', async (msg: Record<string, unknown>) => {
  const type = String(msg.type || '');
  const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';

  if (type === 'reload_config') {
    try {
      config.reload();
    } catch {
      // ignore transient reload error
    }
    return;
  }

  if (type === 'shutdown') {
    process.exit(0);
  }

  if (type === 'is_ready') {
    port.postMessage({ type: 'reply', reqId, ok: true, result: decision.isReady() });
    return;
  }

  if (type === 'evaluate') {
    try {
      const req = msg.req as DecisionEvalRequest;
      const res = await decision.evaluate(req);
      port.postMessage({ type: 'reply', reqId, ok: true, result: res });
    } catch (err) {
      port.postMessage({
        type: 'reply',
        reqId,
        ok: false,
        error: (err as Error)?.message || String(err),
      });
    }
  }
});
