# Foundry

A software team you hire with a prompt. Describe what you want, answer a few questions, approve the plan, and try the result. It builds any kind of software and runs on your Claude subscription.

## Start

You need Linux, Node 22.18 or newer, git, bubblewrap, socat, and a signed-in Claude Code.

```sh
npm install
npm run dashboard
```

Then open http://localhost:4170. Everything also works in a terminal: `npm run foundry` lists the commands.

## How a job runs

1. **Intake.** The lead asks what is unclear and writes a brief with acceptance criteria.
2. **Design.** The architect picks the stack, the team, the tasks, and how the result will be proven.
3. **Your approval.** Approve, or say what to change.
4. **Build.** Builders work in separate git worktrees, up to six at once, and the architect can hire several of the same role when the work splits cleanly. Each task must pass its checks and a fresh reviewer before it is merged.
5. **Test.** QA uses the real product, with up to four testers each covering a separate share. Security attacks it when that makes sense. Problems go back to the builders.
6. **Your sign-off.** Try it, then approve, ask for changes, or push it to a private GitHub repo.
7. **Feedback, as often as you like.** At sign-off or any time later, say what to change and attach pictures or video. The lead updates the brief and asks if something is unclear. A small change goes straight to a builder, and a large one gets a new plan for you to approve. Everything is tested again before it comes back to you.

The engine is ordinary code. It controls the stages, commits and retries, and agents only do the work that needs judgement. A stopped job resumes from its last finished stage and keeps merged tasks. Work inside an unmerged task starts again.

You can paste, drop or pick up to six pictures or videos with your request, up to 300 MB each. Agents cannot play video, so Foundry turns each one into up to 32 still frames in order, without sound. This needs ffmpeg.

## Available and away

- **Available:** agents ask you and wait.
  Click the bubble above whoever is asking, or reply in the chat.
- **Away:** agents choose what they would have recommended, log it, and carry on. Plans are approved automatically.

Sign-off, usage limits, and tasks that keep failing always wait for you. You can switch at any moment, which also releases questions that are already waiting.

## Usage limits

Jobs use only your subscription. Agents never receive an API key, and a job stops if Claude reports a used-up limit or paid extra usage. It then alerts your phone and waits for you to press Resume, there or in the dashboard. Agents continue the same conversation.

A request already in flight when the limit is reached cannot be recalled. To rule out paid usage completely, turn off extra usage in your Claude account settings.

## Phone alerts

Alerts go through [ntfy](https://ntfy.sh) and never include project details. Create `~/foundry-work/phone.json`, with long random topic names, since anyone who knows a topic can read it:

```json
{ "server": "https://ntfy.sh", "alerts": "<topic your phone follows>", "buttons": "<another random topic>" }
```

`npm run foundry ring` sends a test alert with a Resume button.

## Code rules

Every agent gets `roster/house-rules.md`: ask instead of guessing, fix causes, and write no comments. A gate reads each file with its language's grammar and rejects comments and docstrings. It allows shebangs, licence headers, directives that tools need, and links to outside constraints. Suppressions such as `@ts-ignore` always fail. Foundry's own code passes the same gate.

Builders also get principles from [pstack](https://github.com/cursor/plugins/tree/main/pstack) (MIT), copied into `vendor/pstack` so updates cannot change behaviour unnoticed.

## Change the team

Each file in `roster/` is one person. The header sets the model, effort and pstack skills, and the text sets how they work. Add a file to add a role, and the architect can hire it on the next job.

## Safety

Agents' shell commands run in a sandbox that hides your home folder, including your Claude login, and reaches only package registries and GitHub. File tools are limited to the job's folder. The engine's own checks run in a separate sandbox without a network, except for installing dependencies. The dashboard listens on this computer only and refuses requests from other websites.

Jobs live in `~/foundry-work/<job>`, with the project in `repo` and test evidence in `evidence`.

## Develop

`npm run check` runs the types, the comment gate and the tests.
