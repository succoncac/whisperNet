import express from 'express';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer, WebSocket } from 'ws';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Strict 30-Minute Ephemeral Message Lifetime (1,800,000 ms)
const TTL_MS = 30 * 60 * 1000;
const MAX_MESSAGES_IN_RAM = 500;
const NONCE_DEDUP_TTL_MS = 60 * 1000;
const MAX_NONCE_ENTRIES = 1000;
const SOCKET_DUP_WINDOW_MS = 350;

// Strip dangerous ASCII control chars and Unicode Bidi overrides (prevents URL spoofing & invisible watermarks)
const UNSAFE_CHARS_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export interface EphemeralMessage {
  id: string;
  content: string;
  timestamp: number;
  expiresAt: number;
}

interface NonceEntry {
  record: EphemeralMessage;
  expiresAt: number;
}

interface RateBucket {
  tokens: number;
  lastRefill: number;
}

interface RecentSocketMessage {
  content: string;
  at: number;
  record: EphemeralMessage;
}

// Pure In-Memory Ephemeral RAM Message Store (Zero database, zero disk logs, zero sender metadata)
let memoryMessages: EphemeralMessage[] = [];

// Short-lived idempotency map (clientNonce -> server-minted opaque record); never broadcast to other users
const nonceDedupMap = new Map<string, NonceEntry>();

function purgeExpiredMessages(): number {
  const now = Date.now();
  const cutoff = now - TTL_MS;
  let removed = 0;

  // O(1) fast-path check: messages are ordered chronologically by server timestamp
  if (memoryMessages.length > 0 && memoryMessages[0].timestamp <= cutoff) {
    const before = memoryMessages.length;
    memoryMessages = memoryMessages.filter((msg) => msg.timestamp > cutoff);
    removed = before - memoryMessages.length;
  }

  // Purge expired idempotency nonces so no temporary correlation tokens linger in RAM
  if (nonceDedupMap.size > 0) {
    for (const [key, entry] of nonceDedupMap) {
      if (entry.expiresAt <= now || entry.record.timestamp <= cutoff) {
        nonceDedupMap.delete(key);
      }
    }
  }

  return removed;
}

function sanitizeMessageContent(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(UNSAFE_CHARS_REGEX, '').trim();
}

function sanitizeClientNonce(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return undefined;
  return /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : undefined;
}

