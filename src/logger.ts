import { EventEmitter } from 'node:events';
import type { LogEntry, LogLevel } from './types.js';

export class BotLogger extends EventEmitter {
  private entries: LogEntry[] = [];
  private maxEntries: number;
  private seq = 0;

  constructor(maxEntries = 300) {
    super();
    this.maxEntries = maxEntries;
  }

  setMaxEntries(maxEntries: number): void {
    this.maxEntries = Math.max(50, maxEntries);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(-this.maxEntries);
    }
  }

  log(level: LogLevel, summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    const entry: LogEntry = {
      id: `${Date.now()}-${++this.seq}`,
      timestamp: Date.now(),
      level,
      chatId: extra?.chatId,
      chatName: extra?.chatName,
      summary,
      detail: extra?.detail,
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }

    const prefix = extra?.chatName ? `[${extra.chatName}] ` : '';
    const time = new Date(entry.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
    const line = `[${time}] [${level.toUpperCase()}] ${prefix}${summary}`;
    if (level === 'error') {
      console.error(line, extra?.detail ?? '');
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }

    this.emit('log', entry);
    return entry;
  }

  info(summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    return this.log('info', summary, extra);
  }

  warn(summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    return this.log('warn', summary, extra);
  }

  error(summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    return this.log('error', summary, extra);
  }

  message(summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    return this.log('message', summary, extra);
  }

  decision(summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    return this.log('decision', summary, extra);
  }

  compaction(summary: string, extra?: { chatId?: string; chatName?: string; detail?: unknown }): LogEntry {
    return this.log('compaction', summary, extra);
  }

  getEntries(limit = 200): LogEntry[] {
    return this.entries.slice(-limit);
  }

  clear(): void {
    this.entries = [];
  }
}
