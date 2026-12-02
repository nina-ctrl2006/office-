import {
  resolveAdminAccessCode,
  validateAdminLoginGate,
  validateNewAdminAccessCode,
} from '../../server/authRules';
import { createSeedData } from '../../server/seedData';
import type {
  ActivityLog,
  AttemptRecord,
  Category,
  DatabaseState,
  GameSimulation,
  Material,
  MaterialProgress,
  PublicUser,
  Quiz,
  User,
} from '../types';
import type { BootstrapPayload } from './api';

export const LOCAL_DB_STORAGE_KEY = 'om_local_fallback_db_v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export class LocalFallbackError extends Error {
  status: number;
  requiresAdminCode?: boolean;

  constructor(message: string, status = 400, requiresAdminCode?: boolean) {
    super(message);
    this.name = 'LocalFallbackError';
    this.status = status;
    this.requiresAdminCode = requiresAdminCode;
  }
}

let inMemoryDbCache: DatabaseState | null = null;

function cloneSeed(): DatabaseState {
  return JSON.parse(JSON.stringify(createSeedData())) as DatabaseState;
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function toPublicUser(user: User): PublicUser {
  const { password: _pwd, ...rest } = user;
  return rest;
}

function logLocalActivity(
  db: DatabaseState,
  userId: string,
  action: string,
  targetTitle: string
) {
  const user = db.users.find((u) => u.id === userId);
  if (!user) return;
  const entry: ActivityLog = {
    id: makeId('act'),
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action,
    targetTitle,
    timestamp: new Date().toISOString(),
  };
  db.activities.unshift(entry);
  db.activities = db.activities.slice(0, 100);
  user.lastActiveAt = entry.timestamp;
}

export function loadLocalFallbackDb(
  storage: StorageLike | null = defaultStorage()
): DatabaseState {
  if (storage) {
    try {
      const raw = storage.getItem(LOCAL_DB_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as DatabaseState;
        if (parsed && Array.isArray(parsed.users) && Array.isArray(parsed.materials) && Array.isArray(parsed.games)) {
          if (!parsed.adminAccessCode) {
            parsed.adminAccessCode = resolveAdminAccessCode(parsed.adminAccessCode);
          }
          inMemoryDbCache = parsed;
          return parsed;
        }
      }
    } catch {
      // Fall through to seed creation
    }
  }

  const seed = inMemoryDbCache ?? cloneSeed();
  saveLocalFallbackDb(seed, storage);
  return seed;
}

export function saveLocalFallbackDb(
  state: DatabaseState,
  storage: StorageLike | null = defaultStorage()
): void {
  inMemoryDbCache = state;
  if (!storage) return;
  try {
    storage.setItem(LOCAL_DB_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore quota / restricted storage errors; inMemoryDbCache preserves active state
  }
}

export function resetInMemoryLocalFallbackDb(): void {
  inMemoryDbCache = null;
}

function requireLocalAdmin(db: DatabaseState, userId: string): PublicUser {
  const user = db.users.find((u) => u.id === userId);
  if (!user || user.role !== 'admin') {
    throw new LocalFallbackError('Akses ditolak. Khusus Admin / Guru.', 403);
  }
  return toPublicUser(user);
}

export function shouldUseLocalFallbackFromResponse(res: Response): boolean {
  if (res.status === 404 || res.status === 405 || res.status >= 500) {
    return true;
  }
  if (res.ok) {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    // Static hosts (e.g., Vercel SPA fallback rewrites) often return 200 text/html for /api/*
    if (contentType && !contentType.includes('application/json')) {
      return true;
    }
  }
  return false;
}

export function localLogin(
  email: string,
  password: string,
  adminCode?: string,
  storage: StorageLike | null = defaultStorage()
): { user: PublicUser } {
  if (!email || !password) {
    throw new LocalFallbackError('Email dan kata sandi wajib diisi.', 400);
  }
  const db = loadLocalFallbackDb(storage);
  const normalizedEmail = email.trim().toLowerCase();
  const trimmedPassword = password.trim();
  const user = db.users.find(
    (u) =>
      u.email.toLowerCase() === normalizedEmail &&
      (u.password === password || u.password === trimmedPassword)
  );
  if (!user) {
    throw new LocalFallbackError('Email atau kata sandi tidak sesuai.', 401);
  }

  const adminGate = validateAdminLoginGate(user.role, adminCode, db.adminAccessCode);
  if (!adminGate.allowed) {
    throw new LocalFallbackError(
      adminGate.error || 'Akses ditolak.',
      403,
      adminGate.requiresAdminCode
    );
  }

  user.lastActiveAt = new Date().toISOString();
  saveLocalFallbackDb(db, storage);
  return { user: toPublicUser(user) };
}

export function localRegister(
  payload: {
    name: string;
    email: string;
    password: string;
    institution?: string;
    avatarId?: string;
  },
  storage: StorageLike | null = defaultStorage()
): { user: PublicUser } {
  if (!payload.name?.trim() || !payload.email?.trim() || !payload.password?.trim()) {
    throw new LocalFallbackError('Nama, email, dan kata sandi wajib diisi.', 400);
  }
  const db = loadLocalFallbackDb(storage);
  const normalizedEmail = payload.email.trim().toLowerCase();
  const exists = db.users.some((u) => u.email.toLowerCase() === normalizedEmail);
  if (exists) {
    throw new LocalFallbackError(
      'Email sudah terdaftar. Silakan masuk dengan akun tersebut.',
      409
    );
  }

  const now = new Date().toISOString();
  const newUser: User = {
    id: makeId('usr'),
    name: payload.name.trim(),
    email: normalizedEmail,
    password: payload.password.trim(),
    role: 'siswa',
    avatarId: payload.avatarId || 'detective_blue',
    institution: payload.institution?.trim() || 'Peserta Umum',
    createdAt: now,
    lastActiveAt: now,
  };
  db.users.push(newUser);
  logLocalActivity(db, newUser.id, 'Mendaftar sebagai Siswa / Pemain baru', 'Office Mystery');
  saveLocalFallbackDb(db, storage);
  return { user: toPublicUser(newUser) };
}

export function localBootstrap(
  userId: string,
  storage: StorageLike | null = defaultStorage()
): BootstrapPayload {
  const db = loadLocalFallbackDb(storage);
  const currentUser = db.users.find((u) => u.id === userId) ?? null;
  const isAdmin = currentUser?.role === 'admin';

  return {
    currentUser: currentUser ? toPublicUser(currentUser) : null,
    adminAccessCode: isAdmin ? resolveAdminAccessCode(db.adminAccessCode) : undefined,
    categories: [...db.categories].sort((a, b) => a.order - b.order),
    materials: (isAdmin
      ? db.materials
      : db.materials.filter((m) => m.status === 'published')
    ).sort((a, b) => a.order - b.order),
    games: isAdmin ? [...db.games] : db.games.filter((g) => g.status === 'published'),
    quizzes: isAdmin ? [...db.quizzes] : db.quizzes.filter((q) => q.status === 'published'),
    attempts: isAdmin
      ? [...db.attempts]
      : currentUser
        ? db.attempts.filter((a) => a.userId === currentUser.id)
        : [],
    progress: isAdmin
      ? [...db.progress]
      : currentUser
        ? db.progress.filter((p) => p.userId === currentUser.id)
        : [],
    users: isAdmin ? db.users.map(toPublicUser) : [],
    activities: isAdmin
      ? [...db.activities]
      : currentUser
        ? db.activities.filter((a) => a.userId === currentUser.id)
        : [],
  };
}

export function localMarkMaterialRead(
  userId: string,
  materialId: string,
  materialRead = true,
  storage: StorageLike | null = defaultStorage()
): { progress: MaterialProgress } {
  const db = loadLocalFallbackDb(storage);
  const user = db.users.find((u) => u.id === userId);
  if (!user || !materialId) {
    throw new LocalFallbackError('Permintaan progres tidak valid.', 400);
  }
  const now = new Date().toISOString();
  let prog = db.progress.find((p) => p.userId === userId && p.materialId === materialId);
  if (!prog) {
    prog = {
      userId,
      materialId,
      materialRead: Boolean(materialRead),
      simulationCompleted: false,
      simulationBestScore: 0,
      quizCompleted: false,
      quizBestScore: 0,
      updatedAt: now,
    };
    db.progress.push(prog);
  } else {
    if (typeof materialRead === 'boolean') prog.materialRead = materialRead;
    prog.updatedAt = now;
  }
  const mat = db.materials.find((m) => m.id === materialId);
  if (materialRead && mat) {
    logLocalActivity(db, userId, 'Menyelesaikan bacaan materi', mat.title);
  }
  saveLocalFallbackDb(db, storage);
  return { progress: prog };
}

export function localSubmitAttempt(
  userId: string,
  body: Omit<AttemptRecord, 'id' | 'userId' | 'userName' | 'completedAt'>,
  storage: StorageLike | null = defaultStorage()
): { attempt: AttemptRecord; progress: MaterialProgress } {
  const db = loadLocalFallbackDb(storage);
  const user = db.users.find((u) => u.id === userId);
  if (!user) {
    throw new LocalFallbackError('Silakan masuk terlebih dahulu.', 401);
  }
  const now = new Date().toISOString();
  const attempt: AttemptRecord = {
    ...body,
    id: makeId('att'),
    userId: user.id,
    userName: user.name,
    completedAt: now,
  };
  db.attempts.unshift(attempt);

  let prog: MaterialProgress | undefined = db.progress.find(
    (p) => p.userId === user.id && p.materialId === attempt.materialId
  );
  if (!prog) {
    prog = {
      userId: user.id,
      materialId: attempt.materialId,
      materialRead: true,
      simulationCompleted: false,
      simulationBestScore: 0,
      quizCompleted: false,
      quizBestScore: 0,
      updatedAt: now,
    };
    db.progress.push(prog);
  }
  if (attempt.kind === 'simulation') {
    prog.simulationCompleted = true;
    prog.simulationBestScore = Math.max(prog.simulationBestScore, attempt.percentage);
  } else {
    prog.quizCompleted = true;
    prog.quizBestScore = Math.max(prog.quizBestScore, attempt.percentage);
  }
  prog.updatedAt = now;

  logLocalActivity(
    db,
    user.id,
    `Menyelesaikan ${attempt.kind === 'simulation' ? 'Simulasi' : 'Kuis'} (Skor ${attempt.percentage}%)`,
    attempt.targetTitle
  );
  saveLocalFallbackDb(db, storage);
  return { attempt, progress: prog };
}

export function localUpdateProfile(
  userId: string,
  payload: { avatarId?: string; name?: string },
  storage: StorageLike | null = defaultStorage()
): { user: PublicUser } {
  const db = loadLocalFallbackDb(storage);
  const user = db.users.find((u) => u.id === userId);
  if (!user) {
    throw new LocalFallbackError('Pengguna tidak ditemukan.', 401);
  }
  if (payload.avatarId) user.avatarId = payload.avatarId;
  if (payload.name?.trim()) user.name = payload.name.trim();
  saveLocalFallbackDb(db, storage);
  return { user: toPublicUser(user) };
}

export function localSaveCategory(
  userId: string,
  body: Partial<Category>,
  storage: StorageLike | null = defaultStorage()
): { category: Category } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  if (!body.name?.trim()) {
    throw new LocalFallbackError('Nama kategori wajib diisi.', 400);
  }
  const item: Category = {
    id: body.id || makeId('cat'),
    name: body.name.trim(),
    description: body.description?.trim() || '',
    color: body.color || '#54BCEB',
    order: body.order ?? db.categories.length + 1,
  };
  const idx = db.categories.findIndex((c) => c.id === item.id);
  if (idx >= 0) db.categories[idx] = item;
  else db.categories.push(item);
  logLocalActivity(db, admin.id, idx >= 0 ? 'Memperbarui kategori' : 'Menambah kategori baru', item.name);
  saveLocalFallbackDb(db, storage);
  return { category: item };
}

export function localDeleteCategory(
  userId: string,
  id: string,
  storage: StorageLike | null = defaultStorage()
): { ok: boolean } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  const target = db.categories.find((c) => c.id === id);
  db.categories = db.categories.filter((c) => c.id !== id);
  if (target) logLocalActivity(db, admin.id, 'Menghapus kategori', target.name);
  saveLocalFallbackDb(db, storage);
  return { ok: true };
}

