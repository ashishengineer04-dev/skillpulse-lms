// SkillPulse LMS - Express API, JWT RBAC and node-cron jobs
// Run:  npm install && cp .env.example .env (see bottom of file) && npm run db:init && npm start
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cron from 'node-cron';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import pg from 'pg';

// Return DATE columns as 'YYYY-MM-DD' strings (avoids time-zone shifts in JSON).
pg.types.setTypeParser(1082, (v) => v);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const configProblems = [];
if (!process.env.JWT_SECRET) configProblems.push('JWT_SECRET');
if (!process.env.DATABASE_URL) configProblems.push('DATABASE_URL');
if (configProblems.length) {
  console.error(`Missing environment variable(s): ${configProblems.join(', ')}.`);
  // Locally fail fast; on Vercel keep the function alive so the page can show a clear message.
  if (!process.env.VERCEL) process.exit(1);
}

// Serverless functions open many short-lived instances, so keep each pool small on Vercel.
const pool = new pg.Pool(poolConfig());

// Hosted databases (Supabase, Neon, ...) require SSL. Their certificates often fail strict verification
// in Node, so when the URL asks for SSL (or the host is a known provider) we encrypt but do not verify the chain.
function poolConfig() {
  const cfg = { max: process.env.VERCEL ? 3 : 10 };
  let cs = process.env.DATABASE_URL;
  if (!cs) return cfg;
  try {
    const u = new URL(cs);
    const mode = u.searchParams.get('sslmode');
    if ((mode && mode !== 'disable') || /supabase\.(co|com)|neon\.tech/i.test(u.hostname)) {
      cfg.ssl = { rejectUnauthorized: false };
    }
    u.searchParams.delete('sslmode');
    cs = u.toString();
  } catch (e) { /* leave the string as is */ }
  cfg.connectionString = cs;
  return cfg;
}
const app = express();
// The bundled index.html uses the Tailwind CDN and inline scripts, so CSP is relaxed for it.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use('/api', (req, res, next) => {
  if (configProblems.length && req.path !== '/health') {
    return res.status(503).json({
      error: `Server is not configured. Missing: ${configProblems.join(', ')}. Add them in Vercel > Settings > Environment Variables, then redeploy.`
    });
  }
  next();
});

// ---------- helpers ----------
const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const FISCAL_MONTHS = ['APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC','JAN','FEB','MAR'];
const CATEGORIES = ['Technical', 'Behavioral', 'General'];
const STATUSES = ['Pending Approval', 'Approved for Annual Plan', 'Scheduled', 'Completed'];
const currentCycleLabel = () => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: 'numeric'
  }).formatToParts(new Date()).map((part) => [part.type, part.value]));
  const month = Number(parts.month) - 1;
  const year = Number(parts.year);
  const fiscalYear = month >= 3 ? year : year - 1;
  const half = month >= 3 && month <= 8 ? 'H1' : 'H2';
  return `${half} ${fiscalYear}-${String(fiscalYear + 1).slice(2)}`;
};

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const mailer = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 587),
  auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
});

async function sendNotificationEmail({ to, subject, body }) {
  if (!process.env.SMTP_HOST) {
    console.log(`[mail:dry-run] to=${to} subject="${subject}"`);
    return false;
  }
  await mailer.sendMail({ from: process.env.MAIL_FROM || 'lms@enterprise.com', to, subject, text: body });
  return true;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanText = (v) => String(v ?? '').trim().replace(/\s+/g, ' ');

let competencyCycleConstraintReady;
const ensureCompetencyCycleConstraintRemoved = () => (competencyCycleConstraintReady ??= pool
  .query('ALTER TABLE competency_mappings DROP CONSTRAINT IF EXISTS competency_mappings_employee_id_topic_id_cycle_label_key')
  .catch((err) => { competencyCycleConstraintReady = undefined; throw err; }));

async function findRecentTopicAssignment(db, employeeId, topicIds) {
  const { rows } = await db.query(
    `SELECT topic_id, assigned_at FROM (
       SELECT topic_id, updated_at AS assigned_at
         FROM competency_mappings
        WHERE employee_id=$1 AND topic_id=ANY($2::int[])
          AND updated_at >= NOW() - INTERVAL '1 year'
       UNION ALL
       SELECT topic_id, created_at AS assigned_at
         FROM training_needs_and_plan
        WHERE employee_id=$1 AND topic_id=ANY($2::int[])
          AND created_at >= NOW() - INTERVAL '1 year'
     ) recent_assignments
     ORDER BY assigned_at DESC
     LIMIT 1`, [employeeId, topicIds]);
  return rows[0] || null;
}

const oneYearRepeatMessage = (topicTitle) =>
  `"${topicTitle}" was assigned to this employee within the last year and cannot be assigned again yet.`;

let auditSchemaReady;
const ensureAuditSchema = () => (auditSchemaReady ??= pool
  .query(`CREATE TABLE IF NOT EXISTS audit_logs (
    id BIGSERIAL PRIMARY KEY,
    actor_id UUID REFERENCES users(id),
    actor_label VARCHAR(200),
    action VARCHAR(80) NOT NULL,
    entity_name VARCHAR(160) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`)
  .then(() => pool.query('ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_label VARCHAR(200)'))
  .catch((err) => { auditSchemaReady = undefined; throw err; }));

let mailListsSchemaReady;
const ensureMailListsSchema = () => (mailListsSchemaReady ??= pool
  .query(`CREATE TABLE IF NOT EXISTS mail_lists (
    id SERIAL PRIMARY KEY,
    name VARCHAR(120) UNIQUE NOT NULL,
    employee_ids INT[] NOT NULL DEFAULT '{}',
    extra_emails TEXT[] NOT NULL DEFAULT '{}',
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`)
  .catch((err) => { mailListsSchemaReady = undefined; throw err; }));

async function audit(actor, action, entity, details = {}) {
  await ensureAuditSchema();
  await pool.query(
    'INSERT INTO audit_logs (actor_id, actor_label, action, entity_name, details) VALUES ($1,$2,$3,$4,$5)',
    [actor?.id ?? null, actor ? `${actor.name} (${actor.role === 'SUPER_ADMIN' ? 'Super Admin' : 'HOD'})` : 'SYSTEM', action, entity, JSON.stringify(details)]
  );
}

async function getInvertFlag() {
  const { rows } = await pool.query("SELECT value FROM system_settings WHERE key='invert_competency_logic'");
  return rows[0]?.value?.enabled === true;
}

// Mirrors evaluateCompetencyStatus() in index.html
function evaluateCompetency(required, actual, inverted) {
  if (!inverted) {
    if (actual < required) return { label: 'Training Required', needsTraining: true };
    if (actual === required) return { label: 'Training Not Required', needsTraining: false };
    return { label: 'Exceeds Requirement', needsTraining: false };
  }
  return actual >= required
    ? { label: 'Training Required (Inverted Rule)', needsTraining: true }
    : { label: 'Training Not Required (Inverted Rule)', needsTraining: false };
}

const monthFromDate = (d) => FISCAL_MONTHS[(Number(String(d).slice(5, 7)) - 1 + 9) % 12];

// ---------- auth + RBAC ----------
function authenticate(allowedRoles = ['SUPER_ADMIN', 'HOD']) {
  return (req, res, next) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      decoded.role = normalizeRole(decoded.role);
      if (!allowedRoles.includes(decoded.role)) {
        return res.status(403).json({ error: 'Forbidden: insufficient privileges' });
      }
      req.user = decoded; // { id, name, role, department_id }
      next();
    } catch {
      res.status(401).json({ error: 'Invalid or expired token' });
    }
  };
}

