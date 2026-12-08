import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'node:path';

export interface DbUser {
  id: string;
  email: string;
  name: string;
  provider: string;
  created_at: string;
}

export interface ChatMessageRecord {
  id?: string;
  role: 'user' | 'assistant';
  content: string;
  created_at?: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  updated_at: string;
  updatedAt: number;
}

export interface ChatFull {
  id: string;
  title: string;
  updated_at: string;
  updatedAt: number;
  messages: ChatMessageRecord[];
}

export interface UserProfile {
  user_id: string;
  diet: string | null;
  allergies: string | null;
  age_group: string | null;
}

const DB_FILE = process.env.FOODLENS_DB_PATH
  ? path.resolve(process.env.FOODLENS_DB_PATH)
  : path.resolve(process.cwd(), 'foodlens.db');

const GUEST_TTL_DAYS = 30;

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;
  db = new DatabaseSync(DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      provider TEXT NOT NULL DEFAULT 'google',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      device_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      owner_type TEXT NOT NULL CHECK(owner_type IN ('user', 'guest')),
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_profiles (
      user_id TEXT PRIMARY KEY,
      diet TEXT,
      allergies TEXT,
      age_group TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chats_owner ON chats(owner_id, owner_type, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
  `);

  const chatCols = db.prepare('PRAGMA table_info(chats)').all() as Array<{ name: string }>;
  if (!chatCols.some((c) => c.name === 'is_shared')) {
    db.exec('ALTER TABLE chats ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0');
  }

  cleanupExpiredGuests();
  return db;
}

export function getOrCreateSetting(key: string, createValue: () => string): string {
  const conn = getDb();
  const existing = conn.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  if (existing?.value) return existing.value;
  const created = createValue();
  conn
    .prepare('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)')
    .run(key, created);
  const row = conn.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value || created;
}

export function cleanupExpiredGuests(): void {
  const conn = getDb();
  const cutoffIso = new Date(Date.now() - GUEST_TTL_DAYS * 86400_000).toISOString();
  const nowIso = new Date().toISOString();
  conn.prepare("DELETE FROM chats WHERE owner_type = 'guest' AND updated_at < ?").run(cutoffIso);
  conn.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso);
}

export function touchGuestSession(sessionId: string, deviceId = ''): void {
  const conn = getDb();
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + GUEST_TTL_DAYS * 86400_000).toISOString();
  const existing = conn.prepare('SELECT id, user_id FROM sessions WHERE id = ?').get(sessionId) as
    | { id: string; user_id: string | null }
    | undefined;
  if (existing) {
    conn.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(expiresIso, sessionId);
  } else {
    conn
      .prepare('INSERT INTO sessions (id, user_id, device_id, created_at, expires_at) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, deviceId.slice(0, 128), nowIso, expiresIso);
  }
}

export function upsertGoogleUser(email: string, name: string): DbUser {
  const conn = getDb();
  const existing = conn.prepare('SELECT id, email, name, provider, created_at FROM users WHERE email = ?').get(email) as
    | DbUser
    | undefined;
  if (existing) {
    if (name && name !== existing.name) {
      conn.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, existing.id);
      existing.name = name;
    }
    return existing;
  }
  const user: DbUser = {
    id: crypto.randomUUID(),
    email,
    name: name || email.split('@')[0] || 'Chef',
    provider: 'google',
    created_at: new Date().toISOString(),
  };
  conn
    .prepare('INSERT INTO users (id, email, name, provider, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(user.id, user.email, user.name, user.provider, user.created_at);
  return user;
}

export function getUserById(userId: string): DbUser | null {
  const conn = getDb();
  const row = conn
    .prepare('SELECT id, email, name, provider, created_at FROM users WHERE id = ?')
    .get(userId) as DbUser | undefined;
  return row ?? null;
}

export function migrateGuestChatsToUser(guestSessionId: string, userId: string): void {
  if (!guestSessionId || !userId) return;
  const conn = getDb();
  conn
    .prepare("UPDATE chats SET owner_id = ?, owner_type = 'user' WHERE owner_id = ? AND owner_type = 'guest'")
    .run(userId, guestSessionId);
  conn.prepare('UPDATE sessions SET user_id = ? WHERE id = ?').run(userId, guestSessionId);
}

export function listChats(ownerId: string, ownerType: 'user' | 'guest'): ChatSummary[] {
  const conn = getDb();
  const rows = conn
    .prepare('SELECT id, title, updated_at FROM chats WHERE owner_id = ? AND owner_type = ? ORDER BY updated_at DESC LIMIT 200')
    .all(ownerId, ownerType) as Array<{ id: string; title: string; updated_at: string }>;

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    updated_at: r.updated_at,
    updatedAt: Date.parse(r.updated_at) || Date.now(),
  }));
}

export function getChat(chatId: string, ownerId: string, ownerType: 'user' | 'guest'): ChatFull | null {
  const conn = getDb();
  const chat = conn
    .prepare('SELECT id, title, updated_at FROM chats WHERE id = ? AND owner_id = ? AND owner_type = ?')
    .get(chatId, ownerId, ownerType) as { id: string; title: string; updated_at: string } | undefined;
  if (!chat) return null;

  const msgs = conn
    .prepare('SELECT id, role, content, created_at FROM messages WHERE chat_id = ? ORDER BY rowid ASC')
    .all(chatId) as Array<{ id: string; role: 'user' | 'assistant'; content: string; created_at: string }>;

  return {
    id: chat.id,
    title: chat.title,
    updated_at: chat.updated_at,
    updatedAt: Date.parse(chat.updated_at) || Date.now(),
    messages: msgs.map((m) => ({ role: m.role, content: m.content })),
  };
}

export function saveChat(
  ownerId: string,
  ownerType: 'user' | 'guest',
  chat: {
    id: string;
    title: string;
    updatedAt?: number;
    messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  }
): void {
  const conn = getDb();
  const nowIso = new Date().toISOString();
  const updatedIso =
    typeof chat.updatedAt === 'number' && Number.isFinite(chat.updatedAt)
      ? new Date(chat.updatedAt).toISOString()
      : nowIso;
  const safeTitle = String(chat.title || 'New chat').slice(0, 120);

  const existing = conn.prepare('SELECT id, owner_id, owner_type FROM chats WHERE id = ?').get(chat.id) as
    | { id: string; owner_id: string; owner_type: string }
    | undefined;

  if (existing && (existing.owner_id !== ownerId || existing.owner_type !== ownerType)) {
    throw new Error('FORBIDDEN_CHAT_OWNER');
  }

  conn.exec('BEGIN');
  try {
    if (existing) {
      conn
        .prepare('UPDATE chats SET title = ?, updated_at = ? WHERE id = ? AND owner_id = ? AND owner_type = ?')
        .run(safeTitle, updatedIso, chat.id, ownerId, ownerType);
      conn.prepare('DELETE FROM messages WHERE chat_id = ?').run(chat.id);
    } else {
      conn
        .prepare('INSERT INTO chats (id, owner_id, owner_type, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(chat.id, ownerId, ownerType, safeTitle, nowIso, updatedIso);
    }

    const insertMsg = conn.prepare(
      'INSERT INTO messages (id, chat_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    for (let i = 0; i < chat.messages.length; i++) {
      const m = chat.messages[i];
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
      const msgIso = new Date(Date.now() + i).toISOString();
      insertMsg.run(crypto.randomUUID(), chat.id, m.role, m.content.slice(0, 16000), msgIso);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

export function deleteChatById(chatId: string, ownerId: string, ownerType: 'user' | 'guest'): boolean {
  const conn = getDb();
  const result = conn
    .prepare('DELETE FROM chats WHERE id = ? AND owner_id = ? AND owner_type = ?')
    .run(chatId, ownerId, ownerType);
  return Number(result.changes) > 0;
}

export function markChatShared(chatId: string, ownerId: string, ownerType: 'user' | 'guest'): boolean {
  const conn = getDb();
  const result = conn
    .prepare('UPDATE chats SET is_shared = 1 WHERE id = ? AND owner_id = ? AND owner_type = ?')
    .run(chatId, ownerId, ownerType);
  return Number(result.changes) > 0;
}

export function getSharedChat(chatId: string): ChatFull | null {
  const conn = getDb();
  const chat = conn
    .prepare('SELECT id, title, updated_at FROM chats WHERE id = ? AND is_shared = 1')
    .get(chatId) as { id: string; title: string; updated_at: string } | undefined;
  if (!chat) return null;

  const msgs = conn
    .prepare('SELECT id, role, content, created_at FROM messages WHERE chat_id = ? ORDER BY rowid ASC')
    .all(chatId) as Array<{ id: string; role: 'user' | 'assistant'; content: string; created_at: string }>;

  return {
    id: chat.id,
    title: chat.title,
    updated_at: chat.updated_at,
    updatedAt: Date.parse(chat.updated_at) || Date.now(),
    messages: msgs.map((m) => ({ role: m.role, content: m.content })),
  };
}

export function getUserProfile(userId: string): UserProfile | null {
  const conn = getDb();
  const row = conn
    .prepare('SELECT user_id, diet, allergies, age_group FROM user_profiles WHERE user_id = ?')
    .get(userId) as UserProfile | undefined;
  return row ?? null;
}

export function upsertUserProfile(userId: string, profile: { diet?: string; allergies?: string; age_group?: string }): void {
  const conn = getDb();
  conn
    .prepare(
      `INSERT INTO user_profiles (user_id, diet, allergies, age_group)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         diet = excluded.diet,
         allergies = excluded.allergies,
         age_group = excluded.age_group`
    )
    .run(
      userId,
      profile.diet ? String(profile.diet).slice(0, 200) : null,
      profile.allergies ? String(profile.allergies).slice(0, 300) : null,
      profile.age_group ? String(profile.age_group).slice(0, 80) : null
    );
}
