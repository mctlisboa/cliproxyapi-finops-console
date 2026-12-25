# Contributing

Thank you for contributing to the CLIProxyAPI Management Console & AI FinOps Platform!

## Core Architectural Invariants

All pull requests must preserve these non-negotiable constraints:

1. **No Upstream CLIProxyAPI Fork:** Never require modifications to upstream `CLIProxyAPI` source code or import private `CLIProxyAPI/internal/*` packages.
2. **Gravity UI Design System:** Use official `@gravity-ui/*` packages (`uikit`, `navigation`, `table`, `charts`, `icons`) and semantic `--g-*` CSS tokens. Validate component props and icon names against installed TypeScript definitions.
3. **Exact Financial Precision:** Represent all currency amounts as signed integer micro-units (`1 USD = 1,000,000 micros`) using `BigInt` (TypeScript) and `int64`/`math/big` (Go). Never coerce unknown model prices to `$0`.
4. **Zero-Secret Telemetry:** Never log, store, or transmit raw client API keys, upstream OAuth credentials, or prompt/completion payloads.
5. **Economical CI:** Fast typecheck and unit test suites run automatically on every PR (`ci.yml`). Heavyweight upstream binary compatibility suites run on manual `workflow_dispatch` (`compatibility-and-e2e.yml`).

## Development Workflow

```bash
# Install JS/TS workspace dependencies
pnpm install --frozen-lockfile

# Run fast checks before opening a PR
pnpm typecheck
pnpm test:unit
(cd services/analytics && go test -race ./...)
(cd plugins/usage-observer && go test -race ./...)
```

To test full upstream compatibility against an official `CLIProxyAPI` release binary:
```bash
pnpm build:singlefile
(cd services/analytics && CGO_ENABLED=0 go build -o bin/analytics ./cmd/analytics)
(cd plugins/usage-observer && make build)
bash tests/integration/verify_analytics_integration.sh
bash tests/compatibility/verify_upstream_compat.sh
```
