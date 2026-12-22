# SkillPulse LMS - Developer Guide

Employee Training & Competency Management System.
Stack: static `index.html` (Tailwind CDN, vanilla JS) + Node.js/Express API (`server.js`) + PostgreSQL (`schema.sql`).

## Files

| File | Purpose |
|---|---|
| `public/index.html` | Frontend. Signs in through the API and reads/writes live data. Every user must sign in; without the server, sign-in is unavailable. |
| `server.js` | REST API, JWT login, role-based access, monthly cron jobs. Also serves `public/index.html`. |
| `schema.sql` | Creates all tables and loads seed data and demo users. |
| `package.json` | Dependencies and npm scripts. |
| `api/index.js`, `vercel.json` | Vercel entry point, routing and monthly cron schedule. |
| `.env.example` | Template for your private settings. |

## Prerequisites

- Node.js 18 or newer (`node -v`)
- PostgreSQL 13 or newer, with `psql` available
- A database user that can create extensions (`pgcrypto` is used)

## Setup

1. Keep the folder structure as delivered (`public/index.html`, `api/index.js`, ...) and open a terminal in the project folder.
2. Install dependencies: `npm install`
3. Create the database: `createdb -U postgres skillpulse`
   (or in `psql`: `CREATE DATABASE skillpulse;`)
4. Create your settings file: copy `.env.example` to **`.env`** in the same folder as `server.js`.
   - The file is hidden by default on macOS/Linux (name starts with a dot). Use `ls -a`, or enable "show hidden files".
   - Windows: `copy .env.example .env`; macOS/Linux: `cp .env.example .env`
5. Edit `.env` (see the table below).
6. Load the schema and seed data (re-run this after updating, because the schema changed: new `mail_lists` table and unique indexes): `npm run db:init`
   (this runs `psql "$DATABASE_URL" -f schema.sql`; on Windows run it manually:
   `psql "postgres://postgres:PASSWORD@localhost:5432/skillpulse" -f schema.sql`)
   **Warning:** `schema.sql` drops and recreates all tables. Do not re-run it on a database with real data.
7. Start: `npm start` (or `npm run dev` to auto-restart on changes).
8. Open http://localhost:3000 and sign in (see "Admin login").
   Always open the page through the server.

## Values you must replace

### In `.env`

| Key | Replace with |
|---|---|
| `DATABASE_URL` | `postgres://USER:PASSWORD@HOST:PORT/DATABASE`, e.g. your real Postgres user, password, host and database name |
| `JWT_SECRET` | A long random string. Generate: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. The server refuses to start without it. |
| `PORT` | Port to listen on (default 3000) |
| `APP_URL` | Public URL of the app, used in e-mail links, e.g. `https://lms.yourcompany.com` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | Your mail server. Leave `SMTP_HOST` empty to only print e-mails to the console while testing. |
| `MAIL_FROM` | Sender address for invitations, e.g. `lms@yourcompany.com` |

### In the code

| Where | What to change |
|---|---|
| `schema.sql`, seed `INSERT INTO employees` / `users` | Replace the sample employees and the `@enterprise.com` addresses with real people. |
| `schema.sql`, `crypt('ChangeMe@123', ...)` | Demo password. Change it here, or after setup (see "Changing a password"). |
| `schema.sql`, `INSERT INTO departments` and topics | Your real departments and master training topics. |
| `server.js`, `cron.schedule(..., { timezone: 'Asia/Kolkata' })` | Your time zone if different. |
| `server.js`, `currentCycleLabel()` | Current semi-annual cycle label, generated from the current date. |
| `server.js`, `FISCAL_MONTHS` | Only if your fiscal year does not run APR to MAR. |
| `public/index.html`, footer text | Keep or edit the copyright line. |

## Admin login

Created by `schema.sql`. The user name is the e-mail or the user ID. Passwords are set in the `crypt(...)` lines of `schema.sql`.

| Role | Name | E-mail | User ID |
|---|---|---|---|
| Super Admin (HR / L&D Head) | Admin | `admin@administrator.com` | `U001` |
| HOD - Engineering | Rajesh Sharma | `rajesh.s@enterprise.com` | `U002` |
| HOD - Operations | Priya Nair | `priya.n@enterprise.com` | `U003` |