export function localSaveMaterial(
  userId: string,
  body: Partial<Material>,
  storage: StorageLike | null = defaultStorage()
): { material: Material } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  if (!body.title?.trim() || !body.categoryId) {
    throw new LocalFallbackError('Judul dan kategori materi wajib diisi.', 400);
  }
  const now = new Date().toISOString();
  const existingIdx = body.id ? db.materials.findIndex((m) => m.id === body.id) : -1;
  const item: Material = {
    id: existingIdx >= 0 ? db.materials[existingIdx].id : makeId('mat'),
    title: body.title.trim(),
    categoryId: body.categoryId,
    description: body.description?.trim() || '',
    content: body.content || '',
    imageUrl: body.imageUrl || '/src/assets/images/hero_office_mystery_1795397873973.jpg',
    pdfUrl: body.pdfUrl || '',
    pdfName: body.pdfName || '',
    videoUrl: body.videoUrl || '',
    objectives: Array.isArray(body.objectives) ? body.objectives.filter(Boolean) : [],
    keyPoints: Array.isArray(body.keyPoints) ? body.keyPoints.filter(Boolean) : [],
    difficulty: body.difficulty || 'Pemula',
    estimatedMinutes: Number(body.estimatedMinutes) || 10,
    order: existingIdx >= 0 ? body.order ?? db.materials[existingIdx].order : db.materials.length + 1,
    status: body.status === 'published' ? 'published' : 'draft',
    createdAt: existingIdx >= 0 ? db.materials[existingIdx].createdAt : now,
    updatedAt: now,
  };
  if (existingIdx >= 0) db.materials[existingIdx] = item;
  else db.materials.push(item);

  logLocalActivity(
    db,
    admin.id,
    `${existingIdx >= 0 ? 'Memperbarui' : 'Membuat'} materi (${item.status === 'published' ? 'Publik' : 'Draft'})`,
    item.title
  );
  saveLocalFallbackDb(db, storage);
  return { material: item };
}

