import { startSimpleWeb } from './main';

const root = document.getElementById('root')!;
void startSimpleWeb(root).catch(error => {
  const alert = document.createElement('p');
  alert.role = 'alert';
  alert.textContent = error instanceof Error ? error.message : 'Cannot open the local project.';
  root.replaceChildren(alert);
});
