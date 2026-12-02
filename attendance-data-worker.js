const STATE_KEY = 'state';
const STATE_SYNC_KEY = 'state:last-sync';
// The D1 database is the fast source of truth. Sheets is refreshed in the
// background, so a five-minute refresh window avoids rewriting unchanged
// cache rows on every active screen request.
const CACHE_MAX_AGE_MS = 5 * 60 * 1000;
const AUTH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SEASON_START = '2026-09-08';
const MAX_HISTORY_DAYS = 800;
const HISTORY_SYNC_RETRY_MS = 60 * 1000;
const MAX_OUTBOX_BATCH = 10;
const OUTBOX_LOCK_MS = 60 * 1000;
const MAX_OUTBOX_BACKOFF_MS = 15 * 60 * 1000;
const MUTATION_LOCK_MS = 30 * 1000;
const SHEETS_TIMEOUT_MS = 15 * 1000;
let activeFlush = null;
const activeHistorySyncs = new Map();

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  if (!origin || origin !== env.ALLOWED_ORIGIN) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin'
  };
}

function jsonResponse(body, status, request, env) {
  const headers = new Headers({ 'Content-Type': 'application/json; charset=utf-8' });
  Object.entries(corsHeaders(request, env)).forEach(([key, value]) => headers.set(key, value));
  return new Response(JSON.stringify(body), { status, headers });
}

function emptyCorsResponse(status, request, env) {
  const headers = new Headers();
  Object.entries(corsHeaders(request, env)).forEach(([key, value]) => headers.set(key, value));
  return new Response(null, { status, headers });
}

function now() { return Date.now(); }
function id() { return crypto.randomUUID(); }

function base64UrlEncode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(value) {
  const text = String(value || '');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function authKey(env) {
  if (!env.APP_AUTH_SECRET) throw new Error('APP_AUTH_SECRET não configurado');
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.APP_AUTH_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function createAuthToken(env) {
  const expiresAt = now() + AUTH_TOKEN_TTL_MS;
  const payload = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ version: 1, expiresAt })));
  const signature = await crypto.subtle.sign('HMAC', await authKey(env), new TextEncoder().encode(payload));
  return { token: `${payload}.${base64UrlEncode(new Uint8Array(signature))}`, expiresAt };
}

async function verifyAuthToken(token, env) {
  try {
    const [payload, signature] = String(token || '').split('.');
    if (!payload || !signature) return false;
    const valid = await crypto.subtle.verify('HMAC', await authKey(env), base64UrlDecode(signature), new TextEncoder().encode(payload));
    if (!valid) return false;
    const details = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
    return Number(details.expiresAt || 0) > now();
  } catch {
    return false;
  }
}

