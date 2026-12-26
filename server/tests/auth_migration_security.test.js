import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoTransactionControlStatements, stripSqlCommentsAndLiterals } from '../src/utils/migrations.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATION_002_PATH = path.resolve(__dirname, '../migrations/002_authentication_sessions.sql');

const EXPECTED_AUTH_FUNCTIONS = [
  'auth_lookup_user_for_login',
  'auth_register_user',
  'auth_create_session',
  'auth_validate_and_touch_session',
  'auth_revoke_session',
  'auth_revoke_all_user_sessions',
  'auth_change_password',
];

async function readMigration002() {
  return fs.readFile(MIGRATION_002_PATH, 'utf8');
}

test('002_authentication_sessions.sql contains no top-level transaction-control statements', async () => {
  const sql = await readMigration002();
  assert.doesNotThrow(() => assertNoTransactionControlStatements(sql, '002_authentication_sessions.sql'));
});

test('002_authentication_sessions.sql hardens all 7 SECURITY DEFINER functions with SET search_path = pg_catalog', async () => {
  const sql = await readMigration002();

  // Must never include public in search_path
  assert.equal(/SET\s+search_path\s*=\s*pg_catalog\s*,/i.test(sql), false);

  for (const fn of EXPECTED_AUTH_FUNCTIONS) {
    const fnRegex = new RegExp(
      `CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fn}\\s*\\([\\s\\S]*?SECURITY\\s+DEFINER\\s+SET\\s+search_path\\s*=\\s*pg_catalog\\b`,
      'i'
    );
    assert.match(sql, fnRegex, `Function ${fn} must be SECURITY DEFINER with SET search_path = pg_catalog`);

    const revokeRegex = new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+public\\.${fn}\\([^)]*\\)\\s+FROM\\s+PUBLIC;`, 'i');
    const grantRegex = new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+public\\.${fn}\\([^)]*\\)\\s+TO\\s+hireflow_app;`, 'i');
    assert.match(sql, revokeRegex, `Function ${fn} must revoke EXECUTE from PUBLIC`);
    assert.match(sql, grantRegex, `Function ${fn} must grant EXECUTE to hireflow_app`);
  }

  // Must not use dynamic SQL EXECUTE
  assert.equal(/\bEXECUTE\s+'/i.test(sql), false);
  assert.equal(/\bEXECUTE\s+format\s*\(/i.test(sql), false);
});

test('002_authentication_sessions.sql revokes default privileges and removes direct runtime table access and GUC-based RLS', async () => {
  const sql = await readMigration002();

  const revDefTablesIdx = sql.indexOf('ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public\n  REVOKE ALL ON TABLES FROM hireflow_app;');
  const revDefSeqsIdx = sql.indexOf('ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public\n  REVOKE ALL ON SEQUENCES FROM hireflow_app;');
  const revDefFnsIdx = sql.indexOf('ALTER DEFAULT PRIVILEGES FOR ROLE hireflow_migrator IN SCHEMA public\n  REVOKE ALL ON FUNCTIONS FROM PUBLIC;');
  const createSessionsIdx = sql.indexOf('CREATE TABLE public.user_sessions');

  assert.ok(revDefTablesIdx !== -1 && revDefTablesIdx < createSessionsIdx);
  assert.ok(revDefSeqsIdx !== -1 && revDefSeqsIdx < createSessionsIdx);
  assert.ok(revDefFnsIdx !== -1 && revDefFnsIdx < createSessionsIdx);

  const activeSql = stripSqlCommentsAndLiterals(sql);

  // Direct access to public.users, public.user_sessions, and public.schema_migrations must be completely revoked
  assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.users\s+FROM\s+PUBLIC,\s*hireflow_app;/i);
  assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.user_sessions\s+FROM\s+PUBLIC,\s*hireflow_app;/i);
  assert.match(sql, /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.schema_migrations\s+FROM\s+PUBLIC,\s*hireflow_app;/i);
  assert.equal(/GRANT\s+SELECT[\s\S]*?ON\s+public\.users\s+TO\s+hireflow_app/i.test(activeSql), false);

  // Enforces Argon2id PHC format and well-formed session tokens
  assert.match(sql, /\\\$argon2id\\\$v=\\d\+\\\$m=\\d\+,t=\\d\+,p=\\d\+\\\$/);
  assert.match(sql, /\^\[A-Za-z0-9\._~\+\/=-\]\{32,512\}\$/);

  // Must not rely on user-settable app.current_user_id GUC
  assert.equal(/app\.current_user_id/i.test(activeSql), false);

  // Fail-closed RESTRICTIVE RLS policies on both users and user_sessions
  assert.match(sql, /ALTER\s+TABLE\s+public\.users\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY;/i);
  assert.match(sql, /ALTER\s+TABLE\s+public\.user_sessions\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY;/i);
  assert.match(sql, /CREATE\s+POLICY\s+users_deny_direct[\s\S]*?AS\s+RESTRICTIVE[\s\S]*?TO\s+hireflow_app[\s\S]*?USING\s*\(false\)/i);
  assert.match(sql, /CREATE\s+POLICY\s+user_sessions_deny_direct[\s\S]*?AS\s+RESTRICTIVE[\s\S]*?TO\s+hireflow_app[\s\S]*?USING\s*\(false\)/i);
});

