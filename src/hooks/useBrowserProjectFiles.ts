import { useEffect, useState } from 'react';
import type { BrowserProjectHost } from '../browser-project/host';
import type { BrowserProjectFiles } from '../browser-project/workspace';

export type Directory = Awaited<ReturnType<NonNullable<BrowserProjectFiles['inspect']>>>;

export function useBrowserFilePreview(directory: Directory, name: string) {
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    let current = true;
    void directory.readText(name).then(
      content => { if (current) setText(content); },
      () => { if (current) setText(null); },
    );
    return () => { current = false; };
  }, [directory, name]);
  return text;
}

export function useBrowserProjectFiles(host: BrowserProjectHost, workspacePath: string) {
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
  return { directory, available: matches && !!inspect, selected, setSelected,
    refresh: () => setRevision(value => value + 1) };
}
