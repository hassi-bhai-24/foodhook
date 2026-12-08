import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import multer from 'multer';
import { WebSocketServer } from 'ws';
import {
  getDb,
  cleanupExpiredGuests,
  touchGuestSession,
  listChats,
  getChat,
  saveChat,
  deleteChatById,
  markChatShared,
  getSharedChat,
  getUserProfile,
  upsertUserProfile,
} from './src/server/db.ts';
import {
  checkRateLimit,
  validateImageDataUrl,
  streamChatToSse,
  transcribeAudio,
  synthesizeSpeech,
  type ChatInputMessage,
} from './src/server/brain.ts';
import {
  getAuthenticatedUser,
  handleAuthSession,
  handleAuthLogout,
  handleAuthLogin,
  handleAuthCallback,
} from './src/server/auth.ts';
import { startLiveBridge } from './src/server/live.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolvePort(): number {
  const portArgIdx = process.argv.indexOf('--port');
  if (portArgIdx >= 0 && process.argv[portArgIdx + 1]) {
    const parsed = Number(process.argv[portArgIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (process.env.NGINX_PORT && process.env.PORT === process.env.NGINX_PORT) {
    return Number(process.env.DEFAULT_APP_PORT) || 3000;
  }
  return Number(process.env.PORT) || 3000;
}
const PORT = resolvePort();

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const CHAT_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const ALLOWED_AUDIO_EXT = /\.(mp3|m4a|wav|webm)$/i;
const ALLOWED_AUDIO_MIME = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/webm',
  'video/webm',
  'application/octet-stream',
]);

function isValidSessionId(val: unknown): val is string {
  return typeof val === 'string' && SESSION_ID_RE.test(val);
}

function getAllowedOrigin(req: { headers: http.IncomingHttpHeaders }): string | null {
  const origin = req.headers.origin;
  if (!origin) return null;
  try {
    const originUrl = new URL(origin);
    const reqHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || '').split(',')[0].trim();
    if (reqHost && originUrl.host === reqHost) {
      return origin;
    }
    const appUrl = process.env.APP_URL?.trim();
    if (appUrl) {
      const appOrigin = new URL(appUrl).origin;
      if (originUrl.origin === appOrigin) return origin;
    }
    if (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1') {
      return origin;
    }
  } catch {
    return null;
  }
  return null;
}

function resolveOwner(
  req: Request,
  explicitSessionId?: unknown
): { ownerId: string; ownerType: 'user' | 'guest' } | null {
  const user = getAuthenticatedUser(req);
  if (user) {
    return { ownerId: user.id, ownerType: 'user' };
  }
  if (isValidSessionId(explicitSessionId)) {
    touchGuestSession(explicitSessionId);
    return { ownerId: explicitSessionId, ownerType: 'guest' };
  }
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
});