function mintOpaqueMessageId(): string {
  // 96-bit CSPRNG opaque hex ID: zero timestamp, zero sequence counter, zero sender fingerprint
  return crypto.randomBytes(12).toString('hex');
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', 1);
  const server = http.createServer(app);

  // Disable perMessageDeflate for instant sub-millisecond WebSocket frame delivery & cap frame size
  const wss = new WebSocketServer({
    server,
    path: '/ws',
    perMessageDeflate: false,
    maxPayload: 16 * 1024,
  });

  wss.on('error', () => {
    // Prevent unhandled server socket errors from crashing process without logging client metadata
  });

  // Enable TCP_NODELAY and TCP keep-alive on all incoming connections for zero-latency packet push
  server.on('connection', (socket) => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
  });

  const allowedOriginsRaw = process.env.ALLOWED_ORIGINS || '*';
  const allowedOrigins = allowedOriginsRaw
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  function isOriginAllowed(origin?: string): boolean {
    if (allowedOrigins.includes('*')) return true;
    if (!origin) return true;
    return allowedOrigins.includes(origin);
  }

  // Forced HTTP -> HTTPS 301 Redirect, Privacy/Security Headers & CORS Middleware (Zero IP/request logging)
  app.use((req, res, next) => {
    const hostHeader = String(req.headers.host || '');
    const hostname = hostHeader.split(':')[0].toLowerCase();
    const isLocalhost =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '[::1]' ||
      hostname === '0.0.0.0' ||
      hostname.endsWith('.local');

    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();

    if (!isLocalhost && forwardedProto === 'http') {
      res.redirect(301, `https://${hostHeader}${req.originalUrl}`);
      return;
    }

    if (!isLocalhost) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }

    // Strict privacy & anti-fingerprinting headers on every response
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), interest-cohort=(), browsing-topics=(), payment=(), usb=(), bluetooth=()'
    );

    const origin = req.headers.origin;
    if (allowedOrigins.includes('*')) {
      res.setHeader('Access-Control-Allow-Origin', origin || '*');
    } else if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
    }

    if (req.method === 'OPTIONS') {
      res.status(200).json({ ok: true });
      return;
    }
    next();
  });

  app.use(express.json({ limit: '16kb' }));

  // Ensure malformed JSON body requests always return strict JSON instead of default Express HTML error
  app.use(
    (
      err: Error & { status?: number; type?: string },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err && (err instanceof SyntaxError || err.type === 'entity.parse.failed')) {
        res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
        return;
      }
      next(err);
    }
  );

  const clients = new Set<WebSocket>();
  const aliveSockets = new WeakMap<WebSocket, boolean>();
  // Zero-IP ephemeral per-socket rate limiter & burst-duplicate guard (garbage-collected on disconnect)
  const socketRateBuckets = new WeakMap<WebSocket, RateBucket>();
  const socketLastMessage = new WeakMap<WebSocket, RecentSocketMessage>();

  function rememberNonce(clientNonce: string, record: EphemeralMessage, now: number) {
    if (nonceDedupMap.size >= MAX_NONCE_ENTRIES) {
      const oldestKey = nonceDedupMap.keys().next().value;
      if (oldestKey) nonceDedupMap.delete(oldestKey);
    }
    nonceDedupMap.set(clientNonce, {
      record,
      expiresAt: now + NONCE_DEDUP_TTL_MS,
    });
  }

  function consumeSocketToken(ws: WebSocket): boolean {
    const now = Date.now();
    const capacity = 10;
    const refillPerMs = 2.5 / 1000;
    const bucket = socketRateBuckets.get(ws) || { tokens: capacity, lastRefill: now };
    const elapsed = Math.max(0, now - bucket.lastRefill);
    const tokens = Math.min(capacity, bucket.tokens + elapsed * refillPerMs);
    if (tokens < 1) {
      socketRateBuckets.set(ws, { tokens, lastRefill: now });
      return false;
    }
    socketRateBuckets.set(ws, { tokens: tokens - 1, lastRefill: now });
    return true;
  }

  function broadcast(payload: Record<string, unknown>, excludeClient?: WebSocket) {
    if (clients.size === 0) return;
    let serialized: string | null = null;
    for (const client of clients) {
      if (client !== excludeClient && client.readyState === WebSocket.OPEN) {
        if (serialized === null) {
          serialized = JSON.stringify(payload);
        }
        client.send(serialized);
      }
    }
  }

  function appendMessage(
    rawContent: unknown,
    rawClientNonce?: unknown,
    senderWs?: WebSocket
  ): EphemeralMessage | null {
    purgeExpiredMessages();
    const content = sanitizeMessageContent(rawContent);
    if (!content) return null;
    const truncated = content.slice(0, 2000);
    const now = Date.now();
    const clientNonce = sanitizeClientNonce(rawClientNonce);

    // Idempotent retry check without ever leaking clientNonce to other clients
    if (clientNonce) {
      const existingEntry = nonceDedupMap.get(clientNonce);
      if (existingEntry && existingEntry.expiresAt > now) {
        return existingEntry.record;
      }
    }

    // Zero-IP per-socket burst-duplicate guard (blocks OS/IME/Enter double-fire even with different nonces)
    if (senderWs) {
      const recent = socketLastMessage.get(senderWs);
      if (recent && recent.content === truncated && now - recent.at <= SOCKET_DUP_WINDOW_MS) {
        if (clientNonce) {
          rememberNonce(clientNonce, recent.record, now);
        }
        return recent.record;
      }
    }

    const record: EphemeralMessage = {
      id: mintOpaqueMessageId(),
      content: truncated,
      timestamp: now,
      expiresAt: now + TTL_MS,
    };

    memoryMessages.push(record);
    if (memoryMessages.length > MAX_MESSAGES_IN_RAM) {
      memoryMessages = memoryMessages.slice(-MAX_MESSAGES_IN_RAM);
    }

    if (senderWs) {
      socketLastMessage.set(senderWs, {
        content: truncated,
        at: now,
        record,
      });
    }

    if (clientNonce) {
      rememberNonce(clientNonce, record, now);
    }

    // Broadcast ONLY server-minted opaque record to all other connected clients (zero sender metadata)
    broadcast(
      {
        type: 'message:created',
        message: record,
        ttlMs: TTL_MS,
        serverTime: now,
      },
      senderWs
    );

    return record;
  }

  // Server-side exact 30-minute TTL sweeper every 1 second (O(1) fast-path when nothing expired)
  setInterval(() => {
    const purged = purgeExpiredMessages();
    if (purged > 0) {
      broadcast({
        type: 'messages:sync',
        messages: memoryMessages,
        ttlMs: TTL_MS,
        serverTime: Date.now(),
      });
    }
  }, 1000);

  // Dead-socket heartbeat sweeper every 30 seconds to free ghost connections on mobile networks
  setInterval(() => {
    for (const ws of clients) {
      if (aliveSockets.get(ws) === false) {
        clients.delete(ws);
        try {
          ws.terminate();
        } catch {
          // Ignore termination error
        }
        continue;
      }
      aliveSockets.set(ws, false);
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      } catch {
        clients.delete(ws);
      }
    }
  }, 30000);

  wss.on('connection', (ws: WebSocket, req) => {
    if (!isOriginAllowed(req.headers.origin)) {
      ws.close(1008, 'Origin not allowed');
      return;
    }

    req.socket?.setNoDelay?.(true);
    purgeExpiredMessages();
    clients.add(ws);
    aliveSockets.set(ws, true);

    ws.on('pong', () => {
      aliveSockets.set(ws, true);
    });

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'messages:sync',
          messages: memoryMessages,
          ttlMs: TTL_MS,
          serverTime: Date.now(),
        })
      );
    }

    ws.on('message', (raw) => {
      aliveSockets.set(ws, true);
      try {
        const data = JSON.parse(String(raw));
        if (!data || typeof data !== 'object') return;

        if (data.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            const now = Date.now();
            ws.send(JSON.stringify({ type: 'pong', timestamp: now, serverTime: now }));
          }
        } else if (data.type === 'message:send' && typeof data.content === 'string') {
          if (!consumeSocketToken(ws)) return;
          const clientNonce = sanitizeClientNonce(data.clientNonce ?? data.id);
          const record = appendMessage(data.content, clientNonce, ws);
          if (record && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'message:ack',
                id: record.id,
                clientNonce,
                message: record,
                ttlMs: TTL_MS,
                serverTime: Date.now(),
              })
            );
          }
        }
      } catch {
        // Ignore malformed WS frames
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
    });

    ws.on('error', () => {
      clients.delete(ws);
    });
  });

  // GET /api/messages (and /api/global/messages alias)
  app.get(['/api/messages', '/api/global/messages'], (_req, res) => {
    purgeExpiredMessages();
    const now = Date.now();
    res.status(200).json({
      ok: true,
      ttlMs: TTL_MS,
      messages: memoryMessages,
      timestamp: now,
      serverTime: now,
    });
  });

  // POST /api/messages (and /api/global/messages alias)
  app.post(['/api/messages', '/api/global/messages'], (req, res) => {
    try {
      if (typeof req.body?.content !== 'string') {
        res.status(400).json({
          ok: false,
          error: 'Message content must be a string.',
        });
        return;
      }

      const content = sanitizeMessageContent(req.body.content);
      const clientNonce = sanitizeClientNonce(req.body?.clientNonce ?? req.body?.id);

      if (!content) {
        res.status(400).json({
          ok: false,
          error: 'Message content cannot be empty.',
        });
        return;
      }

      if (content.length > 2000) {
        res.status(400).json({
          ok: false,
          error: 'Message exceeds maximum length of 2000 characters.',
        });
        return;
      }

      const record = appendMessage(content, clientNonce);
      const now = Date.now();
      res.status(200).json({
        ok: true,
        clientNonce,
        message: record,
        ttlMs: TTL_MS,
        timestamp: now,
        serverTime: now,
      });
    } catch {
      res.status(500).json({
        ok: false,
        error: 'Failed to post message.',
      });
    }
  });

  // Catch-all for unknown /api/* routes ensuring strict JSON response
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint not found.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(
      express.static(distPath, {
        maxAge: '7d',
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
          }
        },
      })
    );
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = Number(process.env.PORT) || 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Ephemeral Public Board running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