export function localReorderMaterials(
  userId: string,
  orderedIds: string[],
  storage: StorageLike | null = defaultStorage()
): { ok: boolean } {
  const db = loadLocalFallbackDb(storage);
  requireLocalAdmin(db, userId);
  orderedIds.forEach((id, idx) => {
    const m = db.materials.find((x) => x.id === id);
    if (m) m.order = idx + 1;
  });
  saveLocalFallbackDb(db, storage);
  return { ok: true };
}

export function localDeleteMaterial(
  userId: string,
  id: string,
  storage: StorageLike | null = defaultStorage()
): { ok: boolean } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  const target = db.materials.find((m) => m.id === id);
  db.materials = db.materials.filter((m) => m.id !== id);
  if (target) logLocalActivity(db, admin.id, 'Menghapus materi', target.title);
  saveLocalFallbackDb(db, storage);
  return { ok: true };
}

export function localSaveGame(
  userId: string,
  body: Partial<GameSimulation>,
  storage: StorageLike | null = defaultStorage()
): { game: GameSimulation } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  if (!body.title?.trim() || !body.materialId) {
    throw new LocalFallbackError('Judul game dan materi terkait wajib diisi.', 400);
  }
  const now = new Date().toISOString();
  const existingIdx = body.id ? db.games.findIndex((g) => g.id === body.id) : -1;
  const item: GameSimulation = {
    id: existingIdx >= 0 ? db.games[existingIdx].id : makeId('game'),
    materialId: body.materialId,
    title: body.title.trim(),
    description: body.description?.trim() || '',
    story: body.story?.trim() || '',
    instructions: body.instructions?.trim() || '',
    timerSeconds: Number(body.timerSeconds) || 300,
    difficulty: body.difficulty || 'Pemula',
    status: body.status === 'published' ? 'published' : 'draft',
    challenges: Array.isArray(body.challenges) ? body.challenges : [],
    createdAt: existingIdx >= 0 ? db.games[existingIdx].createdAt : now,
    updatedAt: now,
  };
  if (existingIdx >= 0) db.games[existingIdx] = item;
  else db.games.push(item);

  logLocalActivity(
    db,
    admin.id,
    `${existingIdx >= 0 ? 'Memperbarui' : 'Membuat'} game simulasi (${item.status === 'published' ? 'Publik' : 'Draft'})`,
    item.title
  );
  saveLocalFallbackDb(db, storage);
  return { game: item };
}

