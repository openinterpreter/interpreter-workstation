# Capabilities

A capability is something the model can do beyond answering: work with
documents, operate desktop apps, use the person's Chrome, change settings, talk
to a paired phone. This page says who tells the model about it, when, and in
which file. It covers the whole project: the OIX engine, Workstation, the phone
app, the browser extension and the native drivers.

## The rule

**A capability is a skill. Its folder is the only place that describes it to a
model.**

If a model does not know that it can do something, the fix is in that folder.
Never add a sentence about a capability to a prompt.

## How it fits together

```mermaid
flowchart TD
  F["Capability folder<br/>SKILL.md, capability.json, references/"]
  H["Host: Workstation, phone app, CLI<br/>which ones work here, right now?"]
  E["OIX engine<br/>shows the list, keeps it small, opens guides"]
  M["Model"]
  T["Tool: interpreter-app<br/>asks the person, runs, explains errors"]
  D["Driver: extension, desktop driver, phone<br/>does the action"]
  F --> H --> E --> M
  M -- "first call" --> T --> D
  T -- "result, with the guide on first use" --> M
```

## Who owns what

| Part | Owns | Never |
| --- | --- | --- |
| Capability folder | Every word about the capability, its owner, its test request | Text about other capabilities |
| Host (Workstation, phone app) | Shipping the folders, the availability check, tools and permissions | A list of capabilities written by hand |
| OIX engine | Finding skills, the list and its size limit, updates during a chat, opening guides, differences between harnesses | The name of a host capability |
| Tool | The permission question, and errors that say what to do next | Long explanations |
| Driver or extension | Doing the action | Text for the model |

Every capability has one named owner in `capability.json`. The owner fixes it
when a model does not find it, whichever part the cause is in.

## Three levels of detail

| Level | When the model sees it | Content | Limit |
| --- | --- | --- | --- |
| 1. List | Always | Name and description from `SKILL.md` | 40 words each |
| 2. Guide | When the task needs it | The body of `SKILL.md` | 8 KB |
| 3. Details | When the guide points there | `references/`, `scripts/`, `--help` of one tool | None |

**The description must work alone.** It says what the person might ask for, in
the person's words, and ends with the first command. A model that reads nothing
else can still start:

> Operate desktop apps on this computer: open, read, click, type. Start with
> `interpreter-app tools builtin-cua-driver list_apps`.

**First use brings the guide.** Small models rarely open a guide on their own.
When a tool of a capability is called and the guide has not been read in this
chat, `interpreter-app` puts the guide in front of the result, once. So the first
command in the description must be safe to run without knowing more.

## The folder

```text
resources/codex-skills/computer-use/
  SKILL.md          name, description, guide
  SKILL.win32.md    only if Windows needs other commands
  capability.json   facts for the app and the tests
  references/       details
```

```json
{
  "owner": "cua",
  "platforms": ["darwin", "win32"],
  "tools": ["builtin-cua-driver"],
  "permission": "computer-use",
  "unavailable": "Desktop control is not available on this system yet.",
  "try": "Open the calculator and add 7 and 5."
}
```

Most capabilities need no code to be switched on or off. When platform and tools
are not enough, for example when a helper must be installed, add one function in
`server/capabilities/<name>.ts` that returns `available` or the reason.

## When a capability cannot be used

- Not available on this system: it is not in the list. The `unavailable` sentence
  is passed on, so the model can tell the person why.
- Available, but not set up or not allowed yet: it is in the list. The tool asks
  the person, or answers with the next step.
- It changes during a chat: the host tells the engine and the engine updates the
  list. Never write availability into the fixed part of a prompt.

## Every surface gets the same list

Advanced, Simple, helper agents, the phone app and the CLI get the list from the
engine. Voice uses a model outside the engine, so it builds the same list from
the same folders with one shared function. No surface has its own wording.

The fixed instructions of a harness (`simple-v1`, `advanced-v1`) hold behavior
only, such as tone, asking first and how to finish. They hold no capability, so
the prepared prefix for local models stays the same when a capability changes.

## What fails the build

1. A group of tools that belongs to no capability folder.
2. A capability without an owner, a description or a `try` request.
3. The name or a command of a capability in a prompt file.
4. A description or guide over its limit.
5. An available capability that is missing from the list of any surface.

Before a release, the `try` request of every capability runs once with a small
local model and once with ChatGPT, in plain words, without naming a tool.

## Adding a capability

1. Make the folder. Write the description as if the model reads nothing else.
2. Add the tool and its permission.
3. Run the `try` request with a small local model. If it does not find the
   capability, change the description, not a prompt.

## Where we are

This is the target. Until a row says done, the old text still counts.

| Step | Status |
| --- | --- |
| Use the engine's list. Workstation sets `skills.include_instructions` to `false` and writes its own | Open |
| `interpreter-app` adds the guide on first use | Open |
| Chrome moves into its folder | Open |
| Computer use moves into its folder | Open |
| Documents, audio, settings, interfaces move, one at a time | Open |
| Voice builds its list from the folders | Open |
| No capability text in `simple-v1` and `advanced-v1` | Open |
| The five build checks | Open |

Move one capability at a time and delete its old text in the same change. Never
keep both.
