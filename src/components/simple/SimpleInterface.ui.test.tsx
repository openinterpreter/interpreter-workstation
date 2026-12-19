import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const client = vi.hoisted(() => ({
  refresh: vi.fn(),
  primaryState: vi.fn(),
  appUrl: vi.fn(),
  appState: vi.fn(),
  setAppState: vi.fn(),
  updateAppState: vi.fn(),
  runtimeError: vi.fn(),
  appUiState: vi.fn(),
  setAppUiState: vi.fn(),
  resolvePath: vi.fn(),
  projects: vi.fn(),
}));
const agentIpc = vi.hoisted(() => ({ start: vi.fn(), onEvent: vi.fn(() => () => {}) }));
const fileIpc = vi.hoisted(() => ({ getPathForFile: vi.fn(), showItemInFolder: vi.fn() }));
const explorerRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("./simpleInterfaceClient", () => ({ simpleInterfaceClient: client }));
vi.mock("../../ipc", () => ({ ...fileIpc, simpleInterfaceAgents: agentIpc }));
vi.mock("../EditorArea", () => ({ EditorArea: ({ filePath }: { filePath: string }) => <div data-testid="canonical-editor">Editor: {filePath}</div> }));
vi.mock("../Explorer", () => ({ Explorer: ({ rootPath, onFileOpen }: { rootPath: string; onFileOpen: (path: string) => void }) => {
  explorerRenders.count++;
  return <button onClick={() => onFileOpen(`${rootPath}/opened.md`)}>Explorer: {rootPath}</button>;
} }));
vi.mock("../../remote/workstationConnection", () => ({
  isWorkstationReadOnly: () => false,
}));

import { SimpleInterface } from "./SimpleInterface";

const status = {
  revision: "compiled-1",
  sourceRevision: "source-1",
  diagnostic: null,
  ready: true,
  runtimeUrl: "http://127.0.0.1:43800",
};

beforeEach(() => {
  explorerRenders.count = 0;
  client.refresh.mockResolvedValue(status);
  client.appUrl.mockResolvedValue(
    "http://127.0.0.1:43800/?windowSessionKey=test-window",
  );
  client.appState.mockResolvedValue({});
  client.setAppState.mockResolvedValue({ success: true });
  client.updateAppState.mockResolvedValue({ success: true });
  client.runtimeError.mockResolvedValue({ success: true });
  client.appUiState.mockResolvedValue({});
  client.setAppUiState.mockResolvedValue({ success: true });
  client.resolvePath.mockResolvedValue({ path: "/project/file.md", name: "file.md", directory: false });
  client.projects.mockResolvedValue({ active: { path: "/project" }, recent: [] });
  fileIpc.getPathForFile.mockReturnValue("");
  fileIpc.showItemInFolder.mockResolvedValue(undefined);
  agentIpc.start.mockResolvedValue({ success: true, result: { completed: true, messages: [] } });
});
afterEach(() => vi.clearAllMocks());