export function localDeleteGame(
  userId: string,
  id: string,
  storage: StorageLike | null = defaultStorage()
): { ok: boolean } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  const target = db.games.find((g) => g.id === id);
  db.games = db.games.filter((g) => g.id !== id);
  if (target) logLocalActivity(db, admin.id, 'Menghapus game simulasi', target.title);
  saveLocalFallbackDb(db, storage);
  return { ok: true };
}

export function localSaveQuiz(
  userId: string,
  body: Partial<Quiz>,
  storage: StorageLike | null = defaultStorage()
): { quiz: Quiz } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  if (!body.title?.trim() || !body.materialId) {
    throw new LocalFallbackError('Judul kuis dan materi terkait wajib diisi.', 400);
  }
  const now = new Date().toISOString();
  const existingIdx = body.id ? db.quizzes.findIndex((q) => q.id === body.id) : -1;
  const item: Quiz = {
    id: existingIdx >= 0 ? db.quizzes[existingIdx].id : makeId('quiz'),
    materialId: body.materialId,
    title: body.title.trim(),
    description: body.description?.trim() || '',
    timerSeconds: Number(body.timerSeconds) || 240,
    passingScore: Number(body.passingScore) || 70,
    status: body.status === 'published' ? 'published' : 'draft',
    questions: Array.isArray(body.questions) ? body.questions : [],
    createdAt: existingIdx >= 0 ? db.quizzes[existingIdx].createdAt : now,
    updatedAt: now,
  };
  if (existingIdx >= 0) db.quizzes[existingIdx] = item;
  else db.quizzes.push(item);

  logLocalActivity(
    db,
    admin.id,
    `${existingIdx >= 0 ? 'Memperbarui' : 'Membuat'} kuis (${item.status === 'published' ? 'Publik' : 'Draft'})`,
    item.title
  );
  saveLocalFallbackDb(db, storage);
  return { quiz: item };
}