Add a login for another department head (run once per person):

```sql
INSERT INTO users (employee_code, full_name, email, password_hash, role, department_id, job_title)
VALUES ('U004', 'Full Name', 'name@yourcompany.com', crypt('StrongPassword', gen_salt('bf', 10)), 'HOD',
        (SELECT id FROM departments WHERE name = 'Quality Assurance'), 'Head of Quality');
```

**Change these passwords before any real use.**

Sign in on the login screen with one of the accounts above. The session token is kept in the browser tab (sessionStorage) and is cleared by **Log out** or when the tab closes. HODs only see their own department, cannot approve training needs, and do not see the Admin, Cron or Audit tabs.

You can also call the API directly:

```bash
curl -s -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@administrator.com","password":"YOUR_PASSWORD"}'
```

The response contains a `token`. Send it as `Authorization: Bearer <token>` on other calls, e.g.
`curl -H "Authorization: Bearer <token>" http://localhost:3000/api/dashboard`

## Changing a password

```sql
UPDATE users SET password_hash = crypt('NewStrongPassword', gen_salt('bf', 10))
WHERE email = 'admin@administrator.com';
```

## Features added in this version

- **Full-width layout** on every screen.
- **Admin & Master Data** (Super Admin only, above Analytics & KPIs): provides Add Master Topic, Add Department, Add Employee and Add Recipients actions.
- **Show All** tab on Admin & Master Data: searchable employee directory showing Employee No., Name, Department, Designation, Contact No. and Email ID.
- **Multi-topic competency assessment**: Map Competency opens one employee selection with repeatable topic, required score and actual score rows. Saving creates all mappings together; duplicate topics or existing mappings are rejected.
- Employee records include an optional contact number. Existing databases add the column automatically; older records without a saved number display a dash.
- **Add Departments** accepts comma-separated names in one submission. Duplicate names (any letter case) are rejected. New departments are available immediately in employee forms, charts and reports.
- **Add Employee**: Employee No., name, department, designation, e-mail. HODs can only add to their own department.
- **No duplicate employees**: rejected if the Employee No. already exists (any letter case), if the same name already exists in that department, or if the e-mail is already used. Enforced in the page, in the API, and by unique indexes in `schema.sql`.
- **Employee No.** column on Competency Mapping, Training Needs, Attendance, Training Register, Employee Summary, Annual Plan cards and mail queues; included in the Excel (CSV) exports.
- **Sorting** (click a heading; ⇅ / ▲ / ▼) on Competency Mapping (including "Automated Result"), Training Needs, Attendance & Kirkpatrick, Training Register and Employee Summary. **Search** on Competency, Training Needs, Attendance & Kirkpatrick, Register and Summary.
- Dashboard title and annual-plan year labels update from the current date; competency cycles use a generated current fiscal-year label.
- **Super Admin can edit competency scores** (Edit Scores button). HODs cannot. Changes are audit-logged with old and new values. A second mapping of the same employee, topic and cycle is rejected (use Edit Scores instead).
- **Employee Summary** page: Employee No., name, department, designation and the trainings each employee has completed.
- **Training Register** page: all trainings filtered as Planned (pending or approved), Scheduled, Completed.
- **Mail recipient lists** (Cron & Notifications page): create lists of employees and extra e-mail addresses, tick them when sending, and a dialog confirms the mail and shows who received it. If SMTP is not configured the dialog says the mail was only logged, not delivered.

## Roles

- **SUPER_ADMIN**: all departments; approves training needs; manages topics, settings, documents, audit logs, cron jobs.
- **HOD**: only their own department's employees, competencies and training needs; cannot approve.

## API overview

All routes except login need a bearer token.

