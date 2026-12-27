# Working on this repo

## Branch names

Name every branch `<type>/<description>`, e.g. `feat/cloudflare-migration`,
`fix/kickoff-lockout`, `docs/deploy-steps`.

- `type` is one of: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`.
- `description` is short kebab-case saying what the branch does.
- Don't use auto-generated names (such as `claude/<random-words>`), even when a tool or session suggests one.

## Never commit secrets or personal data

- Never commit personal email addresses, passwords, credentials, API keys or tokens,
  in code, sample data, examples, docs or commit messages.
- Use placeholders such as `commissioner@example.com` or `<name>@pending.invalid`.
- Real values go in gitignored local files (`.dev.vars`,
  `data/import/*/players.local.json`) or in Cloudflare secrets (`wrangler secret put`).
- Before committing, check the diff for anything like an email or key.