// Returns SQL fragment + params that scope a query to the caller's department.
function deptScope(user, column, startIndex = 1) {
  if (user.role === 'SUPER_ADMIN') return { sql: 'TRUE', params: [] };
  return { sql: `${column} = $${startIndex}`, params: [user.department_id] };
}

async function loadProfile(userId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name AS name, u.role, u.department_id, d.name AS department, u.job_title
       FROM users u LEFT JOIN departments d ON d.id = u.department_id WHERE u.id = $1`, [userId]);
  const profile = rows[0] ?? null;
  if (profile) profile.role = normalizeRole(profile.role);
  return profile;
}

function normalizeRole(role) {
  return String(role).trim().toUpperCase() === 'ADMIN' ? 'SUPER_ADMIN' : role;
}

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body ?? {};
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1) OR lower(employee_code) = lower($1)', [String(email).trim()]);
  const u = rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const payload = { id: u.id, name: u.full_name, role: normalizeRole(u.role), department_id: u.department_id };
  const token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '8h' });
  await audit(payload, 'LOGIN', u.email);
  res.json({ token, user: await loadProfile(u.id) });
}));

app.get('/api/me', authenticate(), wrap(async (req, res) => {
  const profile = await loadProfile(req.user.id);
  if (!profile) return res.status(401).json({ error: 'User no longer exists' });
  res.json(profile);
}));

// ---------- reference data ----------
app.post('/api/departments', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const supplied = Array.isArray(req.body?.names)
    ? req.body.names
    : String(req.body?.name ?? '').split(',');
  const names = supplied.map(cleanText).filter(Boolean);
  if (!names.length) return res.status(400).json({ error: 'Enter at least one department name' });
  const tooLong = names.find((name) => name.length > 120);
  if (tooLong) return res.status(400).json({ error: `Department names must be 120 characters or fewer: "${tooLong}"` });

  const normalized = names.map((name) => name.toLowerCase());
  const duplicatesInRequest = names.filter((name, index) => normalized.indexOf(normalized[index]) !== index);
  if (duplicatesInRequest.length) {
    return res.status(409).json({ error: `Repeated department name in request: "${duplicatesInRequest[0]}"` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      'SELECT name FROM departments WHERE lower(name) = ANY($1::text[])', [normalized]);
    if (existing.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `The department "${existing.rows[0].name}" already exists.` });
    }

    const { rows } = await client.query(
      `INSERT INTO departments (name)
       SELECT submitted.name FROM unnest($1::text[]) AS submitted(name)
       RETURNING id, name`, [names]);
    await client.query('COMMIT');

    for (const row of rows) await audit(req.user, 'ADD_DEPARTMENT', row.name);
    res.status(201).json({ departments: rows });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    if (err.code === '23505') return res.status(409).json({ error: 'One of these departments already exists.' });
    throw err;
  } finally {
    client.release();
  }
}));

app.get('/api/departments', authenticate(), wrap(async (_req, res) => {
  res.json((await pool.query('SELECT id, name FROM departments ORDER BY name')).rows);
}));

app.delete('/api/departments/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid department id' });
  const department = (await pool.query('SELECT id, name FROM departments WHERE id=$1', [id])).rows[0];
  if (!department) return res.status(404).json({ error: 'Department not found' });
  const usage = await pool.query(
    `SELECT EXISTS(SELECT 1 FROM employees WHERE department_id=$1)
          OR EXISTS(SELECT 1 FROM users WHERE department_id=$1) AS in_use`, [id]);
  if (usage.rows[0].in_use) return res.status(409).json({ error: 'This department is assigned to an employee or user. Reassign them before deleting it.' });
  await pool.query('DELETE FROM departments WHERE id=$1', [id]);
  await audit(req.user, 'DELETE_DEPARTMENT', department.name);
  res.json({ deleted: true, id });
}));

let employeeContactColumnReady;
const ensureEmployeeContactColumn = () => (employeeContactColumnReady ??= pool
  .query('ALTER TABLE employees ADD COLUMN IF NOT EXISTS contact_no VARCHAR(30)')
  .catch((err) => { employeeContactColumnReady = undefined; throw err; }));

app.get('/api/employees', authenticate(), wrap(async (req, res) => {
  await ensureEmployeeContactColumn();
  const sc = deptScope(req.user, 'e.department_id');
  const { rows } = await pool.query(
    `SELECT e.id, e.employee_code, e.full_name, e.email, e.job_title, e.contact_no, d.name AS department
       FROM employees e JOIN departments d ON d.id = e.department_id
      WHERE ${sc.sql} ORDER BY e.full_name`, sc.params);
  res.json(rows);
}));

app.post('/api/employees', authenticate(), wrap(async (req, res) => {
  await ensureEmployeeContactColumn();
  const employee_code = cleanText(req.body?.employee_code).toUpperCase();
  const full_name = cleanText(req.body?.full_name);
  const email = cleanText(req.body?.email).toLowerCase();
  const job_title = cleanText(req.body?.job_title) || null;
  const contact_no = cleanText(req.body?.contact_no) || null;
  let department_id = Number(req.body?.department_id);
  if (!employee_code || !full_name || !email) {
    return res.status(400).json({ error: 'Employee No., name and e-mail are required' });
  }
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid e-mail address' });
  if (contact_no && contact_no.length > 30) return res.status(400).json({ error: 'Contact number must be 30 characters or fewer' });
  // An HOD can only add people to their own department.
  if (req.user.role === 'HOD') department_id = req.user.department_id;
  const dept = (await pool.query('SELECT id, name FROM departments WHERE id = $1', [department_id])).rows[0];
  if (!dept) return res.status(400).json({ error: 'Select a valid department' });

  // Duplicate checks across ALL employees (not only the caller's department).
  const dup = (await pool.query(
    `SELECT e.employee_code, e.full_name, e.email, d.name AS department,
            (upper(e.employee_code) = $1) AS same_code,
            (lower(e.full_name) = lower($2) AND e.department_id = $3) AS same_person,
            (lower(e.email) = $4) AS same_email
       FROM employees e JOIN departments d ON d.id = e.department_id
      WHERE upper(e.employee_code) = $1
         OR (lower(e.full_name) = lower($2) AND e.department_id = $3)
         OR lower(e.email) = $4
      LIMIT 1`, [employee_code, full_name, dept.id, email])).rows[0];
  if (dup) {
    const msg = dup.same_code ? `Employee No. ${dup.employee_code} already exists (${dup.full_name}, ${dup.department}).`
      : dup.same_person ? `${dup.full_name} already exists in ${dup.department} (Employee No. ${dup.employee_code}).`
      : `The e-mail ${dup.email} is already used by ${dup.full_name} (${dup.employee_code}).`;
    return res.status(409).json({ error: msg });
  }
  let row;
  try {
    row = (await pool.query(
      `INSERT INTO employees (employee_code, full_name, email, job_title, department_id, contact_no)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [employee_code, full_name, email, job_title, dept.id, contact_no])).rows[0];
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'This employee already exists.' });
    throw err;
  }
  await audit(req.user, 'ADD_EMPLOYEE', `${full_name} (${employee_code})`, { department: dept.name, job_title });
  res.status(201).json({ ...row, department: dept.name });
}));

