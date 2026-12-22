-- =====================================================================
-- SkillPulse LMS - PostgreSQL schema (PostgreSQL 13+)
-- Usage:  createdb skillpulse && psql -d skillpulse -f schema.sql
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;  -- gen_random_uuid(), crypt()

DROP TYPE IF EXISTS user_role CASCADE;
DROP TYPE IF EXISTS training_category CASCADE;
DROP TYPE IF EXISTS tni_status CASCADE;
DROP TYPE IF EXISTS faculty_type CASCADE;

CREATE TYPE user_role         AS ENUM ('SUPER_ADMIN', 'HOD','Admin');
CREATE TYPE training_category AS ENUM ('Technical', 'Behavioral', 'General');
CREATE TYPE tni_status        AS ENUM ('Pending Approval', 'Approved for Annual Plan', 'Scheduled', 'Completed');
CREATE TYPE faculty_type      AS ENUM ('Internal', 'External');

DROP TABLE IF EXISTS audit_logs, training_needs_and_plan, competency_mappings,
  documents, mail_lists, system_settings, master_training_topics, users, employees, departments CASCADE;

CREATE TABLE departments (
  id         SERIAL PRIMARY KEY,
  name       VARCHAR(120) UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Employees are the people being trained / assessed (they do not need a login).
CREATE TABLE employees (
  id            SERIAL PRIMARY KEY,
  employee_code VARCHAR(30) UNIQUE NOT NULL,
  full_name     VARCHAR(150) NOT NULL,
  email         VARCHAR(180) UNIQUE NOT NULL,
  job_title     VARCHAR(120),
  department_id INT NOT NULL REFERENCES departments(id),
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Users are people who log in: Super Admin (HR / L&D Head) and HODs.
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_code VARCHAR(30) UNIQUE NOT NULL,
  full_name     VARCHAR(150) NOT NULL,
  email         VARCHAR(180) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role          user_role NOT NULL DEFAULT 'HOD',
  department_id INT REFERENCES departments(id) ON DELETE SET NULL,
  job_title     VARCHAR(120),
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  -- an HOD must belong to a department; a Super Admin sees everything
  CONSTRAINT hod_needs_department CHECK (role = 'SUPER_ADMIN' OR department_id IS NOT NULL)
);

CREATE TABLE master_training_topics (
  id             SERIAL PRIMARY KEY,
  title          VARCHAR(200) UNIQUE NOT NULL,
  category       training_category NOT NULL,
  duration_hours INT NOT NULL DEFAULT 8 CHECK (duration_hours > 0),
  is_active      BOOLEAN DEFAULT TRUE
);

CREATE TABLE system_settings (
  key   VARCHAR(80) PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE competency_mappings (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id       INT  NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  department_id     INT  NOT NULL REFERENCES departments(id),
  topic_id          INT  NOT NULL REFERENCES master_training_topics(id),
  required_score    INT  NOT NULL CHECK (required_score BETWEEN 1 AND 5),
  actual_score      INT  NOT NULL CHECK (actual_score   BETWEEN 1 AND 5),
  evaluation_result VARCHAR(60) NOT NULL,
  needs_training    BOOLEAN NOT NULL,
  cycle_label       VARCHAR(30) NOT NULL,
  assessed_by       UUID REFERENCES users(id),
  updated_at        TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (employee_id, topic_id, cycle_label)
);

CREATE TABLE training_needs_and_plan (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  competency_id          UUID REFERENCES competency_mappings(id) ON DELETE SET NULL,
  employee_id            INT  NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  department_id          INT  NOT NULL REFERENCES departments(id),
  topic_id               INT  NOT NULL REFERENCES master_training_topics(id),
  category               training_category NOT NULL,
  cycle_label            VARCHAR(30),
  status                 tni_status NOT NULL DEFAULT 'Pending Approval',
  fiscal_month           VARCHAR(3) CHECK (fiscal_month IN ('APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC','JAN','FEB','MAR')),
  scheduled_date         DATE,
  session_time           VARCHAR(50),
  venue_or_link          TEXT,
  faculty_type           faculty_type NOT NULL DEFAULT 'Internal',
  faculty_name           VARCHAR(150),
  faculty_org            VARCHAR(150),
  faculty_contact        VARCHAR(150),
  attended               BOOLEAN DEFAULT FALSE,
  completed_at           TIMESTAMPTZ,
  kirkpatrick_l1_score   NUMERIC(2,1) CHECK (kirkpatrick_l1_score BETWEEN 1 AND 5),
  reassessment_3mo_score INT CHECK (reassessment_3mo_score BETWEEN 1 AND 5),
  eval_3mo_notified      BOOLEAN DEFAULT FALSE,
  created_by             UUID REFERENCES users(id),
  created_at             TIMESTAMPTZ DEFAULT NOW()
);

-- Named recipient lists for the mail options (employees + extra e-mail addresses).
CREATE TABLE mail_lists (
  id           SERIAL PRIMARY KEY,
  name         VARCHAR(120) UNIQUE NOT NULL,
  employee_ids INT[]  NOT NULL DEFAULT '{}',
  extra_emails TEXT[] NOT NULL DEFAULT '{}',
  created_by   UUID REFERENCES users(id),
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE documents (
  id          SERIAL PRIMARY KEY,
  title       VARCHAR(200) NOT NULL,
  category    VARCHAR(80)  NOT NULL,
  file_name   VARCHAR(200) NOT NULL,
  file_size   VARCHAR(20),
  summary     TEXT,
  file_data   BYTEA,               -- the uploaded PDF
  uploaded_by UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE audit_logs (
  id          BIGSERIAL PRIMARY KEY,
  actor_id    UUID REFERENCES users(id),
  actor_label VARCHAR(200),
  action      VARCHAR(80)  NOT NULL,
  entity_name VARCHAR(160) NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- No duplicate employees: same Employee No. (any case) or same name within a department.
CREATE UNIQUE INDEX uq_employee_code_ci ON employees (upper(employee_code));
CREATE UNIQUE INDEX uq_employee_name_dept ON employees (lower(full_name), department_id);

CREATE INDEX idx_tni_dept_month   ON training_needs_and_plan (department_id, fiscal_month);
CREATE INDEX idx_tni_status       ON training_needs_and_plan (status);
CREATE INDEX idx_comp_dept        ON competency_mappings (department_id);
CREATE INDEX idx_audit_created    ON audit_logs (created_at DESC);

-- Audit trail is append-only (ISO compliance): block UPDATE / DELETE.
CREATE OR REPLACE FUNCTION audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();

-- =====================================================================
-- Seed data
-- =====================================================================
INSERT INTO departments (name) VALUES
  ('Engineering'), ('Operations'), ('Quality Assurance'), ('Human Resources'), ('Sales & Marketing'), ('Administration');

INSERT INTO master_training_topics (title, category, duration_hours) VALUES
  ('Cloud Native Microservices & Kubernetes',            'Technical',  16),
  ('Six Sigma Green Belt & Lean Operations',             'Technical',  24),
  ('Cross-Functional Leadership & Conflict Resolution',  'Behavioral',  8),
  ('ISO 9001:2015 & Information Security Compliance',    'General',     6),
  ('Advanced React & TypeScript Architecture',           'Technical',  12),
  ('Executive Communication & Stakeholder Management',   'Behavioral',  8);

INSERT INTO employees (employee_code, full_name, email, job_title, department_id) VALUES
  ('EMP-101', 'Vikram Kulkarni', 'vikram.k@enterprise.com', 'Senior Backend Developer',   (SELECT id FROM departments WHERE name='Engineering')),
  ('EMP-102', 'Sneha Patil',     'sneha.p@enterprise.com',  'Cloud Architect',            (SELECT id FROM departments WHERE name='Engineering')),
  ('EMP-103', 'Rohan Joshi',     'rohan.j@enterprise.com',  'Frontend Engineer',          (SELECT id FROM departments WHERE name='Engineering')),
  ('EMP-201', 'Amit Verma',      'amit.v@enterprise.com',   'Supply Chain Lead',          (SELECT id FROM departments WHERE name='Operations')),
  ('EMP-202', 'Meera Iyer',      'meera.i@enterprise.com',  'Logistics Coordinator',      (SELECT id FROM departments WHERE name='Operations')),
  ('EMP-301', 'Karan Malhotra',  'karan.m@enterprise.com',  'ISO Lead Auditor',           (SELECT id FROM departments WHERE name='Quality Assurance')),
  ('EMP-401', 'Neha Gupta',      'neha.g@enterprise.com',   'Enterprise Account Manager', (SELECT id FROM departments WHERE name='Sales & Marketing'));

-- Demo logins. Password for all three is:  ChangeMe@123   (CHANGE IMMEDIATELY)
INSERT INTO users (employee_code, full_name, email, password_hash, role, department_id, job_title) 
VALUES 
  (
    'U001', 
    'Admin', 
    'admin@administrator.com', 
    crypt('Admin123123', gen_salt('bf', 10)), 
    'Admin', 
    (SELECT id FROM departments WHERE name = 'Administration'), 
    'Admin'
  ),
  (
    'U002', 
    'Rajesh Sharma', 
    'rajesh.s@enterprise.com', 
    crypt('ChangeMe@123', gen_salt('bf', 10)), 
    'HOD', 
    (SELECT id FROM departments WHERE name = 'Engineering'), 
    'Head of Engineering'
  ),
  (
    'U003', 
    'Priya Nair', 
    'priya.n@enterprise.com', 
    crypt('ChangeMe@123', gen_salt('bf', 10)), 
    'HOD', 
    (SELECT id FROM departments WHERE name = 'Operations'), 
    'Head of Operations'
  );

INSERT INTO system_settings (key, value) VALUES
  ('invert_competency_logic', '{"enabled": false}');

INSERT INTO documents (title, category, file_name, file_size, summary, uploaded_by)
SELECT v.title, v.category, v.file_name, v.file_size, v.summary, (SELECT id FROM users WHERE employee_code='U001')
FROM (VALUES
  ('Corporate L&D Policy & Training SOP 2026-27','Training Policies','Corp_LD_Policy_2026.pdf','1.4 MB','Defines semi-annual competency cycles, TNI approval workflows, and ISO audit compliance criteria.'),
  ('Standard Competency Rating Matrix (1-5 Scale)','Competency Matrices','Competency_Matrix_v4.xlsx','840 KB','Rubric for HODs defining proficiency levels 1 (Novice) through 5 (Subject Matter Expert).'),
  ('Classroom & Virtual Training Attendance Sheet','Attendance Sheets','Training_Attendance_Template.pdf','420 KB','Sign-off sheet with employee ID, session timestamps, and faculty verification.'),
  ('Kirkpatrick Level 1-4 Training Effectiveness Form','Training Effective Evaluation Form','Kirkpatrick_Evaluation_Form.pdf','615 KB','3-month post-training assessment evaluating on-the-job behavior change and KPI impact.'),
  ('Kubernetes & Microservices Participant Workbook','Study Material','K8s_Participant_Guide.pdf','3.2 MB','Reference architecture, lab exercises, and deployment checklists.')
) AS v(title, category, file_name, file_size, summary);
