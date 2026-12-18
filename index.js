// Entry point. Vercel imports the Express app from this file's default export.
// Run directly (npm start) it also listens on a port and serves the page itself.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import app from './server/app.js';

if (!process.env.VERCEL) {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const local = express();
  // Same response headers Vercel adds (vercel.json), so the page behaves the same locally.
  const { headers } = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  local.use((_req, res, next) => { for (const h of headers[0].headers) res.set(h.key, h.value); next(); });
  local.use(app);
  local.use(express.static(path.join(root, 'public')));
  const port = Number(process.env.PORT || 3000);
  local.listen(port, () => console.log(`Revere Books running at http://localhost:${port}`));
}

export default app;