test('002_authentication_sessions.sql enforces identity binding, atomic profile creation, and strict session TTL bounds', async () => {
  const sql = await readMigration002();

  // auth_register_user: student/company only + atomic profile insert
  assert.match(sql, /p_role\s+NOT\s+IN\s+\('student',\s*'company'\)/i);
  assert.match(sql, /INSERT\s+INTO\s+public\.students\s*\(user_id,\s*full_name,\s*branch,\s*cgpa\)/i);
  assert.match(sql, /INSERT\s+INTO\s+public\.companies\s*\(user_id,\s*company_name,\s*website\)/i);

  // auth_create_session: requires credential match + active/non-suspended + max TTL caps
  assert.match(sql, /auth_create_session\([\s\S]*?p_password_hash\s+text/i);
  assert.match(sql, /u\.password_hash\s*=\s*p_password_hash/i);
  assert.match(sql, /v_max_idle_ttl\s+CONSTANT\s+interval\s*:=\s*interval\s+'2 hours'/i);
  assert.match(sql, /v_max_absolute_ttl\s+CONSTANT\s+interval\s*:=\s*interval\s+'30 days'/i);

  // auth_revoke_all_user_sessions & auth_change_password: derive user_id from validated session token only
  assert.match(sql, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.auth_revoke_all_user_sessions\(\s*p_raw_token\s+text/i);
  assert.match(sql, /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.auth_change_password\(\s*p_raw_token\s+text/i);
});

/**
 * In-memory behavioral contract model mirroring the exact PL/pgSQL invariants
 * of 002_authentication_sessions.sql to verify cross-user isolation, atomic
 * registration, and session lifecycle security without touching hireflow_dev.
 */
function createAuthContractModel() {
  let nextUserId = 1;
  const users = [];
  const students = [];
  const companies = [];
  const sessions = [];

  const hashToken = (raw) => crypto.createHash('sha256').update(raw, 'utf8').digest('hex');

  return {
    users,
    students,
    companies,
    sessions,
    register({ email, passwordHash, role, fullName = null, companyName = null, cgpa = null }) {
      const norm = String(email || '').trim().toLowerCase();
      if (!norm) throw new Error('Email must not be empty');
      if (!passwordHash) throw new Error('Password hash must not be empty');
      if (!['student', 'company'].includes(role)) throw new Error('Invalid self-registration role');
      if (users.some((u) => u.email === norm)) throw new Error('Duplicate normalized email');

      // Atomic transaction simulation
      if (role === 'student') {
        if (!fullName || !fullName.trim()) throw new Error('Student full_name is required');
        if (cgpa !== null && (cgpa < 0 || cgpa > 10)) throw new Error('CGPA out of range');
      } else {
        if (!companyName || !companyName.trim()) throw new Error('Company name is required');
      }

      const user = {
        user_id: nextUserId++,
        email: norm,
        password_hash: passwordHash,
        role,
        is_active: true,
        suspended_at: null,
        password_changed_at: null,
      };
      users.push(user);

      if (role === 'student') {
        students.push({ user_id: user.user_id, full_name: fullName.trim(), cgpa });
      } else {
        companies.push({ user_id: user.user_id, company_name: companyName.trim() });
      }
      return user;
    },
    createSession({ userId, passwordHash, rawToken, idleMs = 30 * 60_000, absMs = 7 * 86400_000, now = Date.now() }) {
      if (!rawToken || rawToken.length < 32) throw new Error('Session token must be at least 32 characters');
      if (idleMs <= 0 || idleMs > 2 * 3600_000 || absMs < idleMs || absMs > 30 * 86400_000) {
        throw new Error('Session TTL exceeds server-side policy bounds');
      }
      const user = users.find((u) => u.user_id === userId && u.password_hash === passwordHash && u.is_active && !u.suspended_at);
      if (!user) throw new Error('Cannot create session: invalid credentials or inactive user');

      const session = {
        session_id: crypto.randomUUID(),
        user_id: user.user_id,
        token_hash: hashToken(rawToken),
        idle_expires_at: now + idleMs,
        absolute_expires_at: now + absMs,
        revoked_at: null,
      };
      sessions.push(session);
      return session;
    },
    validateSession(rawToken, now = Date.now()) {
      if (!rawToken || rawToken.length < 32) return null;
      const digest = hashToken(rawToken);
      const s = sessions.find((row) => row.token_hash === digest);
      if (!s || s.revoked_at !== null || s.idle_expires_at <= now || s.absolute_expires_at <= now) return null;
      const u = users.find((row) => row.user_id === s.user_id);
      if (!u || !u.is_active || u.suspended_at !== null) return null;
      return { session_id: s.session_id, user_id: u.user_id, role: u.role };
    },
    revokeAllForSession(rawToken, reason = 'revoke_all', now = Date.now()) {
      const ctx = this.validateSession(rawToken, now);
      if (!ctx) return 0;
      let count = 0;
      for (const s of sessions) {
        if (s.user_id === ctx.user_id && s.revoked_at === null) {
          s.revoked_at = now;
          s.revoked_reason = reason;
          count += 1;
        }
      }
      return count;
    },
    changePassword(rawToken, newPasswordHash, now = Date.now()) {
      const ctx = this.validateSession(rawToken, now);
      if (!ctx) return false;
      const u = users.find((row) => row.user_id === ctx.user_id);
      u.password_hash = newPasswordHash;
      u.password_changed_at = now;
      for (const s of sessions) {
        if (s.user_id === ctx.user_id && s.revoked_at === null) {
          s.revoked_at = now;
          s.revoked_reason = 'password_changed';
        }
      }
      return true;
    },
  };
}

test('Security contract: blocks role escalation, cross-user session creation/revocation/password-change, and leaves atomic state on failure', () => {
  const db = createAuthContractModel();

  // 1. Registration role escalation blocked
  assert.throws(
    () => db.register({ email: 'evil@example.com', passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$hash', role: 'admin' }),
    /Invalid self-registration role/
  );
  assert.equal(db.users.length, 0);

  // 2. Atomic profile creation: failure leaves 0 user rows
  assert.throws(
    () => db.register({ email: 's1@example.com', passwordHash: '$argon2id$hash1', role: 'student', fullName: '' }),
    /Student full_name is required/
  );
  assert.equal(db.users.length, 0);
  assert.equal(db.students.length, 0);

  // Register two valid users
  const userA = db.register({ email: 'Alice@Example.com', passwordHash: '$argon2id$hashA', role: 'student', fullName: 'Alice' });
  const userB = db.register({ email: 'bob@example.com', passwordHash: '$argon2id$hashB', role: 'company', companyName: 'Acme' });
  assert.equal(userA.email, 'alice@example.com');
  assert.equal(db.students.length, 1);
  assert.equal(db.companies.length, 1);

  // 3. Cross-user session creation fails without matching password_hash
  const tokA = crypto.randomBytes(32).toString('hex');
  const tokB = crypto.randomBytes(32).toString('hex');
  assert.throws(
    () => db.createSession({ userId: userB.user_id, passwordHash: userA.password_hash, rawToken: tokA }),
    /invalid credentials/
  );

  // 4. Raw session token is never stored; only SHA-256 digest is persisted
  db.createSession({ userId: userA.user_id, passwordHash: userA.password_hash, rawToken: tokA });
  db.createSession({ userId: userB.user_id, passwordHash: userB.password_hash, rawToken: tokB });
  assert.equal(db.sessions.some((s) => s.token_hash === tokA || s.token_hash === tokB), false);

  // 5. Cross-user session revocation: User A revoking all sessions only revokes User A
  const revokedCount = db.revokeAllForSession(tokA);
  assert.equal(revokedCount, 1);
  assert.equal(db.validateSession(tokA), null);
  assert.ok(db.validateSession(tokB));

  // 6. Password change requires valid session, updates only owner, and revokes all owner sessions
  const tokB2 = crypto.randomBytes(32).toString('hex');
  db.createSession({ userId: userB.user_id, passwordHash: userB.password_hash, rawToken: tokB2 });
  assert.equal(db.changePassword(tokA, '$argon2id$hacked'), false); // revoked token rejected
  assert.equal(db.changePassword(tokB, '$argon2id$newHashB'), true);
  assert.equal(userB.password_hash, '$argon2id$newHashB');
  assert.equal(db.validateSession(tokB), null);
  assert.equal(db.validateSession(tokB2), null);
});