app.put('/api/employees/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  await ensureEmployeeContactColumn();
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid employee id' });
  const employee_code = cleanText(req.body?.employee_code).toUpperCase();
  const full_name = cleanText(req.body?.full_name);
  const email = cleanText(req.body?.email).toLowerCase();
  const job_title = cleanText(req.body?.job_title) || null;
  const contact_no = cleanText(req.body?.contact_no) || null;
  const department_id = Number(req.body?.department_id);
  if (!employee_code || !full_name || !email) return res.status(400).json({ error: 'Employee No., name and e-mail are required' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid e-mail address' });
  if (contact_no && contact_no.length > 30) return res.status(400).json({ error: 'Contact number must be 30 characters or fewer' });
  const current = (await pool.query('SELECT id FROM employees WHERE id=$1', [id])).rows[0];
  if (!current) return res.status(404).json({ error: 'Employee not found' });
  const department = (await pool.query('SELECT id, name FROM departments WHERE id=$1', [department_id])).rows[0];
  if (!department) return res.status(400).json({ error: 'Select a valid department' });
  const duplicate = (await pool.query(
    `SELECT employee_code, full_name, email,
            upper(employee_code)=upper($2) AS same_code,
            lower(full_name)=lower($3) AND department_id=$5 AS same_person,
            lower(email)=lower($4) AS same_email
       FROM employees WHERE id<>$1 AND (upper(employee_code)=upper($2)
          OR (lower(full_name)=lower($3) AND department_id=$5) OR lower(email)=lower($4)) LIMIT 1`,
    [id, employee_code, full_name, email, department_id])).rows[0];
  if (duplicate) {
    const message = duplicate.same_code ? `Employee No. ${duplicate.employee_code} already exists.`
      : duplicate.same_person ? `${duplicate.full_name} already exists in this department.`
      : `The e-mail ${duplicate.email} is already used by another employee.`;
    return res.status(409).json({ error: message });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE employees SET employee_code=$2, full_name=$3, email=$4, job_title=$5, department_id=$6, contact_no=$7
        WHERE id=$1 RETURNING id, employee_code, full_name, email, job_title, department_id, contact_no`,
      [id, employee_code, full_name, email, job_title, department_id, contact_no]);
    await audit(req.user, 'UPDATE_EMPLOYEE', `${full_name} (${employee_code})`, { department: department.name });
    res.json({ ...rows[0], department: department.name });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Employee No. or e-mail already exists.' });
    throw err;
  }
}));

app.delete('/api/employees/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid employee id' });
  const { rows } = await pool.query(
    'DELETE FROM employees WHERE id=$1 RETURNING id, employee_code, full_name', [id]);
  if (!rows[0]) return res.status(404).json({ error: 'Employee not found' });
  await audit(req.user, 'DELETE_EMPLOYEE', `${rows[0].full_name} (${rows[0].employee_code})`);
  res.json({ deleted: true, id });
}));

app.get('/api/topics', authenticate(), wrap(async (_req, res) => {
  res.json((await pool.query('SELECT * FROM master_training_topics WHERE is_active ORDER BY id')).rows);
}));

app.post('/api/topics', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const { title, category, duration_hours = 8 } = req.body ?? {};
  if (!title || !CATEGORIES.includes(category)) return res.status(400).json({ error: 'title and valid category required' });
  const { rows } = await pool.query(
    `INSERT INTO master_training_topics (title, category, duration_hours) VALUES ($1,$2,$3)
     ON CONFLICT (title) DO UPDATE SET is_active = TRUE, category = EXCLUDED.category, duration_hours = EXCLUDED.duration_hours
     RETURNING *`,
    [title, category, duration_hours]);
  await audit(req.user, 'ADD_MASTER_TOPIC', title, { category, duration_hours });
  res.status(201).json(rows[0]);
}));

// Soft delete so historical mappings keep their reference.
app.delete('/api/topics/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const { rowCount } = await pool.query('UPDATE master_training_topics SET is_active = FALSE WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Topic not found' });
  await audit(req.user, 'DELETE_MASTER_TOPIC', String(req.params.id));
  res.status(204).end();
}));

// ---------- settings ----------
app.get('/api/settings/invert-competency-logic', authenticate(), wrap(async (_req, res) => {
  res.json({ enabled: await getInvertFlag() });
}));

app.put('/api/settings/invert-competency-logic', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const enabled = req.body?.enabled === true;
  await pool.query(
    `INSERT INTO system_settings (key, value) VALUES ('invert_competency_logic', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ enabled })]);
  await audit(req.user, 'ADMIN_RULE_TOGGLE', 'Competency Logic Engine', { enabled });
  res.json({ enabled });
}));

// ---------- competency mapping ----------
app.get('/api/competencies', authenticate(), wrap(async (req, res) => {
  const sc = deptScope(req.user, 'c.department_id');
  const { rows } = await pool.query(
    `SELECT c.*, e.full_name AS employee, e.employee_code, e.job_title, d.name AS department, t.title AS topic, t.category
       FROM competency_mappings c
       JOIN employees e ON e.id = c.employee_id
       JOIN departments d ON d.id = c.department_id
       JOIN master_training_topics t ON t.id = c.topic_id
      WHERE ${sc.sql} ORDER BY c.updated_at DESC`, sc.params);
  res.json(rows);
}));

