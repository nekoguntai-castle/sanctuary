# Sanctuary Gateway

The Gateway is a public-facing API proxy for mobile app access to Sanctuary. It handles authentication, rate limiting, and push notifications while keeping the backend server private.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full architecture reference.

## Architecture Overview

```
                                    ┌─────────────────┐
                                    │   Mobile App    │
                                    │  (iOS/Android)  │
                                    └────────┬────────┘
                                             │
                                   HTTPS/TLS (Direct)
                                      + JWT Auth
                                             │
                                             ▼
┌────────────────────────────────────────────────────────────────────┐
│                           GATEWAY                                   │
│                                                                     │
│  ┌──────────────┐  ┌──────────────┐  ┌─────────────────────────┐  │
│  │  TLS/HTTPS   │  │ Rate Limiter │  │      JWT Auth           │  │
│  └──────────────┘  └──────────────┘  └─────────────────────────┘  │
│                                                                     │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │                  Route Whitelist + HTTP Proxy                 │  │
│  │   Only whitelisted routes are forwarded to backend           │  │
│  └──────────────────────────────────────────────────────────────┘  │
│                                                                     │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │                   Push Notification Services                  │  │
│  │   ┌─────────────┐              ┌─────────────┐               │  │
│  │   │     FCM     │              │    APNs     │               │  │
│  │   │  (Android)  │              │   (iOS)     │               │  │
│  │   └─────────────┘              └─────────────┘               │  │
│  └──────────────────────────────────────────────────────────────┘  │
│                                                                     │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │                  Backend Events (WebSocket)                   │  │
│  │   Receives transaction events, triggers push notifications   │  │
│  └──────────────────────────────────────────────────────────────┘  │
│                                                                     │
└───────────────────────────────┬─────────────────────────────────────┘
                                │
                    HTTP (Internal Network)
                                │
                                ▼
┌────────────────────────────────────────────────────────────────────┐
│                          BACKEND                                    │
│                                                                     │
│   REST API  │  WebSocket Server  │  PostgreSQL  │  Electrum Client │
│                                                                     │
└────────────────────────────────────────────────────────────────────┘
```

## Why a Separate Gateway?

1. **Security Isolation** - Backend stays on private network, only gateway is public
2. **Rate Limiting** - Protect backend from abuse with per-IP limits
3. **Route Whitelisting** - Only safe endpoints exposed to mobile apps
4. **Push Notifications** - Gateway handles FCM/APNs, backend doesn't need credentials
5. **Deployment Posture** - Runs as a single replica by default because built-in rate limiters use process-local memory stores (no database or Redis credentials on the public edge). Multi-replica deployments must enforce global rate limits at an external edge proxy.

## Components

### Rate Limiter (`middleware/rateLimit.ts`)

Three rate limiters with different limits:
- **Default** - 60 requests/minute for normal API calls
- **Strict** - 10 requests/hour for sensitive operations
- **Auth** - 5 login attempts/15 minutes to prevent brute force

### JWT Authentication (`middleware/auth.ts`)

Validates JWT tokens from the `Authorization: Bearer <token>` header.
Uses the same JWT_SECRET as the backend for seamless auth.

### Route Whitelist (`routes/proxy.ts`)

Only these routes are proxied to the backend:

| Category | Endpoints |
|----------|-----------|
| Auth | `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `POST /auth/logout-all`, `POST /auth/2fa/verify`, `GET /auth/me`, `PATCH /auth/me/preferences` |
| Sessions | `GET /auth/sessions`, `DELETE /auth/sessions/:id` |
| Wallets | `GET /wallets`, `GET /wallets/:id`, `POST /sync/wallet/:id` |
| Transactions | `GET /wallets/:id/transactions`, `GET /transactions/:txid`, `GET /transactions/pending`, `POST /wallets/:id/transactions/create`, `POST /wallets/:id/transactions/estimate`, `POST /wallets/:id/transactions/broadcast`, `POST /wallets/:id/psbt/create`, `POST /wallets/:id/psbt/broadcast` |
| Addresses | `GET /wallets/:id/addresses`, `GET /wallets/:id/addresses/summary`, `POST /wallets/:id/addresses/generate` |
| UTXOs | `GET /wallets/:id/utxos` |
| Labels | `GET /wallets/:id/labels`, `POST /wallets/:id/labels`, `PUT /wallets/:id/labels/:labelId`, `DELETE /wallets/:id/labels/:labelId` |
| Bitcoin | `GET /bitcoin/status`, `GET /bitcoin/fees` |
| Price | `GET /price` |
| Push | `POST /push/register`, `DELETE /push/unregister`, `GET /push/devices`, `DELETE /push/devices/:id` |
| Devices | `GET /devices`, `POST /devices`, `PATCH /devices/:id`, `DELETE /devices/:id` |
| Drafts | `GET /wallets/:id/drafts`, `GET /wallets/:id/drafts/:id`, `PATCH /wallets/:id/drafts/:id` |
| Mobile Permissions | `GET /mobile-permissions`, `GET /wallets/:id/mobile-permissions`, `PATCH /wallets/:id/mobile-permissions`, `PATCH /wallets/:id/mobile-permissions/:id`, `DELETE /wallets/:id/mobile-permissions/:id/caps`, `DELETE /wallets/:id/mobile-permissions` |

Admin routes, user management, node configuration, backup/restore, and internal gateway endpoints are NOT exposed.

### Push Notification Services (`services/push/`)

#### FCM (Firebase Cloud Messaging) - Android
- Uses Firebase Admin SDK
- Requires `fcm-service-account.json` from Firebase Console

#### APNs (Apple Push Notification Service) - iOS
- Uses `@parse/node-apn` library
- Requires APNs auth key (`.p8` file) from Apple Developer

### Backend Events (`services/backendEvents.ts`)

WebSocket client that connects to the backend to receive transaction events. Insight and consolidation push events (`ai_insight`, `consolidation_suggestion`) also arrive over it, forwarded by the API from the gateway-only Redis channel with their recipients already resolved.

Only `transaction`, `confirmation`, `ai_insight` and `consolidation_suggestion` events produce pushes. That list is `GATEWAY_NOTIFIED_EVENT_TYPES` in `shared/constants/gatewayEvents.ts`, shared with the server. Other forwarded events (such as `balance` and `sync`) are ignored.

**Event Flow:**
1. Backend detects new transaction via Electrum
2. Backend emits WebSocket event: `{ type: 'transaction', walletId, userId, data }`
3. Gateway receives event
4. Gateway fetches user's push devices from backend
5. Gateway sends push notification via FCM/APNs

## Push Notification Flow

```
┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐
│ Electrum│───▶│ Backend │───▶│ Gateway │───▶│FCM/APNs│───▶│  Mobile │
│ Server  │    │         │    │         │    │        │    │   App   │
└─────────┘    └─────────┘    └─────────┘    └─────────┘    └─────────┘
     │              │              │              │              │
     │   Block/TX   │   WebSocket  │   HTTP       │    Push      │
     │   Updates    │   Event      │   Send       │    Notif     │
     ▼              ▼              ▼              ▼              ▼
 [Bitcoin]      [Detect]      [Receive]      [Deliver]      [Display]
```

## Configuration

### Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `NODE_ENV` | No | `production` | Environment mode |
| `PORT` | No | `4000` | Gateway listener port inside the container |
| `GATEWAY_PORT` | No | `4000` | Docker Compose host-published port; also a compatibility listener alias when `PORT` is unset |
| `BACKEND_URL` | No | `http://backend:3001` | Backend HTTP URL |
| `BACKEND_WS_URL` | No | `ws://backend:3001` | Backend WebSocket URL |
| `JWT_SECRET` | Yes | - | Must match backend JWT_SECRET |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Rate limit window (ms) |
| `RATE_LIMIT_MAX` | No | `60` | Max requests per window |
| `RATE_LIMIT_MAX_REQUESTS` | No | `60` | Compatibility alias used only when `RATE_LIMIT_MAX` is unset |
| `FCM_SERVICE_ACCOUNT_PATH` | No | `/app/config/fcm-service-account.json` | Mounted Firebase service account JSON path |
| `FCM_PROJECT_ID` | If FCM env override | - | Firebase project ID; overrides mounted JSON |
| `FCM_PRIVATE_KEY` | If FCM env override | - | Firebase private key; overrides mounted JSON |
| `FCM_CLIENT_EMAIL` | If FCM env override | - | Firebase client email; overrides mounted JSON |
| `APNS_KEY_ID` | If APNs | - | APNs key ID |
| `APNS_TEAM_ID` | If APNs | - | Apple Developer Team ID |
| `APNS_PRIVATE_KEY_PATH` | If APNs file mount | `/app/config/apns-key.p8` | Mounted APNs `.p8` key path |
| `APNS_PRIVATE_KEY` | If APNs env override | - | APNs `.p8` key content; overrides mounted file |
| `APNS_BUNDLE_ID` | If APNs | - | iOS app bundle identifier |
| `APNS_PRODUCTION` | No | `false` | Use APNs production server |

