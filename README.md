# Digital Wallet

A wallet people use to pay each other and pay shops. Money comes in from a bank, moves between users,
and is spent. The system is built around three promises:

| Promise | How it is kept |
|---|---|
| **A request sent twice is carried out once** | Every money request carries an `Idempotency-Key`. The saved result is written in the *same database transaction* as the money movement. |
| **A balance never goes below zero** | The debit is one conditional `UPDATE … WHERE balance >= amount`. A `CHECK (balance >= 0)` constraint in the database backs it up. |
| **Many payments at once leave every balance correct, and every rupee is traceable** | All movements go through one double-entry ledger that cannot be edited or deleted. A reconciliation report proves the stored balances match the ledger. |

---

## Quick start

Requirements: **Node.js 22.13 or newer**. There are **no dependencies** (it uses the built-in `node:sqlite`), so no `npm install` is needed.

**Easiest way:** double-click **`start.bat`** (Windows) or run **`./start.sh`** (macOS/Linux).
This starts the backend, which also serves the frontend page. It waits until the server is ready and then
opens **http://localhost:3000** in your browser. If port 3000 is taken, it uses the next free port.
Press `Ctrl+C` to stop.

```bash
npm start                 # same as start.bat: backend + frontend, opens the browser
npm run start:cluster     # same, with 4 worker processes sharing one database
node start.js --no-open --port 8080   # options: --workers N, --port N, --no-open
npm run server            # backend only, no browser
npm test                  # full test suite (starts a real 4-process server)
npm run reconcile         # end-of-day reconciliation report for today
npm run reconcile -- 2026-12-18
```

Open **http://localhost:3000** for a small web UI. In it you can create users and shops, add money, pay,
withdraw and see history. The **"Send twice"** button sends the same request twice at the same moment
with one key, as a phone on a flaky network would. You will see one transaction and one replay.

Environment variables: `PORT` (3000), `DB_FILE` (`data/wallet.db`), `WORKERS` (1), `ADMIN_KEY` (`dev-admin-key`).

---

## API

All amounts are **integers in paise** (₹1 = 100). Floats are rejected.
Authenticate with `Authorization: Bearer <token>`. You receive the token once, when the user is created.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/users` | Create a user `{name, phone, kind: "PERSONAL"\|"MERCHANT"}` and get back `{user, token}` |
| `GET` | `/v1/me` | Current user and wallet balance |
| `GET` | `/v1/users/lookup?phone=` | Find a payee by phone |
| `GET` | `/v1/wallet/balance` | `{account_id, balance, currency}` |
| `POST` | `/v1/wallet/topup` 🔑 | Add money from the bank `{amount, bank_reference}` |
| `POST` | `/v1/payments` 🔑 | Pay a user or shop `{to_user_id \| to_phone, amount, note?}` |
| `POST` | `/v1/wallet/withdraw` 🔑 | Send money back to the bank `{amount}` |
| `GET` | `/v1/wallet/transactions?limit=&cursor=` | History, newest first, cursor-paginated |
| `GET` | `/v1/transactions/:id` | One transaction (only if you are a party to it) |
| `GET` | `/admin/reconciliation?date=YYYY-MM-DD` | Reconciliation report (`X-Admin-Key` header) |

🔑 = requires an `Idempotency-Key` header (8–128 chars). The client creates a **new key for each payment
attempt** and **re-uses it for every retry** of that attempt.

### Example

```bash
# create a user
curl -s -XPOST localhost:3000/v1/users -d '{"name":"Asha","phone":"9876543210"}'
# => {"user":{...},"token":"wlt_..."}

# add ₹500
curl -s -XPOST localhost:3000/v1/wallet/topup \
  -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: 7f9c2d1e-topup-1" \
  -d '{"amount":50000,"bank_reference":"UTR123456"}'

# pay a shop ₹120.50
curl -s -XPOST localhost:3000/v1/payments \
  -H "Authorization: Bearer $TOKEN" -H "Idempotency-Key: 7f9c2d1e-pay-1" \
  -d '{"to_phone":"9123456789","amount":12050,"note":"tea"}'
