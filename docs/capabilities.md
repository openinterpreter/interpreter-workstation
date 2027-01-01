# Capabilities

A capability is something the model can do beyond answering: work with
documents, operate desktop apps, use the person's Chrome, change settings, talk
to a paired phone. This page says who tells the model about it, when, and how
the model uses it. It covers Workstation, the phone app, the browser extension
and the native drivers. The engine's part is small and is in its own repository.

The measure is simple: **a small local model must manage it.** If a small model
gets lost, the design is wrong, not the model.

## We follow the standard

Nothing here is our own invention. Use the standard first, and change this page
only with evidence.

| Practice | Source |
| --- | --- |
| A capability is a skill: a folder with `SKILL.md`, and the model sees name and description first | [Agent Skills](https://agentskills.io), [Codex](https://learn.chatgpt.com/docs/build-skills) |
| The list stays small. Codex gives it 2% of the context window | [Codex](https://learn.chatgpt.com/docs/build-skills) |
| Do not hope that the model opens a skill. In one published test it did not in 56% of the cases, and a short index that was always present did best | [Vercel](https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals) |
| The command line hands out its own guide, so guide and version always match | [agent-browser](https://agent-browser.dev/skills) |
| Few tools with clear names, short results, errors that show the right call, and real tasks as tests | [Anthropic](https://www.anthropic.com/engineering/writing-tools-for-agents) |
| Search for tools when there are many, instead of loading all of them | [Anthropic](https://www.anthropic.com/engineering/advanced-tool-use) |

## The path for the model

Everything goes through the shell, with one command: `interpreter-app`.

```mermaid
flowchart TD
  L["In context, always<br/>one line per capability, with its first command"]
  G["interpreter-app chrome<br/>prints the guide"]
  A["interpreter-app chrome read --tab 2<br/>does one thing"]
  N["Result, and the next command to run"]
  L --> G --> A --> N --> A
  L -. "also fine, the guide then comes with the first result" .-> A
```

1. `interpreter-app` alone prints the same list that is in context.
2. `interpreter-app <capability>` prints the guide. It is the text of `SKILL.md`.
   `--help` prints the same.
3. `interpreter-app <capability> <action> --name value` does one thing.

A model that forgets everything can always go back to step 1.

### Rules for the command line

- **Plain flags, no JSON.** `interpreter-app desktop click --app Calculator
  --element 12`. Quoting JSON in a shell is where small models fail most. JSON
  stays possible for programs.
- **The same command everywhere.** `interpreter-app` is on the `PATH` in every
  shell that we start, also in PowerShell. No path variables in any guide.
- **Every result ends with the next step**, as a command that can be copied.
- **Every error says what to run instead**, with the values that the model gave.
  A wrong name lists the closest right ones.
- **Short results.** A long one is cut, says so, and prints the command for the
  next part.
- **Never wait for a keyboard.** Permission questions go to the person in the
  app. The command waits and says what the person answered.
- **Exit code 0 only when it worked.**
- **Pictures** are saved to a file, and the result says how to open it.

## Who owns what

| Part | Owns | Never |
| --- | --- | --- |
| Skill folder | Every word about the capability, its owner, its test requests | Text about other capabilities |
| Workstation, phone app | Shipping the folders, the availability check, the command line, permissions | A list of capabilities written by hand |
| Engine | The list and its size limit, updates during a chat, the same list for every harness | The name of something only Workstation can do |
| Driver or extension | Doing the action | Text for the model |

Every capability has one named owner. The owner fixes it when a model does not
find it, whichever part the cause is in.

## The folder

```text
resources/codex-skills/use-chrome/
  SKILL.md          name, description, guide
  capability.json   facts for the app and the tests
  references/       details that the guide points to
```

- **The name says the task**, because some Codex versions show only names:
  `use-chrome`, `control-desktop-apps`, `edit-spreadsheets`.
- **The description must work alone**, in at most 40 words. It starts with what a
  person would ask for and ends with the first command:

  > Read, click and type in the person's open Google Chrome. Start with
  > `interpreter-app chrome tabs`.

- **The guide has at most 8 KB.** The usual case comes first, as commands to copy.
  Everything else goes into `references/`.
- `capability.json` holds the owner, the systems, the tools, the permission, a
  sentence for systems where it is not available, and the test requests.

If a model has not read the guide when it runs the first action, the command
prints it together with the result, once per chat. So the first command in the
description must be safe to run without knowing more.

## One way to do a thing

Two skills for the same task confuse every model. Workstation brings its own
Chrome and desktop control, with permissions and a Stop button. In Workstation
they are the only ones in the list.

Interpreter Code in a terminal has no Workstation beside it. There, two small
skills point to [agent-browser](https://github.com/vercel-labs/agent-browser) for
web pages and [Cua Driver](https://github.com/trycua/cua) for desktop apps. Both
tools hand out their own guide, so our skill only says when to use them and how
to get them. It asks the person before an install, uses a fixed version with a
checksum, and never pipes a download into a shell. Workstation switches these two
off.

Connected services can bring hundreds of tools. They are not in the list. One
line says that they exist, and `interpreter-app find "send an email"` returns the
few that fit, each with a command to copy.

## When a capability cannot be used

- Not on this system: it is not in the list. The sentence from `capability.json`
  is passed on, so that the model can tell the person why.
- Not set up or not allowed yet: it is in the list. The command asks the person,
  or says what to do.
- It changes during a chat: the list is updated. Availability never goes into the
  fixed part of a prompt.

## Every surface gets the same list

Advanced, Simple, helper agents, the phone app and the terminal get the list from
the engine. Voice uses a model outside the engine, so it builds the same list
from the same folders with one shared function. No surface has its own wording.

The fixed instructions of a harness hold behavior only, such as tone, asking
first and how to finish. They name no capability.

## How we know that it works

Each capability has ten requests in plain words, as people type them, without
naming a tool. Three of them are kept aside and never used for tuning. They run
against the real app with the built-in 4B model, one larger local model and
ChatGPT. We record: found the capability, finished the task, number of commands,
errors on the way.

- The small model finds the right capability in 9 of 10.
- No request ends because of quoting, a path or a missing command.
- When a request fails, change the description, the guide or the command. Never
  add a sentence to a prompt.

Run a capability again only when its folder, its commands or the list changed.

**The build fails** when a tool group has no folder, a folder has no owner,
description or requests, a prompt file names a capability, a text is over its
limit, or a surface misses an available capability.

## Where we are

This is the target. Until a row says done, the old text still counts.

| Step | Status |
| --- | --- |
| The engine shows the list in every harness, with descriptions. Workstation stops writing its own (`skills.include_instructions`) | Open |
| `interpreter-app` prints the list and the guides, and takes plain flags | Open |
| `interpreter-app` is on the `PATH` in PowerShell | Open |
| Next step in every result, the right command in every error | Open |
| Chrome moved to this design | Open |
| Desktop apps moved | Open |
| Documents, audio, settings, interfaces moved, one at a time | Open |
| The two terminal skills in Interpreter Code, off in Workstation | Open |
| Voice builds its list from the folders | Open |
| The ten requests per capability, and the build checks | Open |

Move one capability at a time and delete its old text in the same change. Never
keep both.