app.post('/api/competencies', authenticate(), wrap(async (req, res) => {
  const { employee_id, topic_id, required_score, actual_score } = req.body ?? {};
  const cycle_label = cleanText(req.body?.cycle_label) || currentCycleLabel();
  const req_s = Number(required_score), act_s = Number(actual_score);
  if (![req_s, act_s].every((n) => Number.isInteger(n) && n >= 1 && n <= 5)) {
    return res.status(400).json({ error: 'Scores must be integers between 1 and 5' });
  }

  const emp = (await pool.query('SELECT * FROM employees WHERE id = $1', [employee_id])).rows[0];
  if (!emp) return res.status(404).json({ error: 'Employee not found' });
  // RBAC: an HOD may only assess people in their own department.
  if (req.user.role === 'HOD' && emp.department_id !== req.user.department_id) {
    return res.status(403).json({ error: 'You can only assess employees in your department' });
  }
  const topic = (await pool.query('SELECT * FROM master_training_topics WHERE id = $1 AND is_active', [topic_id])).rows[0];
  if (!topic) return res.status(404).json({ error: 'Training topic not found' });

  const recentAssignment = await findRecentTopicAssignment(pool, emp.id, [topic.id]);
  if (recentAssignment) return res.status(409).json({ error: oneYearRepeatMessage(topic.title) });

  const result = evaluateCompetency(req_s, act_s, await getInvertFlag());

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(31415, $1::int)', [emp.id]);
    await ensureCompetencyCycleConstraintRemoved();
    const latestAssignment = await findRecentTopicAssignment(client, emp.id, [topic.id]);
    if (latestAssignment) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: oneYearRepeatMessage(topic.title) });
    }
    const { rows } = await client.query(
      `INSERT INTO competency_mappings
         (employee_id, department_id, topic_id, required_score, actual_score, evaluation_result, needs_training, cycle_label, assessed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [emp.id, emp.department_id, topic.id, req_s, act_s, result.label, result.needsTraining, cycle_label, req.user.id]);
    const mapping = rows[0];

    let tni = null;
    if (result.needsTraining) {
      const dup = await client.query(
        `SELECT 1 FROM training_needs_and_plan WHERE employee_id=$1 AND topic_id=$2
          AND created_at >= NOW() - INTERVAL '1 year'`,
        [emp.id, topic.id]);
      if (!dup.rowCount) {
        tni = (await client.query(
          `INSERT INTO training_needs_and_plan (competency_id, employee_id, department_id, topic_id, category, cycle_label, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [mapping.id, emp.id, emp.department_id, topic.id, topic.category, cycle_label, req.user.id])).rows[0];
      }
    }
    await client.query('COMMIT');
    await audit(req.user, 'CREATE_COMPETENCY', `${emp.full_name} (${emp.employee_code})`,
      { topic: topic.title, required: req_s, actual: act_s, result: result.label });
    res.status(201).json({ mapping, autoTriggeredTNI: Boolean(tni), tni });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

app.post('/api/competencies/batch', authenticate(), wrap(async (req, res) => {
  const employeeId = Number(req.body?.employee_id);
  const cycleLabel = cleanText(req.body?.cycle_label) || currentCycleLabel();
  const rawEntries = Array.isArray(req.body?.entries) ? req.body.entries : [];
  if (!Number.isInteger(employeeId)) return res.status(400).json({ error: 'Select a valid employee' });
  if (!rawEntries.length || rawEntries.length > 100) {
    return res.status(400).json({ error: 'Add between 1 and 100 competency rows' });
  }

  const entries = rawEntries.map((entry) => ({
    topicId: Number(entry?.topic_id),
    requiredScore: Number(entry?.required_score),
    actualScore: Number(entry?.actual_score)
  }));
  if (entries.some((entry) => !Number.isInteger(entry.topicId) ||
      ![entry.requiredScore, entry.actualScore].every((score) => Number.isInteger(score) && score >= 1 && score <= 5))) {
    return res.status(400).json({ error: 'Every row needs a topic and scores between 1 and 5' });
  }
  const topicIds = entries.map((entry) => entry.topicId);
  if (new Set(topicIds).size !== topicIds.length) {
    return res.status(409).json({ error: 'Each topic can appear only once in a submission' });
  }

  const employee = (await pool.query('SELECT * FROM employees WHERE id=$1', [employeeId])).rows[0];
  if (!employee) return res.status(404).json({ error: 'Employee not found' });
  if (req.user.role === 'HOD' && employee.department_id !== req.user.department_id) {
    return res.status(403).json({ error: 'You can only assess employees in your department' });
  }
  const topics = (await pool.query(
    'SELECT id, title, category FROM master_training_topics WHERE id=ANY($1::int[]) AND is_active', [topicIds])).rows;
  if (topics.length !== topicIds.length) return res.status(404).json({ error: 'One or more training topics were not found' });
  const recentAssignment = await findRecentTopicAssignment(pool, employee.id, topicIds);
  if (recentAssignment) {
    const topic = topics.find((item) => item.id === recentAssignment.topic_id);
    return res.status(409).json({ error: oneYearRepeatMessage(topic?.title || 'This training') });
  }

  const topicById = new Map(topics.map((topic) => [topic.id, topic]));
  const inverted = await getInvertFlag();
  const client = await pool.connect();
  const results = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(31415, $1::int)', [employee.id]);
    await ensureCompetencyCycleConstraintRemoved();
    const latestAssignment = await findRecentTopicAssignment(client, employee.id, topicIds);
    if (latestAssignment) {
      const topic = topics.find((item) => item.id === latestAssignment.topic_id);
      await client.query('ROLLBACK');
      return res.status(409).json({ error: oneYearRepeatMessage(topic?.title || 'This training') });
    }
    for (const entry of entries) {
      const topic = topicById.get(entry.topicId);
      const evaluation = evaluateCompetency(entry.requiredScore, entry.actualScore, inverted);
      const mapping = (await client.query(
        `INSERT INTO competency_mappings
           (employee_id, department_id, topic_id, required_score, actual_score, evaluation_result, needs_training, cycle_label, assessed_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [employee.id, employee.department_id, topic.id, entry.requiredScore, entry.actualScore,
          evaluation.label, evaluation.needsTraining, cycleLabel, req.user.id])).rows[0];

      let tni = null;
      if (evaluation.needsTraining) {
        const openTni = await client.query(
          `SELECT 1 FROM training_needs_and_plan WHERE employee_id=$1 AND topic_id=$2
            AND created_at >= NOW() - INTERVAL '1 year'`,
          [employee.id, topic.id]);
        if (!openTni.rowCount) {
          tni = (await client.query(
            `INSERT INTO training_needs_and_plan (competency_id, employee_id, department_id, topic_id, category, cycle_label, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
            [mapping.id, employee.id, employee.department_id, topic.id, topic.category, cycleLabel, req.user.id])).rows[0];
        }
      }
      results.push({ mapping, topic: topic.title, result: evaluation.label, autoTriggeredTNI: Boolean(tni), tni });
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch {}
    if (err.code === '23505') return res.status(409).json({ error: 'A duplicate assignment was detected. Refresh the page and try again.' });
    throw err;
  } finally {
    client.release();
  }

  for (const result of results) {
    await audit(req.user, 'CREATE_COMPETENCY', `${employee.full_name} (${employee.employee_code})`, {
      topic: result.topic,
      required: result.mapping.required_score,
      actual: result.mapping.actual_score,
      result: result.result
    });
  }
  res.status(201).json({ results });
}));

