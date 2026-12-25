import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';

/**
 * 极简无状态 MCP stdio 桥接进程（运行在 agy 隔离挂载命名空间内）：
 * - 不直接执行任何宿主机命令，只把 MCP JSON-RPC 工具调用转发至宿主挂载的专属 Unix Socket
 * - 每轮携带一次性随机 authToken（来自只读 token 文件 argv[3] 或环境变量 WB_MCP_TOKEN），由宿主恒定时间校验
 * - 真正命令执行由宿主 WorkbenchManager 在全新 pivot_root + unshare(-U -r -m -p -n --kill-child=SIGKILL) 硬沙箱中完成
 */

const socketPath = process.argv[2] || '/tmp/.agy-ns-jail/wb-mcp.sock';
const tokenFilePath = process.argv[3] || '';
let authToken = (process.env.WB_MCP_TOKEN || '').trim();
if (!authToken && tokenFilePath) {
  try {
    authToken = fs.readFileSync(tokenFilePath, 'utf-8').trim();
  } catch {
    authToken = '';
  }
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function sendResponse(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}

function callHostOverUds(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify(payload) + '\n', 'utf-8');
    });

    let buf = '';
    let settled = false;

    const done = (err: Error | null, res?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      try {
        client.destroy();
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(res || {});
    };

    client.setEncoding('utf-8');
    client.on('data', (chunk: string) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        const line = buf.slice(0, idx).trim();
        try {
          done(null, JSON.parse(line) as Record<string, unknown>);
        } catch (err) {
          done(new Error(`宿主响应 JSON 解析失败: ${(err as Error).message}`));
        }
      }
    });
    client.on('error', (err) => done(err));
    client.on('end', () => {
      if (!settled) done(new Error('宿主沙箱通道已断开'));
    });
  });
}

const TOOL_SCHEMA = {
  name: 'workbench_exec',
  description:
    '在严格隔离的 Linux 内核沙箱（/workspace 仅映射当前私聊工作区）中执行命令（如 python3 处理 docx/pptx/xlsx/pdf、libreoffice 转换、pandoc 排版等）。所有中间脚本和临时渲染图请放入 /tmp 或 /workspace/_tmp/，最终交付文档请保存在 /workspace 根目录或子目录中。',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: '要在沙箱内 /bin/bash -c 中执行的命令字符串',
      },
      cwd: {
        type: 'string',
        description: '可选，相对于 /workspace 的子目录（默认为 /workspace）',
      },
      timeout_seconds: {
        type: 'number',
        description: '可选，单条命令超时秒数（上限由宿主策略决定）',
      },
    },
    required: ['command'],
  },
};

async function handleRequest(req: JsonRpcReq): Promise<void> {
  const id = req.id;
  const method = String(req.method || '');

  // Notifications without id require no response
  if (id === undefined) return;

  if (method === 'initialize') {
    sendResponse({
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'workbench', version: '1.0.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    sendResponse({ id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    sendResponse({ id, result: { tools: [TOOL_SCHEMA] } });
    return;
  }

  if (method === 'tools/call') {
    const params = req.params || {};
    const name = String(params.name || '');
    const args = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;

    if (name !== 'workbench_exec') {
      sendResponse({
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `拒绝调用未知工具: ${name}` }],
        },
      });
      return;
    }

    try {
      const hostRes = await callHostOverUds({
        action: 'exec',
        authToken,
        command: String(args.command || ''),
        cwdRel: typeof args.cwd === 'string' ? args.cwd : undefined,
        timeoutSeconds:
          typeof args.timeout_seconds === 'number' && Number.isFinite(args.timeout_seconds)
            ? args.timeout_seconds
            : undefined,
      });

      const ok = Boolean(hostRes.ok);
      const exitCode = hostRes.exitCode ?? -1;
      const durationMs = Number(hostRes.durationMs || 0);
      const stdout = String(hostRes.stdout || '');
      const stderr = String(hostRes.stderr || '');
      const killedReason = typeof hostRes.killedReason === 'string' ? hostRes.killedReason : '';

      const lines = [
        `exit_code: ${exitCode} | duration_ms: ${durationMs}${killedReason ? ` | reason: ${killedReason}` : ''}`,
      ];
      if (stdout) lines.push(`--- stdout ---\n${stdout}`);
      if (stderr) lines.push(`--- stderr ---\n${stderr}`);

      sendResponse({
        id,
        result: {
          isError: !ok,
          content: [{ type: 'text', text: lines.join('\n') }],
        },
      });
    } catch (err) {
      sendResponse({
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `沙箱执行器调用失败: ${(err as Error).message}` }],
        },
      });
    }
    return;
  }

  sendResponse({
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const req = JSON.parse(trimmed) as JsonRpcReq;
    void handleRequest(req);
  } catch {
    // ignore malformed line
  }
});
