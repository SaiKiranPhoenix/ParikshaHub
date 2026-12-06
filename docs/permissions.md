# ParikshaHub Permission Matrix (`ID-09`)

> AUTO-GENERATED from `services/parikshahub_gateway_svc/src/policies.ts` (`ROUTE_POLICIES`) and `@parikshahub/contracts` (`RoleSchema`). Default posture: **deny by default** (`403 Forbidden`).

## 1. Route Policy Summary

| Route Prefix | Auth Mode | Upstream | Rate-Limit Class | Allowed Roles |
|---|---|---|---|---|
| `/api/public/auth/otp` | `PUBLIC` | `identity` | `OTP` | *(Public)* |
| `/api/public/auth` | `PUBLIC` | `identity` | `PUBLIC` | *(Public)* |
| `/api/public/results` | `PUBLIC` | `query` | `LOOKUP` | *(Public)* |
| `/api/public/verify` | `PUBLIC` | `query` | `LOOKUP` | *(Public)* |
| `/api/public/answerkeys` | `PUBLIC` | `answerkey` | `PUBLIC` | *(Public)* |
| `/api/public/catalogue` | `PUBLIC` | `control` | `PUBLIC` | *(Public)* |
| `/api/public/clock` | `PUBLIC` | `control` | `PUBLIC` | *(Public)* |
| `/api/public/payments/callback` | `PUBLIC` | `payments` | `PUBLIC` | *(Public)* |
| `/api/candidate/admitcards/status` | `JWT` | `query` | `AUTH_USER` | `candidate` |
| `/api/candidate/applications` | `JWT` | `registration` | `AUTH_USER` | `candidate` |
| `/api/candidate/payments` | `JWT` | `payments` | `AUTH_USER` | `candidate` |
| `/api/candidate/admitcards` | `JWT` | `admitcard` | `AUTH_USER` | `candidate` |
| `/api/candidate/objections` | `JWT` | `answerkey` | `AUTH_USER` | `candidate` |
| `/api/candidate/status` | `JWT` | `query` | `AUTH_USER` | `candidate` |
| `/api/auth/logout-all` | `JWT` | `identity` | `AUTH_USER` | `candidate`, `controller`, `finance`, `subject_expert`, `scanning_ops`, `reviewer`, `department`, `helpdesk`, `chairman`, `sysops`, `admin`, `hub` |
| `/api/hub/scanning` | `HUB_TOKEN` | `scanning` | `HUB` | `hub`, `scanning_ops` |
| `/api/dept` | `DEPT_KEY` | `department` | `DEPT` | `department`, `admin` |
| `/api/staff/identity` | `JWT` | `identity` | `AUTH_USER` | `sysops`, `admin` |
| `/api/staff/control` | `JWT` | `control` | `AUTH_USER` | `sysops`, `admin` |
| `/api/staff/registration` | `JWT` | `registration` | `AUTH_USER` | `controller`, `reviewer`, `admin` |
| `/api/staff/allocation` | `JWT` | `allocation` | `AUTH_USER` | `controller`, `admin` |
| `/api/staff/admitcards` | `JWT` | `admitcard` | `AUTH_USER` | `controller`, `admin` |
| `/api/staff/finance` | `JWT` | `payments` | `AUTH_USER` | `finance`, `admin` |
| `/api/staff/scanning` | `JWT` | `scanning` | `AUTH_USER` | `scanning_ops`, `reviewer`, `admin` |
| `/api/staff/attendance` | `JWT` | `attendance` | `AUTH_USER` | `controller`, `scanning_ops`, `admin` |
| `/api/staff/answerkeys` | `JWT` | `answerkey` | `AUTH_USER` | `subject_expert`, `chairman`, `admin` |
| `/api/staff/scoring` | `JWT` | `scoring` | `AUTH_USER` | `controller`, `admin` |
| `/api/staff/merit` | `JWT` | `merit` | `AUTH_USER` | `controller`, `chairman`, `admin` |
| `/api/staff/results` | `JWT` | `results` | `AUTH_USER` | `chairman`, `controller`, `admin` |
| `/api/staff/notifications` | `JWT` | `notification` | `AUTH_USER` | `sysops`, `controller`, `admin` |
| `/api/staff/helpdesk` | `JWT` | `query` | `AUTH_USER` | `helpdesk`, `admin` |
| `/api/staff/audit` | `JWT` | `audit` | `AUTH_USER` | `sysops`, `chairman`, `admin` |

## 2. Role × Route Access Matrix

| Route Prefix | candidate | controller | finance | subject_expert | scanning_ops | reviewer | department | helpdesk | chairman | sysops | admin | hub |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `/api/public/auth/otp` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/auth` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/results` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/verify` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/answerkeys` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/catalogue` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/clock` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/public/payments/callback` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/candidate/admitcards/status` | ✅ | — | — | — | — | — | — | — | — | — | — | — |
| `/api/candidate/applications` | ✅ | — | — | — | — | — | — | — | — | — | — | — |
| `/api/candidate/payments` | ✅ | — | — | — | — | — | — | — | — | — | — | — |
| `/api/candidate/admitcards` | ✅ | — | — | — | — | — | — | — | — | — | — | — |
| `/api/candidate/objections` | ✅ | — | — | — | — | — | — | — | — | — | — | — |
| `/api/candidate/status` | ✅ | — | — | — | — | — | — | — | — | — | — | — |
| `/api/auth/logout-all` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| `/api/hub/scanning` | — | — | — | — | ✅ | — | — | — | — | — | — | ✅ |
| `/api/dept` | — | — | — | — | — | — | ✅ | — | — | — | ✅ | — |
| `/api/staff/identity` | — | — | — | — | — | — | — | — | — | ✅ | ✅ | — |
| `/api/staff/control` | — | — | — | — | — | — | — | — | — | ✅ | ✅ | — |
| `/api/staff/registration` | — | ✅ | — | — | — | ✅ | — | — | — | — | ✅ | — |
| `/api/staff/allocation` | — | ✅ | — | — | — | — | — | — | — | — | ✅ | — |
| `/api/staff/admitcards` | — | ✅ | — | — | — | — | — | — | — | — | ✅ | — |
| `/api/staff/finance` | — | — | ✅ | — | — | — | — | — | — | — | ✅ | — |
| `/api/staff/scanning` | — | — | — | — | ✅ | ✅ | — | — | — | — | ✅ | — |
| `/api/staff/attendance` | — | ✅ | — | — | ✅ | — | — | — | — | — | ✅ | — |
| `/api/staff/answerkeys` | — | — | — | ✅ | — | — | — | — | ✅ | — | ✅ | — |
| `/api/staff/scoring` | — | ✅ | — | — | — | — | — | — | — | — | ✅ | — |
| `/api/staff/merit` | — | ✅ | — | — | — | — | — | — | ✅ | — | ✅ | — |
| `/api/staff/results` | — | ✅ | — | — | — | — | — | — | ✅ | — | ✅ | — |
| `/api/staff/notifications` | — | ✅ | — | — | — | — | — | — | — | ✅ | ✅ | — |
| `/api/staff/helpdesk` | — | — | — | — | — | — | — | ✅ | — | — | ✅ | — |
| `/api/staff/audit` | — | — | — | — | — | — | — | — | ✅ | ✅ | ✅ | — |
