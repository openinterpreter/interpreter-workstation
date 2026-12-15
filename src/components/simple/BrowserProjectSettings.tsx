import { useEffect, useState } from 'react';
import type { BrowserProjectHost } from '../../browser-project/host';
import type { BrowserProjectFiles } from '../../browser-project/workspace';

type Directory = Awaited<ReturnType<NonNullable<BrowserProjectFiles['inspect']>>>;

function FilePreview({ directory, name }: { directory: Directory; name: string }) {
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    let current = true;
    void directory.readText(name).then(
      content => { if (current) setText(content); },
      () => { if (current) setText(null); },
    );
    return () => { current = false; };
  }, [directory, name]);

  if (text === undefined) return <p role="status">Reading file…</p>;
  if (text === null) return <p role="alert">File unavailable. Refresh the project to try again.</p>;
  return <pre aria-label={name} className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-foreground/[0.04] p-3 text-ui-xs">
    {text || 'Empty file'}
  </pre>;
}

/** Inspect the current session's files, never a desktop folder or a project inferred from a URL. */
export function BrowserProjectSettings({ host, workspacePath }: {
  host: BrowserProjectHost;
  workspacePath: string;
}) {
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    host: BrowserProjectHost; revision: number; directory: Directory | null;
  }>();
  const [selected, setSelected] = useState<string | null>(null);
  const matches = workspacePath === host.workspacePath && workspacePath === `browser-project:${host.session.projectId}`;
  const inspect = host.projectFiles.inspect;
  useEffect(() => {
    setSelected(null);
    if (!matches || !inspect) return;
    let current = true;
    void inspect(workspacePath).then(
      directory => { if (current) setSnapshot({ host, revision, directory }); },
      () => { if (current) setSnapshot({ host, revision, directory: null }); },
    );
    return () => { current = false; };
  }, [host, inspect, matches, revision, workspacePath]);

  const directory = snapshot?.host === host && snapshot.revision === revision ? snapshot.directory : undefined;
  return <section className="mb-7" aria-labelledby="simple-interface-heading">
    <div className="flex items-center justify-between gap-3">
      <h2 id="simple-interface-heading" className="font-medium text-ui-sm">Browser project</h2>
      {matches && inspect && <button type="button" onClick={() => setRevision(value => value + 1)}
        className="rounded-full px-3 py-1 text-ui-sm hover:bg-foreground/[0.06]">Refresh files</button>}
    </div>
    {!matches || !inspect || directory === null ? <p role="alert">Project files unavailable.</p>
      : !directory ? <p role="status">Reading project…</p>
      : <>
        <p className="mb-2 truncate text-ui-sm text-muted-foreground">{host.session.projectId}</p>
        {!directory.names.length ? <p className="text-ui-sm">No project files yet.</p>
          : <div className="max-h-32 overflow-y-auto" role="group" aria-label="Project files (read-only)">
            {directory.names.map(name => <button type="button" key={name}
              className="block w-full truncate rounded-md px-2 py-1 text-left text-ui-sm hover:bg-foreground/[0.06] aria-pressed:bg-foreground/[0.08]"
              title={name} aria-pressed={selected === name}
              onClick={() => setSelected(selected === name ? null : name)}>{name}</button>)}
          </div>}
        {selected && <FilePreview key={selected} directory={directory} name={selected} />}
      </>}
  </section>;
}