// Only the Super Admin may modify scores of an existing mapping.
app.patch('/api/competencies/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(400).json({ error: 'Invalid id' });
  const req_s = Number(req.body?.required_score), act_s = Number(req.body?.actual_score);
  if (![req_s, act_s].every((n) => Number.isInteger(n) && n >= 1 && n <= 5)) {
    return res.status(400).json({ error: 'Scores must be integers between 1 and 5' });
  }
  const cur = (await pool.query(
    `SELECT c.*, e.full_name, e.employee_code, t.title AS topic_title, t.category
       FROM competency_mappings c
       JOIN employees e ON e.id = c.employee_id
       JOIN master_training_topics t ON t.id = c.topic_id
      WHERE c.id = $1`, [req.params.id])).rows[0];
  if (!cur) return res.status(404).json({ error: 'Mapping not found' });

  const result = evaluateCompetency(req_s, act_s, await getInvertFlag());
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const mapping = (await client.query(
      `UPDATE competency_mappings SET required_score=$2, actual_score=$3, evaluation_result=$4,
              needs_training=$5, assessed_by=$6, updated_at=NOW() WHERE id=$1 RETURNING *`,
      [cur.id, req_s, act_s, result.label, result.needsTraining, req.user.id])).rows[0];
    let tni = null;
    if (result.needsTraining) {
      const dup = await client.query(
        `SELECT 1 FROM training_needs_and_plan WHERE employee_id=$1 AND topic_id=$2
          AND created_at >= NOW() - INTERVAL '1 year'`,
        [cur.employee_id, cur.topic_id]);
      if (!dup.rowCount) {
        tni = (await client.query(
          `INSERT INTO training_needs_and_plan (competency_id, employee_id, department_id, topic_id, category, cycle_label, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [cur.id, cur.employee_id, cur.department_id, cur.topic_id, cur.category, cur.cycle_label, req.user.id])).rows[0];
      }
    }
    await client.query('COMMIT');
    await audit(req.user, 'UPDATE_COMPETENCY', `${cur.full_name} (${cur.employee_code})`, {
      topic: cur.topic_title,
      from: { required: cur.required_score, actual: cur.actual_score },
      to: { required: req_s, actual: act_s }, result: result.label
    });
    res.json({ mapping, autoTriggeredTNI: Boolean(tni) });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ---------- mail recipient lists (Super Admin) ----------
async function parseMailList(body) {
  const name = cleanText(body?.name);
  if (!name || name.length > 120) return { error: 'List name is required (max 120 characters)' };
  const ids = [...new Set((Array.isArray(body?.employee_ids) ? body.employee_ids : []).map(Number))].filter(Number.isInteger);
  const extra = [...new Set((Array.isArray(body?.extra_emails) ? body.extra_emails : []).map((e) => cleanText(e).toLowerCase()).filter(Boolean))];
  const bad = extra.find((e) => !EMAIL_RE.test(e));
  if (bad) return { error: `"${bad}" is not a valid e-mail address` };
  if (ids.length) {
    const found = await pool.query('SELECT id FROM employees WHERE id = ANY($1::int[])', [ids]);
    if (found.rowCount !== ids.length) return { error: 'One or more selected employees do not exist' };
  }
  if (!ids.length && !extra.length) return { error: 'Add at least one employee or e-mail address' };
  return { name, ids, extra };
}

app.get('/api/mail-lists', authenticate(['SUPER_ADMIN']), wrap(async (_req, res) => {
  await ensureMailListsSchema();
  res.json((await pool.query('SELECT id, name, employee_ids, extra_emails FROM mail_lists ORDER BY name')).rows);
}));

app.post('/api/mail-lists', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  await ensureMailListsSchema();
  const v = await parseMailList(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const { rows } = await pool.query(
      'INSERT INTO mail_lists (name, employee_ids, extra_emails, created_by) VALUES ($1,$2,$3,$4) RETURNING id, name, employee_ids, extra_emails',
      [v.name, v.ids, v.extra, req.user.id]);
    await audit(req.user, 'MAIL_LIST_CREATED', v.name, { employees: v.ids.length, extra: v.extra.length });
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A recipient list with this name already exists' });
    throw err;
  }
}));

app.put('/api/mail-lists/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  await ensureMailListsSchema();
  const v = await parseMailList(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const { rows } = await pool.query(
      'UPDATE mail_lists SET name=$2, employee_ids=$3, extra_emails=$4 WHERE id=$1 RETURNING id, name, employee_ids, extra_emails',
      [Number(req.params.id), v.name, v.ids, v.extra]);
    if (!rows[0]) return res.status(404).json({ error: 'List not found' });
    await audit(req.user, 'MAIL_LIST_UPDATED', v.name, { employees: v.ids.length, extra: v.extra.length });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A recipient list with this name already exists' });
    throw err;
  }
}));

app.delete('/api/mail-lists/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  await ensureMailListsSchema();
  const { rows } = await pool.query('DELETE FROM mail_lists WHERE id=$1 RETURNING name', [Number(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: 'List not found' });
  await audit(req.user, 'MAIL_LIST_DELETED', rows[0].name);
  res.status(204).end();
}));

// ---------- TNI / annual plan ----------
app.get('/api/tni', authenticate(), wrap(async (req, res) => {
  const sc = deptScope(req.user, 'p.department_id');
  const { rows } = await pool.query(
    `SELECT p.*, e.full_name AS employee, e.employee_code, d.name AS department, t.title AS topic
       FROM training_needs_and_plan p
       JOIN employees e ON e.id = p.employee_id
       JOIN departments d ON d.id = p.department_id
       JOIN master_training_topics t ON t.id = p.topic_id
      WHERE ${sc.sql} ORDER BY p.scheduled_date NULLS LAST`, sc.params);
  res.json(rows);
}));

app.post('/api/tni', authenticate(), wrap(async (req, res) => {
  const { employee_id, topic_id, category, scheduled_date } = req.body ?? {};
  const emp = (await pool.query('SELECT * FROM employees WHERE id = $1', [employee_id])).rows[0];
  if (!emp) return res.status(404).json({ error: 'Employee not found' });
  if (req.user.role === 'HOD' && emp.department_id !== req.user.department_id) {
    return res.status(403).json({ error: 'You can only raise TNIs for your department' });
  }
  if (!CATEGORIES.includes(category)) return res.status(400).json({ error: 'Invalid category' });
  const topic = (await pool.query('SELECT id, title, category FROM master_training_topics WHERE id=$1 AND is_active', [topic_id])).rows[0];
  if (!topic) return res.status(404).json({ error: 'Training topic not found' });
  const normalizedCategory = topic.category || category;
  const month = scheduled_date ? monthFromDate(scheduled_date) : null;
  const client = await pool.connect();
  let tni;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(31415, $1::int)', [emp.id]);
    const recentAssignment = await findRecentTopicAssignment(client, emp.id, [topic.id]);
    if (recentAssignment) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: oneYearRepeatMessage(topic.title) });
    }
    tni = (await client.query(
      `INSERT INTO training_needs_and_plan (employee_id, department_id, topic_id, category, fiscal_month, scheduled_date, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [emp.id, emp.department_id, topic.id, normalizedCategory, month, scheduled_date ?? null, req.user.id])).rows[0];
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  await audit(req.user, 'TNI_CREATED', emp.full_name, { topic_id, category, month });
  res.status(201).json(tni);
}));

app.patch('/api/tni/:id', authenticate(), wrap(async (req, res) => {
  const cur = (await pool.query('SELECT * FROM training_needs_and_plan WHERE id = $1', [req.params.id])).rows[0];
  if (!cur) return res.status(404).json({ error: 'TNI not found' });
  if (req.user.role === 'HOD' && cur.department_id !== req.user.department_id) {
    return res.status(403).json({ error: 'Not your department' });
  }
  const b = req.body ?? {};
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) return res.status(400).json({ error: 'Invalid status' });
    if (b.status === 'Approved for Annual Plan' && b.status !== cur.status && req.user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Only the Super Admin can approve a TNI' });
    }
  }
  const status = b.status ?? cur.status;
  const date = b.scheduled_date || cur.scheduled_date;
  const month = b.scheduled_date ? monthFromDate(b.scheduled_date) : (b.fiscal_month ?? cur.fiscal_month);
  const completedAt = status === 'Completed' ? (cur.completed_at ?? new Date()) : null;

  const { rows } = await pool.query(
    `UPDATE training_needs_and_plan SET
        status=$2::tni_status, scheduled_date=$3, fiscal_month=$4, session_time=$5, venue_or_link=$6,
        faculty_type=$7, faculty_name=$8, faculty_org=$9, faculty_contact=$10, completed_at=$11,
        attended = CASE WHEN $2::tni_status = 'Completed' THEN TRUE ELSE attended END
      WHERE id=$1 RETURNING *`,
    [cur.id, status, date, month, b.session_time ?? cur.session_time, b.venue_or_link ?? cur.venue_or_link,
     b.faculty_type ?? cur.faculty_type, b.faculty_name ?? cur.faculty_name,
     b.faculty_org ?? cur.faculty_org, b.faculty_contact ?? cur.faculty_contact, completedAt]);
  await audit(req.user, 'UPDATE_SCHEDULE', cur.id, { status, month, faculty: rows[0].faculty_name });
  res.json(rows[0]);
}));

