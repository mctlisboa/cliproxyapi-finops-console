# Security Policy

## Security Architecture Guarantees

This platform is designed around strict credential and prompt isolation:

1. **Zero Raw Credentials in Analytics Storage:** Client API keys and session IDs are pseudonymized via server-side `HMAC-SHA256` using an operator-supplied 32-byte salt (`FINOPS_HMAC_SALT` / `ANALYTICS_HMAC_SALT`) stored outside the database. Upstream OAuth tokens and API keys are never ingested.
2. **Zero Prompts or Completions by Default:** The Usage Observer plugin only captures token counters, timings, routing metadata, and strictly allowlisted rate-limit/request-ID response headers (`Retry-After`, `x-ratelimit-*`, `anthropic-ratelimit-*`, `x-request-id`, `openai-processing-ms`). Upstream error bodies are stripped after coarse failure categorization.
3. **Browser Session Hygiene:** Management keys and Analytics API tokens entered in the Gravity UI Console are held strictly in `sessionStorage` (never written to `localStorage`), cleared on Sign Out, and never forwarded to untrusted query-string origins.
4. **Loopback & Auth-First Defaults:** The Analytics Service defaults to `127.0.0.1:8319` and refuses to bind non-loopback interfaces without `ANALYTICS_API_TOKEN` set. Bearer token checks use constant-time comparison, and live SSE streams use short-lived single-use tickets (`POST /api/v1/stream/ticket`).
5. **Host Isolation:** Every CGo FFI entrypoint in `plugins/usage-observer` installs a `defer recover()` panic boundary and bounds-checks payload sizes so telemetry faults cannot crash or block `CLIProxyAPI`.

## Production Deployment Checklist

- Set a unique 32-byte random `ANALYTICS_API_TOKEN` and `ANALYTICS_HMAC_SALT` (matching `FINOPS_ANALYTICS_TOKEN` and `FINOPS_HMAC_SALT`).
- Bind ports to `127.0.0.1` behind a TLS-terminating reverse proxy if accessed remotely.
- Set `ANALYTICS_CORS_ORIGIN` to your exact console origin rather than `*`.
- Keep `finops-usage-observer` spool directories restricted to mode `0700`.

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories for this repository instead of opening a public issue. Include reproduction steps, affected component/version, and impact assessment.
