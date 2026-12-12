# Contributing

Thank you for contributing to Paseo Plus.

## Before you start

- Search existing issues before opening a new one.
- For a large feature or significant architectural change, open an issue first to discuss the approach.

## Contribution workflow

1. Fork the repository and create a focused branch from `main`.
2. Keep changes scoped to one problem whenever practical.
3. Preserve Paseo's client/server/shared runtime boundaries and cross-platform React Native UI rules (no HTML tags or DOM globals in `client/`).
4. Run `npm ci --ignore-scripts && npm run check` before opening a pull request.
5. Use Conventional Commits for PR titles and describe what changed, why, and how it was verified.

Do not include secrets, personal local paths, or private environment details in code, tests, issues, or pull requests.
