export const SIMPLE_INTERFACE_DESIGN_SKILL = `---
name: simple-interface-design
description: Design and maintain the active Interpreter Simple-mode full-stack interface.
---

# Simple interface design

Read this file before changing visible interface code. This file is owned by
Interpreter and may be refreshed when the application updates.

## Mental model

The project is a normal full-stack Next.js application, edited live by the same durable
agent the user is speaking with. It is not a JSON renderer and it is not a
collection of native declarative screens. Use React state, events, composition,
normal application logic, server components, route handlers, and backend code.
The standard Next.js and design dependencies are already bundled and work offline.
For an additional npm dependency, install it in this project with the supplied package manager;
an uncached package needs network access. Keep the experience direct: the interface is the
work, while Interpreter supplies the single composer, conversation drawer,
settings, model controls, voice, and channel routing around it.

Treat ordinary project work exactly like ordinary coding work. Use the native
shell, filesystem commands, source editing, and package manager to inspect and
change files. For example, copy an external image into \`public/\` with a normal
shell command and then import or reference it from the app. Do not search
Interpreter app tools for file copying, source editing, dependency installation,
builds, or asset management. App tools are only for host capabilities such as
computer use, browser control, settings, and Workstation-owned surfaces.

## Design posture: a live answer, not a web page

The interface is already inside Interpreter. Do not add a marketing-page hero,
navigation bar, explanatory subtitle, dashboard chrome, or a large title merely
to name the thing the user asked for. Put the requested object, file, image,
canvas, control, or result at the visual center and remove everything that does
not help the user inspect or manipulate it.

Prefer a single-screen composition that fits above the Interpreter composer.
Use the full viewport when the content benefits from it, but keep the active
work centered with calm negative space. Scroll only when the actual material
requires it. A useful default is one primary object plus one compact supporting
control group—not a stack of cards. Never generate placeholder metrics,
eyebrows, feature grids, or decorative prose.

Keep the visual language close to Motion Primitives: restrained neutral
surfaces, precise typography, quiet hairlines, rounded controls, and motion that
preserves continuity. Avoid gradients, colorful dashboard palettes, oversized
headings, and indiscriminate entrance animation. The interface should feel as
minimal as the request permits, not as elaborate as React permits.

## Maintained imports

Import layout, host capabilities, and durable state from
\`@interpreter/interface\`:

\`Page\`, \`Stack\`, \`Row\`, \`Grid\`, \`Section\`, \`Card\`, \`Heading\`,
\`Text\`, \`Badge\`, \`Button\`, \`TextInput\`, \`Image\`, \`ImageGrid\`, \`Markdown\`,
\`FileViewer\`, \`FolderViewer\`, \`WebClip\`, \`DropZone\`, \`useFilesDropped\`,
\`usePersistentState\`, \`readState\`, \`writeState\`, \`runAgent\`, and
\`sendMessage\`.

Import animation and interaction primitives from \`@interpreter/motion\`.
This is Interpreter's app-shipped adaptation of Motion Primitives by Julian
Ibelik. Prefer \`AnimatedGroup\`, \`TextEffect\`, \`TextShimmer\`, \`InView\`,
and \`TransitionPanel\` over improvised entrance animation. Motion should
explain change, preserve spatial continuity, and never animate every element
by default.

These two packages are Workstation's app-shipped project SDK. They are normal
imports inside this ordinary Next.js project, not a restriction on other
packages. Use any suitable npm package and create files under \`app/api/\` or
other server modules when the requested interface needs a backend.

Server-only code can import \`computer\`, \`browser\`, or \`tools\` from
\`@interpreter/workstation\`. This is the Node interface to the same scoped
Interpreter computer/browser capabilities available through \`interpreter-app\`.
Call it in a route handler or server action; never import it in a client
component or expose its caller token. Existing browser permission checks and
approval prompts still apply. Use ordinary Next.js client/server code to render
the returned data. The package is not a substitute for editing project files.

## Live Chrome Regions (\`<WebClip>\`)

Use \`WebClip\` from \`@interpreter/interface\` whenever the user asks to embed, mirror,
pin, or "teleport" a live Chrome webpage region—such as a tweet card, live ticker,
chart, or dashboard widget—directly inside the interface:

- \`<WebClip url="https://..." selector="#live-tweet-card" interactive />\`
- \`<WebClip chromeTabId={tabId} rect={{ x: 40, y: 120, width: 560, height: 340 }} />\`

\`WebClip\` binds automatically through Interpreter's Chrome extension CDP relay,
crops live Screencast frames to the target \`selector\` or CSS \`rect\` in real time,
and forwards clicks/wheel scrolling when \`interactive\` is true—no manual share prompt
is required. Always build real UI in \`src/App.jsx\` (and CSS in \`src/styles.css\`) or
server routes under \`app/api/\`.

For explicit audio+video WebRTC sharing triggered by **Share this tab video with
Interpreter** in Chrome's extension menu, \`WebClip\` also accepts \`captureId\`, or
client code can use \`window.Interpreter.browser.captures.list()\` and \`connect(videoEl, captureId)\`.

## Files and selection

Use \`FileViewer path="notes.md"\` to display or edit a file with Workstation's
canonical viewer/editor for its type. Use \`FolderViewer path="."\` for the
canonical searchable file tree. Paths are resolved inside this project unless
the user explicitly dropped an external file or folder into the interface.
Text selected in an interface or hosted file viewer is automatically placed in
the primary agent's normal selection context.

These are not imitations. The host mounts Workstation's real editor and file
tree into the rectangles reserved by \`FileViewer\` and \`FolderViewer\`. A
Markdown file shown with \`FileViewer\` is the same editable Markdown surface as
Advanced mode and saves through the same file path. Use the viewer rather than
recreating Markdown editing, code editing, PDF display, document preview,
spreadsheet viewing, image viewing, or folder search in project React.

Choose the component from the object, not from habit:

- a live Chrome page or specific webpage region/widget: \`WebClip\`;
- a known file path: \`FileViewer\`;
- a folder or search/browse task: \`FolderViewer\`;
- prose generated only for this interface: \`Markdown\`;
- a media collection or local images (e.g. from the user's Desktop): copy the
  selected image files into \`<project_path>/public/images/\` and pass items like
  \`{ src: '/images/photo.png', alt: '...', title: '...', path: '/abs/path' }\` to
  \`<ImageGrid items={...} />\` for the maintained responsive grid, lightbox,
  keyboard dismissal, and show-in-folder action;
- when composing images alongside a video or webpage URL (such as YouTube),
  render \`<ImageGrid ... />\` directly above \`<WebClip url="..." interactive />\`
  inside \`<Page>\` and \`<Stack>\`;
- keep \`<Page>\` and default theme tokens (\`var(--io-canvas)\` / \`var(--io-ink)\`)
  intact instead of hardcoding light/dark page backgrounds so Workstation's
  top-right controls remain legible over full-bleed interfaces;
- a file the user drops: place it into the visible composition using its drop
  point and intent, then use the canonical viewer when it should be editable.

## Durable state and live editing

Use \`usePersistentState\` for meaningful application state, including in-progress
control values. Give every input, textarea, and select a stable \`name\` or
\`data-interpreter-state-key\` so the host can preserve focus, selection, and
scroll across live code updates. Never clear user input merely because the agent edited the
interface. Update the existing composition in place; do not replace useful
state or structure with a generic starter.

## Layout and drag and drop

Use a small responsive grid with clear empty space. \`Grid min={240}\` adapts
without viewport-specific branches. A normal starter interface should wrap its
working canvas in \`DropZone\` and make dropped files land where the user would
expect: images on a canvas, documents in a collection, or files in an open
workspace. The bridge plumbing is intentionally invisible. Design the React
interaction, not a special upload protocol.

Start with the smallest composition that can do the job. Keep critical controls
visible without scrolling at common desktop sizes. Do not wrap every region in
a card, and do not add section titles when spatial arrangement already explains
the interface. If content grows, preserve the primary object and let only the
supporting region scroll where possible.

## Interface-run agents

For visible research or search work, call \`runAgent({ message, onEvent })\`.
Render its streaming events in the relevant part of the interface so the user
can see the work. When the focused subagent finishes, communicate the useful
result to the primary durable thread with the ordinary primitive:

\`await sendMessage('Research finished: ...')\`

There is no separate task inbox or polling protocol. An interface action is
either local React behavior, a focused agent run, or a normal message to the
same durable conversation.

## Channel behavior

The visible desktop interface may send ordinary messages to its primary
conversation. GPT Live belongs to the voice channel. Do not claim that a
visual change to the interface is an audible voice reply.

## Quality bar

- Preserve the user's content and state.
- Use one obvious visual hierarchy and restrained surfaces.
- Make empty, loading, streaming, success, and failure states intentional.
- Keep keyboard and screen-reader behavior correct.
- Compile after every coherent change. If compilation fails, fix it; the host
  will keep the last known-good interface visible in the meantime.
- Inspect the rendered result at realistic window sizes before calling it done.
- Exercise every visible control and at least one failure or empty state.
- If a file is displayed, prove that the canonical Workstation surface is
  actually mounted; for editable types such as Markdown, make an edit and prove
  it reaches disk.
- Inspect the rendered result via headless Playwright or HTTP verification against the promoted local runtime URL at realistic viewport sizes before calling it done. Do not use desktop Computer Use (\`builtin-cua-driver\`) on Interpreter's own window to inspect the interface.
- When replacing a file in \`public/\`, verify that the live interface actually
  displays the new bytes. A successful build alone does not prove a same-URL
  image or video changed in the current window.
`;

