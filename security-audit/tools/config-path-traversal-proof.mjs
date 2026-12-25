// Uses the project's compiled ConfigManager in a throwaway temp directory.
// Proves that an authenticated settings update can register an out-of-root persona path,
// and the persona write endpoint then writes to that path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const configModule = await import(pathToFileURL(path.resolve('dist/config.js')).href);
const { ConfigManager } = configModule;
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-config-proof-'));
const projectRoot = path.join(base, 'project');
const outsideDir = path.join(base, 'outside');
fs.mkdirSync(path.join(projectRoot, 'prompts'), { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
const settings = {
  wx: { binPath: 'wx', serverUrl: 'http://127.0.0.1:6175', account: '', cursorFile: 'data/cursor.txt', reconnectDelayMs: 3000, sendWaitSeconds: 30 },
  agy: { binPath: 'agy', model: 'test', effort: 'low', sandbox: true, sandboxDir: '.sandbox', disableTerminal: true, disableSlashCommands: true, printTimeoutSeconds: 10, decisionTimeoutSeconds: 5 },
  persona: { systemPromptFile: 'prompts/persona.md', dshSystemPromptFile: 'prompts/persona-dsh.md', modelPromptFiles: { pwn: '../outside/escaped.txt' } },
  watchChats: [],
  context: { maxTurnsBeforeCompact: 10, maxCharsBeforeCompact: 1000, maxCompactionsBeforeReset: 1, summaryLookbackHours: 1, historyRetentionHours: 1 },
  webUi: { host: '127.0.0.1', port: 3721 },
  bot: { autoStart: false, maxLogEntries: 50 },
};
fs.writeFileSync(path.join(projectRoot, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
fs.writeFileSync(path.join(projectRoot, 'prompts', 'persona.md'), 'safe', 'utf8');
fs.writeFileSync(path.join(projectRoot, 'prompts', 'persona-dsh.md'), 'safe', 'utf8');
const cfg = new ConfigManager(projectRoot);
const saved = cfg.savePersonaPrompt('PATH_TRAVERSAL_WRITE_PROOF_2f9a', 'pwn');
const writtenPath = path.resolve(projectRoot, saved.filePath);
const outsidePath = path.join(outsideDir, 'escaped.txt');
const result = {
  requestKey: 'pwn',
  configuredRelativePath: settings.persona.modelPromptFiles.pwn,
  resolvedWritePath: path.relative(base, writtenPath).replace(/\\/g, '/'),
  equalsOutsideRootTarget: writtenPath === outsidePath,
  wroteOutsideProjectRoot: fs.existsSync(outsidePath) && fs.readFileSync(outsidePath, 'utf8') === 'PATH_TRAVERSAL_WRITE_PROOF_2f9a',
  contentBytes: fs.existsSync(outsidePath) ? fs.statSync(outsidePath).size : 0,
};
process.stdout.write(JSON.stringify(result, null, 2) + '\n');
fs.rmSync(base, { recursive: true, force: true });