app.post('/api/tni/:id/attendance', authenticate(), wrap(async (req, res) => {
  const cur = (await pool.query('SELECT * FROM training_needs_and_plan WHERE id = $1', [req.params.id])).rows[0];
  if (!cur) return res.status(404).json({ error: 'TNI not found' });
  if (req.user.role === 'HOD' && cur.department_id !== req.user.department_id) {
    return res.status(403).json({ error: 'Not your department' });
  }
  const attended = req.body?.attended === true;
  const { rows } = await pool.query(
    `UPDATE training_needs_and_plan SET attended=$2::boolean,
            status = CASE WHEN $2::boolean THEN 'Completed'::tni_status ELSE 'Scheduled'::tni_status END,
            completed_at = CASE WHEN $2::boolean THEN COALESCE(completed_at, NOW()) ELSE NULL END
      WHERE id=$1 RETURNING *`, [cur.id, attended]);
  await audit(req.user, 'MARK_ATTENDANCE', cur.id, { attended });
  res.json(rows[0]);
}));

app.post('/api/tni/:id/kirkpatrick', authenticate(), wrap(async (req, res) => {
  const l1 = Number(req.body?.l1_score), re = Number(req.body?.reassessment_score);
  if (!(l1 >= 1 && l1 <= 5) || !Number.isInteger(re) || re < 1 || re > 5) {
    return res.status(400).json({ error: 'l1_score must be 1-5 and reassessment_score an integer 1-5' });
  }
  const cur = (await pool.query('SELECT * FROM training_needs_and_plan WHERE id = $1', [req.params.id])).rows[0];
  if (!cur) return res.status(404).json({ error: 'TNI not found' });
  if (req.user.role === 'HOD' && cur.department_id !== req.user.department_id) {
    return res.status(403).json({ error: 'Not your department' });
  }
  const { rows } = await pool.query(
    `UPDATE training_needs_and_plan SET kirkpatrick_l1_score=$2, reassessment_3mo_score=$3, attended=TRUE,
            status='Completed', completed_at=COALESCE(completed_at, NOW())
      WHERE id=$1 RETURNING *`, [cur.id, l1, re]);
  await audit(req.user, 'KIRKPATRICK_EVAL', cur.id, { l1, reassessment: re });
  res.json(rows[0]);
}));