async function startServer(): Promise<void> {
  getDb();
  const cleanupTimer = setInterval(() => {
    try {
      cleanupExpiredGuests();
    } catch {
      // Ignore periodic cleanup errors
    }
  }, 6 * 60 * 60_000);
  cleanupTimer.unref();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Same-origin / app-origin CORS & security headers
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      const allowed = getAllowedOrigin(req);
      if (!allowed) {
        res.status(403).json({ error: 'Cross-origin requests are not allowed.' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', allowed);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '8mb' }));

  /* ---------------- Health ---------------- */
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  /* ---------------- Auth ---------------- */
  app.get('/api/auth/session', handleAuthSession);
  app.post('/api/auth/logout', handleAuthLogout);
  app.get('/api/auth/login', handleAuthLogin);
  app.get(['/api/auth/callback', '/api/auth/callback/'], (req: Request, res: Response, next: NextFunction) => {
    handleAuthCallback(req, res).catch(next);
  });

  /* ---------------- Optional User Profile ---------------- */
  app.get('/api/profile', (req: Request, res: Response) => {
    const user = getAuthenticatedUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in to view your saved profile.' });
      return;
    }
    res.json({ profile: getUserProfile(user.id) });
  });

  app.post('/api/profile', (req: Request, res: Response) => {
    const user = getAuthenticatedUser(req);
    if (!user) {
      res.status(401).json({ error: 'Sign in to save a personal profile.' });
      return;
    }
    const body = req.body as { diet?: string; allergies?: string; age_group?: string };
    upsertUserProfile(user.id, {
      diet: body?.diet,
      allergies: body?.allergies,
      age_group: body?.age_group,
    });
    res.json({ ok: true });
  });

  /* ---------------- Chat History ---------------- */
  app.get('/api/history', (req: Request, res: Response) => {
    const owner = resolveOwner(req, req.query.sessionId);
    if (!owner) {
      res.status(400).json({ error: 'Missing or invalid sessionId.' });
      return;
    }
    res.json({ chats: listChats(owner.ownerId, owner.ownerType) });
  });

  app.get('/api/history/:id', (req: Request, res: Response) => {
    const chatId = req.params.id;
    if (!CHAT_ID_RE.test(chatId)) {
      res.status(400).json({ error: 'Invalid chat ID.' });
      return;
    }
    const owner = resolveOwner(req, req.query.sessionId);
    if (!owner) {
      res.status(400).json({ error: 'Missing or invalid sessionId.' });
      return;
    }
    const chat = getChat(chatId, owner.ownerId, owner.ownerType);
    if (!chat) {
      res.status(404).json({ error: 'Chat not found.' });
      return;
    }
    res.json({ chat });
  });

  app.post('/api/history', (req: Request, res: Response) => {
    const body = req.body as {
      sessionId?: unknown;
      chat?: {
        id?: unknown;
        title?: unknown;
        updatedAt?: unknown;
        messages?: unknown;
      };
    };
    const owner = resolveOwner(req, body?.sessionId);
    if (!owner) {
      res.status(400).json({ error: 'Missing or invalid sessionId.' });
      return;
    }
    const chat = body?.chat;
    if (!chat || typeof chat.id !== 'string' || !CHAT_ID_RE.test(chat.id)) {
      res.status(400).json({ error: 'Invalid chat payload.' });
      return;
    }
    if (!Array.isArray(chat.messages)) {
      res.status(400).json({ error: 'Chat messages must be an array.' });
      return;
    }
    try {
      saveChat(owner.ownerId, owner.ownerType, {
        id: chat.id,
        title: typeof chat.title === 'string' ? chat.title : 'New chat',
        updatedAt: typeof chat.updatedAt === 'number' ? chat.updatedAt : Date.now(),
        messages: chat.messages as Array<{ role: 'user' | 'assistant'; content: string }>,
      });
      res.json({ ok: true });
    } catch (err) {
      if ((err as Error).message === 'FORBIDDEN_CHAT_OWNER') {
        res.status(403).json({ error: 'You do not have access to this chat.' });
        return;
      }
      throw err;
    }
  });

  app.delete('/api/history/:id', (req: Request, res: Response) => {
    const chatId = req.params.id;
    if (!CHAT_ID_RE.test(chatId)) {
      res.status(400).json({ error: 'Invalid chat ID.' });
      return;
    }
    const owner = resolveOwner(req, req.query.sessionId);
    if (!owner) {
      res.status(400).json({ error: 'Missing or invalid sessionId.' });
      return;
    }
    deleteChatById(chatId, owner.ownerId, owner.ownerType);
    res.json({ ok: true });
  });

  app.post('/api/history/:id/share', (req: Request, res: Response) => {
    const chatId = req.params.id;
    if (!CHAT_ID_RE.test(chatId)) {
      res.status(400).json({ error: 'Invalid chat ID.' });
      return;
    }
    const body = req.body as { sessionId?: unknown; chat?: { id?: unknown; title?: unknown; updatedAt?: unknown; messages?: unknown } };
    const owner = resolveOwner(req, body?.sessionId ?? req.query.sessionId);
    if (!owner) {
      res.status(400).json({ error: 'Missing or invalid sessionId.' });
      return;
    }
    if (body?.chat && Array.isArray(body.chat.messages)) {
      try {
        saveChat(owner.ownerId, owner.ownerType, {
          id: chatId,
          title: typeof body.chat.title === 'string' ? body.chat.title : 'New chat',
          updatedAt: typeof body.chat.updatedAt === 'number' ? body.chat.updatedAt : Date.now(),
          messages: body.chat.messages as Array<{ role: 'user' | 'assistant'; content: string }>,
        });
      } catch (err) {
        if ((err as Error).message === 'FORBIDDEN_CHAT_OWNER') {
          res.status(403).json({ error: 'You do not have access to this chat.' });
          return;
        }
        throw err;
      }
    }
    const ok = markChatShared(chatId, owner.ownerId, owner.ownerType);
    if (!ok) {
      res.status(404).json({ error: 'Chat not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/shared/:id', (req: Request, res: Response) => {
    const chatId = req.params.id;
    if (!CHAT_ID_RE.test(chatId)) {
      res.status(400).json({ error: 'Invalid chat ID.' });
      return;
    }
    const chat = getSharedChat(chatId);
    if (!chat) {
      res.status(404).json({ error: 'Shared chat not found.' });
      return;
    }
    res.json({ chat });
  });

  /* ---------------- Main Chat (SSE) ---------------- */
  app.post('/api/chat', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const apiKey = process.env.GROQ_API_KEY?.trim();
      if (!apiKey) {
        res.status(503).json({ error: 'AI is not set up yet — please add GROQ_API_KEY on the server.' });
        return;
      }

      const body = req.body as {
        sessionId?: unknown;
        messages?: unknown;
        image?: unknown;
        mode?: unknown;
        voice?: unknown;
      };

      const user = getAuthenticatedUser(req);
      const sid = isValidSessionId(body?.sessionId) ? body.sessionId : null;
      if (!user && !sid) {
        res.status(400).json({ error: 'Missing or invalid sessionId.' });
        return;
      }
      if (sid && !user) {
        touchGuestSession(sid);
      }

      const rateKey = `chat:${user ? user.id : sid}:${req.ip || 'unknown'}`;
      const limit = checkRateLimit(rateKey, 30, 1000);
      const ipLimit = checkRateLimit(`chat-ip:${req.ip || 'unknown'}`, 40, 1200);
      if (!limit.allowed || !ipLimit.allowed) {
        res.status(429).json({ error: limit.message || ipLimit.message || 'Slow down a bit — try again in a minute.' });
        return;
      }

      if (!Array.isArray(body?.messages) || body.messages.length === 0) {
        res.status(400).json({ error: 'Please send at least one message.' });
        return;
      }
      if (body.messages.length > 30) {
        res.status(400).json({ error: 'Too many messages in one request.' });
        return;
      }

      const cleanMessages: ChatInputMessage[] = [];
      for (const item of body.messages) {
        if (!item || typeof item !== 'object') {
          res.status(400).json({ error: 'Invalid message format.' });
          return;
        }
        const m = item as { role?: unknown; content?: unknown };
        if (m.role !== 'user' && m.role !== 'assistant') {
          res.status(400).json({ error: 'Invalid message role.' });
          return;
        }
        if (typeof m.content !== 'string' || !m.content.trim()) {
          res.status(400).json({ error: 'Messages cannot be empty.' });
          return;
        }
        if (m.content.length > 4000) {
          res.status(400).json({ error: 'Message is too long — please keep it under 4,000 characters.' });
          return;
        }
        cleanMessages.push({ role: m.role, content: m.content.trim() });
      }

      if (cleanMessages[cleanMessages.length - 1].role !== 'user') {
        res.status(400).json({ error: 'The latest message must be from the user.' });
        return;
      }

      let validImage: string | null = null;
      if (body.image !== undefined && body.image !== null && body.image !== '') {
        const imgCheck = validateImageDataUrl(body.image);
        if (!imgCheck.ok) {
          res.status(400).json({ error: imgCheck.error });
          return;
        }
        validImage = imgCheck.value;
      }

      const mode: 'chat' | 'cook-along' = body.mode === 'cook-along' ? 'cook-along' : 'chat';
      const voice = Boolean(body.voice);

      let profileHint: string | null = null;
      if (user) {
        const profile = getUserProfile(user.id);
        if (profile) {
          const parts: string[] = [];
          if (profile.diet) parts.push(`diet=${profile.diet}`);
          if (profile.allergies) parts.push(`allergies=${profile.allergies}`);
          if (profile.age_group) parts.push(`age_group=${profile.age_group}`);
          if (parts.length > 0) profileHint = parts.join(', ');
        }
      }

      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded && !abortController.signal.aborted) {
          abortController.abort();
        }
      };
      res.on('close', onClose);

      try {
        await streamChatToSse({
          apiKey,
          messages: cleanMessages,
          image: validImage,
          mode,
          voice,
          profileHint,
          res,
          signal: abortController.signal,
        });
      } finally {
        res.off('close', onClose);
      }
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || res.writableEnded || res.destroyed) {
        return;
      }
      next(err);
    }
  });

  /* ---------------- Voice: Speech-to-Text ---------------- */
  app.post('/api/voice/transcribe', upload.single('audio'), async (req: Request, res: Response) => {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
      res.status(503).json({ error: 'AI is not set up yet — please add GROQ_API_KEY on the server.' });
      return;
    }

    const user = getAuthenticatedUser(req);
    const rateKey = `voice:${user ? user.id : req.ip || 'unknown'}`;
    const limit = checkRateLimit(rateKey, 20, 300);
    if (!limit.allowed) {
      res.status(429).json({ error: limit.message || 'Slow down a bit — try again in a minute.' });
      return;
    }

    const file = req.file;
    if (!file || !file.buffer || file.buffer.length === 0) {
      res.status(400).json({ error: 'Please attach an audio recording (mp3, m4a, wav, or webm).' });
      return;
    }

    const cleanMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    const hasValidExt = ALLOWED_AUDIO_EXT.test(file.originalname || '');
    const hasValidMime = ALLOWED_AUDIO_MIME.has(cleanMime);
    if (!hasValidExt && !hasValidMime) {
      res.status(400).json({ error: 'Unsupported audio format — use mp3, m4a, wav, or webm.' });
      return;
    }

    try {
      const result = await transcribeAudio({
        apiKey,
        buffer: file.buffer,
        filename: file.originalname || 'speech.webm',
        mimetype: cleanMime || 'audio/webm',
      });
      res.json({ text: result.text });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message || 'Could not transcribe that audio.' });
    }
  });

  /* ---------------- Voice: Text-to-Speech ---------------- */
  app.post('/api/voice/speak', async (req: Request, res: Response) => {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
      res.status(503).json({ error: 'AI is not set up yet — please add GROQ_API_KEY on the server.' });
      return;
    }

    const user = getAuthenticatedUser(req);
    const rateKey = `voice:${user ? user.id : req.ip || 'unknown'}`;
    const limit = checkRateLimit(rateKey, 20, 300);
    if (!limit.allowed) {
      res.status(429).json({ error: limit.message || 'Slow down a bit — try again in a minute.' });
      return;
    }

    const body = req.body as { text?: unknown; voice?: unknown };
    if (typeof body?.text !== 'string' || !body.text.trim()) {
      res.status(400).json({ error: 'Please provide text to speak.' });
      return;
    }
    if (body.text.length > 4000) {
      res.status(400).json({ error: 'Text is too long to speak at once.' });
      return;
    }

    try {
      const { audio, contentType } = await synthesizeSpeech({
        apiKey,
        text: body.text,
        voice: typeof body.voice === 'string' ? body.voice : undefined,
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.send(audio);
    } catch (err) {
      const message = (err as Error).message || 'Could not generate voice reply.';
      const status = message.includes('Orpheus model terms') ? 503 : 502;
      res.status(status).json({ error: message });
    }
  });

  /* ---------------- Gemini Live Video Call Status ---------------- */
  app.get('/api/live-call/status', (_req: Request, res: Response) => {
    res.json({
      configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    });
  });

  /* ---------------- SEO Sitemap ---------------- */
  app.get('/sitemap.xml', (_req: Request, res: Response) => {
    res.type('application/xml; charset=utf-8').send(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        '  <url>\n' +
        '    <loc>https://food-hook.ai.studio/</loc>\n' +
        '  </url>\n' +
        '</urlset>\n'
    );
  });

  /* ---------------- Frontend Serving ---------------- */
  let viteServer: { close: () => Promise<void> } | null = null;
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: null,
      },
      appType: 'spa',
    });
    viteServer = vite;
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const indexPath = fs.existsSync(path.join(distDir, 'index.html'))
      ? path.join(distDir, 'index.html')
      : path.join(__dirname, 'index.html');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
    }
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(indexPath);
    });
  }

  /* ---------------- Global Error Handler ---------------- */
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if ((err as Error)?.name === 'AbortError') {
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: 'Audio file is too large — 25 MB max.' });
        return;
      }
      res.status(400).json({ error: 'Invalid audio upload.' });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    res.status(500).json({ error: 'Something went wrong — please try again.' });
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.pathname !== '/api/live-call') {
      return;
    }
    const mode = reqUrl.searchParams.get('mode') === 'voice' ? 'voice' : 'video';
    if (req.headers.origin && !getAllowedOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const ip =
      ((req.headers['x-forwarded-for'] as string) || '').split(',')[0].trim() ||
      req.socket.remoteAddress ||
      'unknown';
    const limit = checkRateLimit(`live:${ip}`, 15, 200);
    if (!limit.allowed) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      startLiveBridge(ws, mode).catch(() => {
        try {
          ws.close(1011, 'Live session error');
        } catch {
          // Ignore close error
        }
      });
    });
  });

  httpServer.on('error', (err) => {
    console.error('Food Hook HTTP server error:', err instanceof Error ? err.message : String(err));
  });

  const shutdown = () => {
    clearInterval(cleanupTimer);
    try {
      wss.close();
    } catch {
      // Ignore ws close error
    }
    Promise.allSettled([
      viteServer ? viteServer.close() : Promise.resolve(),
      new Promise<void>((resolve) => httpServer.close(() => resolve())),
    ]).finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Food Hook listening on http://0.0.0.0:${PORT}`);
  });
}

process.on('unhandledRejection', (reason) => {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return;
  }
  console.error('Unhandled rejection:', reason instanceof Error ? reason.message : String(reason));
});

startServer().catch((err) => {
  console.error('Failed to start Food Hook server:', err instanceof Error ? err.message : 'unknown error');
  process.exit(1);
});