describe("Simple executable interface", () => {
  test("pins state to the initiating Primary and drops a late reply after frame replacement", async () => {
    const a = { key: '["/a","primary-a"]', path: "/a/interface", revision: status.revision };
    const b = { key: '["/b","primary-b"]', path: "/b/interface", revision: "compiled-2" };
    client.refresh.mockResolvedValue({ ...status, primaryFrame: a });
    let finish!: (value: object) => void;
    const pending = new Promise<object>(resolve => { finish = resolve; });
    client.primaryState.mockReturnValueOnce(pending);
    const view = render(<SimpleInterface primaryKey={a.key} />);
    const frame = await screen.findByTitle("Interpreter interface") as HTMLIFrameElement;
    const replies = vi.spyOn(frame.contentWindow!, "postMessage");
    const data = { protocol: "interpreter-interface-v1", type: "state-get", id: "late" };
    const source = frame.contentWindow;
    window.dispatchEvent(new MessageEvent("message", { source, data }));
    expect(client.primaryState).toHaveBeenCalledWith(a, expect.objectContaining({ type: "state-get" }));
    expect(client.appState).not.toHaveBeenCalled();
    client.refresh.mockResolvedValue({ ...status, primaryFrame: b, revision: b.revision });
    view.rerender(<SimpleInterface primaryKey={b.key} />);
    await vi.waitFor(() => expect(screen.getByTitle("Interpreter interface")).not.toBe(frame));
    await act(async () => { finish({ note: "A" }); await pending; });
    window.dispatchEvent(new MessageEvent("message", { source, data: { ...data, type: "ui-state-set", value: {} } }));
    expect(replies).not.toHaveBeenCalledWith(expect.objectContaining({ id: "late" }), expect.anything());
    expect(client.primaryState).toHaveBeenCalledTimes(1);
    expect(client.setAppUiState).not.toHaveBeenCalled();
  });
  test("loads the last compiled React application with working local form events", async () => {
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle(
      "Interpreter interface",
    )) as HTMLIFrameElement;
    expect(frame.src).toContain(
      "127.0.0.1:43800",
    );
    expect(frame.getAttribute("sandbox")?.split(" ").sort()).toEqual(["allow-downloads", "allow-forms", "allow-modals", "allow-same-origin", "allow-scripts"]);
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
  });

  test("refuses raw Goal clear before either host can attribute or seed a message", async () => {
    const onMessage = vi.fn();
    render(<SimpleInterface onMessage={onMessage} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    const reply = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => {});
    const send = (message: string) => window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "send-message", id: "control", message },
      }),
    );
    send(" /GOAL\nclear ");
    expect(onMessage).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({
      id: "control", ok: false, error: expect.stringMatching(/newer goal/i),
    }), "*");
    send("/goal set clear");
    expect(onMessage).toHaveBeenCalledWith("/goal set clear", "interface /project");
  });

  test("routes generated React controls into the durable conversation", async () => {
    const onMessage = vi.fn().mockResolvedValue(undefined);
    render(<SimpleInterface onMessage={onMessage} />);
    const frame = (await screen.findByTitle(
      "Interpreter interface",
    )) as HTMLIFrameElement;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: {
          protocol: "interpreter-interface-v1",
          type: "send-message",
          id: "generated-control-1",
          message: "Use the selected option.",
        },
      }),
    );
    await vi.waitFor(() =>
      expect(onMessage).toHaveBeenCalledWith(
        "Use the selected option.",
        "interface /project",
      ),
    );
  });

  test("mounts canonical Workstation file and folder surfaces and forwards folder opens", async () => {
    client.resolvePath.mockImplementation(async (path: string) => path === "."
      ? { path: "/project", name: "project", directory: true }
      : { path: "/project/note.md", name: "note.md", directory: false });
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "host-view-register", view: { id: "file-1", kind: "file", path: "note.md", rect: { x: 20, y: 30, width: 500, height: 300 } } },
      }));
      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "host-view-register", view: { id: "folder-1", kind: "folder", path: ".", rect: { x: 540, y: 30, width: 300, height: 300 } } },
      }));
    });
    expect(await screen.findByTestId("canonical-editor", {}, { timeout: 5000 })).toHaveTextContent("/project/note.md");
    const explorer = await screen.findByRole("button", { name: "Explorer: /project" });
    const renderCount = explorerRenders.count;
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "host-view-register", view: { id: "folder-1", kind: "folder", path: ".", rect: { x: 550, y: 30, width: 310, height: 300 } } },
      }));
    });
    expect(explorerRenders.count).toBe(renderCount);
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    await act(async () => explorer.click());
    expect(postMessage).toHaveBeenCalledWith({
      protocol: "interpreter-interface-v1",
      type: "host-event",
      name: "file-open:folder-1",
      detail: { path: "/project/opened.md" },
    }, "*");
  });

  test("forwards interface selection and dropped files through the ordinary host bridges", async () => {
    const selection = vi.fn();
    window.addEventListener("selection:changed", selection);
    fileIpc.getPathForFile.mockReturnValue("C:\\Users\\Example\\Desktop\\photo.png");
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: { protocol: "interpreter-interface-v1", type: "selection", text: "selected words", path: "note.md" },
    }));
    expect(selection).toHaveBeenCalledWith(expect.objectContaining({ detail: { type: "text", text: "selected words", source: { type: "file", path: "note.md" } } }));

    const file = new File(["pixels"], "photo.png", { type: "image/png" });
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: { protocol: "interpreter-interface-v1", type: "files-dropped", files: [file], point: { x: 120, y: 80 } },
    }));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      protocol: "interpreter-interface-v1",
      type: "host-event",
      name: "files-dropped",
      detail: { files: [{ name: "photo.png", type: "image/png", size: 6, path: "C:\\Users\\Example\\Desktop\\photo.png" }], point: { x: 120, y: 80 } },
    }), "*");
    window.removeEventListener("selection:changed", selection);
  });

  test("accepts a dropped Windows child path but revokes it when the interface project changes", async () => {
    fileIpc.getPathForFile.mockReturnValue("C:\\Users\\Example\\Desktop\\folder");
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    const dropped = new File(["folder"], "folder", { type: "application/octet-stream" });
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: { protocol: "interpreter-interface-v1", type: "files-dropped", files: [dropped], point: { x: 10, y: 10 } },
    }));
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: { protocol: "interpreter-interface-v1", type: "host-view-register", view: { id: "drop-child", kind: "file", path: "C:\\Users\\Example\\Desktop\\folder\\note.md", rect: { x: 20, y: 30, width: 300, height: 200 } } },
    }));
    expect(await screen.findByTestId("canonical-editor")).toHaveTextContent("folder\\note.md");
    expect(client.resolvePath).not.toHaveBeenCalledWith("C:\\Users\\Example\\Desktop\\folder\\note.md");

    const oldWindow = frame.contentWindow;
    await act(async () => { window.dispatchEvent(new Event("simple-project:changed")); });
    const replacement = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    expect(replacement.contentWindow !== oldWindow).toBe(true);
    window.dispatchEvent(new MessageEvent("message", {
      source: replacement.contentWindow,
      data: { protocol: "interpreter-interface-v1", type: "host-view-register", view: { id: "after-switch", kind: "file", path: "C:\\Users\\Example\\Desktop\\folder\\other.md", rect: { x: 20, y: 30, width: 300, height: 200 } } },
    }));
    await vi.waitFor(() => expect(client.resolvePath).toHaveBeenCalledWith("C:\\Users\\Example\\Desktop\\folder\\other.md"));
  });

  test("routes key-level persistent state updates without a lossy host read-modify-write", async () => {
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: { protocol: "interpreter-interface-v1", type: "state-update", id: "state-1", key: "notes", value: "kept" },
    }));
    await vi.waitFor(() => expect(client.updateAppState).toHaveBeenCalledWith("notes", "kept"));
  });

  test("runs a focused interface agent through IPC without creating a second message protocol", async () => {
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    window.dispatchEvent(new MessageEvent("message", {
      source: frame.contentWindow,
      data: {
        protocol: "interpreter-interface-v1",
        type: "run-agent",
        id: "research-request-1",
        value: { runId: "research-1", message: "Find the relevant file." },
      },
    }));
    await vi.waitFor(() => expect(agentIpc.start).toHaveBeenCalledWith({
      runId: "research-1",
      message: "Find the relevant file.",
      system: undefined,
      timeoutMs: undefined,
    }));
  });

  test("forwards generated-interface interaction so an open drawer can collapse", async () => {
    const onInteraction = vi.fn();
    window.addEventListener("simple-interface:interaction", onInteraction);
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle(
      "Interpreter interface",
    )) as HTMLIFrameElement;
    window.dispatchEvent(
      new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "interaction" },
      }),
    );
    expect(onInteraction).toHaveBeenCalledOnce();
    frame.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(onInteraction).toHaveBeenCalledTimes(2);
    window.removeEventListener("simple-interface:interaction", onInteraction);
  });

  test("does not trust a raw App.jsx-shaped process log without compiler provenance", async () => {
    client.refresh.mockResolvedValue({
      ...status,
      sourceRevision: "broken-source",
      diagnostic: "App.jsx:4: Unexpected token",
    });
    render(<SimpleInterface onMessage={() => {}} />);
    expect(await screen.findByTitle("Interpreter interface")).toBeTruthy();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The interface could not load. Check the project setup and try again.",
    );
    expect(screen.getByRole("status")).not.toHaveTextContent("App.jsx:4");
  });

  test.each([undefined, 'hostile/unknown'])('fails closed when the server category is %s', async (problemKind) => {
    client.refresh.mockResolvedValue({ ...status, ready: false, runtimeUrl: null,
      diagnostic: 'Failed to compile /private/alice token=secret', problemKind });
    render(<SimpleInterface onMessage={() => {}} />);
    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent('The interface could not load. Check the project setup and try again.');
    expect(notice).not.toHaveTextContent(/Fix the latest edit|Next.js will refresh|alice|secret/);
  });

  test('a pre-bridge compile-like log does not falsely claim the HTTP server failed to start', async () => {
    client.refresh.mockResolvedValue({ ...status, ready: false, runtimeUrl: null,
      diagnostic: 'App.jsx:4: Unexpected token; Failed to compile', problemKind: 'project-start' });
    render(<SimpleInterface onMessage={() => {}} />);
    const notice = await screen.findByRole('status');
    expect(notice).toHaveTextContent('The interface could not load. Check the project setup and try again.');
    expect(notice).not.toHaveTextContent(/project server could not start|Fix the latest edit|App\.jsx/);
  });

  test.each([
    ["bundled-runtime-missing", "Reinstall or update Interpreter"],
    ["bundled-runtime-incompatible", "Install an Interpreter build for this computer"],
    ["dependency-install", "Check the project dependencies"],
    ["project-start", "The interface could not load"],
  ])("distinguishes %s without exposing error details", async (problemKind, advice) => {
    client.refresh.mockResolvedValue({ ...status, ready: false, runtimeUrl: null, diagnostic: "/private/alice token=secret", problemKind });
    render(<SimpleInterface onMessage={() => {}} />);
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(advice);
    expect(notice).not.toHaveTextContent(/alice|secret|latest edit/);
  });

  test("a client request failure never claims that project code needs fixing", async () => {
    client.refresh.mockRejectedValue(new Error("/private/alice token=secret"));
    render(<SimpleInterface onMessage={() => {}} />);
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("Could not check the interface project");
    expect(notice).not.toHaveTextContent(/alice|secret|latest edit/);
  });

  test("a generated runtime error is redacted but remains a project-code action", async ({ onTestFinished }) => {
    // The next successful background refresh clears the runtime error.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => { vi.useRealTimers(); });
    render(<SimpleInterface onMessage={() => {}} />);
    const frame = (await screen.findByTitle("Interpreter interface")) as HTMLIFrameElement;
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "runtime-error", message: "App.jsx:4: token=secret /private/alice" },
      }));
    });
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("Fix the interface project's code");
    expect(notice).not.toHaveTextContent(/alice|secret/);
  });

  test("reloads a frame whose interface never reports ready, a bounded number of times", async () => {
    vi.useFakeTimers();
    render(<SimpleInterface onMessage={() => {}} />);
    await act(async () => {
      await Promise.resolve();
    });
    const firstFrame = screen.getByTitle("Interpreter interface") as HTMLIFrameElement;
    // A failed or stalled first load never runs the bridge, so no ready arrives.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    const secondFrame = screen.getByTitle("Interpreter interface") as HTMLIFrameElement;
    expect(screen.getAllByTitle("Interpreter interface")).toHaveLength(1);
    expect(secondFrame).not.toBe(firstFrame);
    expect(secondFrame.src).toBe(firstFrame.src);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    const thirdFrame = screen.getByTitle("Interpreter interface");
    expect(thirdFrame).not.toBe(secondFrame);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByTitle("Interpreter interface")).toBe(thirdFrame);
    vi.useRealTimers();
  });

  test("keeps a frame whose interface reported ready", async () => {
    vi.useFakeTimers();
    render(<SimpleInterface onMessage={() => {}} />);
    await act(async () => {
      await Promise.resolve();
    });
    const frame = screen.getByTitle("Interpreter interface") as HTMLIFrameElement;
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", {
        source: frame.contentWindow,
        data: { protocol: "interpreter-interface-v1", type: "ready" },
      }));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByTitle("Interpreter interface")).toBe(frame);
    vi.useRealTimers();
  });

  test("keeps one stable iframe while Next Fast Refresh updates source", async () => {
    vi.useFakeTimers();
    client.refresh
      .mockResolvedValueOnce(status)
      .mockResolvedValue({
        ...status,
        sourceRevision: "source-2",
      });
    render(<SimpleInterface onMessage={() => {}} />);
    await act(async () => {
      await Promise.resolve();
    });
    const initialFrame = screen.getByTitle("Interpreter interface") as HTMLIFrameElement;
    expect(initialFrame.src).toContain("127.0.0.1:43800");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    const promotedFrames = screen.getAllByTitle("Interpreter interface");
    expect(promotedFrames).toHaveLength(1);
    expect(promotedFrames[0]).toBe(initialFrame);
    expect((promotedFrames[0] as HTMLIFrameElement).src).toContain("127.0.0.1:43800");
    vi.useRealTimers();
  });
});