| Method & path | Who |
|---|---|
| `POST /api/auth/login`, `GET /api/me` | everyone |
| `GET /api/departments`, `/api/employees`, `/api/topics` | all (employees scoped by department) |
| `POST /api/departments` | Super Admin (accepts `names` array or comma-separated `name`; duplicate returns 409) |
| `POST /api/topics`, `DELETE /api/topics/:id` | Super Admin |
| `GET /api/settings/invert-competency-logic` | all |
| `PUT /api/settings/invert-competency-logic` | Super Admin |
| `GET/POST /api/competencies` | all (HOD limited to own department) |
| `PATCH /api/competencies/:id` | Super Admin (modify scores) |
| `POST /api/employees` | all (HOD: own department only; duplicates rejected with 409) |
| `GET/POST /api/mail-lists`, `PUT/DELETE /api/mail-lists/:id` | Super Admin |
| `GET/POST /api/tni`, `PATCH /api/tni/:id` | all (approval: Super Admin only) |
| `POST /api/tni/:id/attendance`, `POST /api/tni/:id/kirkpatrick` | all (department scoped) |
| `GET /api/health` | public (used by the page to detect the server) |
| `GET /api/dashboard` | all (scoped) |
| `GET /api/audit-logs` | Super Admin |
| `POST /api/cron/monthly-invites`, `POST /api/cron/three-month-eval` (body: `include_employees`, `list_ids`) | Super Admin |
| `GET/POST /api/documents`, `GET /api/documents/:id/file`, `PUT /api/documents/:id/file` | read: all; upload: Super Admin |

## Scheduled jobs

- 08:00 on the 1st of each month: invitation e-mails for sessions scheduled that month.
- 09:00 on the 1st of each month: Kirkpatrick evaluation e-mail for trainings completed 3 or more months ago.

## Notes

- The server serves only `public/index.html` at `/`. It does not expose `server.js`, `schema.sql` or `.env`.
- Training needs created from a competency gap start unscheduled ("Unscheduled" in the plan). Set date, faculty and venue with **Edit / Schedule**; the fiscal month follows the date.
- A master training topic cannot be assigned to the same employee again until one year after its most recent competency mapping or training need assignment. The server enforces this for competency mapping and direct TNI creation.
- Downloads & Document Repository shows one card per document category, with the documents in that category listed inside the card.
- Documents: the Super Admin uploads PDFs (up to 4 MB each, stored in the database). Everyone signed in can preview and download them. The `file_data` column is added automatically to an existing database.
- The Backend & SQL Schema tab inside the app shows a shortened reference copy of the code. The shipped `server.js` and `schema.sql` are the source of truth.

## Deploying to GitHub and Vercel

1. **Database:** Vercel has no built-in PostgreSQL. Create a free hosted one (Neon, Supabase or Vercel Marketplace Postgres) and copy its connection string (it ends with `?sslmode=require`).
2. **Before loading the schema, change the demo passwords.** In `schema.sql`, replace `ChangeMe@123` in the three `crypt(...)` lines with strong passwords. The deployed site is public, so the default login would otherwise work for anyone.
3. Load the schema: `psql "YOUR_CONNECTION_STRING" -f schema.sql` (or paste `schema.sql` into the provider's SQL editor).
4. Push the project to a **private** GitHub repository (`.gitignore` keeps `.env` out).
5. On vercel.com: **Add New → Project**, import the repository, Framework Preset **Other**, leave build settings empty, then add these Environment Variables:
   `DATABASE_URL`, `JWT_SECRET`, `CRON_SECRET`, `APP_URL` (your Vercel URL), and optionally `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`.
6. Deploy, open the URL and sign in. Later `git push` runs redeploy automatically.

How it works on Vercel: `public/` is served as static files, every `/api/*` call is handled by the Express app in `api/index.js`, and the two monthly jobs run through Vercel Cron (08:00 and 09:00 IST on the 1st, set in `vercel.json` as UTC). Vercel's free Hobby plan runs crons within the scheduled hour rather than the exact minute. Check the Vercel dashboard under **Settings → Cron Jobs**.

## Security checklist before going live

- Strong, unique `JWT_SECRET`; keep `.env` out of version control (add it to `.gitignore`).
- Change all demo passwords; use HTTPS behind a reverse proxy.
- Restrict `cors()` in `server.js` to your own domain.
- Use a dedicated database user with limited rights instead of `postgres`.
- Back up the database regularly; the audit log table is append-only by design.
