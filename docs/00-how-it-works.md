# How Crewharbor works

Start here if you are new to this project. This page explains what the application is for, the words it
uses, and what happens at each step, with a diagram for each flow. Nothing here assumes you have read the
code. The other documents in `docs/` go deeper.

- [1. What it is, in one minute](#1-what-it-is-in-one-minute)
- [2. The big picture](#2-the-big-picture)
- [3. How things are organised](#3-how-things-are-organised)
- [4. Who can do what](#4-who-can-do-what)
- [5. Setting up, once](#5-setting-up-once)
- [6. A developer's day](#6-a-developers-day)
- [7. What happens when you ask Claude to do something](#7-what-happens-when-you-ask-claude-to-do-something)
- [8. From change to pull request](#8-from-change-to-pull-request)
- [9. How it stays safe](#9-how-it-stays-safe)
- [10. Conversations and what happens after a restart](#10-conversations-and-what-happens-after-a-restart)
- [11. What is inside the code](#11-what-is-inside-the-code)
- [12. Glossary](#12-glossary)

---

## 1. What it is, in one minute

A software agency builds and maintains applications for several **clients**. Each client has code on
GitHub, and some have servers on AWS. This platform is the one place where the agency's developers do
that work, from a browser on a laptop or a phone.

A developer signs in, picks a client's application, and opens a **workspace**: a private copy of the
code on a branch, running in its own isolated container. In the workspace they have a code editor, a
terminal, and **Claude Code**, an AI assistant that can read the code, make changes and run commands.
The developer describes what they want, Claude proposes a plan, the developer approves it, Claude makes
the change, and the developer reviews it, commits it, and opens a pull request on GitHub.

What the platform adds on top of "just running Claude Code on a laptop":

| Problem | What the platform does |
|---------|------------------------|
| Several clients' code and secrets on one person's laptop | Each workspace is a separate container that sees only its own code |
| Who may touch which client? | Roles per client, application and environment; production needs explicit access |
| AI running risky commands | Every command Claude wants to run is checked. Risky ones wait for a human, and dangerous ones are blocked |
| Shared API keys and passwords | Every developer uses their own Claude and GitHub credential, stored encrypted |
| Cloud access | AWS access is short-lived (minutes to hours) and issued per run, never permanent keys |
| "Who did that?" | Every sign-in, change, Claude run and terminal is written to an audit log |
| Cost surprises | Cost per run is recorded, and each developer can have a monthly budget |

Clients never sign in. Only the agency's developers (2 to 3 people today) use it.

---

## 2. The big picture

```mermaid
flowchart LR
    Dev["Developer<br/>(laptop or phone browser)"]

    subgraph Platform["Crewharbor (your server)"]
        Web["Web app<br/>editor, chat, terminal"]
        API["API server<br/>checks every request"]
        DB[("Postgres<br/>users, apps, history,<br/>audit log")]
        Vault["Vault<br/>encrypts keys and secrets"]
        subgraph Containers["One container per workspace"]
            WS1["Workspace A<br/>code + Claude Code"]
            WS2["Workspace B<br/>code + Claude Code"]
        end
        Proxy["Egress proxy<br/>only allowed websites"]
    end

    GitHub["GitHub<br/>client repositories"]
    Anthropic["Anthropic<br/>Claude models"]
    AWS["Client's AWS account"]

    Dev --> Web --> API
    API --> DB
    API --> Vault
    API -->|"starts, stops, runs commands"| Containers
    API -->|"clone, push, pull requests<br/>(with the developer's token)"| GitHub
    WS1 --> Proxy
    WS2 --> Proxy
    Proxy --> Anthropic
    Proxy --> GitHub
    API -->|"short-lived credentials"| AWS
```

- The **web app** is what you see. It never holds secrets, and it only shows or hides buttons.
- The **API server** decides everything: who you are, what you may do, and what Claude may do.
- **Postgres** stores the organisation, clients, applications, conversations and the audit log.
- The **vault** encrypts every saved credential (Claude keys, GitHub tokens, environment secrets).
- Each **workspace container** holds one checkout of the code and runs Claude Code inside it.
- The **egress proxy** is the container's only way out to the internet, and only to allowed sites.

---

## 3. How things are organised

```mermaid
flowchart TD
    Org["Organisation<br/>(the agency)"]
    Org --> C1["Client<br/>e.g. Acme Ltd"]
    Org --> C2["Client<br/>e.g. Globex"]
    C1 --> A1["Application<br/>e.g. Acme website"]
    C1 --> A2["Application<br/>e.g. Acme mobile API"]
    A1 --> R["Repository<br/>(one GitHub repo)"]
    A1 --> E1["Environment: development"]
    A1 --> E2["Environment: staging"]
    A1 --> E3["Environment: production<br/>(protected)"]
    E1 --> V["Variables and secrets<br/>AWS role, region"]
    E1 --> W1["Workspace<br/>a developer's copy on a branch"]
    E1 --> W2["Workspace<br/>another branch"]
    W1 --> S1["Conversation with Claude"]
    W1 --> S2["Conversation with Claude"]
```

| Thing | What it is | Example |
|-------|------------|---------|
| **Organisation** | The agency. Everything belongs to it. | Acme Agency |
| **Client** | A customer of the agency | Acme Ltd |
| **Application** | One product of a client, with one GitHub repository | Acme website |
| **Environment** | Where the application runs: development, staging, production. Each has its own variables, secrets and AWS role. Production is protected. | Acme website / staging |
| **Workspace** | A developer's own copy of the code on a branch, in its own container, tied to one environment. A workspace can be shared with teammates as editor or viewer. | `feature/login-page` on staging |
| **Conversation** | A chat with Claude inside a workspace. A workspace can have many, and they can be continued later or deleted. | "Add a password reset" |

Creating an application can start from an **existing repository** or **build a new app from scratch**
(the platform creates an empty repository and Claude starts it).

---

## 4. Who can do what

Access is given on a client or an application (and, for production, on the exact environment).
A new developer starts with **no access** until an admin grants a role.

| Role | Can do |
|------|--------|
| **Org admin** | Everything in the organisation: clients, developers, budgets, audit log. Grants access to protected (production) environments. Does **not** automatically work in production: they must grant themselves that environment too. |
| **App admin** | Manage an application: connect its repository, environments, variables and secrets, network access, AWS role, grant developers |
| **App creator** | Create new applications under a client |
| **Developer** | Open workspaces, use the editor, terminal and Claude, commit, push, open pull requests |
| **Viewer** | Read only |

```mermaid
flowchart TD
    Req["Any request<br/>e.g. 'run Claude in this workspace'"] --> Who{"Signed in?<br/>(session + two-step login)"}
    Who -->|no| Deny1["401: sign in"]
    Who -->|yes| Org{"Same organisation?<br/>(database row-level security)"}
    Org -->|no| Deny2["404: not found"]
    Org -->|yes| Grant{"Has a role that allows this<br/>on the client / app / environment?"}
    Grant -->|no| Deny3["403: not allowed"]
    Grant -->|yes| Prot{"Protected environment?"}
    Prot -->|yes| Exact{"Granted on that exact<br/>environment by an org admin?"}
    Exact -->|no| Deny3
    Exact -->|yes| OK["Allowed and written to the audit log"]
    Prot -->|no| OK
```

---

## 5. Setting up, once

```mermaid
flowchart TD
    subgraph Admin["Org admin"]
        A1["npm run create-admin<br/>creates the organisation and first admin"] --> A2["Add developers<br/>(email + temporary password)"]
        A2 --> A3["Create a client"]
        A3 --> A4["Create an application<br/>existing repo or new app"]
        A4 --> A5["Grant roles<br/>on client / app / environment"]
    end

    subgraph AppAdmin["App admin"]
        B1["Connect the GitHub repository"] --> B2["Add variables and secrets<br/>per environment (or paste a .env)"]
        B2 --> B3["Optional: AWS role ARN + region<br/>then 'Test connection'"]
        B3 --> B4["Choose network access<br/>allowed sites (default) or unrestricted"]
    end

    subgraph EachDev["Every developer, once"]
        D1["First sign-in, change password"] --> D2["Turn on two-step login<br/>(authenticator app, keep recovery codes)"]
        D2 --> D3["Save own Anthropic API key"]
        D3 --> D4["Save own GitHub token"]
        D4 --> D5["Pick a default model"]
    end

    A5 --> B1
    A5 --> D1
```

**Claude credential:** each developer saves their own Anthropic API key, created at platform.claude.com and billed
per use. Claude plan logins (Pro, Max and so on) are not accepted, because Anthropic does not allow other
applications to collect or store them.

The list of models comes live from Claude, so a newly released model shows up without code changes.
"Opus", "Sonnet" and "Haiku" always point at the newest version. Credentials are never shared between
developers and are never shown again after saving (only the last four characters).

---

## 6. A developer's day

```mermaid
flowchart TD
    Start(["Open the platform"]) --> Login["Sign in: email + password"]
    Login --> TwoStep["Enter the 6-digit code<br/>from the authenticator app"]
    TwoStep --> Home["Home: 'Continue where you left off'<br/>recent workspaces and conversations"]
    Home -->|"pick up earlier work"| WS
    Home -->|"start something new"| Pick["Client → Application"]
    Pick --> New["New workspace:<br/>choose environment and branch"]
    New --> Setup["Platform clones the repo and<br/>starts the workspace container"]
    Setup --> WS["Workspace opens<br/>Files · Code · Claude · Changes · Terminal"]
    WS --> Ask["Ask Claude in Plan mode"]
    Ask --> Plan["Read Claude's plan"]
    Plan -->|"not right"| Ask
    Plan -->|"looks good"| Exec["Approve and execute"]
    Exec --> Review["Review the diff in Changes"]
    Review -->|"needs more"| Ask
    Review -->|"good"| Ship["Commit → Push → Pull request"]
    Ship --> Done(["Merge on GitHub after review"])
```

The workspace screen has five parts. On a phone they become tabs.

| Tab | What it is for |
|-----|----------------|
| **Files** | Browse the code and search it |
| **Code** | The editor (the same editor as VS Code) |
| **Claude** | Conversations: ask, read plans, approve commands, follow progress live |
| **Changes** | What changed, commit, push, pull, branches, history, pull requests |
| **Terminal** | A shell inside the workspace container (never on the server itself) |

---

## 7. What happens when you ask Claude to do something

**Plan mode** lets Claude only read and think, then write a plan. **Execute mode** lets it edit files
and run commands, within the rules below.

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer
    participant Web as Web app
    participant API as API server
    participant Ctr as Workspace container
    participant Claude as Claude Code
    participant Ant as Anthropic

    Dev->>Web: Type a request, press Send
    Web->>API: Start a run (plan or execute)
    API->>API: Checks: access, budget left, workspace ready,<br/>nobody else running, no git push in progress
    API->>API: Issue short-lived AWS credentials (if configured)
    API->>Ctr: Start or reuse the container
    API->>Claude: Start Claude Code inside the container<br/>with the developer's own credential
    API-->>Web: Conversation id (the run continues in the background)
    Web->>API: Open the live event stream
    loop Until Claude is finished
        Claude->>Ant: Think (through the egress proxy)
        Ant-->>Claude: Next step
        Claude->>API: "I want to use tool X"
        alt Safe (e.g. read a file in the repo)
            API-->>Claude: Allowed
        else Risky (e.g. delete files, cloud CLI, deploy script)
            API-->>Web: Approval request, with the reason
            Dev->>Web: Allow or deny
            Web->>API: Answer
            API-->>Claude: Allowed or denied
        else Never allowed (e.g. git push, read credentials, leave the repo)
            API-->>Claude: Denied
        end
        API-->>Web: Live progress (secrets hidden)
    end
    Claude-->>API: Result and cost
    API->>API: Save the result, clean up leftover processes<br/>in the container, write the audit log
    API-->>Web: Finished
```

Limits on every run (changeable in `apps/api/.env`): 30 minutes, 80 turns and $10 per run. On top of
those, each developer's monthly budget is checked before a run starts. An approval that nobody answers
is refused after 15 minutes. **Stop** ends a run at any time.

**What Claude can and cannot do:**

| Allowed freely | Needs your approval | Refused |
|----------------|---------------------|----------------|
| Read and search the code | Delete files or folders | `git push`, `git config`, changing hooks |
| Edit files inside the repository | Cloud CLIs (`aws`, `gcloud`, ...), `docker` | Reading credential files or printing environment secrets |
| Run tests, builds, linters | Deploy scripts, database tools | Touching anything outside the repository |
| Read git history and diffs | Reading data from AWS (e.g. S3 objects) | Running anything in production without explicit access |

Pushing to GitHub is something only **you** do, from the Changes tab, with your own token.

In **Plan** mode the file tools are read-only, and any command that is not on a short read-only list (`ls`, `cat`,
`grep`, `git log` and the like) waits for your approval.

The refusals are pattern-based. They stop mistakes and the common ways to do these things, not every possible
way. What limits the damage of anything that gets past them is the container and the network rules.

### The agent team

An application can have a **team**. The conversation you type in is the **lead**. It hands work to teammates and
puts the result together:

```mermaid
sequenceDiagram
    actor You
    participant Lead
    participant Dev as Developer
    participant QA
    participant Rev as Reviewer

    You->>Lead: Describe the change
    Lead->>Dev: Implement it, with tests
    Dev-->>Lead: Done, here is what changed
    par At the same time
        Lead->>QA: Run the tests, try to break it
        Lead->>Rev: Read the diff
    end
    QA-->>Lead: Failed: this edge case
    Rev-->>Lead: Two remarks
    Lead->>Dev: Fix these
    Dev-->>Lead: Fixed
    Lead->>QA: Check again
    QA-->>Lead: Passed
    Lead-->>You: Summary, ready to review
```

App admins set up the team on the application page: add the standard one (developer, QA, reviewer, security) and
change it, or write your own agents. Each has instructions, a model and an access level: *read only*, *read and run
commands*, or *edit files and run commands*. Everyone on the team works in the same container and under the same rules
as the lead, and approvals always come to you. A team uses more tokens than one agent; the run's cost limit covers
all of them together.

---

## 8. From change to pull request

```mermaid
flowchart LR
    Edit["Files changed<br/>(by you or Claude)"] --> Diff["Changes tab:<br/>review each file's diff"]
    Diff -->|"undo a file"| Discard["Discard"]
    Diff --> Commit["Commit<br/>with a message"]
    Commit --> Push{"Push"}
    Push -->|"default branch (main)"| Refused["Refused:<br/>use a branch"]
    Push -->|"working branch"| GH["Branch on GitHub"]
    GH --> PR["Open pull request<br/>from the Changes tab"]
    PR --> Merge["Teammate reviews and<br/>merges on GitHub"]
```

- **Push, pull and fetch** use your own GitHub token, passed to git for that one command and never
  written to disk. They wait until Claude is idle, so Claude never runs while your token is in use.
- Before any command that carries your token, the workspace's git settings are checked against an
  allowlist, so a changed setting does not make git run a program or send the token elsewhere. Git on the
  server never looks inside nested repositories, whose settings code in the container can change.
- Pushing straight to the default branch is refused. Work goes through a pull request.

---

## 9. How it stays safe

Think of it as layers. A mistake (by a person or by Claude) has to get through all of them.

```mermaid
flowchart TB
    L1["1. Sign-in<br/>password (Argon2id) + two-step code, rate limits, lockout"]
    L2["2. Access control<br/>roles per client / app / environment, production needs exact grant,<br/>database row-level security per organisation"]
    L3["3. Tool policy<br/>every Claude command checked: allow, ask a human, or block"]
    L4["4. Container<br/>no root, no extra permissions, read-only system, CPU / memory limits,<br/>sees only its own code, git settings read-only"]
    L5["5. Network<br/>only allowed websites through the egress proxy (default)"]
    L6["6. Secrets<br/>encrypted in the vault, own credential per developer,<br/>short-lived AWS credentials, secrets hidden in logs and chat"]
    L7["7. Audit log<br/>every action recorded, exportable to CSV"]
    L1 --> L2 --> L3 --> L4 --> L5 --> L6 --> L7
```

**What lives where:**

| Item | Stored | Who can see it |
|------|--------|----------------|
| Your password | Hashed (cannot be reversed) | Nobody |
| Anthropic API key | Encrypted in the vault | Claude runs you start, and any code running beside them in that workspace, including code left by people you share it with |
| GitHub token | Encrypted in the vault | Only git commands you trigger (push, pull, fetch, pull requests) |
| Environment secrets | Encrypted in the vault | Claude runs and terminals in that environment |
| AWS access | Never stored: a temporary credential per run or terminal | That run or terminal, until it expires |
| Vault key | `apps/api/.data/vault.key` (or `VAULT_KEY`) | The server only. **Back it up**: without it saved credentials cannot be decrypted |

Honest limits: Docker containers share the server's kernel, so they are strong separation but not a
perfect wall. Secret hiding in chat is best effort. Details and the threat model are in
[docs/01](01-architecture-and-research.md).

---

## 10. Conversations and what happens after a restart

```mermaid
stateDiagram-v2
    [*] --> Idle: New conversation
    Idle --> Running: Send a message
    Running --> WaitingForYou: Claude asks for approval
    WaitingForYou --> Running: Allow or deny
    WaitingForYou --> Running: No answer in 15 min (denied)
    Running --> Idle: Finished, stopped, error, or time limit
    Running --> Idle: Server restarted (marked "interrupted", can be continued)
    Idle --> Running: Continue the conversation later
    Idle --> [*]: Delete conversation
```

- When you sign in, your recent workspaces and conversations appear on the home page so you can carry on.
- A workspace can have many conversations. Only one Claude run at a time per workspace.
- In a **shared** workspace you see when a teammate's Claude is working ("Claude is working for Sam"),
  but their conversations stay private to them.
- **Idle containers** stop after 2 hours without use. Files are kept, and the container starts again the
  next time you open the workspace.
- If the server restarts in the middle of a Claude run, that conversation is marked as interrupted and
  can be continued. A workspace that was still being set up is marked as failed, so you can delete and
  recreate it.

---

## 11. What is inside the code

```mermaid
flowchart LR
    subgraph web["apps/web (React)"]
        Pages["pages/<br/>Home, Client, Application,<br/>Workspace, Settings, Usage, Audit"]
        Comp["components/ws/<br/>Chat, Changes, Editor, Terminal"]
    end
    subgraph api["apps/api (Fastify, TypeScript)"]
        Identity["identity/<br/>sign-in, sessions, two-step"]
        Access["access/<br/>who may do what"]
        Tenancy["tenancy/<br/>clients, apps, environments"]
        Workspaces["workspaces/<br/>containers, files, git routes"]
        Agents["agents/<br/>Claude runs, tool policy,<br/>approvals, live events"]
        Git["git/<br/>safe git + GitHub API"]
        Other["variables/ aws/ usage/<br/>org/ audit/ vault/ terminal/"]
        Mig[("migrations/<br/>database schema")]
    end
    subgraph runtime["apps/runtime"]
        Img["Dockerfile<br/>workspace image with Claude Code"]
        Egress["egress-proxy.mjs"]
        Pty["pty-bridge.py<br/>terminal"]
    end
    web -->|"HTTP + live events"| api
    api -->|"docker"| runtime
```

| Folder | Contains |
|--------|----------|
| `apps/web` | The browser app: pages, the workspace screen, editor (Monaco) and terminal (xterm.js) |
| `apps/api` | The server: every rule lives here. `test/` holds the automated tests |
| `apps/runtime` | The workspace container image, the egress proxy and the terminal bridge |
| `e2e/` | Playwright browser tests (desktop and phone) |
| `docs/` | This guide, architecture, client onboarding, deployment, API reference, developer onboarding |
| `deploy/` | Server files: Caddy (HTTPS) config, systemd service, example settings |
| `infra/` | The read-only AWS role template sent to clients |

---

## 12. Glossary

| Word | Meaning |
|------|---------|
| **Claude Code** | Anthropic's AI coding assistant. Here it runs inside each workspace container. |
| **Plan mode / Execute mode** | Plan: Claude only reads and writes a plan. Execute: Claude edits and runs commands, within the tool policy. |
| **Tool policy** | The rules that decide, for every action Claude wants to take, whether it is allowed, needs approval, or is blocked. |
| **Approval** | A question shown in the chat when Claude wants to do something risky. You allow or deny it. |
| **Container** | An isolated box (Docker) that runs one workspace, so it cannot see other workspaces or the server. |
| **Egress proxy** | The gatekeeper for the container's internet traffic: only allowed websites get through. |
| **Vault** | The part that encrypts saved keys, tokens and secrets. |
| **Protected environment** | Usually production. Working in it needs a grant on that exact environment from an org admin. |
| **Two-step login** | A 6-digit code from an authenticator app, asked after the password. |
| **STS / short-lived credentials** | Temporary AWS access that expires after minutes or hours, issued for one run or terminal. |
| **Audit log** | The record of who did what and when. |
| **Budget** | A monthly limit on a developer's Claude spending. New runs are refused once it is reached. |
| **Row-level security** | A database feature that keeps each organisation's rows invisible to the others. |
