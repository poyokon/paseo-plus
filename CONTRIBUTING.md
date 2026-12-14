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

## Pull request text

Squash merges use the PR title and description. Describe the behavior, impact,
and checks you actually ran. Leave out machine details, private addresses,
internal review roles, and model attributions. CI checks the title, description,
and every commit message in the PR, including after edits.

To check a draft before posting, save its description in a UTF-8 file and run
the following command with Python 3.9 or newer and an up-to-date base ref.

```sh
python3 -B .github/scripts/check_pr_text.py --title 'fix(sidebar): align project rows' \
  --body-file draft.md --base "$(git rev-parse origin/main)" --head "$(git rev-parse HEAD)"
```

Omit both commit arguments to check only the title and description. Review the
final squash text before merging, especially if you edit the suggested message.
