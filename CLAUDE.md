# CLAUDE.md

The relay between Atelier on a Mac and the Atelier iOS app: a Cloudflare Worker with one Durable Object per room. It
forwards end-to-end encrypted bytes it cannot read. [README.md](README.md) says how to run, test and deploy it;
[docs/protocol.md](docs/protocol.md) is the wire contract and [docs/design.md](docs/design.md) the why.

## Working rules

- **English everywhere:** code, identifiers, comments, test names, commit messages.
- **The protocol starts here.** `docs/protocol.md` is the canonical copy: change it first, then the copy in
  `atelier-ios/docs/` and the code on both sides (Atelier's `src/main/remote/`, the app's `Sources/AtelierCore/`).
  Every rule of protocol §4 has a test.
- **A failing test first**, for every change. Tests drive the real Worker over WebSockets inside workerd; time comes
  from `src/clock.ts`, which the tests freeze and move: never wait on a real timer.
- **The relay stays blind and small:** it routes frames and enforces limits, never parses or stores what it forwards,
  and logs nothing of it (Workers Logs off in `wrangler.jsonc`).
- **The README's diagram** (`docs/images/relay-{light,dark}.svg`) and its sees / never-sees table state what the relay
  keeps: change them with the code when that changes.
- **The repository is public:** `scripts/public-check.sh` refuses a commit with an email that isn't a GitHub noreply
  address, a message that links claude.ai (the `Claude-Session` trailer: leave it out), a Cloudflare account id
  (`account_id` stays out of `wrangler.jsonc`: `CLOUDFLARE_ACCOUNT_ID` in the git-ignored `.env`), or a file under
  `docs/superpowers/` (working notes: git-ignored). It runs as the pre-push hook (`npm install` installs it) and on
  GitHub for every push. Never push around it (`--no-verify`).
- **Cloudflare is read-only without the product owner's OK.** The relay is live at `relay.useatelier.dev` on the
  account that holds `useatelier.dev` (README › Deploying). Reading it is fine (`wrangler whoami`, listings,
  `wrangler tail`, which stores nothing); every write (a deploy, a secret, a domain, a setting, a login) needs the
  owner's explicit OK on a recap of exactly what changes. Free plan only: nothing that costs money, ever.
- Locally, `npm run dev` listens on 127.0.0.1 only; `npm run dev:lan` opens it to the local network for a real iPhone.

## Pitfalls we already hit

- npm 10.9 can't resolve this dependency tree from scratch: change dependencies with `npx npm@11 install
  --save-exact --save-dev <pkg>@<version>` (README › Maintaining).
- `compatibility_date` is capped by the workerd bundled with `@cloudflare/vitest-pool-workers`: move both together.
- APNs speaks HTTP/2 only and `wrangler dev`'s outbound `fetch` speaks HTTP/1.1: a local relay with APNs credentials
  always answers `pushed` 502 `Unreachable`. Tests replace `transport` in `src/apns.ts`; real delivery is checked on a
  deployed Worker (the smoke test's push check).
- The test pool reads `.dev.vars`: `vitest.config.ts` blanks the APNs bindings, and tests set credentials on `env`
  themselves.
- A test can't hand a Durable Object a `Response` or a promise made in the test's own context: build fake responses
  inside the mock, and release delayed answers with `runInDurableObject`.
- The copy of `docs/protocol.md` in `atelier-ios` can lag this one (a feature merged here before the app's side):
  apply the diff of your change there (`git diff -U0 | git apply --unidiff-zero`), never copy the whole file over.
