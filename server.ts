import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import WebSocket, { WebSocketServer } from 'ws';
import { MigPyEngine } from './src/engine/migPyEngine.ts';
import type { MigPyEndpointConfig, VoteKickConfig } from './src/types.ts';

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json());
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      if (req.path.startsWith('/api')) {
        res.status(400).json({ ok: false, error: 'Payload JSON tidak valid.' });
        return;
      }
    }
    next(err);
  });

  const engine = new MigPyEngine();

  app.get('/api/health', (_req, res) => {
    const snap = engine.getSnapshot();
    res.json({
      ok: true,
      restBaseUrl: snap.config.restBaseUrl,
      udpHost: snap.config.udpHost,
      udpPort: snap.config.udpPort,
    });
  });

  app.get('/api/state', (_req, res) => {
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/config', (req, res) => {
    try {
      const config = engine.updateConfig((req.body ?? {}) as Partial<MigPyEndpointConfig>);
      res.json({ ok: true, config, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/login', async (req, res) => {
    try {
      const { username, password, invisible, slotIndex, connectUdp } = (req.body ?? {}) as {
        username?: string;
        password?: string;
        invisible?: boolean;
        slotIndex?: number | null;
        connectUdp?: boolean;
      };
      const account = await engine.loginAccount({
        username: username ?? '',
        password: password ?? '',
        invisible: Boolean(invisible),
        slotIndex,
        connectUdp,
      });
      res.json({ ok: true, account, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/login-batch', async (req, res) => {
    try {
      const { slots } = (req.body ?? {}) as {
        slots?: Array<{ slotIndex: number; username: string; password: string; invisible?: boolean }>;
      };
      const result = await engine.loginSlotsBatch(Array.isArray(slots) ? slots : []);
      res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/:id/refresh', async (req, res) => {
    try {
      await engine.refreshAccountToken(req.params.id);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/:id/reconnect', (req, res) => {
    try {
      engine.reconnectAccountUdp(req.params.id);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/:id/logout', (req, res) => {
    engine.logoutAccount(req.params.id);
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.delete('/api/accounts/:id', (req, res) => {
    engine.removeAccount(req.params.id);
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/accounts/ping', (req, res) => {
    try {
      const { accountId } = (req.body ?? {}) as { accountId?: string };
      const count = engine.sendManualPing(accountId);
      res.json({ ok: true, count, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/accounts/disconnect-all', (_req, res) => {
    engine.disconnectAll();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/rooms/users', async (req, res) => {
    try {
      const { roomId } = (req.body ?? {}) as { roomId?: string };
      const room = await engine.fetchRoomUsers(roomId ?? '');
      res.json({ ok: true, room, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/join', (req, res) => {
    try {
      const { roomId, accountId } = (req.body ?? {}) as { roomId?: string; accountId?: string };
      engine.joinRoom(roomId ?? '', accountId);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/leave', (req, res) => {
    try {
      const { roomId, accountId } = (req.body ?? {}) as {
        roomId?: string;
        accountId?: string;
      };
      engine.leaveRoom(roomId ?? '', accountId);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/message', (req, res) => {
    try {
      const { accountId, roomId, content } = (req.body ?? {}) as {
        accountId?: string;
        roomId?: string;
        content?: string;
      };
      if (!accountId) throw new Error('Pilih akun pengirim.');
      const result = engine.sendRoomMessage({
        accountId,
        roomId: roomId ?? '',
        content: content ?? '',
      });
      res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/slash', (req, res) => {
    try {
      const { accountId, roomId, command, args, target } = (req.body ?? {}) as {
        accountId?: string;
        roomId?: string;
        command?: string;
        args?: string;
        target?: string;
      };
      if (!accountId) throw new Error('Pilih akun pengirim.');
      engine.sendSlashCommand({
        accountId,
        roomId: roomId ?? '',
        command: command ?? '',
        args: args ?? '',
        target,
      });
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/events/clear', (_req, res) => {
    engine.clearRoomEvents();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/votekick/config', (req, res) => {
    try {
      const voteKickConfig = engine.updateVoteKickConfig((req.body ?? {}) as Partial<VoteKickConfig>);
      res.json({ ok: true, voteKickConfig, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/votekick/run', async (req, res) => {
    try {
      const result = await engine.runVoteKick((req.body ?? {}) as Partial<VoteKickConfig>);
      res.json({ ok: true, ...result, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/votekick/stop', (_req, res) => {
    engine.stopVoteKick();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.post('/api/bank/login', async (req, res) => {
    try {
      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      const bank = await engine.loginBank(username ?? '', password ?? '');
      res.json({ ok: true, bank, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/logout', (_req, res) => {
    const bank = engine.logoutBank();
    res.json({ ok: true, bank, snapshot: engine.getSnapshot() });
  });

  app.post('/api/bank/pin', async (req, res) => {
    try {
      const { target, password, newPin } = (req.body ?? {}) as {
        target?: string;
        password?: string;
        newPin?: string;
      };
      await engine.setTransferPin({
        target: target || 'bank',
        password: password ?? '',
        newPin: newPin ?? '',
      });
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/flat', async (req, res) => {
    try {
      const { pin, targetAmount, slotUsernames } = (req.body ?? {}) as {
        pin?: string;
        targetAmount?: number;
        slotUsernames?: Array<{ slotIndex: number; username: string }>;
      };
      const flatRun = await engine.runFlatTransfer({
        pin: pin ?? '',
        targetAmount: Number(targetAmount ?? 3),
        slotUsernames: Array.isArray(slotUsernames) ? slotUsernames : [],
      });
      res.json({ ok: true, flatRun, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/even-out', async (req, res) => {
    try {
      const { pin } = (req.body ?? {}) as { pin?: string };
      const flatRun = await engine.runEvenOutBalanceTroop({ pin: pin ?? '' });
      res.json({ ok: true, flatRun, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/raw', (req, res) => {
    try {
      const { accountId, payload } = (req.body ?? {}) as {
        accountId?: string;
        payload?: Record<string, unknown>;
      };
      if (!accountId) throw new Error('Pilih akun aktif terlebih dahulu.');
      if (!payload || typeof payload !== 'object') throw new Error('Payload JSON tidak valid.');
      engine.sendRawAppFrame(accountId, payload);
      res.json({ ok: true, snapshot: engine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/logs/clear', (_req, res) => {
    engine.clearLogs();
    res.json({ ok: true, snapshot: engine.getSnapshot() });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint API tidak ditemukan.' });
  });

  const server = http.createServer(app);
  const uiWss = new WebSocketServer({ server, path: '/api/ws', perMessageDeflate: false });

  const uiClients = new Set<WebSocket>();
  engine.subscribe((snapshot) => {
    const msg = JSON.stringify({ type: 'snapshot', data: snapshot });
    for (const client of uiClients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(msg);
        } catch {
          // ignore send errors
        }
      }
    }
  });

  uiWss.on('connection', (ws) => {
    uiClients.add(ws);
    try {
      ws.send(JSON.stringify({ type: 'snapshot', data: engine.getSnapshot() }));
    } catch {
      // ignore
    }
    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(raw.toString()) as { type?: string };
        if (parsed.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        // ignore
      }
    });
    ws.on('close', () => {
      uiClients.delete(ws);
    });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const transformed = await vite.transformRequest('/@vite/client');
        if (!transformed?.code) {
          next();
          return;
        }
        const patchedCode = transformed.code
          .replace(
            /transport\.connect\(createHMRHandler\(handleMessage\)\);?/,
            '/* HMR WebSocket disabled */'
          )
          .replace(
            /else throw new SendBeforeConnectError\("send was called before connect"\);/,
            'else return;'
          );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(patchedCode);
      } catch {
        next();
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`MigPy Client Console listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