export function localDeleteQuiz(
  userId: string,
  id: string,
  storage: StorageLike | null = defaultStorage()
): { ok: boolean } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  const target = db.quizzes.find((q) => q.id === id);
  db.quizzes = db.quizzes.filter((q) => q.id !== id);
  if (target) logLocalActivity(db, admin.id, 'Menghapus kuis', target.title);
  saveLocalFallbackDb(db, storage);
  return { ok: true };
}

export function localSaveUser(
  userId: string,
  body: Partial<User>,
  storage: StorageLike | null = defaultStorage()
): { user: PublicUser } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  if (!body.name?.trim() || !body.email?.trim()) {
    throw new LocalFallbackError('Nama dan email wajib diisi.', 400);
  }
  const now = new Date().toISOString();
  const normalizedEmail = body.email.trim().toLowerCase();
  const existingIdx = body.id ? db.users.findIndex((u) => u.id === body.id) : -1;
  if (existingIdx >= 0) {
    const prev = db.users[existingIdx];
    db.users[existingIdx] = {
      ...prev,
      name: body.name.trim(),
      email: normalizedEmail,
      role: body.role === 'admin' ? 'admin' : 'siswa',
      institution: body.institution?.trim() || prev.institution,
      password: body.password?.trim() ? body.password.trim() : prev.password,
    };
    logLocalActivity(db, admin.id, 'Memperbarui data pengguna', body.name.trim());
    saveLocalFallbackDb(db, storage);
    return { user: toPublicUser(db.users[existingIdx]) };
  }
  if (db.users.some((u) => u.email.toLowerCase() === normalizedEmail)) {
    throw new LocalFallbackError('Email sudah digunakan.', 409);
  }
  const created: User = {
    id: makeId('usr'),
    name: body.name.trim(),
    email: normalizedEmail,
    password: body.password?.trim() || 'siswa123',
    role: body.role === 'admin' ? 'admin' : 'siswa',
    avatarId: body.avatarId || 'detective_blue',
    institution: body.institution?.trim() || 'SMK MPLB',
    createdAt: now,
    lastActiveAt: now,
  };
  db.users.push(created);
  logLocalActivity(db, admin.id, 'Menambahkan pengguna baru', created.name);
  saveLocalFallbackDb(db, storage);
  return { user: toPublicUser(created) };
}

export function localDeleteUser(
  userId: string,
  id: string,
  storage: StorageLike | null = defaultStorage()
): { ok: boolean } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  if (id === admin.id) {
    throw new LocalFallbackError('Tidak dapat menghapus akun Anda sendiri.', 400);
  }
  db.users = db.users.filter((u) => u.id !== id);
  saveLocalFallbackDb(db, storage);
  return { ok: true };
}

export function localUpdateAdminAccessCode(
  userId: string,
  adminAccessCode: string,
  storage: StorageLike | null = defaultStorage()
): { adminAccessCode: string } {
  const db = loadLocalFallbackDb(storage);
  const admin = requireLocalAdmin(db, userId);
  const validation = validateNewAdminAccessCode(adminAccessCode);
  if (!validation.valid) {
    throw new LocalFallbackError(
      validation.error || 'Kode khusus tidak valid.',
      400
    );
  }
  db.adminAccessCode = validation.normalized;
  logLocalActivity(db, admin.id, 'Memperbarui Kode Khusus Guru / Admin', 'Keamanan Akses');
  saveLocalFallbackDb(db, storage);
  return { adminAccessCode: db.adminAccessCode };
}
