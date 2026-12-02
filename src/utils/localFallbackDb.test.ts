import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LocalFallbackError,
  localBootstrap,
  localLogin,
  localMarkMaterialRead,
  localRegister,
  localSaveGame,
  localSaveQuiz,
  localSubmitAttempt,
  resetInMemoryLocalFallbackDb,
  shouldUseLocalFallbackFromResponse,
  type StorageLike,
} from './localFallbackDb';
import {
  ApiRequestError,
  api,
  isApiUnavailable,
  resetApiAvailabilityCache,
  setStoredUserId,
} from './api';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

test('shouldUseLocalFallbackFromResponse triggers on 404, 405, 5xx, and non-JSON HTML responses', () => {
  assert.equal(shouldUseLocalFallbackFromResponse(new Response(null, { status: 404 })), true);
  assert.equal(shouldUseLocalFallbackFromResponse(new Response(null, { status: 405 })), true);
  assert.equal(shouldUseLocalFallbackFromResponse(new Response(null, { status: 502 })), true);
  assert.equal(
    shouldUseLocalFallbackFromResponse(
      new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    ),
    true
  );

  assert.equal(
    shouldUseLocalFallbackFromResponse(
      new Response('{"error":"Salah"}', {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })
    ),
    false
  );
  assert.equal(
    shouldUseLocalFallbackFromResponse(
      new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ),
    false
  );
});

test('localRegister, localLogin, and duplicate check persist student accounts in storage', () => {
  resetInMemoryLocalFallbackDb();
  const storage = createMemoryStorage();

  const reg = localRegister(
    {
      name: 'Alya Putri',
      email: 'Alya@Sekolah.id',
      password: '  rahasia123  ',
      institution: 'SMK Negeri 2',
    },
    storage
  );
  assert.equal(reg.user.email, 'alya@sekolah.id');
  assert.equal(reg.user.role, 'siswa');

  assert.throws(
    () =>
      localRegister(
        {
          name: 'Duplikat',
          email: 'alya@sekolah.id',
          password: 'abc',
        },
        storage
      ),
    (err: unknown) => err instanceof LocalFallbackError && err.status === 409
  );

  const logged = localLogin('alya@sekolah.id', 'rahasia123 ', undefined, storage);
  assert.equal(logged.user.id, reg.user.id);

  const boot = localBootstrap(reg.user.id, storage);
  assert.equal(boot.currentUser?.name, 'Alya Putri');
  assert.ok(boot.materials.length >= 5);
  assert.ok(boot.games.length >= 4);
  assert.ok(boot.quizzes.length >= 4);
});

test('localLogin enforces admin access code gate', () => {
  resetInMemoryLocalFallbackDb();
  const storage = createMemoryStorage();

  assert.throws(
    () => localLogin('admin@officemystery.id', 'admin123', undefined, storage),
    (err: unknown) => err instanceof LocalFallbackError && err.requiresAdminCode === true
  );

  const adminRes = localLogin('admin@officemystery.id', 'admin123', 'GURU2026', storage);
  assert.equal(adminRes.user.role, 'admin');

  const adminBoot = localBootstrap(adminRes.user.id, storage);
  assert.equal(adminBoot.adminAccessCode, 'GURU2026');
  assert.ok(adminBoot.users.length >= 4);
});

test('localMarkMaterialRead and localSubmitAttempt persist progress, quiz, and simulation records', () => {
  resetInMemoryLocalFallbackDb();
  const storage = createMemoryStorage();

  const { user } = localRegister(
    { name: 'Rina', email: 'rina.test@sekolah.id', password: 'pw123' },
    storage
  );

  localMarkMaterialRead(user.id, 'mat_data_pegawai', true, storage);
  localSubmitAttempt(
    user.id,
    {
      materialId: 'mat_data_pegawai',
      materialTitle: 'Manajemen Data Pegawai & Deteksi Duplikasi',
      kind: 'simulation',
      targetId: 'game_misi_1',
      targetTitle: 'Misi 1: Misteri Data Pegawai Ganda',
      score: 90,
      maxScore: 100,
      percentage: 90,
      correctCount: 3,
      wrongCount: 0,
      durationSeconds: 80,
      predikat: 'Expert Staff',
      details: [],
    },
    storage
  );
  localSubmitAttempt(
    user.id,
    {
      materialId: 'mat_data_pegawai',
      materialTitle: 'Manajemen Data Pegawai & Deteksi Duplikasi',
      kind: 'quiz',
      targetId: 'quiz_data_1',
      targetTitle: 'Kuis Evaluasi: Manajemen Data Pegawai',
      score: 100,
      maxScore: 100,
      percentage: 100,
      correctCount: 4,
      wrongCount: 0,
      durationSeconds: 45,
      predikat: 'Master Administrator',
      details: [],
    },
    storage
  );

  const boot = localBootstrap(user.id, storage);
  assert.equal(boot.attempts.length, 2);
  const prog = boot.progress.find((p) => p.materialId === 'mat_data_pegawai');
  assert.ok(prog);
  assert.equal(prog.materialRead, true);
  assert.equal(prog.simulationCompleted, true);
  assert.equal(prog.simulationBestScore, 90);
  assert.equal(prog.quizCompleted, true);
  assert.equal(prog.quizBestScore, 100);
});

