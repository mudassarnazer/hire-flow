# Day 6 — SQL Fundamentals & PostgreSQL

**Project:** HIRE-FLOW  
**Developer:** MUDASSAR NAZER  
**Focus:** Database fundamentals, SQL queries, PostgreSQL and relational database design  
**Status:** Learning milestone completed

## 1. Learning Objectives

- Understand relational databases and PostgreSQL.
- Learn SQL commands for database creation and manipulation.
- Understand primary keys, foreign keys and constraints.
- Perform filtering, sorting and aggregation.
- Understand SQL JOINs and database normalization.
- Design the initial HIRE-FLOW relational database schema.
- Understand indexes, transactions and ACID properties.

## 2. Topics Covered

### Database Fundamentals
- Database, DBMS and RDBMS.
- Tables, rows and columns.
- Primary keys and foreign keys.
- Relationships between database tables.

### SQL Fundamentals
- CREATE DATABASE and CREATE TABLE.
- INSERT INTO and SELECT.
- WHERE, ORDER BY and LIMIT.
- AND, OR, NOT, LIKE and ILIKE.
- UPDATE and DELETE.
- Aggregate functions: COUNT, SUM, AVG, MIN and MAX.
- GROUP BY and HAVING.

### Relational Database Concepts
- INNER JOIN, LEFT JOIN, RIGHT JOIN and FULL OUTER JOIN.
- Database normalization: 1NF, 2NF and 3NF.
- Foreign keys and referential integrity.
- Database indexes.
- Transactions and ACID properties.

## 3. Practical Implementation

PostgreSQL 19 and pgAdmin 4 were installed and configured.

Created and practiced with the following databases:

- `hireflow` — SQL learning and query practice.
- `hireflow_dev` — initial HIRE-FLOW database schema.

### Initial HIRE-FLOW Schema

Created five relational tables:

| Table | Purpose |
|---|---|
| users | Stores account and authentication-related information |
| students | Stores student profile information |
| companies | Stores company information |
| jobs | Stores job opportunities |
| applications | Stores student job applications |

Implemented primary keys, foreign keys, unique constraints, CHECK constraints and default values.

## 4. Practical SQL Exercises

- Inserted and retrieved sample student records.
- Practiced filtering and sorting records.
- Updated and deleted records.
- Used aggregate functions to calculate student statistics.
- Practiced GROUP BY and HAVING.
- Joined student, application, job and company records.
- Verified relationships using foreign-key joins.
- Created a database index.
- Tested transaction rollback.
- Practiced application counts grouped by student and status.

### Verified Application Data

The final application-count query returned:

| Student | Application Count |
|---|---:|
| Alex Morgan | 2 |
| Sarah Wilson | 1 |

## 5. Key Concepts Understood

- Primary keys uniquely identify records.
- Foreign keys enforce relationships between tables.
- Normalization reduces unnecessary data duplication.
- Indexes can improve query performance.
- Transactions group operations into a single logical unit.
- ACID properties help maintain database reliability.

## 6. Tools Used

- PostgreSQL 19
- pgAdmin 4
- SQL
- Windows PowerShell

## 7. Learning Outcome

Completed the initial SQL and PostgreSQL learning milestone and created the foundational relational schema for HIRE-FLOW.

This is a learning-stage database foundation. Production implementation will require additional work involving authentication security, migrations, validation, query optimization, error handling and database testing.

## 8. Next Milestone

**Day 7 — Node.js Fundamentals**

Planned focus:
- Node.js architecture and runtime.
- npm and package management.
- Modules and imports.
- Asynchronous JavaScript.
- Working with the filesystem.
- Building the foundation for the HIRE-FLOW backend.

---

**Milestone:** Day 6 — SQL Fundamentals & PostgreSQL  
**Result:** Learning and initial database schema milestone completed.
## 9. Day 6 Completion Notes

- PostgreSQL environment configured successfully.
- Initial relational database schema established.
- SQL query exercises and transaction rollback practiced.
- Database learning milestone documented.
- Ready to proceed to Node.js backend fundamentals.