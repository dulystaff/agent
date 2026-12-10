import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { httpApi } from './api';
import { App } from './App';
import { AppProvider } from './store';

createRoot(document.getElementById('root')!).render(<StrictMode><AppProvider api={httpApi()}><App /></AppProvider></StrictMode>);
