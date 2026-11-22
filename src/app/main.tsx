import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ensurePdfJsWorker } from './pdfjs-setup.ts';
import { App } from './App.tsx';
import './styles.css';

ensurePdfJsWorker();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