For public gateway deployments, tune `RATE_LIMIT_MAX` and the route-specific
limits for the expected mobile traffic profile. The built-in gateway limiters
are process-local; if multiple gateway instances sit behind a load balancer,
enforce any strict global public-internet cap at the edge or add a shared store
before treating per-instance counters as a global limit.

### Firebase Setup (Android Push)

1. Go to Firebase Console > Project Settings > Service Accounts
2. Generate new private key (JSON file)
3. Mount at `/app/config/fcm-service-account.json`

FCM auto-enables when `project_id`, `private_key`, and `client_email` are
available from the mounted JSON or the `FCM_PROJECT_ID`, `FCM_PRIVATE_KEY`, and
`FCM_CLIENT_EMAIL` env vars.

### APNs Setup (iOS Push)

1. Go to Apple Developer > Keys > Create Key
2. Enable "Apple Push Notifications service (APNs)"
3. Download the `.p8` key file
4. Note the Key ID and your Team ID
5. Mount key at `/app/config/apns-key.p8`
6. Set env vars: `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_BUNDLE_ID`, and `APNS_PRODUCTION` when using Apple's production APNs environment

## Running

### With Docker Compose

The gateway is included in the main `docker-compose.yml` and starts automatically:

```bash
# From project root
./scripts/ownership/run-operator-compose.sh up -d
```

The gateway will be available at `http://localhost:4000` (or your configured
Compose host port from `GATEWAY_PORT`). The container listener stays on `PORT`
and defaults to `4000`.

### For Development

```bash
cd gateway
npm install
npm run dev
```

## API Endpoints

### Health Check
```
GET /health
Response: { "status": "ok", "timestamp": "..." }
```

`/health` is a liveness probe only. It returns `ok` whenever the process is
serving, including when push is misconfigured. The container healthcheck uses it.

### Gateway Info
```
GET /info
Response: { "name": "Sanctuary Gateway", "version": "<gateway package version>", "environment": "..." }
```

### Gateway Status
```
GET /status
Response: {
  "name": "Sanctuary Gateway",
  "version": "<gateway package version>",
  "timestamp": "...",
  "push": {
    "ready": false,
    "fcm":  { "state": "invalid", "reason": "not_a_file" },
    "apns": { "state": "absent" }
  },
  "backendLink": "authenticated",
  "lastBackendEventAt": null
}
```

`/status` always returns 200. It reports state; it is not a readiness probe.

| Field | Values |
|---|---|
| `push.fcm.state`, `push.apns.state` | `absent` (not configured), `valid` (provider initialised), `invalid` (configured wrongly) |
| `reason` (only when `invalid`) | `not_a_file` (the credential path is a directory), `unreadable`, `malformed` (not a JSON object), `incomplete` (some required settings missing), `init_failed` (the provider SDK rejected the settings) |
| `backendLink` | `disabled` (`GATEWAY_SECRET` unset), `connecting`, `authenticated`, `auth_failed` (the backend refused the HMAC response; check that `GATEWAY_SECRET` matches the backend) |
| `push.ready` | `true` when `backendLink` is `authenticated` and at least one provider is `valid` |
| `lastBackendEventAt` | ISO time of the last backend event since this process started, or `null`. Returned only to a caller inside the container, because event timing reveals wallet activity |

The response contains no file paths and no secrets. To read all fields:

```bash
./scripts/ownership/run-operator-compose.sh exec gateway wget -qO- --no-check-certificate https://localhost:4000/status
```

A credential file that is present but invalid is also logged at error at
startup (`Push credential file is present but invalid`). The gateway still
starts. Docker creates a directory at the bind-mount source when
`FCM_SERVICE_ACCOUNT` or `APNS_KEY_FILE` names a path that does not exist; that
shows as `not_a_file`.

### All Other Routes
All other requests are authenticated and proxied to the backend if whitelisted.

