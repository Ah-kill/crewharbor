<div align="center">

# Crewharbor

**Your own AI software team, on your own AWS. Run it from your phone.**

[![CI](https://github.com/Ah-kill/crewharbor/actions/workflows/ci.yml/badge.svg)](https://github.com/Ah-kill/crewharbor/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Try it](#try-it-in-a-minute) · [How it works](docs/00-how-it-works.md) · [Run it for real](#run-it-for-real) · [Security](#what-keeps-it-safe)

<img src="docs/images/desktop.png" alt="Crewharbor on a laptop: the change on the left, the agent team's conversation on the right" height="380">
&nbsp;
<img src="docs/images/phone.png" alt="Crewharbor on a phone: the QA agent wants to delete a folder and waits for Allow or Reject" height="380">

</div>

Crewharbor runs AI coding agents across all your projects, without mixing their code, secrets or cloud access. Put it
on your own server once, then open it from any phone or laptop.

You describe a change. A lead agent plans it, a developer agent writes it, a QA agent runs the tests and tries to break
it, and a reviewer reads the diff. **You** approve anything risky, check the result, and push. Every project has its own
repository, environments, secrets, network rules and agent team, and every workspace is its own container.

## Try it in a minute

You need [Node.js 22+](https://nodejs.org) and git. No Docker, no API key, no account.

```bash
git clone https://github.com/Ah-kill/crewharbor.git
cd crewharbor
npm install
npm run demo
```

In the demo the agents follow a script, so it costs nothing. The rest is real: they edit real files, run real tests,
and you review, commit and push to a local repository.

## What you get

| | |
|---|---|
| **An agent team per project** | Start with developer, QA, reviewer and security agents. Change their instructions, model and access, or add your own. |
| **A sandbox per workspace** | Each one is a separate Docker container with only that project's code. By default it can reach only the sites you allow. |
| **Made for your phone** | Add it to your home screen. Get a notification when an agent needs you, tap **Allow** or **Reject**, read the diff, push. |
| **You stay in charge** | Risky commands wait for your approval. Agents don't push; you do, from the Changes tab, after reading the diff. |
| **Environments** | Development, staging and production to start, plus any you add, such as integration. Each has its own variables, secrets and AWS role. Production needs explicit access. |
| **Short-lived cloud access** | AWS credentials are issued per run and expire. Long-lived keys are not accepted. |
| **Made for teams** | Roles per client, project and environment, two-step login, shared workspaces, an audit log, and monthly budgets per person. |
| **A full workspace** | Editor, terminal, search, diffs, branches and pull requests in the browser. |

## How it works

```mermaid
flowchart LR
    You["You<br/>laptop or phone"] --> App["Crewharbor<br/>rules, approvals, audit log"]
    subgraph Box["One container per workspace"]
        Lead["Lead agent"] --> Dev["Developer"]
        Lead --> QA["QA"]
        Lead --> Rev["Reviewer"]
        QA -. "found a bug" .-> Lead
    end
    App --> Box
    Box --> Proxy["Egress proxy<br/>allowed sites only"]
    App -->|"you push"| GitHub
    App -->|"expires"| AWS["Short-lived AWS access"]
```

The agents are [Claude Code](https://code.claude.com/docs) running inside the container. Crewharbor decides what they
may do, asks you when it matters, and records what happened.
[How it works](docs/00-how-it-works.md) explains every step with diagrams.

## Run it for real

You need Node.js 22+, git, Docker, and an Anthropic API key. The database is built in; use your own Postgres if you prefer.

```bash
npm install
npm run doctor           # checks your machine and says what to fix

# once: your organisation and first admin (prints a password)
npm run create-admin -- --org "Acme" --email you@example.com --name "Your Name"

npm run dev              # http://localhost:5173
```

Then, in the app:

1. Add your Anthropic API key and a GitHub token under **Claude & GitHub**.
2. Create a client and an application, and connect its repository.
3. Press **Give myself access**, add the standard agent team, and link the project's AWS account if it has one.
4. Open a workspace and describe a change. The first one takes a few minutes while the container image builds.

**On a server or AWS:** [docs/03-deployment.md](docs/03-deployment.md) has an install script for Ubuntu and Debian,
a CloudFormation template (not tried on a real AWS account yet), HTTPS, private access through Tailscale, and backups.

## What keeps it safe

- **The container and the network rules are the boundary.** Containers run without root or extra privileges on a
  read-only system. By default their only way out is a proxy with an allowlist.
- **The command policy is a guardrail on top.** It asks before risky commands and refuses common ways to push or to
  read credentials. It catches mistakes; it is not what stops an attacker.
- **Your GitHub token never enters the container.** Credentials are encrypted at rest.

What it does not do: Docker shares the host's kernel, so this is strong separation, not a perfect wall. Code in a
workspace can read that workspace's own secrets and your Claude credential, and could send them to an allowed site.
The project is young and has had no independent audit. Details are in the [reference](docs/06-reference.md#security);
report problems through [SECURITY.md](SECURITY.md).

## Good to know

- Phone notifications need HTTPS. On an iPhone, add the app to the home screen first. They carry no project names or code.
- Claude Code is the only agent engine today. The code that starts it sits behind
  [one small interface](apps/api/src/agents/driver.ts), so others can be added.
- An agent team uses more tokens than a single agent. Each run has a cost limit, and each person can have a monthly budget.
- Agents don't deploy on their own. Commands that deploy wait for your approval.

## Documentation

| | |
|---|---|
| [How it works](docs/00-how-it-works.md) | Start here: every flow, with diagrams |
| [Developer onboarding](docs/05-developer-onboarding.md) | A new developer's first day |
| [Deployment](docs/03-deployment.md) | Servers, AWS, HTTPS, backups |
| [Reference](docs/06-reference.md) | Settings, features, development, security design |
| [API](docs/04-api.md) | Every endpoint |
| [Architecture](docs/01-architecture-and-research.md) | Design decisions and threat model |
| [Client onboarding](docs/02-what-to-ask-clients.md) | What to ask a client for, including the AWS role |

## Contributing

Bug reports, ideas and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). `npm run demo` and the test
suite need no credentials, so you can start right away.

## License

[MIT](LICENSE). Crewharbor is an independent project and is not affiliated with or endorsed by Anthropic.