// ---------- dashboard / audit / documents ----------
app.get('/api/dashboard', authenticate(), wrap(async (req, res) => {
  const sc = deptScope(req.user, 'department_id');
  const tni = (await pool.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE status='Completed')::int AS completed,
            COUNT(*) FILTER (WHERE category='Technical')::int  AS technical,
            COUNT(*) FILTER (WHERE category='Behavioral')::int AS behavioral,
            COUNT(*) FILTER (WHERE category='General')::int    AS general,
            ROUND(AVG(kirkpatrick_l1_score), 1) AS avg_l1
       FROM training_needs_and_plan WHERE ${sc.sql}`, sc.params)).rows[0];
  const gaps = (await pool.query(
    `SELECT d.name AS department, COUNT(*)::int AS assessed,
            COUNT(*) FILTER (WHERE c.needs_training)::int AS gaps
       FROM competency_mappings c JOIN departments d ON d.id = c.department_id
      WHERE ${sc.sql.replace('department_id', 'c.department_id')}
      GROUP BY d.name ORDER BY d.name`, sc.params)).rows;
  res.json({ tni, gaps });
}));

app.get('/api/audit-logs', authenticate(['SUPER_ADMIN']), wrap(async (_req, res) => {
  await ensureAuditSchema();
  res.json((await pool.query('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 500')).rows);
}));

// PDF files are stored in the database (serverless hosts such as Vercel have no permanent disk).
// Adds the column on first use, so an existing database is upgraded without re-running schema.sql.
let documentColumnReady;
const ensureDocumentColumn = () => (documentColumnReady ??= pool
  .query('ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_data BYTEA')
  .catch((err) => { documentColumnReady = undefined; throw err; }));

// 4 MB keeps uploads under Vercel's request size limit.
const pdfBody = express.raw({ type: 'application/pdf', limit: '4mb' });
const isPdf = (body) => Buffer.isBuffer(body) && body.subarray(0, 5).toString() === '%PDF-';
const fileSize = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const pdfName = (name, fallback) => (cleanText(name) || fallback).replace(/[\\/"]/g, '_').replace(/\.pdf$/i, '').slice(0, 190) + '.pdf';
const DOC_COLUMNS = 'id, title, category, file_name, file_size, summary, uploaded_by, created_at';

app.get('/api/documents', authenticate(), wrap(async (_req, res) => {
  await ensureDocumentColumn();
  res.json((await pool.query(
    `SELECT ${DOC_COLUMNS.replace(/(\w+)/g, 'd.$1')}, d.file_data IS NOT NULL AS has_file, u.full_name AS uploaded_by_name
       FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by ORDER BY d.created_at DESC`)).rows);
}));

app.post('/api/documents', authenticate(['SUPER_ADMIN']), pdfBody, wrap(async (req, res) => {
  const title = cleanText(req.query.title), category = cleanText(req.query.category);
  if (!title || !category) return res.status(400).json({ error: 'title and category required' });
  if (title.length > 200 || category.length > 80) return res.status(400).json({ error: 'Title or category is too long' });
  if (!isPdf(req.body)) return res.status(400).json({ error: 'Only PDF files can be uploaded' });
  await ensureDocumentColumn();
  const { rows } = await pool.query(
    `INSERT INTO documents (title, category, file_name, file_size, summary, uploaded_by, file_data)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${DOC_COLUMNS}`,
    [title, category, pdfName(req.query.file_name, title), fileSize(req.body.length), String(req.query.summary ?? ''), req.user.id, req.body]);
  await audit(req.user, 'UPLOAD_DOCUMENT', title, { category });
  res.status(201).json(rows[0]);
}));

app.put('/api/documents/:id/file', authenticate(['SUPER_ADMIN']), pdfBody, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Document not found' });
  if (!isPdf(req.body)) return res.status(400).json({ error: 'Only PDF files can be uploaded' });
  await ensureDocumentColumn();
  const { rows } = await pool.query(
    'UPDATE documents SET file_data=$2, file_name=$3, file_size=$4 WHERE id=$1 RETURNING title',
    [id, req.body, pdfName(req.query.file_name, 'document'), fileSize(req.body.length)]);
  if (!rows[0]) return res.status(404).json({ error: 'Document not found' });
  await audit(req.user, 'ATTACH_DOCUMENT_FILE', rows[0].title);
  res.status(204).end();
}));

app.delete('/api/documents/:id', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid document id' });
  const { rows } = await pool.query(
    'DELETE FROM documents WHERE id=$1 RETURNING title, category, file_name', [id]);
  if (!rows[0]) return res.status(404).json({ error: 'Document not found' });
  await audit(req.user, 'DELETE_DOCUMENT', rows[0].title, { category: rows[0].category, file_name: rows[0].file_name });
  res.json({ deleted: true, id });
}));

app.get('/api/documents/:id/file', authenticate(), wrap(async (req, res) => {
  const id = Number(req.params.id);
  await ensureDocumentColumn();
  const doc = Number.isInteger(id)
    ? (await pool.query('SELECT file_name, file_data FROM documents WHERE id=$1', [id])).rows[0]
    : null;
  if (!doc?.file_data) return res.status(404).json({ error: 'No PDF has been uploaded for this document' });
  res.type('application/pdf');
  res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(doc.file_name)}`);
  res.set('Cache-Control', 'no-store');
  res.send(doc.file_data);
}));