## Mobile App Integration

### Registering for Push Notifications

```javascript
// 1. Authenticate
const { token } = await fetch('/api/v1/auth/login', {
  method: 'POST',
  body: JSON.stringify({ username, password }),
}).then(r => r.json());

// 2. Get FCM/APNs token from device
const pushToken = await getDevicePushToken(); // Platform-specific

// 3. Register with backend
await fetch('/api/v1/push/register', {
  method: 'POST',
  headers: {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    token: pushToken,
    platform: 'ios', // or 'android'
    deviceName: 'My iPhone',
  }),
});
```

### Handling Push Notifications

Push notifications include a `data` payload:

```json
{
  "type": "transaction",
  "txid": "abc123...",
  "walletName": "My Wallet"
}
```

Use this to navigate to the relevant transaction when tapped.

## Security Considerations

1. **JWT tokens** - Short-lived, must match backend secret
2. **Rate limiting** - Prevents abuse and brute-force attacks
3. **Route whitelist** - Admin and sensitive routes blocked
4. **Internal endpoints** - Some backend endpoints only accessible via X-Gateway-Request header
5. **TLS/HTTPS** - Gateway handles TLS directly for secure mobile connections

## TLS/HTTPS Configuration

The gateway supports HTTPS directly, eliminating the need for a reverse proxy. This is the recommended setup for production.

### Why Direct TLS?

1. **Security boundary alignment** - The gateway handles auth, rate limiting, and validation. It should also handle TLS.
2. **No plaintext internal hops** - Credentials and JWTs are encrypted end-to-end from mobile app to gateway.
3. **Simpler architecture** - No need for nginx/proxy in front of the gateway.
4. **Certificate pinning** - Mobile apps can pin the gateway's certificate directly.

### Enabling TLS

1. **Set environment variables:**
   ```bash
   GATEWAY_TLS_ENABLED=true
   ```

2. **Provide certificates** (uses same location as nginx by default):
   ```
   ./docker/nginx/ssl/fullchain.pem  # Certificate chain
   ./docker/nginx/ssl/privkey.pem    # Private key
   ```

3. **Restart the gateway:**
   ```bash
   ./start.sh --rebuild
   ```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `GATEWAY_TLS_ENABLED` | `true` in Compose | Enable HTTPS (`true` to enable); production HTTP fails closed unless explicitly overridden |
| `TLS_CERT_PATH` | `/app/config/ssl/fullchain.pem` | Path to certificate file |
| `TLS_KEY_PATH` | `/app/config/ssl/privkey.pem` | Path to private key file |
| `GATEWAY_TLS_MIN_VERSION` | `TLSv1.2` | Minimum TLS version (`TLSv1.2` or `TLSv1.3`) |
| `GATEWAY_ALLOW_INSECURE_PRODUCTION_HTTP` | `false` | Set to `true` only when the gateway is bound to a trusted internal network and TLS terminates elsewhere |

### Using Let's Encrypt Certificates

For production, use Let's Encrypt certificates:

```bash
# Install certbot
sudo apt install certbot

# Get certificates (standalone mode)
sudo certbot certonly --standalone -d gateway.yourdomain.com

# Copy readable certificates for the non-root container user (UID/GID 1001)
sudo install -m 0640 -o 1001 -g 1001 /etc/letsencrypt/live/gateway.yourdomain.com/fullchain.pem ./docker/nginx/ssl/fullchain.pem
sudo install -m 0640 -o 1001 -g 1001 /etc/letsencrypt/live/gateway.yourdomain.com/privkey.pem ./docker/nginx/ssl/privkey.pem
```

### TLS Security Settings

The gateway uses modern TLS settings:
- **Minimum version**: TLSv1.2 (configurable to TLSv1.3)
- **Cipher suites**: ECDHE with AES-GCM and ChaCha20-Poly1305
- **No deprecated ciphers**: RC4, 3DES, and export ciphers are disabled

### Mobile App Certificate Pinning

For additional security, mobile apps can pin the gateway's certificate:

```swift
// iOS (Swift)
let pinnedCertificates = [
    SecCertificateCreateWithData(nil, certData as CFData)!
]
```

```kotlin
// Android (Kotlin)
val certificatePinner = CertificatePinner.Builder()
    .add("gateway.yourdomain.com", "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
    .build()
```
