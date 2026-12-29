# Security policy

Crewharbor runs AI-generated code and stores credentials, so reports are taken seriously.

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on this repository.
Do not open a public issue or pull request for it.

Include what an attacker needs, the steps to reproduce, and the version or commit. This is a small project:
expect a first answer within a week. You will be credited in the advisory unless you prefer not to be.

## Supported versions

Only the latest commit on `main` gets fixes until there is a stable release.

## What counts

Most valuable: getting out of a workspace container, reaching a network address the policy should block, reading
another organisation's or workspace's data, working in an environment without a grant, reading stored credentials,
or making the server run code from a repository.

Known limits, documented on purpose rather than hidden:

- Docker containers share the host's kernel. They are strong separation, not a perfect wall.
- The command policy is a guardrail against mistakes. The container and the network policy are the real boundary.
- Code in a workspace can read that workspace's own credentials: the developer's Claude credential, the
  environment's variables and its short-lived AWS credentials.
- Hiding secrets in chat and logs is best effort.

More in [docs/01-architecture-and-research.md](docs/01-architecture-and-research.md).
