# Multi-Gateway Payment API

[![CI](https://github.com/gabaoun/multi-gateway-payment-api/actions/workflows/ci.yml/badge.svg)](https://github.com/gabaoun/multi-gateway-payment-api/actions/workflows/ci.yml)
[![CodeQL Security](https://github.com/gabaoun/multi-gateway-payment-api/actions/workflows/codeql.yml/badge.svg)](https://github.com/gabaoun/multi-gateway-payment-api/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

REST payment API that routes purchases across multiple payment providers with **priority-ordered failover**, persisted transaction outcomes, and **role-based access control**. Built with AdonisJS 6 and TypeScript as a study project against two mock gateways, not a production deployment (see [Known Limitations](#known-limitations)).

External payment gateways sit behind a single `PaymentGateway` interface, so adding a processor means adding one adapter.

---

## Core Capabilities

- **Priority failover:** active gateways are tried in ascending `priority` order; if one returns an error or times out (10s per HTTP call), the next one is tried within the same request. There is no per-gateway retry or circuit breaker.
- **Persisted outcomes:** a purchase is saved as `PENDING` before any gateway call, the gateway calls run with no DB transaction open, and the result is saved as `PAID` (with gateway id and external id) or `FAILED`. Failed attempts stay in the database.
- **Refunds on the original gateway:** `POST /transactions/:id/charge_back` refunds through the gateway that charged the purchase. The row is locked with `SELECT ... FOR UPDATE` and must be `PAID`, so two concurrent refunds of the same purchase cannot both reach the gateway.
- **Idempotency-Key on `/purchase`:** optional `Idempotency-Key` header (max 128 chars, unique column). Repeating a key returns the original `PAID` transaction; a key whose earlier attempt is `PENDING` or `FAILED` gets `409`. The request body is not compared against the original.
- **Server-side pricing in integer cents:** totals are recomputed from stored product prices (integer cents); product amounts and quantities must be integers.
- **Staff RBAC:** `POST /login` issues opaque DB-backed access tokens that expire after 1 day; routes are gated by role (ADMIN, MANAGER, FINANCE, USER).
- **Merchant auth (OAuth2 client-credentials + JWT):** a server-to-server caller exchanges `client_id`/`client_secret` for a 1-hour HS256 JWT with a `scopes` claim (`POST /merchant/token`); merchant routes require the matching scope. See [Security](#security).

---

## Tech Stack

| Layer            | Technology                                  |
| :--------------- | :------------------------------------------ |
| Runtime          | Node.js + TypeScript (~5.9)                 |
| Framework        | AdonisJS 6                                   |
| ORM / Database   | Lucid ORM + MySQL 8.0                        |
| Validation       | VineJS 4                                     |
| HTTP Client      | Axios                                        |
| Authentication   | `@adonisjs/auth` (token + session guards) + custom JWT (merchant API) |
| Security         | Shield (HSTS, X-Frame DENY) + CORS + rate limiting + scope-based authorization |
| Testing          | Japa 5 (unit tests + functional tests via `@japa/api-client`) |
| Logging          | pino + pino-pretty                          |
| Infrastructure   | Docker & Docker Compose                      |

---

## Architecture

### Design Patterns

- **Strategy Pattern:** Each payment provider implements the `PaymentGateway` interface (`pay`, `refund`), isolating external contracts from core business logic. New gateways are onboarded by adding a single adapter.
- **Service Layer:** total calculation, gateway selection and the failover loop live in `PaymentService`, not in controllers.
- **Failover Loop:** gateway selection is driven by `isActive` and a numeric priority; the service iterates the candidate list until one gateway authorizes the charge.
- **Data Modeling:** relational schema with a `transaction_products` pivot for multi-item carts and a per-transaction reference to the gateway that charged it.

### Payment Flow

```text
Client
  │
  ▼
POST /purchase ──► VineJS validation
  │
  ▼
PaymentService
  ├── Recompute total from DB products (integer cents)
  ├── DB trx 1: create/load client, create transaction (PENDING), attach products ──► commit
  │
  ├── no DB transaction open:
  │   for each active gateway (priority order):
  │       ├── GatewayAdapter.pay()
  │       ├── success ──► stop
  │       └── failure ──► try next gateway
  │
  └── DB trx 2: PAID + gateway_id + external_id, or FAILED ──► commit
```

### Project Structure

```text
multi-gateway-payment-api/
├── app/
│   ├── controllers/          # HTTP layer (auth, merchant_auth, transactions, users, products, gateways, clients)
│   ├── middleware/           # Auth + RBAC role middleware, JWT auth, scope check, rate limiter
│   ├── models/               # Lucid ORM models
│   ├── services/
│   │   ├── payment_service.ts        # Orchestration, totals, failover logic
│   │   ├── jwt_service.ts            # Merchant JWT sign/verify (scoped claims)
│   │   └── gateways/                 # PaymentGateway contract + adapters
│   │       ├── payment_gateway.ts    # Provider interface (pay / refund)
│   │       ├── gateway_one.ts
│   │       └── gateway_two.ts
│   └── validators/           # VineJS schemas
├── start/routes.ts           # Route definitions + role guards
├── tests/                    # Unit tests (JWT, scope, rate limit) + functional tests (Japa)
└── docker-compose.yml        # API + MySQL + gateway mocks
```

---

## Getting Started

### Prerequisites

- Docker & Docker Compose

### Quickstart

```bash
git clone <REPOSITORY_URL>
cd multi-gateway-payment-api

cp .env.example .env

docker compose up -d --build
```

The Compose stack launches three services: the API, a MySQL 8.0 database, and a `gateways-mock` container exposing two simulated providers (ports `3001` / `3002`).

### Migrations & Seeds

Populate the database schema with access profiles and test products:

```bash
docker exec -it payment_app node ace migration:run --force
docker exec -it payment_app node ace db:seed
```

### Running Tests

Unit tests (JWT service, scope middleware, rate limiter) need no database. Functional tests (purchase, fallback, refund, RBAC, Idempotency-Key) need the MySQL and gateway-mock containers:

```bash
docker exec -it payment_app node ace test
```

---

## Configuration & Environment Variables

Copy `.env.example` to `.env` and adjust the values for your environment.

| Variable                  | Default                            | Description                                   |
| :------------------------ | :--------------------------------- | :-------------------------------------------- |
| `PORT`                    | `3333`                             | HTTP port                                     |
| `HOST`                    | `0.0.0.0`                          | Bind address                                  |
| `APP_KEY`                 | *(required)*                       | App encryption/signing key                    |
| `NODE_ENV`                | `development`                      | Runtime environment                           |
| `LOG_LEVEL`               | `info`                             | Log verbosity                                 |
| `DB_CONNECTION`           | `mysql`                            | Database connection type                      |
| `DB_HOST`                 | `mysql`                            | Database host                                 |
| `DB_PORT`                 | `3306`                             | Database port                                 |
| `DB_USER`                 | `user`                             | Database user                                 |
| `DB_PASSWORD`             | `password`                         | Database password                             |
| `DB_DATABASE`             | `payment_db`                       | Database name                                 |
| `GATEWAY_ONE_URL`         | `http://gateways-mock:3001`        | Provider #1 base URL                          |
| `GATEWAY_ONE_EMAIL`       | `dev@payments.io`                  | Provider #1 credentials (token-based auth)    |
| `GATEWAY_ONE_TOKEN`       | *(mock)*                           | Provider #1 auth token                        |
| `GATEWAY_TWO_URL`         | `http://gateways-mock:3002`        | Provider #2 base URL                          |
| `GATEWAY_TWO_TOKEN`       | *(mock)*                           | Provider #2 auth token                        |
| `GATEWAY_TWO_SECRET`      | *(mock)*                           | Provider #2 auth secret                       |
| `JWT_SECRET`               | *(required)*                       | Signing secret for merchant JWTs               |
| `MERCHANT_CLIENT_ID`       | `demo-merchant`                    | Client ID accepted by `POST /merchant/token`   |
| `MERCHANT_CLIENT_SECRET`   | *(required)*                       | Client secret accepted by `POST /merchant/token`|

---

## Security

Two independent authentication boundaries, matched to who's calling:

- **Staff (internal admin panel):** `POST /login` issues an opaque, DB-backed access token (`@adonisjs/auth` `tokensGuard`, expires after 1 day) tied to a `User` row with a fixed role (ADMIN, MANAGER, FINANCE, USER). Authorization is role-based (`role_middleware.ts`). Only ADMIN can create users or change roles.
- **Merchants (server-to-server integration):** `POST /merchant/token` implements the OAuth2 **client-credentials grant**: a single `client_id`/`client_secret` pair configured in env (no user record) is exchanged for an HS256 **JWT** (1h expiry, issuer-checked) carrying a `scopes` claim (`app/services/jwt_service.ts`). Credentials are compared in constant time. Merchant routes require the scope declared on the route (`scope_middleware.ts`, currently only `merchant:read`), independently of the staff role system: a merchant token never satisfies `role_middleware` and vice versa.

OWASP API Security Top 10 mitigations applied to the merchant surface:

| Risk | Mitigation |
| :--- | :--- |
| **API4:2023 Unrestricted Resource Consumption** | `rate_limit_middleware.ts` - fixed-window per-IP limiter (10 req/60s on `/merchant/token`, 5 req/60s on `/purchase`) slows credential guessing and card testing. In-memory by design (see the module's own doc comment on the single-instance limitation). |
| **API5:2023 Broken Function Level Authorization** | `scope_middleware.ts` denies any request whose JWT `scopes` claim doesn't cover the route's required scope, independent of the token being otherwise valid. |
| **API2:2023 Broken Authentication** | JWTs are HS256-signed (`JWT_SECRET`, algorithm pinned on verify), issuer-checked, and short-lived (1h); `jwt_auth_middleware.ts` rejects expired or tampered tokens with a 401 before any handler runs. |

---

## API Reference

### Public Endpoints

| Method | Route                              | Description                                  |
| :----- | :--------------------------------- | :------------------------------------------- |
| `POST` | `/login`                           | Authenticate and issue an access token       |
| `POST` | `/purchase`                        | Process a purchase (priority failover, optional `Idempotency-Key`, rate-limited) |
| `POST` | `/merchant/token`                  | OAuth2 client-credentials grant → scoped JWT (rate-limited) |

### Merchant Endpoints

Require a Bearer JWT issued by `POST /merchant/token`, checked against the route's required scope (`scope_middleware.ts`) - independent of the staff role system below.

| Method | Route                   | Required scope   | Description          |
| :----- | :----------------------- | :--------------- | :-------------------- |
| `GET`  | `/merchant/transactions` | `merchant:read`  | Payment listing (read-only, all transactions; see limitations) |

### Authenticated Endpoints

All routes below require a Bearer token issued by `POST /login`.

| Method   | Route                        | Roles                    | Description                        |
| :------- | :--------------------------- | :----------------------- | :--------------------------------- |
| `GET`    | `/users`                     | ADMIN                    | List users                         |
| `POST`   | `/users`                     | ADMIN                    | Create user                        |
| `GET`    | `/users/:id`                 | ADMIN                    | Show user                          |
| `PUT`    | `/users/:id`                 | ADMIN                    | Update user                        |
| `DELETE` | `/users/:id`                 | ADMIN                    | Delete user                        |
| `GET`    | `/products`                  | ADMIN, MANAGER, FINANCE  | List products                      |
| `POST`   | `/products`                  | ADMIN, MANAGER, FINANCE  | Create product                     |
| `GET`    | `/products/:id`              | ADMIN, MANAGER, FINANCE  | Show product                       |
| `PUT`    | `/products/:id`              | ADMIN, MANAGER, FINANCE  | Update product                     |
| `DELETE` | `/products/:id`              | ADMIN, MANAGER, FINANCE  | Delete product                     |
| `GET`    | `/gateways`                  | ADMIN                    | List gateway configurations        |
| `PUT`    | `/gateways/:id`              | ADMIN                    | Toggle provider status / priority  |
| `GET`    | `/clients`                   | ADMIN, MANAGER, FINANCE  | List clients                       |
| `GET`    | `/clients/:id`               | ADMIN, MANAGER, FINANCE  | Show client                        |
| `GET`    | `/transactions`              | ADMIN, MANAGER, FINANCE  | Payment listing                    |
| `GET`    | `/transactions/:id`          | ADMIN, MANAGER, FINANCE  | Show transaction                   |
| `POST`   | `/transactions/:id/charge_back` | ADMIN, FINANCE         | Process a refund on original gateway|

### Seeded Access Profiles

| Email                     | Password    | Profile   | Permissions                          |
| :------------------------ | :---------- | :-------- | :----------------------------------- |
| `admin@payments.io`       | `password`  | **ADMIN**   | Full system access, user management |
| `manager@payments.io`     | `password`  | **MANAGER** | Products; read clients & transactions |
| `finance@payments.io`     | `password`  | **FINANCE** | Products; read clients & transactions; refunds |
| `user@payments.io`        | `password`  | **USER**    | No access to admin resources (`POST /purchase` is public) |

---

## Known Limitations

- **Single merchant credential, no tenant isolation:** the merchant `client_id`/`client_secret` come from env (compared in constant time, not stored hashed in a database), and `GET /merchant/transactions` returns every transaction, not only one merchant's.
- **Refund holds a row lock during the gateway call:** this serializes concurrent refunds of the same purchase, at the cost of keeping a DB transaction open for the refund HTTP call. If the process dies after the gateway refunds but before commit, the row stays `PAID`.
- **Crash between charge and save:** if the process dies after a gateway approves a charge but before the `PAID` update commits, the row stays `PENDING`. There is no reconciliation job.
- **In-memory rate limiter:** per process, so limits do not hold across multiple instances.
- **Mock gateways only:** both adapters target the bundled mock providers.

## Roadmap

- **Webhook notifications** for asynchronous gateway confirmations.
- **Circuit-breaker** with cooldown tracking per gateway to avoid retrying known-down providers.
- **Observability:** structured request tracing and payment-metric dashboards.
