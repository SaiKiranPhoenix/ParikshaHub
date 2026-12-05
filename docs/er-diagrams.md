# Service Entity-Relationship (ER) Diagrams (`DOC-07`)

> Every service owns its PostgreSQL database and least-privilege role (`infra/postgres/init-databases.sh`). Cross-service state propagation occurs exclusively through domain events (`docs/events.md`).

---

## 1. Registration & Payments

```mermaid
erDiagram
  APPLICATIONS {
    uuid id PK
    uuid applicant_id
    uuid exam_cycle_id
    text roll_no UK
    text status
    int submitted_seq
    int photo_version
    int version
  }
  PAYMENT_ATTEMPTS {
    uuid id PK
    uuid applicant_id
    uuid exam_cycle_id
    text purpose
    text merchant_order_id UK
    bigint amount_paise
    text status
    int version
  }
  LEDGER_ENTRIES {
    uuid id PK
    uuid txn_id
    text idempotency_key UK
    text account
    text direction
    bigint amount_paise
  }
  APPLICATIONS ||--o{ PAYMENT_ATTEMPTS : "initiates fee"
  PAYMENT_ATTEMPTS ||--o{ LEDGER_ENTRIES : "balanced debit/credit"
```

---

## 2. Allocation & Admit Cards

```mermaid
erDiagram
  ALLOCATION_RUNS {
    uuid id PK
    uuid exam_cycle_id
    text input_fingerprint
    text output_fingerprint
    text status
  }
  ASSIGNMENTS {
    uuid id PK
    uuid run_id FK
    uuid candidate_id
    uuid seat_id
    text shift_id
    boolean overflow
  }
  CARDS {
    uuid id PK
    uuid candidate_id
    int version
    text status
    text inputs_hash
    text qr_token
  }
  ALLOCATION_RUNS ||--o{ ASSIGNMENTS : "produces"
  ASSIGNMENTS ||--o{ CARDS : "renders admit card"
```

---

## 3. Scanning, Attendance, AnswerKey & Scoring

```mermaid
erDiagram
  BATCHES {
    uuid id PK
    text hub_id
    text status
  }
  SHEETS {
    uuid id PK
    uuid batch_id FK
    text sheet_serial UK
    text sha256
    text status
  }
  KEY_SETS {
    uuid id PK
    uuid exam_cycle_id
    int version
    text kind
    text content_hash
  }
  SCORES {
    uuid id PK
    uuid sheet_id FK
    int key_set_version
    int answers_version
    int raw_quarter_marks
  }
  BATCHES ||--o{ SHEETS : "contains"
  SHEETS ||--o{ SCORES : "scored against KeySet"
  KEY_SETS ||--o{ SCORES : "governs"
```

---

## 4. Merit, Results, Query, Notification, Department & Audit

```mermaid
erDiagram
  RESULT_REVISIONS {
    uuid id PK
    uuid exam_cycle_id
    int revision_number
    text content_hash
    text previous_hash
    timestamptz publish_at
  }
  NOTIFICATION_REQUESTS {
    uuid id PK
    uuid applicant_id
    text dedupe_key UK
    text status
  }
  DELIVERIES {
    uuid id PK
    uuid request_id FK
    text channel
    text state
    text client_ref UK
  }
  DEPARTMENT_FEED {
    uuid delivery_id PK
    uuid department_id
    bigint seq
    int revision
  }
  EVENT_LOG {
    bigint global_seq PK
    uuid event_id UK
    text event_type
    text prev_hash
    text hash
  }
  NOTIFICATION_REQUESTS ||--o{ DELIVERIES : "waterfall"
```