// ---------- cron jobs ----------
const dedupeEmails = (arr) => {
  const seen = new Set();
  return arr.filter((x) => { const k = String(x).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
};

async function listRecipientEmails(listIds) {
  if (!listIds.length) return [];
  const { rows } = await pool.query('SELECT employee_ids, extra_emails FROM mail_lists WHERE id = ANY($1::int[])', [listIds]);
  const ids = [...new Set(rows.flatMap((r) => r.employee_ids))];
  const emails = rows.flatMap((r) => r.extra_emails);
  if (ids.length) {
    const e = await pool.query('SELECT email FROM employees WHERE id = ANY($1::int[])', [ids]);
    emails.push(...e.rows.map((r) => r.email));
  }
  return dedupeEmails(emails);
}

// A: 08:00 on the 1st of every month - invitations for sessions scheduled this month.
// includeEmployees: mail each scheduled employee; listIds: also mail a schedule digest to those recipient lists.
export async function runMonthlyInvitations({ includeEmployees = true, listIds = [] } = {}) {
  const now = new Date();
  const { rows } = await pool.query(
    `SELECT p.*, e.email, e.full_name, t.title AS topic_title
       FROM training_needs_and_plan p
       JOIN employees e ON e.id = p.employee_id
       JOIN master_training_topics t ON t.id = p.topic_id
      WHERE p.status = 'Scheduled'
        AND EXTRACT(MONTH FROM p.scheduled_date) = $1
        AND EXTRACT(YEAR  FROM p.scheduled_date) = $2`,
    [now.getMonth() + 1, now.getFullYear()]);
  const recipients = [];
  if (includeEmployees) {
    for (const s of rows) {
      try {
        await sendNotificationEmail({
          to: s.email,
          subject: `Training Invitation: ${s.topic_title} (${String(s.scheduled_date).slice(0, 10)})`,
          body: `Hello ${s.full_name},\n\nTopic: ${s.topic_title}\nDate: ${String(s.scheduled_date).slice(0, 10)}\nTime: ${s.session_time ?? 'TBD'}\nFaculty: ${s.faculty_name ?? 'TBD'} (${s.faculty_type})\nVenue / Link: ${s.venue_or_link ?? 'TBD'}`
        });
        recipients.push(s.email);
      } catch (err) {
        console.error('Invitation failed for', s.email, err.message);
      }
    }
  }
  const already = new Set(recipients.map((x) => x.toLowerCase()));
  const digest = rows.length
    ? rows.map((s) => `- ${String(s.scheduled_date).slice(0, 10)}: ${s.topic_title} (${s.full_name}), faculty ${s.faculty_name ?? 'TBD'}, ${s.venue_or_link ?? 'venue TBD'}`).join('\n')
    : 'No sessions are scheduled this month.';
  for (const to of await listRecipientEmails(listIds)) {
    if (already.has(to.toLowerCase())) continue;
    try {
      await sendNotificationEmail({ to, subject: `Training schedule for ${MONTHS[now.getMonth()]} ${now.getFullYear()}`, body: `Sessions this month:\n${digest}` });
      recipients.push(to);
    } catch (err) {
      console.error('Digest failed for', to, err.message);
    }
  }
  await audit(null, 'CRON_MONTHLY_INVITES', MONTHS[now.getMonth()], { sent: recipients.length, lists: listIds.length });
  return { sent: recipients.length, recipients, dry_run: !process.env.SMTP_HOST };
}

// B: 09:00 on the 1st of every month - Kirkpatrick form for trainings completed >= 3 months ago.
export async function runThreeMonthEvaluations({ includeEmployees = true, listIds = [] } = {}) {
  const { rows } = await pool.query(
    `SELECT p.*, e.email, e.full_name, t.title AS topic_title
       FROM training_needs_and_plan p
       JOIN employees e ON e.id = p.employee_id
       JOIN master_training_topics t ON t.id = p.topic_id
      WHERE p.status = 'Completed' AND p.eval_3mo_notified = FALSE
        AND p.completed_at <= NOW() - INTERVAL '3 months'`);
  const base = process.env.APP_URL ?? 'http://localhost:3000';
  const recipients = [];
  if (includeEmployees) {
    for (const item of rows) {
      try {
        await sendNotificationEmail({
          to: item.email,
          subject: `3-Month Training Effectiveness Evaluation: ${item.topic_title}`,
          body: `Hello ${item.full_name},\n\nPlease complete your Kirkpatrick effectiveness evaluation:\n${base}/#/evaluate/${item.id}`
        });
        await pool.query('UPDATE training_needs_and_plan SET eval_3mo_notified = TRUE WHERE id = $1', [item.id]);
        recipients.push(item.email);
      } catch (err) {
        console.error('Evaluation mail failed for', item.email, err.message);
      }
    }
  }
  const already = new Set(recipients.map((x) => x.toLowerCase()));
  const digest = rows.length
    ? rows.map((i) => `- ${i.full_name}: ${i.topic_title} (completed ${i.completed_at.toISOString().slice(0, 10)})`).join('\n')
    : 'No 3-month evaluations are due.';
  for (const to of await listRecipientEmails(listIds)) {
    if (already.has(to.toLowerCase())) continue;
    try {
      await sendNotificationEmail({ to, subject: '3-month training effectiveness evaluations due', body: digest });
      recipients.push(to);
    } catch (err) {
      console.error('Digest failed for', to, err.message);
    }
  }
  await audit(null, 'CRON_3MONTH_EVAL', 'Kirkpatrick', { sent: recipients.length, lists: listIds.length });
  return { sent: recipients.length, recipients, dry_run: !process.env.SMTP_HOST };
}

// In-process schedules only work on a long-running server. On Vercel the jobs are triggered by
// Vercel Cron (see vercel.json) through the GET /api/cron/:job route below.
if (!process.env.VERCEL) {
  cron.schedule('0 8 1 * *', () => runMonthlyInvitations().catch(console.error), { timezone: 'Asia/Kolkata' });
  cron.schedule('0 9 1 * *', () => runThreeMonthEvaluations().catch(console.error), { timezone: 'Asia/Kolkata' });
}

// Called by Vercel Cron, which sends "Authorization: Bearer <CRON_SECRET>".
app.get('/api/cron/:job', wrap(async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'Unauthorized' });
  if (req.params.job === 'monthly-invites') return res.json(await runMonthlyInvitations());
  if (req.params.job === 'three-month-eval') return res.json(await runThreeMonthEvaluations());
  res.status(404).json({ error: 'Unknown job' });
}));

app.post('/api/cron/:job', authenticate(['SUPER_ADMIN']), wrap(async (req, res) => {
  const includeEmployees = req.body?.include_employees !== false;
  const listIds = [...new Set((Array.isArray(req.body?.list_ids) ? req.body.list_ids : []).map(Number))].filter(Number.isInteger);
  if (!includeEmployees && !listIds.length) {
    return res.status(400).json({ error: 'Choose scheduled employees and/or at least one recipient list' });
  }
  if (req.params.job === 'monthly-invites') return res.json(await runMonthlyInvitations({ includeEmployees, listIds }));
  if (req.params.job === 'three-month-eval') return res.json(await runThreeMonthEvaluations({ includeEmployees, listIds }));
  res.status(404).json({ error: 'Unknown job' });
}));

// ---------- static frontend + errors ----------
// Local run: serve only public/index.html (never the whole folder). On Vercel, public/ is served by the CDN.
app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'), (err) => {
    if (err && !res.headersSent) res.status(404).send('public/index.html was not found in this deployment.');
  });
});

// Short, secret-free explanation of common database problems (the full error goes to the server log).
function dbHint(err) {
  const code = err.code || err.errors?.[0]?.code;
  const msg = String(err.message || '');
  if (code === '42P01') return 'Database tables are missing. Run schema.sql on this database.';
  if (code === '28P01' || code === '28000') return 'Database login failed. Check the user name and password in DATABASE_URL.';
  if (code === '3D000') return 'The database named in DATABASE_URL does not exist.';
  if (['ENOTFOUND', 'ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code)) {
    return 'Cannot reach the database. Check DATABASE_URL (for Supabase use the Session pooler address, not the Direct connection).';
  }
  if (/SSL|certificate/i.test(msg)) return 'SSL problem while connecting to the database. Check DATABASE_URL.';
  if (/Tenant or user not found/i.test(msg)) return 'Database user not found. For the Supabase pooler the user must look like postgres.YOUR-PROJECT-REF.';
  if (/password/i.test(msg) && /authentication/i.test(msg)) return 'Database password rejected. Check DATABASE_URL.';
  return null;
}

app.use((err, _req, res, _next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'The file is too large (maximum 4 MB).' });
  console.error(err);
  const hint = dbHint(err);
  res.status(500).json({ error: hint ? `Internal server error: ${hint}` : 'Internal server error' });
});

// Vercel imports the app (api/index.js) instead of starting a listener.
if (!process.env.VERCEL) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => console.log(`SkillPulse LMS listening on http://localhost:${port}`));
}

export default app;

/* .env.example
DATABASE_URL=postgres://postgres:postgres@localhost:5432/skillpulse
JWT_SECRET=replace-with-a-long-random-string
PORT=3000
APP_URL=http://localhost:3000
SMTP_HOST=
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
MAIL_FROM=lms@enterprise.com
CRON_SECRET=another-long-random-string (needed on Vercel)
*/