test('localSaveQuiz and localSaveGame persist admin edits in storage', () => {
  resetInMemoryLocalFallbackDb();
  const storage = createMemoryStorage();

  const { user: admin } = localLogin('admin@officemystery.id', 'admin123', 'GURU2026', storage);
  const savedQuiz = localSaveQuiz(
    admin.id,
    {
      materialId: 'mat_data_pegawai',
      title: 'Kuis Tambahan Lokal',
      status: 'published',
      questions: [],
    },
    storage
  );
  const savedGame = localSaveGame(
    admin.id,
    {
      materialId: 'mat_data_pegawai',
      title: 'Simulasi Tambahan Lokal',
      status: 'published',
      challenges: [],
    },
    storage
  );

  const boot = localBootstrap(admin.id, storage);
  assert.ok(boot.quizzes.some((q) => q.id === savedQuiz.quiz.id));
  assert.ok(boot.games.some((g) => g.id === savedGame.game.id));
});

test('api client automatically falls back on 404/network error and avoids repeated 404 calls', async () => {
  resetInMemoryLocalFallbackDb();
  resetApiAvailabilityCache();
  const memStorage = createMemoryStorage();
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = (globalThis as { localStorage?: StorageLike }).localStorage;

  try {
    Object.defineProperty(globalThis, 'localStorage', {
      value: memStorage,
      configurable: true,
    });

    let fetchCount = 0;
    // Simulate Vercel 404 for /api/*
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const initialBoot = await api.bootstrap();
    assert.ok(initialBoot.materials.length >= 5);
    assert.equal(isApiUnavailable(), true);
    assert.equal(fetchCount, 1);

    // Subsequent register/login/attempt/bootstrap calls should NOT fire doomed 404 fetches
    const reg = await api.register({
      name: 'Siswa Vercel',
      email: 'vercel@sekolah.id',
      password: 'sandi',
    });
    setStoredUserId(reg.user.id);

    const boot = await api.bootstrap();
    assert.equal(boot.currentUser?.email, 'vercel@sekolah.id');
    assert.ok(boot.materials.length >= 5);

    const saved = await api.submitAttempt({
      materialId: 'mat_data_pegawai',
      materialTitle: 'Manajemen Data Pegawai & Deteksi Duplikasi',
      kind: 'quiz',
      targetId: 'quiz_data_1',
      targetTitle: 'Kuis Evaluasi: Manajemen Data Pegawai',
      score: 75,
      maxScore: 100,
      percentage: 75,
      correctCount: 3,
      wrongCount: 1,
      durationSeconds: 60,
      predikat: 'Expert Staff',
      details: [],
    });
    assert.equal(saved.attempt.percentage, 75);

    const bootAfter = await api.bootstrap();
    assert.equal(bootAfter.attempts.length, 1);
    assert.equal(fetchCount, 1);

    // Network failure on fresh session also triggers sticky fallback
    resetApiAvailabilityCache();
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    const offlineBoot = await api.bootstrap();
    assert.equal(isApiUnavailable(), true);
    assert.equal(offlineBoot.attempts.length, 1);

    // Real 401 JSON from backend must NOT fall back and must surface ApiRequestError
    resetApiAvailabilityCache();
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Email atau kata sandi tidak sesuai.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => api.login('vercel@sekolah.id', 'sandi'),
      (err: unknown) => err instanceof ApiRequestError && err.message.includes('tidak sesuai')
    );
  } finally {
    resetApiAvailabilityCache();
    setStoredUserId('');
    globalThis.fetch = originalFetch;
    if (originalLocalStorage === undefined) {
      delete (globalThis as { localStorage?: StorageLike }).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', {
        value: originalLocalStorage,
        configurable: true,
      });
    }
  }
});
