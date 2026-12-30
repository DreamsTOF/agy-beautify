import { createRoot } from 'react-dom/client';
import { App } from './App.js';

const container = document.getElementById('root');

if (container) {
  createRoot(container).render(<App />);
} else {
  console.error('[agy-beautify] sidebar root container #root was not found.');
}
