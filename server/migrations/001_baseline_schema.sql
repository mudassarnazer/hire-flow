-- HIRE-FLOW Baseline Schema Migration (001_baseline_schema.sql)
-- Captured directly from PostgreSQL 19 database `hireflow_dev` (schema: public).
--
-- IMPORTANT:
-- - Do NOT execute this file directly against an already-populated `hireflow_dev`.
-- - For fresh databases, apply this migration to initialize all baseline objects.
-- - For existing `hireflow_dev`, record this migration as baselined in `public.schema_migrations`
--   without modifying existing tables or records (see server/migrations/README.md).

BEGIN;

CREATE TABLE public.users (
    user_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
    email character varying(255) NOT NULL,
    password_hash text NOT NULL,
    role character varying(20) NOT NULL,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT users_pkey PRIMARY KEY (user_id),
    CONSTRAINT users_email_key UNIQUE (email),
    CONSTRAINT users_role_check CHECK (role IN ('student', 'company', 'admin'))
);

CREATE INDEX idx_users_email ON public.users USING btree (email);

CREATE TABLE public.students (
    student_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
    user_id bigint NOT NULL,
    full_name character varying(100) NOT NULL,
    branch character varying(50),
    cgpa numeric(3,2),
    CONSTRAINT students_pkey PRIMARY KEY (student_id),
    CONSTRAINT students_user_id_key UNIQUE (user_id),
    CONSTRAINT students_user_id_fkey FOREIGN KEY (user_id)
        REFERENCES public.users (user_id) ON UPDATE NO ACTION ON DELETE NO ACTION,
    CONSTRAINT students_cgpa_check CHECK (cgpa >= 0 AND cgpa <= 10)
);

CREATE TABLE public.companies (
    company_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
    user_id bigint NOT NULL,
    company_name character varying(150) NOT NULL,
    website text,
    CONSTRAINT companies_pkey PRIMARY KEY (company_id),
    CONSTRAINT companies_user_id_key UNIQUE (user_id),
    CONSTRAINT companies_user_id_fkey FOREIGN KEY (user_id)
        REFERENCES public.users (user_id) ON UPDATE NO ACTION ON DELETE NO ACTION
);

CREATE TABLE public.jobs (
    job_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
    company_id bigint NOT NULL,
    title character varying(150) NOT NULL,
    description text,
    location character varying(100),
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT jobs_pkey PRIMARY KEY (job_id),
    CONSTRAINT jobs_company_id_fkey FOREIGN KEY (company_id)
        REFERENCES public.companies (company_id) ON UPDATE NO ACTION ON DELETE NO ACTION
);

CREATE TABLE public.applications (
    application_id bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
    student_id bigint NOT NULL,
    job_id bigint NOT NULL,
    status character varying(30) DEFAULT 'Pending',
    applied_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT applications_pkey PRIMARY KEY (application_id),
    CONSTRAINT applications_student_id_job_id_key UNIQUE (student_id, job_id),
    CONSTRAINT applications_student_id_fkey FOREIGN KEY (student_id)
        REFERENCES public.students (student_id) ON UPDATE NO ACTION ON DELETE NO ACTION,
    CONSTRAINT applications_job_id_fkey FOREIGN KEY (job_id)
        REFERENCES public.jobs (job_id) ON UPDATE NO ACTION ON DELETE NO ACTION,
    CONSTRAINT applications_status_check CHECK (status IN ('Pending', 'Shortlisted', 'Selected', 'Rejected'))
);

COMMIT;