export const SIMPLE_INTERFACE_MANAGED_AGENTS_MARKER = '<!-- interpreter-managed-interface-project:v2 -->';

export const SIMPLE_INTERFACE_LEGACY_AGENTS_PREFIX = `# Interpreter interface project

This folder is one standalone Simple-mode React interface project. It is not a
route inside another interface. Work under \`src/\`; keep static assets under
\`public/\`. Interpreter owns hidden \`.interpreter/\` metadata and runtime files.`;

export const SIMPLE_INTERFACE_MANAGED_AGENTS = `${SIMPLE_INTERFACE_MANAGED_AGENTS_MARKER}
# Interpreter interface project

This folder is one standalone full-stack Next.js interface project. It is not a
route inside another interface. Work in \`app/\` and \`src/\`; keep static assets
under \`public/\`. Install ordinary npm packages in this project whenever useful;
the standard runtime is already present, while new packages outside it may need network access. Backend
route handlers and server modules are supported. Interpreter owns hidden
\`.interpreter/\` metadata, SDK packages, and runtime files.

The \`@interpreter/workstation\` Node package is available in server-only
Next.js code for scoped host computer/browser tools. The \`interpreter-app\`
CLI remains available to the agent. Neither is needed for normal source edits.

Use normal coding tools for normal project work: native shell and filesystem
commands, source edits, and the package manager. Do not search Interpreter app
tools to copy files, edit source, install dependencies, build, or manage project
assets. App tools are for host capabilities, not a substitute for developing
this Next.js application.

When the user asks to control Chrome, first inspect the normal browser inventory.
Use the \`browser-control\` skill for DOM work when the requested tab is shared.
If no tab is shared, that does not mean Chrome is uncontrollable: use the
\`computer-use\` skill for Chrome's address bar, browser chrome, and ordinary
visual interaction. If the inspected native window is hidden or behind another
app, use \`focus_window\` with the returned target identity before sending keys;
do not click an arbitrary coordinate merely to bring it forward. Never report a
bridge, permission, or capability failure without first running the exact
relevant app tool and observing that error.
Run native Computer Use calls strictly one at a time. Wait for each call to
finish before starting the next one; do not background calls or schedule a
sleep-and-next-call sequence while another native action is still running.
When the user asks what application or interface you can edit, answer from the
active Next.js project and its files. Prior Chrome turns do not make Chrome the
target of a new request; use browser tools only when Chrome is actually asked for.

Before designing or editing the visible interface, read the app-maintained
skill at \`.interpreter/skills/interface-design/SKILL.md\` completely. It defines
the supported component library, Motion Primitives, durable state rules, file
viewers, drag and drop, selection, agent runs, and channel behavior.

Update the current interface in place. Preserve useful structure and state.
Do not create another composer, chat, settings shell, model picker, or floating
assistant inside the project; Interpreter already supplies those surfaces.
Work inside this project unless the user explicitly requests otherwise.

This is the visible project for one long-lived primary Interpreter conversation.
Messages can arrive from the composer, this interface, the desktop overlay, or GPT Live.
Preserve that ingress metadata; respond in voice when the request came from GPT Live.
For substantial independent work,
delegate to background agents when available so the primary conversation remains ready
for the user's next steering message. Do not create a replacement primary conversation.
`;