async function requireAuth(request, env) {
  const authorization = request.headers.get('Authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  return verifyAuthToken(token, env);
}

async function fetchWithTimeout(url, init = {}, timeout = SHEETS_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normaliseProfile(profile, name) {
  const source = profile && typeof profile === 'object' ? profile : {};
  return {
    id: String(source.id || id()),
    name: String(name || source.name || '').trim(),
    photoKey: String(source.photoKey || '').trim(),
    photoVersion: Number(source.photoVersion || 0) || 0,
    attendanceNotes: normaliseAttendanceNotes(source.attendanceNotes)
  };
}

function normaliseAttendanceNotes(value) {
  if (!Array.isArray(value)) return [];
  return value.map((note, index) => {
    const source = note && typeof note === 'object' ? note : {};
    const days = [...new Set((Array.isArray(source.days) ? source.days : [])
      .map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6))];
    return {
      id: String(source.id || `legacy-note-${index + 1}`),
      text: String(source.text || '').trim().slice(0, 240),
      days
    };
  }).filter(note => note.text && note.days.length);
}

function preserveMemberAttendanceNotes(profiles, previousProfiles) {
  const previous = Array.isArray(previousProfiles) ? previousProfiles : [];
  return (Array.isArray(profiles) ? profiles : []).map(profile => {
    const source = profile && typeof profile === 'object' ? profile : {};
    const prior = previous.find(item => item.id === source.id) || previous.find(item => item.name.toLocaleLowerCase('pt-PT') === String(source.name || '').toLocaleLowerCase('pt-PT'));
    return {
      ...(prior || {}),
      ...source,
      attendanceNotes: Object.prototype.hasOwnProperty.call(source, 'attendanceNotes')
        ? source.attendanceNotes
        : prior?.attendanceNotes || []
    };
  });
}

function uniqueNames(names) {
  const seen = new Set();
  return (Array.isArray(names) ? names : [])
    .map(name => String(name || '').trim())
    .filter(name => {
      const key = name.toLocaleLowerCase('pt-PT');
      if (!name || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function sortNames(names) {
  return uniqueNames(names).sort((a, b) => a.localeCompare(b, 'pt-PT', { sensitivity: 'base' }));
}

function normaliseClass(value) {
  const source = value && typeof value === 'object' ? value : {};
  const members = sortNames(source.members);
  const profilesByName = new Map((Array.isArray(source.memberProfiles) ? source.memberProfiles : [])
    .map(profile => [String(profile?.name || '').trim().toLocaleLowerCase('pt-PT'), profile]));
  return {
    id: String(source.id || id()),
    name: String(source.name || '').trim(),
    version: Number(source.version || 1) || 1,
    members,
    memberProfiles: members.map(name => normaliseProfile(profilesByName.get(name.toLocaleLowerCase('pt-PT')), name)),
    trainingDays: Array.isArray(source.trainingDays) ? source.trainingDays.map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6) : [],
    seasonStart: String(source.seasonStart || '')
  };
}

function normaliseState(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    ok: true,
    classes: (Array.isArray(source.classes) ? source.classes : []).map(normaliseClass).filter(item => item.name)
  };
}

function stableJson(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function stateFingerprint(value) {
  const state = normaliseState(value);
  return stableJson({
    classes: state.classes
      .map(cls => ({
        id: cls.id,
        name: cls.name,
        trainingDays: cls.trainingDays,
        seasonStart: cls.seasonStart,
        members: cls.memberProfiles.map(profile => ({
          id: profile.id,
          name: profile.name,
          photoKey: profile.photoKey,
          photoVersion: profile.photoVersion,
          attendanceNotes: profile.attendanceNotes
        }))
      }))
      .sort((left, right) => left.id.localeCompare(right.id))
  });
}

function attendanceFingerprint(value) {
  const attendance = normaliseAttendanceResult(value) || {};
  return stableJson({
    classId: attendance.classId || '',
    className: attendance.className || '',
    date: attendance.date || '',
    members: Array.isArray(attendance.members) ? attendance.members : []
  });
}

function classNameKey(value) {
  return String(value || '').trim().toLocaleLowerCase('pt-PT');
}

async function hasCoreState(env) {
  const row = await env.DB.prepare('SELECT COUNT(*) AS count FROM classes_core').first();
  return Number(row?.count || 0) > 0;
}

async function readCoreState(env) {
  const [classRows, memberRows] = await Promise.all([
    env.DB.prepare('SELECT id, name, training_days_json, season_start, version FROM classes_core ORDER BY name_key').all(),
    env.DB.prepare('SELECT id, class_id, name, photo_key, photo_version, attendance_notes_json FROM members_core ORDER BY class_id, name_key').all()
  ]);
  const membersByClass = new Map();
  for (const row of memberRows.results || []) {
    if (!membersByClass.has(row.class_id)) membersByClass.set(row.class_id, []);
    membersByClass.get(row.class_id).push({
      id: row.id,
      name: row.name,
      photoKey: row.photo_key,
      photoVersion: Number(row.photo_version || 0),
      attendanceNotes: JSON.parse(row.attendance_notes_json || '[]')
    });
  }
  const profilesByClass = new Map();
  for (const [classId, profiles] of membersByClass.entries()) profilesByClass.set(classId, profiles);
  return normaliseState({
    classes: (classRows.results || []).map(row => ({
      id: row.id,
      name: row.name,
      trainingDays: JSON.parse(row.training_days_json || '[]'),
      seasonStart: row.season_start,
      version: Number(row.version || 1),
      members: (profilesByClass.get(row.id) || []).map(profile => profile.name),
      memberProfiles: profilesByClass.get(row.id) || []
    }))
  });
}

async function writeCoreState(env, value) {
  const state = normaliseState(value);
  if (stateFingerprint(await readCoreState(env)) === stateFingerprint(state)) return false;
  const classIds = state.classes.map(item => item.id);
  const statements = [];
  if (classIds.length) {
    statements.push(env.DB.prepare(`DELETE FROM classes_core WHERE id NOT IN (${classIds.map(() => '?').join(',')})`).bind(...classIds));
  } else {
    statements.push(env.DB.prepare('DELETE FROM classes_core'));
  }
  statements.push(env.DB.prepare('DELETE FROM members_core'));
  for (const cls of state.classes) {
    statements.push(env.DB.prepare(`INSERT INTO classes_core (id, name, name_key, training_days_json, season_start, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, name_key = excluded.name_key,
      training_days_json = excluded.training_days_json, season_start = excluded.season_start,
      version = classes_core.version + 1, updated_at = excluded.updated_at`)
      .bind(cls.id, cls.name, classNameKey(cls.name), JSON.stringify(cls.trainingDays || []), cls.seasonStart || '', Number(cls.version || 1), now()));
    for (const profile of cls.memberProfiles || []) {
      statements.push(env.DB.prepare(`INSERT INTO members_core (id, class_id, name, name_key, photo_key, photo_version, attendance_notes_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET class_id = excluded.class_id, name = excluded.name,
        name_key = excluded.name_key, photo_key = excluded.photo_key,
        photo_version = excluded.photo_version, attendance_notes_json = excluded.attendance_notes_json,
        updated_at = excluded.updated_at`)
        .bind(profile.id, cls.id, profile.name, classNameKey(profile.name), profile.photoKey || '', Number(profile.photoVersion || 0), JSON.stringify(profile.attendanceNotes || []), now()));
    }
  }
  await env.DB.batch(statements);
}

async function writeClassCore(env, value, additionalStatements = []) {
  const cls = normaliseClass(value);
  const currentState = await readCoreState(env);
  const current = findClass(currentState, cls.id);
  if (current && stateFingerprint({ classes: [current] }) === stateFingerprint({ classes: [cls] }) && !additionalStatements.length) return false;
  const statements = [env.DB.prepare(`INSERT INTO classes_core (id, name, name_key, training_days_json, season_start, version, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, name_key = excluded.name_key,
    training_days_json = excluded.training_days_json, season_start = excluded.season_start,
    version = classes_core.version + 1, updated_at = excluded.updated_at`)
    .bind(cls.id, cls.name, classNameKey(cls.name), JSON.stringify(cls.trainingDays || []), cls.seasonStart || '', Number(cls.version || 1), now()),
  env.DB.prepare('DELETE FROM members_core WHERE class_id = ?').bind(cls.id)];
  for (const profile of cls.memberProfiles || []) {
    statements.push(env.DB.prepare(`INSERT INTO members_core (id, class_id, name, name_key, photo_key, photo_version, attendance_notes_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET class_id = excluded.class_id, name = excluded.name,
      name_key = excluded.name_key, photo_key = excluded.photo_key,
      photo_version = excluded.photo_version, attendance_notes_json = excluded.attendance_notes_json,
      updated_at = excluded.updated_at`)
      .bind(profile.id, cls.id, profile.name, classNameKey(profile.name), profile.photoKey || '', Number(profile.photoVersion || 0), JSON.stringify(profile.attendanceNotes || []), now()));
  }
  statements.push(...additionalStatements);
  await env.DB.batch(statements);
}

async function deleteClassCore(env, classId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM members_core WHERE class_id = ?').bind(classId),
    env.DB.prepare('DELETE FROM attendance_ignored_dates WHERE class_id = ?').bind(classId),
    env.DB.prepare('DELETE FROM classes_core WHERE id = ?').bind(classId),
    env.DB.prepare('DELETE FROM attendance_dates WHERE class_id = ?').bind(classId),
    env.DB.prepare('DELETE FROM attendance_history_sync WHERE class_id = ?').bind(classId)
  ]);
}

function normaliseAttendanceStatus(value) {
  const status = String(value || '').trim().toLowerCase();
  if (status === '*' || status === 'attended' || status === 'presente') return 'attended';
  if (status === 'a' || status === 'late' || status === 'atrasado') return 'late';
  if (status === 'late_told' || status === 'late_not_told') return status;
  if (status === 'absent_justified' || status === 'absent_not_justified') return status;
  if (status === 'f' || status === 'absent' || status === 'not attended' || status === 'falta') return 'absent';
  return 'pending';
}

function hasRecordedAttendance(members) {
  return Array.isArray(members) && members.some(member => normaliseAttendanceStatus(member.status) !== 'pending');
}

function normaliseAttendanceResult(result) {
  if (!result || !Array.isArray(result.members)) return result;
  return {
    ...result,
    members: result.members.map(member => ({
      ...member,
      status: normaliseAttendanceStatus(member.status)
    }))
  };
}

async function readAttendanceCore(env, classId, date) {
  const row = await env.DB.prepare('SELECT class_id, date_key, class_name, members_json, operation_id, updated_at FROM attendance_core WHERE class_id = ? AND date_key = ?')
    .bind(classId, date).first();
  if (!row) return null;
  return normaliseAttendanceResult({
    ok: true,
    classId: row.class_id,
    className: row.class_name,
    date: row.date_key,
    members: JSON.parse(row.members_json || '[]'),
    filled: true,
    operationId: row.operation_id,
    updatedAt: row.updated_at
  });
}

async function writeAttendanceCore(env, value) {
  const attendance = normaliseAttendanceResult(value);
  const current = await readAttendanceCore(env, attendance.classId, attendance.date);
  const statements = [];
  if (!current || attendanceFingerprint(current) !== attendanceFingerprint(attendance)) {
    statements.push(env.DB.prepare(`INSERT INTO attendance_core (class_id, date_key, class_name, members_json, operation_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(class_id, date_key) DO UPDATE SET class_name = excluded.class_name,
      members_json = excluded.members_json, operation_id = excluded.operation_id, updated_at = excluded.updated_at`)
      .bind(attendance.classId, attendance.date, attendance.className || '', JSON.stringify(attendance.members || []), attendance.operationId || id(), now()));
  }
  statements.push(env.DB.prepare('INSERT OR IGNORE INTO attendance_dates (class_id, date_key, created_at) VALUES (?, ?, ?)')
    .bind(attendance.classId, attendance.date, now()));
  await env.DB.batch(statements);
  return attendance;
}

async function readHistorySyncStatus(env, classId) {
  return env.DB.prepare('SELECT complete, last_attempt_at, last_error FROM attendance_history_sync WHERE class_id = ?')
    .bind(classId).first();
}

async function syncClassAttendanceHistory(env, classId) {
  if (activeHistorySyncs.has(classId)) return activeHistorySyncs.get(classId);
  const promise = (async () => {
    const attemptedAt = now();
    const claim = await env.DB.prepare(`INSERT INTO attendance_history_sync (class_id, complete, last_attempt_at, last_error, updated_at)
      VALUES (?, 0, ?, '', ?)
      ON CONFLICT(class_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_error = '', updated_at = excluded.updated_at
      WHERE attendance_history_sync.complete = 0
        AND (attendance_history_sync.last_error <> '' OR attendance_history_sync.last_attempt_at <= ?)`)
      .bind(classId, attemptedAt, attemptedAt, attemptedAt - HISTORY_SYNC_RETRY_MS).run();
    if (Number(claim?.meta?.changes || 0) !== 1) return;

    try {
      await scheduleFlush(env);
      const pending = await env.DB.prepare('SELECT COUNT(*) AS count FROM outbox').first();
      if (Number(pending?.count || 0) > 0) throw new Error('Há alterações pendentes de sincronização. O histórico será tentado novamente quando o Sheets estiver atualizado.');
      const result = await importAttendance(env, 'attendanceHistory', { classId });
      if (!Array.isArray(result.records)) throw new Error('Apps Script não devolveu o histórico de presenças.');
      const statements = [];
      for (const record of result.records) {
        const attendance = normaliseAttendanceResult({
          ...record,
          classId,
          className: result.className || record.className || '',
          filled: true,
          operationId: `sheets-import:${classId}:${record.date}`
        });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(attendance.date || '') || !Array.isArray(attendance.members)) continue;
        const existing = await env.DB.prepare('SELECT members_json FROM attendance_core WHERE class_id = ? AND date_key = ?')
          .bind(classId, attendance.date).first();
        const mergedMembers = mergeImportedAttendanceMembers(
          existing ? JSON.parse(existing.members_json || '[]') : [],
          attendance.members
        );
        statements.push(env.DB.prepare(`INSERT INTO attendance_core (class_id, date_key, class_name, members_json, operation_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(class_id, date_key) DO UPDATE SET
            members_json = excluded.members_json,
            class_name = CASE WHEN attendance_core.class_name = '' THEN excluded.class_name ELSE attendance_core.class_name END,
            updated_at = excluded.updated_at
          WHERE attendance_core.operation_id LIKE 'sheets-import:%' OR attendance_core.members_json <> excluded.members_json`)
          .bind(classId, attendance.date, attendance.className, JSON.stringify(mergedMembers), attendance.operationId, attemptedAt));
        statements.push(env.DB.prepare('INSERT OR IGNORE INTO attendance_dates (class_id, date_key, created_at) VALUES (?, ?, ?)')
          .bind(classId, attendance.date, attemptedAt));
      }
      for (let offset = 0; offset < statements.length; offset += 100) {
        await env.DB.batch(statements.slice(offset, offset + 100));
      }
      await env.DB.prepare(`UPDATE attendance_history_sync SET complete = 1, last_error = '', updated_at = ? WHERE class_id = ?`)
        .bind(now(), classId).run();
    } catch (error) {
      await env.DB.prepare(`UPDATE attendance_history_sync SET last_error = ?, updated_at = ? WHERE class_id = ?`)
        .bind(String(error.message || error), now(), classId).run();
      console.error('Attendance history import failed:', classId, error);
    }
  })().finally(() => { activeHistorySyncs.delete(classId); });
  activeHistorySyncs.set(classId, promise);
  return promise;
}

function mergeImportedAttendanceMembers(existingMembers, importedMembers) {
  const byName = new Map();
  for (const member of existingMembers || []) {
    const key = userNameKey(member.name);
    if (key) byName.set(key, { ...member, status: normaliseAttendanceStatus(member.status) });
  }
  for (const member of importedMembers || []) {
    const key = userNameKey(member.name);
    if (!key) continue;
    const imported = { ...member, status: normaliseAttendanceStatus(member.status) };
    const existing = byName.get(key);
    if (!existing || existing.status === 'pending' && imported.status !== 'pending') {
      byName.set(key, { ...imported, name: existing?.name || imported.name });
    }
  }
  return [...byName.values()];
}

async function syncNextAttendanceHistory(env) {
  const row = await env.DB.prepare(`SELECT c.id FROM classes_core c
    LEFT JOIN attendance_history_sync h ON h.class_id = c.id
    WHERE COALESCE(h.complete, 0) = 0
      AND COALESCE(h.last_attempt_at, 0) <= ?
    ORDER BY COALESCE(h.last_attempt_at, 0), c.name_key LIMIT 1`)
    .bind(now() - HISTORY_SYNC_RETRY_MS).first();
  if (row?.id) await syncClassAttendanceHistory(env, row.id);
}

async function recentAttendanceFromD1(env, cls, dateKey, requestedCount = 2) {
  const sync = await readHistorySyncStatus(env, cls.id);
  const historyReady = Number(sync?.complete || 0) === 1;
  const base = {
    ok: true,
    classId: cls.id,
    className: cls.name,
    historyReady,
    historyError: sync?.last_error || ''
  };
  if (!historyReady) return { ...base, dates: [] };

  const anchorKey = /^\d{4}-\d{2}-\d{2}$/.test(dateKey || '') ? dateKey : new Date().toISOString().slice(0, 10);
  const anchor = new Date(`${anchorKey}T00:00:00Z`);
  const startKey = /^\d{4}-\d{2}-\d{2}$/.test(cls.seasonStart || '') ? cls.seasonStart : DEFAULT_SEASON_START;
  const seasonStart = new Date(`${startKey}T00:00:00Z`);
  const attendanceRows = await env.DB.prepare('SELECT date_key, members_json FROM attendance_core WHERE class_id = ? AND date_key >= ? AND date_key <= ?')
    .bind(cls.id, startKey, anchorKey).all();
  const ignoredRows = await env.DB.prepare('SELECT date_key FROM attendance_ignored_dates WHERE class_id = ? AND date_key >= ? AND date_key <= ?')
    .bind(cls.id, startKey, anchorKey).all();
  const trainingDays = new Set((cls.trainingDays || []).map(Number));
  const count = Math.max(1, Math.min(Number(requestedCount) || 2, 10));
  const filledDates = new Set((attendanceRows.results || []).flatMap(row => {
    try {
      return hasRecordedAttendance(JSON.parse(row.members_json || '[]')) ? [row.date_key] : [];
    } catch {
      return [];
    }
  }));
  const ignoredDates = new Set((ignoredRows.results || []).map(row => row.date_key));
  const recent = [];
  const missing = [];
  const cursor = new Date(anchor);
  let scanned = 0;
  while (cursor >= seasonStart && scanned < MAX_HISTORY_DAYS) {
    scanned += 1;
    if (trainingDays.has(cursor.getUTCDay())) {
      const date = cursor.toISOString().slice(0, 10);
      if (ignoredDates.has(date)) {
        cursor.setUTCDate(cursor.getUTCDate() - 1);
        continue;
      }
      const item = { date, filled: filledDates.has(date) };
      if (recent.length < count) recent.push(item);
      else if (!item.filled) missing.push(item);
    }
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  if (cursor >= seasonStart) return { ok: false, error: 'A época começa há mais de 800 dias. Corrige a data de início da classe.' };
  return { ...base, seasonStart: startKey, trainingDays: [...trainingDays], dates: recent.concat(missing) };
}

async function renameAttendanceMember(env, classId, oldName, newName) {
  const rows = await env.DB.prepare('SELECT date_key, members_json FROM attendance_core WHERE class_id = ?')
    .bind(classId).all();
  const oldKey = String(oldName || '').trim().toLocaleLowerCase('pt-PT');
  const statements = [];
  for (const row of rows.results || []) {
    const members = JSON.parse(row.members_json || '[]');
    let changed = false;
    const renamed = members.map(member => {
      if (String(member.name || '').trim().toLocaleLowerCase('pt-PT') !== oldKey) return member;
      changed = true;
      return { ...member, name: newName };
    });
    if (changed) {
      statements.push(env.DB.prepare('UPDATE attendance_core SET members_json = ?, updated_at = ? WHERE class_id = ? AND date_key = ?')
        .bind(JSON.stringify(renamed), now(), classId, row.date_key));
    }
  }
  if (statements.length) await env.DB.batch(statements);
}

async function removeAttendanceMemberStatements(env, classId, memberName) {
  const rows = await env.DB.prepare('SELECT date_key, members_json FROM attendance_core WHERE class_id = ?')
    .bind(classId).all();
  const memberKey = String(memberName || '').trim().toLocaleLowerCase('pt-PT');
  const statements = [];
  if (!memberKey) return statements;
  for (const row of rows.results || []) {
    const members = JSON.parse(row.members_json || '[]');
    const remaining = members.filter(member => String(member.name || '').trim().toLocaleLowerCase('pt-PT') !== memberKey);
    if (remaining.length !== members.length) {
      statements.push(env.DB.prepare('UPDATE attendance_core SET members_json = ?, updated_at = ? WHERE class_id = ? AND date_key = ?')
        .bind(JSON.stringify(remaining), now(), classId, row.date_key));
    }
  }
  return statements;
}

async function readValue(env, key) {
  const row = await env.DB.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}

async function writeValue(env, key, value) {
  const serialised = JSON.stringify(value);
  const current = await env.DB.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
  if (current?.value === serialised) return false;
  await env.DB.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(key, serialised, now()).run();
  return true;
}

async function ensureCoreState(env) {
  if (await hasCoreState(env)) return true;
  const cached = await readValue(env, STATE_KEY);
  if (!cached || !Array.isArray(cached.classes) || !cached.classes.length) return false;
  await writeCoreState(env, cached);
  return true;
}

async function readState(env) {
  if (await ensureCoreState(env)) return readCoreState(env);
  return readValue(env, STATE_KEY);
}

async function writeState(env, state) {
  const normalised = normaliseState(state);
  await writeCoreState(env, normalised);
  return writeValue(env, STATE_KEY, normalised);
}

async function sheetsRequest(env, action, init = {}) {
  const separator = env.SHEETS_API_URL.includes('?') ? '&' : '?';
  const url = action ? env.SHEETS_API_URL + separator + 'action=' + encodeURIComponent(action) : env.SHEETS_API_URL;
  const response = await fetchWithTimeout(url, {
    ...init,
    headers: { Accept: 'application/json', ...(init.headers || {}) }
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`Apps Script respondeu HTTP ${response.status}. Confirma o URL /exec e a implementação publicada.`);
  let result;
  try { result = JSON.parse(body); } catch {
    throw new Error('Apps Script não devolveu JSON válido. Confirma o URL /exec e a implementação publicada.');
  }
  if (!result || result.ok !== true) throw new Error(result?.error || 'Sheets returned an error');
  return result;
}

async function importStateFromSheets(env, force = false) {
  const pending = await env.DB.prepare('SELECT COUNT(*) AS count FROM outbox').first();
  if (!force && Number(pending?.count || 0) > 0) return readState(env);
  if (!force) {
    const lastSync = await readValue(env, STATE_SYNC_KEY);
    if (lastSync && now() - Number(lastSync) < CACHE_MAX_AGE_MS) return readState(env);
  }
  const result = await sheetsRequest(env, 'state');
  const state = normaliseState(result);
  await writeState(env, state);
  await writeValue(env, STATE_SYNC_KEY, now());
  return state;
}

async function getOrBootstrapState(env) {
  const cached = await readState(env);
  return cached || importStateFromSheets(env, true);
}

const DEFAULT_USER_CLASS_ASSIGNMENTS = {
  pedro: ['gami', 'minigami'],
  'maria-joao': ['grupo juvenil', 'minigami'],
  'rita-g': ['gami', 'minigami']
};

async function ensureDefaultUserAssignments(env) {
  const config = await env.DB.prepare('SELECT defaults_initialized FROM user_class_config WHERE id = 1').first();
  if (Number(config?.defaults_initialized || 0) === 1) return;
  const statements = [];
  for (const [userId, classNames] of Object.entries(DEFAULT_USER_CLASS_ASSIGNMENTS)) {
    for (const className of classNames) {
      statements.push(env.DB.prepare(`INSERT OR IGNORE INTO user_class_assignments (user_id, class_id)
        SELECT ?, id FROM classes_core WHERE name_key = ?`).bind(userId, className));
    }
  }
  statements.push(env.DB.prepare(`INSERT INTO user_class_config (id, defaults_initialized)
    VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET defaults_initialized = 1`));
  await env.DB.batch(statements);
}

async function readUserProfiles(env) {
  const [users, assignments] = await Promise.all([
    env.DB.prepare('SELECT id, display_name, role, sort_order FROM app_users ORDER BY sort_order').all(),
    env.DB.prepare('SELECT user_id, class_id FROM user_class_assignments ORDER BY user_id, class_id').all()
  ]);
  const classIdsByUser = new Map();
  for (const row of assignments.results || []) {
    if (!classIdsByUser.has(row.user_id)) classIdsByUser.set(row.user_id, []);
    classIdsByUser.get(row.user_id).push(row.class_id);
  }
  return (users.results || []).map(user => ({
    id: user.id,
    name: user.display_name,
    role: user.role,
    classIds: classIdsByUser.get(user.id) || []
  }));
}

function userNameKey(value) {
  return String(value || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('pt-PT');
}

function userIdBase(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-PT').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'utilizador';
}

function findClass(state, classId) {
  return state.classes.find(item => item.id === classId) || null;
}

function findProfile(cls, memberId, memberName) {
  const name = String(memberName || '').trim().toLocaleLowerCase('pt-PT');
  return cls.memberProfiles.find(profile =>
    (memberId && profile.id === memberId) ||
    (!memberId && profile.name.toLocaleLowerCase('pt-PT') === name)
  ) || null;
}

function applyClassMutation(state, payload) {
  const next = normaliseState(state);
  let result = { ok: true };
  const action = String(payload.action || '');

  if (action === 'saveClasses') {
    next.classes = (Array.isArray(payload.classes) ? payload.classes : []).map(item => {
      const prior = findClass(next, String(item?.id || ''));
      return normaliseClass({
        ...(prior || {}),
        ...item,
        memberProfiles: Array.isArray(item?.memberProfiles)
          ? preserveMemberAttendanceNotes(item.memberProfiles, prior?.memberProfiles)
          : prior?.memberProfiles
      });
    }).filter(item => item.name);
    result.classes = next.classes;
    return { state: next, result };
  }

  const classId = String(payload.classId || payload.class?.id || '').trim();
  if (action === 'saveClass') {
    const input = payload.class && typeof payload.class === 'object' ? payload.class : payload;
    const current = findClass(next, classId);
    const record = normaliseClass({
      ...(current || {}),
      ...input,
      id: classId || input.id || id(),
      members: Array.isArray(input.members) ? input.members : current?.members,
      memberProfiles: Array.isArray(input.memberProfiles)
        ? preserveMemberAttendanceNotes(input.memberProfiles, current?.memberProfiles)
        : current?.memberProfiles
    });
    const index = next.classes.findIndex(item => item.id === record.id);
    if (index === -1) next.classes.push(record);
    else next.classes[index] = record;
    result.class = record;
    return { state: next, result };
  }

  const cls = findClass(next, classId);
  if (!cls) return { state: next, result: { ok: false, error: 'Class not found' } };

  if (action === 'addMember') {
    const input = payload.member && typeof payload.member === 'object' ? payload.member : payload;
    const name = String(input.name || payload.memberName || '').trim();
    if (!name) return { state: next, result: { ok: false, error: 'Missing memberName' } };
    if (!cls.members.some(item => item.toLocaleLowerCase('pt-PT') === name.toLocaleLowerCase('pt-PT'))) {
      cls.members = sortNames(cls.members.concat(name));
      cls.memberProfiles = cls.members.map(item => item.toLocaleLowerCase('pt-PT') === name.toLocaleLowerCase('pt-PT')
        ? normaliseProfile(input, item)
        : normaliseProfile(cls.memberProfiles.find(profile => profile.name.toLocaleLowerCase('pt-PT') === item.toLocaleLowerCase('pt-PT')), item));
    }
    result.class = cls;
    return { state: next, result };
  }

  if (action === 'removeMember') {
    const memberId = String(payload.memberId || '').trim();
    const memberName = String(payload.memberName || payload.name || '').trim();
    const removedMember = findProfile(cls, memberId, memberName);
    const removedName = removedMember?.name || memberName;
    cls.members = cls.members.filter(name => name.toLocaleLowerCase('pt-PT') !== removedName.toLocaleLowerCase('pt-PT'));
    cls.memberProfiles = cls.memberProfiles.filter(profile => profile.name.toLocaleLowerCase('pt-PT') !== removedName.toLocaleLowerCase('pt-PT'));
    result.class = cls;
    result.removedMember = removedMember || null;
    result.deleteHistory = payload.deleteHistory !== false;
    return { state: next, result };
  }

  if (action === 'removeClass') {
    next.classes = next.classes.filter(item => item.id !== classId);
    result.classId = classId;
    return { state: next, result };
  }

  return { state: next, result: { ok: false, error: 'Unknown action' } };
}

async function importAttendance(env, action, query) {
  const separator = env.SHEETS_API_URL.includes('?') ? '&' : '?';
  const params = new URLSearchParams({ action });
  Object.entries(query).forEach(([key, value]) => params.set(key, value));
  const response = await fetchWithTimeout(env.SHEETS_API_URL + separator + params.toString(), { headers: { Accept: 'application/json' } });
  const body = await response.text();
  if (!response.ok) throw new Error(`Apps Script respondeu HTTP ${response.status}. Confirma o URL /exec e a implementação publicada.`);
  let result;
  try { result = JSON.parse(body); } catch {
    throw new Error('Apps Script não devolveu JSON válido. Confirma o URL /exec e a implementação publicada.');
  }
  if (!result || result.ok !== true) throw new Error(result?.error || 'Sheets returned an error');
  return action === 'attendance' ? normaliseAttendanceResult(result) : result;
}

async function claimOutboxRow(env) {
  const lockToken = id();
  const lockedUntil = now() + OUTBOX_LOCK_MS;
  const row = await env.DB.prepare('SELECT id, payload, attempts FROM outbox WHERE COALESCE(next_attempt_at, 0) <= ? AND (locked_until IS NULL OR locked_until < ?) ORDER BY created_at, id LIMIT 1')
    .bind(now(), now()).first();
  if (!row) return null;
  const claimed = await env.DB.prepare('UPDATE outbox SET locked_until = ?, lock_token = ? WHERE id = ? AND COALESCE(next_attempt_at, 0) <= ? AND (locked_until IS NULL OR locked_until < ?)')
    .bind(lockedUntil, lockToken, row.id, now(), now()).run();
  if (Number(claimed?.meta?.changes || 0) !== 1) return null;
  return { ...row, lockToken };
}

async function flushOutbox(env) {
  const initial = await env.DB.prepare('SELECT COUNT(*) AS count FROM outbox').first();
  if (Number(initial?.count || 0) === 0) return;
  let successCount = 0;
  let lastError = '';
  for (let index = 0; index < MAX_OUTBOX_BATCH; index += 1) {
    const row = await claimOutboxRow(env);
    if (!row) break;
    try {
      await sheetsRequest(env, '', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: row.payload
      });
      await env.DB.prepare('DELETE FROM outbox WHERE id = ? AND lock_token = ?').bind(row.id, row.lockToken).run();
      successCount += 1;
    } catch (error) {
      const attempts = Number(row.attempts || 0) + 1;
      const retryDelay = Math.min(1000 * (2 ** Math.min(attempts, 10)), MAX_OUTBOX_BACKOFF_MS);
      await env.DB.prepare('UPDATE outbox SET attempts = ?, last_error = ?, next_attempt_at = ?, locked_until = NULL, lock_token = NULL WHERE id = ? AND lock_token = ?')
        .bind(attempts, String(error), now() + retryDelay, row.id, row.lockToken).run();
      lastError = String(error);
      console.error('Background Sheets write failed:', error);
      break;
    }
  }
  if (successCount || lastError) {
    await writeSyncStatus(env, {
      lastSuccessAt: successCount ? now() : undefined,
      lastError: lastError || ''
    });
  }
}

function scheduleFlush(env) {
  if (activeFlush) return activeFlush;
  activeFlush = flushOutbox(env)
    .catch(error => console.error('Background outbox flush failed:', error))
    .finally(() => { activeFlush = null; });
  return activeFlush;
}

async function queueSheetsWrite(env, payload) {
  const operationId = String(payload.operationId || id());
  const nextPayload = { ...payload, operationId };
  await env.DB.prepare('INSERT OR IGNORE INTO outbox (payload, created_at, operation_id, next_attempt_at) VALUES (?, ?, ?, ?)')
    .bind(JSON.stringify(nextPayload), now(), operationId, now()).run();
}

async function writeSyncStatus(env, values) {
  const current = await env.DB.prepare('SELECT last_success_at, last_error FROM sync_status WHERE id = 1').first();
  const lastSuccessAt = values.lastSuccessAt ?? current?.last_success_at ?? null;
  const lastError = values.lastError ?? current?.last_error ?? '';
  if (Number(lastSuccessAt || 0) === Number(current?.last_success_at || 0) && lastError === (current?.last_error || '')) return false;
  await env.DB.prepare(`INSERT INTO sync_status (id, last_success_at, last_error, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_success_at = excluded.last_success_at,
    last_error = excluded.last_error, updated_at = excluded.updated_at`)
    .bind(lastSuccessAt, lastError, now()).run();
  return true;
}

async function readSyncStatus(env) {
  const pending = await env.DB.prepare('SELECT COUNT(*) AS count FROM outbox WHERE locked_until IS NULL OR locked_until < ?').bind(now()).first();
  const row = await env.DB.prepare('SELECT last_success_at, last_error, updated_at FROM sync_status WHERE id = 1').first();
  return {
    ok: true,
    pending: Number(pending?.count || 0),
    lastSuccessAt: row?.last_success_at || null,
    lastError: row?.last_error || '',
    updatedAt: row?.updated_at || null
  };
}

async function databaseDiagnostics(env, classId) {
  const state = await readState(env);
  if (!state) return { ok: false, error: 'Shared state not available' };
  const cls = findClass(state, classId);
  if (!cls) return { ok: false, error: 'Class not found' };

  const [history, dateRows, attendanceRows, outboxRows] = await Promise.all([
    readHistorySyncStatus(env, classId),
    env.DB.prepare('SELECT date_key, created_at FROM attendance_dates WHERE class_id = ? ORDER BY date_key DESC LIMIT 30')
      .bind(classId).all(),
    env.DB.prepare('SELECT date_key, operation_id, updated_at, members_json FROM attendance_core WHERE class_id = ? ORDER BY date_key DESC LIMIT 30')
      .bind(classId).all(),
    env.DB.prepare(`SELECT id, payload, created_at, attempts, last_error, operation_id, next_attempt_at
      FROM outbox
      WHERE json_extract(payload, '$.classId') = ? OR json_extract(payload, '$.class.id') = ?
      ORDER BY created_at DESC LIMIT 20`).bind(classId, classId).all()
  ]);

  const attendance = (attendanceRows.results || []).map(row => {
    const members = JSON.parse(row.members_json || '[]');
    const statuses = {};
    for (const member of members) {
      const status = normaliseAttendanceStatus(member.status);
      statuses[status] = (statuses[status] || 0) + 1;
    }
    return {
      date: row.date_key,
      operationId: row.operation_id || '',
      updatedAt: row.updated_at,
      memberCount: members.length,
      statuses
    };
  });
  const pending = (outboxRows.results || []).flatMap(row => {
    try {
      const payload = JSON.parse(row.payload || '{}');
      if (String(payload.classId || payload.class?.id || '') !== classId) return [];
      return [{
        id: row.id,
        date: payload.date || '',
        action: payload.action || '',
        createdAt: row.created_at,
        attempts: row.attempts,
        lastError: row.last_error || '',
        nextAttemptAt: row.next_attempt_at || null,
        operationId: row.operation_id || ''
      }];
    } catch {
      return [];
    }
  }).slice(0, 20);

  return {
    ok: true,
    class: { id: cls.id, name: cls.name },
    tables: {
      attendanceDates: (dateRows.results || []).map(row => ({ date: row.date_key, createdAt: row.created_at })),
      attendanceCore: attendance,
      attendanceHistorySync: history ? {
        complete: Number(history.complete) === 1,
        lastAttemptAt: history.last_attempt_at || null,
        lastError: history.last_error || ''
      } : null,
      outbox: pending
    }
  };
}

async function attendanceOverview(env, classId, requestedCount = 20, beforeDate = '') {
  const state = await readState(env);
  if (!state) return { ok: false, error: 'Shared state not available' };
  const cls = findClass(state, classId);
  if (!cls) return { ok: false, error: 'Class not found' };
  const history = await readHistorySyncStatus(env, classId);
  if (Number(history?.complete || 0) !== 1) {
    return { ok: true, class: { id: cls.id, name: cls.name }, historyReady: false, historyError: history?.last_error || '', records: [] };
  }
  const limit = Math.max(1, Math.min(Number(requestedCount) || 20, 40));
  const cursor = /^\d{4}-\d{2}-\d{2}$/.test(String(beforeDate || '')) ? String(beforeDate) : '';
  const dateQuery = cursor
    ? env.DB.prepare(`WITH dates AS (
        SELECT date_key FROM attendance_dates WHERE class_id = ? AND date_key < ?
        UNION SELECT date_key FROM attendance_core WHERE class_id = ? AND date_key < ?
      ) SELECT dates.date_key, attendance_dates.created_at AS date_created_at,
        attendance_core.operation_id, attendance_core.updated_at, attendance_core.members_json, attendance_ignored_dates.date_key AS ignored_date_key
      FROM dates
      LEFT JOIN attendance_dates ON attendance_dates.class_id = ? AND attendance_dates.date_key = dates.date_key
      LEFT JOIN attendance_core ON attendance_core.class_id = ? AND attendance_core.date_key = dates.date_key
      LEFT JOIN attendance_ignored_dates ON attendance_ignored_dates.class_id = ? AND attendance_ignored_dates.date_key = dates.date_key
      ORDER BY dates.date_key DESC LIMIT ?`).bind(classId, cursor, classId, cursor, classId, classId, classId, limit + 1)
    : env.DB.prepare(`WITH dates AS (
        SELECT date_key FROM attendance_dates WHERE class_id = ?
        UNION SELECT date_key FROM attendance_core WHERE class_id = ?
      ) SELECT dates.date_key, attendance_dates.created_at AS date_created_at,
        attendance_core.operation_id, attendance_core.updated_at, attendance_core.members_json, attendance_ignored_dates.date_key AS ignored_date_key
      FROM dates
      LEFT JOIN attendance_dates ON attendance_dates.class_id = ? AND attendance_dates.date_key = dates.date_key
      LEFT JOIN attendance_core ON attendance_core.class_id = ? AND attendance_core.date_key = dates.date_key
      LEFT JOIN attendance_ignored_dates ON attendance_ignored_dates.class_id = ? AND attendance_ignored_dates.date_key = dates.date_key
      ORDER BY dates.date_key DESC LIMIT ?`).bind(classId, classId, classId, classId, classId, limit + 1);
  const dateRows = await dateQuery.all();
  const allRecords = (dateRows.results || []).map(row => {
    const members = JSON.parse(row.members_json || '[]');
    const entry = {
      date: row.date_key,
      dateIndex: row.date_created_at != null,
      dateIndexCreatedAt: row.date_created_at || null,
      attendanceRecord: row.members_json != null,
      hasAttendance: false,
      ignored: row.ignored_date_key != null,
      members: []
    };
    if (row.members_json != null) {
      entry.attendanceRecord = true;
      entry.hasAttendance = hasRecordedAttendance(members);
      entry.operationId = row.operation_id || '';
      entry.updatedAt = row.updated_at;
      entry.members = members.map(member => ({
        name: String(member.name || ''),
        status: normaliseAttendanceStatus(member.status)
      }));
    }
    return entry;
  });
  const hasMore = allRecords.length > limit;
  const records = allRecords.slice(0, limit);
  return {
    ok: true,
    class: { id: cls.id, name: cls.name },
    historyReady: true,
    records,
    hasMore,
    nextBeforeDate: records.at(-1)?.date || null
  };
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function acquireMutationLock(env, scope) {
  const deadline = now() + MUTATION_LOCK_MS;
  while (now() < deadline) {
    const token = id();
    const lockedUntil = now() + MUTATION_LOCK_MS;
    const result = await env.DB.prepare(`INSERT INTO mutation_locks (scope, locked_until, lock_token)
      VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET locked_until = excluded.locked_until, lock_token = excluded.lock_token
      WHERE COALESCE(mutation_locks.locked_until, 0) < ?`)
      .bind(scope, lockedUntil, token, now()).run();
    if (Number(result?.meta?.changes || 0) === 1) return { scope, token };
    await wait(40);
  }
  throw new Error('O servidor está ocupado. Tenta novamente.');
}

async function releaseMutationLock(env, lock) {
  if (!lock) return;
  try {
    await env.DB.prepare('DELETE FROM mutation_locks WHERE scope = ? AND lock_token = ?').bind(lock.scope, lock.token).run();
  } catch (error) {
    console.error('Mutation lock release failed:', error);
  }
}

async function deleteCacheKeys(env, matches) {
  if (!matches.length) return;
  await env.DB.batch(matches.map(prefix => env.DB.prepare('DELETE FROM kv WHERE key >= ? AND key < ?').bind(prefix, `${prefix}\uffff`)));
}

async function invalidateClassCaches(env, classId) {
  if (!classId) return;
  await deleteCacheKeys(env, [`attendance:${classId}:`, `recent:${classId}:`, `sync:attendance:${classId}:`, `sync:recent:${classId}:`]);
}

async function invalidateAllAttendanceCaches(env) {
  await deleteCacheKeys(env, ['attendance:', 'recent:', 'sync:attendance:', 'sync:recent:']);
}

async function handleGet(request, env, ctx) {
  if (!(await requireAuth(request, env))) return jsonResponse({ ok: false, error: 'Authentication required' }, 401, request, env);
  const url = new URL(request.url);
  const action = url.searchParams.get('action') || 'state';
  if (action === 'syncStatus') return jsonResponse(await readSyncStatus(env), 200, request, env);
  if (action === 'databaseDiagnostics') {
    const classId = url.searchParams.get('classId') || '';
    if (!classId) return jsonResponse({ ok: false, error: 'Missing classId' }, 400, request, env);
    const result = await databaseDiagnostics(env, classId);
    return jsonResponse(result, result.ok ? 200 : 404, request, env);
  }
  if (action === 'attendanceOverview') {
    const classId = url.searchParams.get('classId') || '';
    if (!classId) return jsonResponse({ ok: false, error: 'Missing classId' }, 400, request, env);
    const result = await attendanceOverview(env, classId, url.searchParams.get('count') || '20', url.searchParams.get('before') || '');
    if (!result.historyReady) ctx.waitUntil(syncClassAttendanceHistory(env, classId).catch(error => console.error('Attendance history import failed:', classId, error)));
    return jsonResponse(result, result.ok ? 200 : 404, request, env);
  }
  if (action === 'bootstrap') {
    const state = await getOrBootstrapState(env);
    await ensureDefaultUserAssignments(env);
    const users = await readUserProfiles(env);
    const classId = url.searchParams.get('classId') || '';
    const date = url.searchParams.get('date') || '';
    const cls = findClass(state, classId);
    const attendance = classId && date
      ? await readAttendanceCore(env, classId, date)
      : null;
    let recent = null;
    if (cls) {
      const recentDate = url.searchParams.get('recentDate') || date;
      recent = await recentAttendanceFromD1(env, cls, recentDate, url.searchParams.get('count') || '2');
      if (!recent.historyReady) ctx.waitUntil(syncClassAttendanceHistory(env, classId).catch(error => console.error('Attendance history import failed:', error)));
    }
    ctx.waitUntil(scheduleFlush(env));
    return jsonResponse({ ...state, users, attendance, recent, sync: await readSyncStatus(env) }, 200, request, env);
  }
  if (action === 'state') {
    const state = await getOrBootstrapState(env);
    await ensureDefaultUserAssignments(env);
    ctx.waitUntil(scheduleFlush(env));
    return jsonResponse(state, 200, request, env);
  }
  const classId = url.searchParams.get('classId') || '';
  const date = url.searchParams.get('date') || '';
  if (action === 'recentAttendance') {
    const state = await readState(env);
    const cls = findClass(state, classId);
    if (!cls) return jsonResponse({ ok: false, error: 'Class not found' }, 404, request, env);
    const result = await recentAttendanceFromD1(env, cls, date, url.searchParams.get('count') || '2');
    if (!result.historyReady) {
      ctx.waitUntil(syncClassAttendanceHistory(env, classId).catch(error => console.error('Attendance history import failed:', error)));
    }
    return jsonResponse(result, 200, request, env);
  }
  if (action === 'attendance') {
    const attendance = await readAttendanceCore(env, classId, date);
    if (attendance) return jsonResponse(attendance, 200, request, env);
    const sync = await readHistorySyncStatus(env, classId);
    if (Number(sync?.complete || 0) !== 1) {
      ctx.waitUntil(syncClassAttendanceHistory(env, classId).catch(error => console.error('Attendance history import failed:', error)));
      return jsonResponse({ ok: false, error: 'O histórico desta classe ainda está a ser importado para a base de dados. Tenta novamente dentro de momentos.' }, 503, request, env);
    }
    const state = await readState(env);
    const cls = findClass(state, classId);
    if (!cls) return jsonResponse({ ok: false, error: 'Class not found' }, 404, request, env);
    return jsonResponse({
      ok: true,
      classId,
      className: cls.name,
      date,
      filled: false,
      members: cls.members.map(name => ({ name, status: 'pending' }))
    }, 200, request, env);
  }
  return jsonResponse({ ok: false, error: 'Unknown action' }, 400, request, env);
}

async function handlePost(request, env, ctx) {
  const payload = await request.json();
  const action = String(payload.action || '');
  if (action === 'login') {
    if (!env.APP_PIN || String(payload.pin || '') !== String(env.APP_PIN)) {
      return jsonResponse({ ok: false, error: 'PIN inválido' }, 401, request, env);
    }
    return jsonResponse({ ok: true, ...(await createAuthToken(env)) }, 200, request, env);
  }
  if (!(await requireAuth(request, env))) return jsonResponse({ ok: false, error: 'Authentication required' }, 401, request, env);
  if (action === 'getAppPin') {
    if (!env.APP_PIN) return jsonResponse({ ok: false, error: 'APP_PIN não configurado' }, 503, request, env);
    return jsonResponse({ ok: true, pin: String(env.APP_PIN) }, 200, request, env);
  }
  if (action === 'refreshAttendanceHistory') {
    const classId = String(payload.classId || '').trim();
    const state = await readState(env);
    if (!classId || !findClass(state, classId)) {
      return jsonResponse({ ok: false, error: 'Classe não encontrada.' }, 404, request, env);
    }
    const refreshedAt = now();
    await env.DB.prepare(`INSERT INTO attendance_history_sync (class_id, complete, last_attempt_at, last_error, updated_at)
      VALUES (?, 0, 0, '', ?)
      ON CONFLICT(class_id) DO UPDATE SET complete = 0, last_attempt_at = 0, last_error = '', updated_at = excluded.updated_at`)
      .bind(classId, refreshedAt).run();
    await syncClassAttendanceHistory(env, classId);
    const history = await readHistorySyncStatus(env, classId);
    if (history?.last_error) return jsonResponse({ ok: false, error: history.last_error }, 502, request, env);
    if (Number(history?.complete || 0) !== 1) return jsonResponse({ ok: false, error: 'A atualização do histórico ainda está em curso. Tenta novamente.' }, 503, request, env);
    return jsonResponse({ ok: true }, 200, request, env);
  }
  if (action === 'setAttendanceDateIgnored') {
    const classId = String(payload.classId || '').trim();
    const date = String(payload.date || '').trim();
    const ignored = payload.ignored === true;
    const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00Z`) : null;
    if (!classId || typeof payload.ignored !== 'boolean' || !parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      return jsonResponse({ ok: false, error: 'Classe ou data inválida.' }, 400, request, env);
    }
    const lock = await acquireMutationLock(env, `attendance:${classId}:${date}`);
    try {
      const state = await readState(env);
      const cls = findClass(state, classId);
      if (!cls) return jsonResponse({ ok: false, error: 'Classe não encontrada.' }, 404, request, env);
      const weekday = parsedDate.getUTCDay();
      const seasonStart = /^\d{4}-\d{2}-\d{2}$/.test(cls.seasonStart || '') ? cls.seasonStart : DEFAULT_SEASON_START;
      if (date < seasonStart || !new Set((cls.trainingDays || []).map(Number)).has(weekday)) {
        return jsonResponse({ ok: false, error: 'A data não pertence ao calendário de treinos desta classe.' }, 400, request, env);
      }
      if (ignored) {
        const attendance = await readAttendanceCore(env, classId, date);
        if (hasRecordedAttendance(attendance?.members || [])) {
          return jsonResponse({ ok: false, error: 'Esta data já tem presenças registadas.' }, 409, request, env);
        }
        await env.DB.prepare('INSERT OR IGNORE INTO attendance_ignored_dates (class_id, date_key, ignored_at) VALUES (?, ?, ?)')
          .bind(classId, date, now()).run();
      } else {
        await env.DB.prepare('DELETE FROM attendance_ignored_dates WHERE class_id = ? AND date_key = ?').bind(classId, date).run();
      }
      await invalidateClassCaches(env, classId);
      return jsonResponse({ ok: true, classId, date, ignored }, 200, request, env);
    } finally {
      await releaseMutationLock(env, lock);
    }
  }
  if (action === 'createUser') {
    if (String(payload.adminUserId || '') !== 'pedro') {
      return jsonResponse({ ok: false, error: 'Só o administrador pode adicionar utilizadores' }, 403, request, env);
    }
    const name = String(payload.name || '').trim().replace(/\s+/g, ' ');
    const classIds = Array.isArray(payload.classIds) ? [...new Set(payload.classIds.map(value => String(value)))] : null;
    if (!name || name.length > 60 || !classIds) {
      return jsonResponse({ ok: false, error: 'Nome ou classes inválidos' }, 400, request, env);
    }
    const lock = await acquireMutationLock(env, 'state');
    try {
      const state = await getOrBootstrapState(env);
      await ensureDefaultUserAssignments(env);
      const knownClassIds = new Set((state?.classes || []).map(item => item.id));
      if (classIds.some(classId => !knownClassIds.has(classId))) {
        return jsonResponse({ ok: false, error: 'Uma das classes selecionadas já não existe' }, 400, request, env);
      }
      const existingResult = await env.DB.prepare('SELECT id, display_name, sort_order FROM app_users ORDER BY sort_order').all();
      const existing = existingResult.results || [];
      if (existing.some(user => userNameKey(user.display_name) === userNameKey(name))) {
        return jsonResponse({ ok: false, error: 'Já existe um utilizador com esse nome' }, 409, request, env);
      }
      const usedIds = new Set(existing.map(user => user.id));
      const baseId = userIdBase(name);
      let userId = baseId;
      for (let suffix = 2; usedIds.has(userId); suffix += 1) userId = `${baseId}-${suffix}`;
      const sortOrder = Math.max(0, ...existing.map(user => Number(user.sort_order) || 0)) + 1;
      await env.DB.batch([
        env.DB.prepare('INSERT INTO app_users (id, display_name, role, sort_order) VALUES (?, ?, ?, ?)').bind(userId, name, 'user', sortOrder),
        ...classIds.map(classId => env.DB.prepare('INSERT INTO user_class_assignments (user_id, class_id) VALUES (?, ?)').bind(userId, classId))
      ]);
      return jsonResponse({ ok: true, users: await readUserProfiles(env) }, 200, request, env);
    } finally {
      await releaseMutationLock(env, lock);
    }
  }
  if (action === 'saveUserAssignments') {
    if (String(payload.adminUserId || '') !== 'pedro') {
      return jsonResponse({ ok: false, error: 'Só o administrador pode alterar atribuições' }, 403, request, env);
    }
    const userId = String(payload.userId || '');
    const classIds = Array.isArray(payload.classIds) ? [...new Set(payload.classIds.map(value => String(value)))] : null;
    if (!classIds || !userId) {
      return jsonResponse({ ok: false, error: 'Atribuições inválidas' }, 400, request, env);
    }
    const lock = await acquireMutationLock(env, 'state');
    try {
      const state = await getOrBootstrapState(env);
      await ensureDefaultUserAssignments(env);
      const userExists = await env.DB.prepare('SELECT id FROM app_users WHERE id = ?').bind(userId).first();
      if (!userExists) return jsonResponse({ ok: false, error: 'Esse utilizador já não existe' }, 404, request, env);
      const knownClassIds = new Set((state?.classes || []).map(item => item.id));
      if (classIds.some(classId => !knownClassIds.has(classId))) {
        return jsonResponse({ ok: false, error: 'Uma das classes selecionadas já não existe' }, 400, request, env);
      }
      await env.DB.batch([
        env.DB.prepare('DELETE FROM user_class_assignments WHERE user_id = ?').bind(userId),
        ...classIds.map(classId => env.DB.prepare('INSERT INTO user_class_assignments (user_id, class_id) VALUES (?, ?)').bind(userId, classId))
      ]);
      return jsonResponse({ ok: true, users: await readUserProfiles(env) }, 200, request, env);
    } finally {
      await releaseMutationLock(env, lock);
    }
  }
  if (!['saveClasses', 'saveClass', 'addMember', 'removeMember', 'removeClass', 'saveAttendance'].includes(action)) {
    return jsonResponse({ ok: false, error: 'Unknown action' }, 400, request, env);
  }

  const classId = String(payload.classId || payload.class?.id || '').trim();
  const date = String(payload.date || '').trim();
  if (action === 'saveAttendance' && (!classId || !date || !Array.isArray(payload.members))) {
    return jsonResponse({ ok: false, error: 'Invalid attendance payload' }, 400, request, env);
  }
  if (action !== 'saveClasses' && action !== 'saveAttendance' && !classId) {
    return jsonResponse({ ok: false, error: 'Missing classId' }, 400, request, env);
  }
  const lock = await acquireMutationLock(env, action === 'saveAttendance' ? `attendance:${classId}:${date}` : 'state');
  try {
    const current = await getOrBootstrapState(env);
    await ensureDefaultUserAssignments(env);
    if (action === 'saveAttendance') {
      const operationId = String(payload.operationId || id());
      const previousAttendance = await readAttendanceCore(env, classId, date);
      const previousByName = new Map((previousAttendance?.members || []).map(member => [String(member.name || '').toLocaleLowerCase('pt-PT'), member.status]));
      const attendance = {
        ok: true,
        classId,
        className: payload.className || '',
        date,
        members: Array.isArray(payload.members) ? payload.members.map(member => ({
          ...member,
          status: normaliseAttendanceStatus(member.status) === 'pending' && previousByName.has(String(member.name || '').toLocaleLowerCase('pt-PT'))
            ? normaliseAttendanceStatus(previousByName.get(String(member.name || '').toLocaleLowerCase('pt-PT')))
            : normaliseAttendanceStatus(member.status)
        })) : [],
        filled: true,
        operationId
      };
      if (hasRecordedAttendance(attendance.members)) {
        await env.DB.prepare('DELETE FROM attendance_ignored_dates WHERE class_id = ? AND date_key = ?').bind(classId, date).run();
      }
      if (previousAttendance && attendanceFingerprint(previousAttendance) === attendanceFingerprint(attendance)) {
        return jsonResponse({ ok: true, attendance: previousAttendance, unchanged: true }, 200, request, env);
      }
      await invalidateClassCaches(env, classId);
      await writeAttendanceCore(env, attendance);
      await writeValue(env, 'attendance:' + classId + ':' + date, attendance);
      await queueSheetsWrite(env, { ...payload, operationId });
      ctx.waitUntil(scheduleFlush(env));
      return jsonResponse({ ok: true, attendance }, 200, request, env);
    }

    const mutation = applyClassMutation(current, payload);
    if (!mutation.result.ok) return jsonResponse(mutation.result, 400, request, env);
    const deleteMemberHistory = action === 'removeMember' && mutation.result.deleteHistory;
    if (stateFingerprint(current) === stateFingerprint(mutation.state) && !deleteMemberHistory) {
      return jsonResponse({ ...mutation.result, unchanged: true }, 200, request, env);
    }
    const memberHistoryStatements = deleteMemberHistory
      ? await removeAttendanceMemberStatements(env, classId, mutation.result.removedMember?.name || payload.memberName || payload.name)
      : [];
    if (action === 'saveClass') {
      const previousClass = findClass(current, classId);
      const updatedClass = findClass(mutation.state, classId);
      const updatedById = new Map((updatedClass?.memberProfiles || []).map(profile => [profile.id, profile]));
      for (const previousProfile of previousClass?.memberProfiles || []) {
        const updatedProfile = updatedById.get(previousProfile.id);
        if (updatedProfile && previousProfile.name !== updatedProfile.name) {
          await renameAttendanceMember(env, classId, previousProfile.name, updatedProfile.name);
        }
      }
    }
    if (action === 'saveClasses') await invalidateAllAttendanceCaches(env);
    else await invalidateClassCaches(env, classId);
    if (action === 'saveClasses') {
      await writeState(env, mutation.state);
      const previousIds = new Set(current.classes.map(item => item.id));
      const newClassIds = mutation.state.classes.filter(item => !previousIds.has(item.id)).map(item => item.id);
      if (newClassIds.length) await env.DB.batch(newClassIds.map(newClassId => env.DB.prepare('INSERT OR IGNORE INTO user_class_assignments (user_id, class_id) VALUES (?, ?)').bind('pedro', newClassId)));
    }
    else if (action === 'removeClass') {
      await deleteClassCore(env, classId);
      await writeValue(env, STATE_KEY, normaliseState(mutation.state));
    } else {
      await writeClassCore(env, mutation.result.class, memberHistoryStatements);
      if (action === 'saveClass' && !findClass(current, classId)) {
        await env.DB.prepare('INSERT OR IGNORE INTO user_class_assignments (user_id, class_id) VALUES (?, ?)').bind('pedro', classId).run();
      }
      await writeValue(env, STATE_KEY, normaliseState(mutation.state));
    }
    await queueSheetsWrite(env, payload);
    ctx.waitUntil(scheduleFlush(env));
    return jsonResponse(mutation.result, 200, request, env);
  } finally {
    await releaseMutationLock(env, lock);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return emptyCorsResponse(204, request, env);
    if (request.method === 'POST' && request.headers.get('Origin') !== env.ALLOWED_ORIGIN) {
      return jsonResponse({ ok: false, error: 'Origin not allowed' }, 403, request, env);
    }
    try {
      if (request.method === 'GET') return await handleGet(request, env, ctx);
      if (request.method === 'POST') return await handlePost(request, env, ctx);
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405, request, env);
    } catch (error) {
      console.error(error);
      return jsonResponse({ ok: false, error: String(error.message || error) }, 500, request, env);
    }
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(Promise.all([
      scheduleFlush(env),
      syncNextAttendanceHistory(env).catch(error => console.error('Scheduled attendance history import failed:', error))
    ]));
  }
};
