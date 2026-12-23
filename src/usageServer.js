// Isolated operations target. Reuse Wallet routes and authentication without starting workers.
'use strict';
const express = require('express');
const cors = require('cors');
const { protectOps } = require('./middlewares/opsAuthMiddleware');
const { getUsage } = require('./controllers/opsAppUsage');
const { appUsage } = require('./routes/appUsage');
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use('/api/app/usage', appUsage());
app.use('/api/ops/app-usage', cors({
  origin: 'https://admin.datadance.ai', methods: ['GET'],
  allowedHeaders: ['Authorization', 'Content-Type'],
}), protectOps);
app.get('/api/ops/app-usage', getUsage);
app.use((_err, _req, res, _next) => res.sendStatus(503));
if (require.main === module) {
  if (!process.env.DATABASE_URL || !process.env.JWT_SECRET) throw Error('Missing runtime configuration');
  app.listen(8093);
}
module.exports = app;
