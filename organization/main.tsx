import { createRoot } from 'react-dom/client';
import '../src/index.css';
import { OrganizationPortal } from '../src/components/settings/OrganizationPortal';

createRoot(document.getElementById('root')!).render(<OrganizationPortal />);
