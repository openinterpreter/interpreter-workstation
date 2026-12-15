import type { BrowserProjectHost } from '../../browser-project/host';
import { useBrowserFilePreview, useBrowserProjectFiles, type Directory } from '../../hooks/useBrowserProjectFiles';

function FilePreview({ directory, name }: { directory: Directory; name: string }) {
  const text = useBrowserFilePreview(directory, name);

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
  const { directory, available, selected, setSelected, refresh } = useBrowserProjectFiles(host, workspacePath);
  return <section className="mb-7" aria-labelledby="simple-interface-heading">
    <div className="flex items-center justify-between gap-3">
      <h2 id="simple-interface-heading" className="font-medium text-ui-sm">Browser project</h2>
      {available && <button type="button" onClick={refresh}
        className="rounded-full px-3 py-1 text-ui-sm hover:bg-foreground/[0.06]">Refresh files</button>}
    </div>
    {!available || directory === null ? <p role="alert">Project files unavailable.</p>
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