```

Sending the same request again with the same key returns the **same response** (same transaction id) with
the header `Idempotent-Replayed: true`. No money moves the second time.

### Errors

Errors look like `{"error": {"code": "INSUFFICIENT_FUNDS", "message": "..."}}`.

| Status | Codes |
|---|---|
| 400 | `INVALID_AMOUNT`, `AMOUNT_TOO_LARGE`, `IDEMPOTENCY_KEY_REQUIRED`, `CANNOT_PAY_SELF`, `INVALID_JSON`, … |
| 401 | `UNAUTHORIZED` |
| 404 | `RECIPIENT_NOT_FOUND`, `TRANSACTION_NOT_FOUND` |
| 409 | `DUPLICATE_BANK_REFERENCE`, `PHONE_TAKEN` |
| 422 | `INSUFFICIENT_FUNDS`, `IDEMPOTENCY_KEY_REUSED` (same key, different request) |
| 503 | `BUSY_RETRY`: nothing was committed, so retry with the **same** key |

---

## How it works

### Data model (`src/schema.sql`)

```
users ──1:1── accounts (balance, CHECK balance >= 0 for users)
                 │
transactions ────┤  one row per money movement: amount, debit account, credit account
                 │
ledger_entries ──┘  exactly two rows per transaction: -amount and +amount, with balance_after
idempotency_keys    (user_id, key) → request hash + saved response, written in the same DB transaction
```

* **Double-entry.** Each transaction writes a debit and a credit that sum to zero. Money is never created or
  destroyed inside the system. It only enters and leaves through the **`BANK_SETTLEMENT`** system account,
  which mirrors the pooled bank account behind all wallets. Its balance is always minus the total money held
  in wallets, which is the amount the real bank account must hold.
* **Append-only.** Database triggers block every `UPDATE` and `DELETE` on `ledger_entries` and `transactions`.
  Mistakes are corrected with new, compensating transactions, never by rewriting history.
* **`accounts.balance` is a cache.** It exists so balance reads are O(1). The ledger is the source of truth, and
  reconciliation checks that the two agree.

### Exactly-once payments (`src/idempotency.js`)

Inside a single `BEGIN IMMEDIATE` transaction, which holds the write lock:

1. Look up `(user, Idempotency-Key)`.
   - If found with the same request hash, return the saved response (`Idempotent-Replayed: true`).
   - If found with a different request hash, return `422 IDEMPOTENCY_KEY_REUSED`.
2. Otherwise move the money (inside a savepoint), then save the response under the key.
3. Commit. The payment and its idempotency record are either both saved or both absent.

If two copies arrive at the same instant (even on different processes), the lock puts them in order: the
second one sees the first one's record. If the server crashes mid-way, nothing commits and a retry runs
fresh. Business rejections such as *insufficient funds* are **saved too**. A retry of a declined payment
stays declined, even if money arrives in between. The user must start a new payment on purpose.

Top-ups have a second guard. The bank's `bank_reference` is unique, so a bank credit can never be
applied twice, even if it is replayed with a different key.

### Never below zero (`src/wallet.js` → `post`)

```sql
UPDATE accounts SET balance = balance - :amount
WHERE id = :from AND balance >= :amount
RETURNING balance;
```

The check and the change are a single atomic statement. There is no gap where two payments both read
"₹100 available" and both spend it. If no row is updated, the payment is declined. The database
`CHECK (balance >= 0)` constraint is the final safety net.

### Concurrency

`npm run start:cluster` runs 4 separate OS processes on one SQLite file (WAL mode, `synchronous=FULL`,
`busy_timeout`). The tests run against this setup on purpose, so correctness never relies on Node being
single-threaded. If the lock wait times out, the API returns `503 BUSY_RETRY`. Nothing was committed, and
the client retries with the same key.

### Reconciliation (`GET /admin/reconciliation`, `npm run reconcile`)

The checks run on a consistent snapshot:

* every transaction has exactly 2 entries that sum to zero;
* every stored balance equals the sum of its ledger entries;
* every entry's `balance_after` = the previous entry's `balance_after` + `amount` (no gaps, no edits);
* no wallet is negative;
* all balances, settlement included, sum to zero;
* **for the day:** closing wallet money = opening + top-ups − withdrawals.

It also reports the amount the pooled bank account must hold, to be matched against the bank statement.

### Tests (`npm test`)

The tests run against a real 4-process server:

* add money → pay → balances and history are correct; pagination works; bad input is rejected;
* the same key sent again sequentially, and **25 copies at the same instant**, give **one** payment;
* re-using a key for a different body is refused; a declined payment stays declined on retry;
* a bank reference cannot be credited twice;
* **50 simultaneous ₹1 payments from a ₹10 wallet**: exactly 10 succeed and the balance ends at exactly 0;
* **1,000 random concurrent payments between 10 users**: every final balance matches the expected value, the total is
  conserved, and reconciliation passes;
* database level: the ledger cannot be edited, a negative balance is refused, and reconciliation catches a tampered balance.

### Project layout

```
start.bat / start.sh / start.js   one-command launcher (checks Node, picks a port, opens browser)
src/server.js       HTTP server + optional multi-process cluster
src/app.js          routing, auth, request parsing, error mapping
src/wallet.js       business logic: users, top-up, pay, withdraw, history, reconciliation
src/idempotency.js  exactly-once execution
src/db.js           SQLite setup, transactions, migrations
src/schema.sql      tables, constraints, append-only triggers
public/index.html   demo UI
scripts/reconcile.js end-of-day report (CLI)
test/               API and database tests
```

### Simplifications made on purpose

* **SQLite** gives a zero-setup, fully transactional core. Every guarantee above (conditional updates,
  constraints, one transaction per request) carries over to PostgreSQL unchanged.
* **Top-up is trusted.** In production it would be created by a verified bank/payment-gateway webhook, not
  by the user, and would go `PENDING → COMPLETED`. Withdrawals to a bank are likewise asynchronous.
* Authentication is a simple bearer token (stored hashed). There is no KYC, no OTP, no limits beyond ₹1,00,000 per
  transaction, and no expiry of old idempotency keys (production: keep them for at least 24–72 h, then archive).
* A single currency (INR) is used, and the day boundary for reports is UTC.

---

## Design note: 10 million users, 2,000 payments/second at peak

* **The database and ledger.** Use PostgreSQL (or a distributed SQL database such as CockroachDB or Yugabyte)
  with the same double-entry, append-only schema. 2,000 payments/s means about 4,000 ledger rows/s and
  about 350 M rows/day. Partition `ledger_entries` and `transactions` by month, keep recent partitions hot,
  and move old ones to cheap storage. Shard by `account_id` (hash) once a single primary is not enough.
  Ten million wallets fit comfortably in one well-sized Postgres cluster. Sharding is for write headroom
  and blast radius, not for size.
* **Correctness under concurrency.** Each payment is one short ACID transaction: idempotency insert →
  `UPDATE … SET balance = balance - x WHERE id = ? AND balance >= x` → credit → two ledger rows → commit.
  Lock both accounts in a fixed order (by account id) to avoid deadlocks. Keep transactions to a few
  milliseconds so row locks are brief. For cross-shard payments, use a saga through an internal
  clearing account: debit A and credit clearing on shard 1, then credit B on shard 2. Each step is
  idempotent and driven by a durable outbox, so money is always somewhere traceable, even mid-flight.
* **Hot accounts (large merchants).** A big shop can receive hundreds of payments per second, and those
  would all queue on one row lock. Split such accounts into N sub-accounts (credits spread across them,
  balance = sum), or record credits in the ledger and roll them into the balance in small batches.
  Debits from a user stay strictly serialized, because that is where overspending is possible.
* **Idempotency at scale.** Keep the idempotency record in the **same database transaction** as the money
  movement. A separate cache can disagree with the ledger after a crash. Use Redis only as a fast
  pre-check to drop obvious duplicates at the edge. Expire keys after 24–72 h. Bank webhooks are
  de-duplicated by the bank's own reference (UTR) with a unique index, as here.
* **Stateless services and asynchronous side work.** API servers are stateless behind a load balancer and
  scale horizontally. A connection pooler (PgBouncer) protects the database. Only the balance change is
  synchronous. Notifications, history/search indexes, analytics, fraud scoring and bank payouts consume
  ledger events from a transactional outbox → Kafka. Reads such as history and balance screens go to
  replicas or a read-optimized store, and the payment path always reads the primary.
* **Traceability, operations and safety.** Reconciliation runs continuously and at end of day: the internal
  ledger sums to zero, stored balances match the ledger, and the settlement account matches the bank
  statement line by line (by UTR). Any break pages on-call. Add per-user rate limits and velocity limits,
  fraud checks before the debit, KYC-based wallet limits, encrypted PII, full audit logs, and multi-AZ
  synchronous replication (RPO = 0) so a committed payment is never lost on failover. Load-test at 3–5×
  peak (about 10k payments/s) before launch.
