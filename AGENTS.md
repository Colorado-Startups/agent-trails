# AGENTS.md: Codysseus

Instructions for coding agents and contributors working in `Colorado-Startups/codysseus`.

| Topic | Rule |
| --- | --- |
| Scope | Offline catalog preview, evidence-bound model ranking, and reversible desktop routing CLI (`Apache-2.0`) |
| Runtime & Checks | Node `>=24`. Run `npm run typecheck` (`tsc --noEmit`) and `npm test` (`node --test tests/*.test.ts`). Demo commands: `npm run demo`, `npm run rank:demo` |
| Shipping | Branch off `main`, commit with `git commit -s` (DCO), push, and open a pull request. Never push directly to `main` |
| Public repo hygiene | Never commit secrets, API keys, tokens, personal data, or private repo names |
| Security | Follow GitHub private vulnerability reporting via the repository's **Security** tab; never open public issues for security bugs |
| Writing | Plain English, concise tables/diagrams, zero em dashes or spaced en dashes |
