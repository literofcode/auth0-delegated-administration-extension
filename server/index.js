import path from 'path';
import morgan from 'morgan';
import Express from 'express';
import bodyParser from 'body-parser';
import * as tools from '../vendor/auth0-extension-tools';

import hooks from './routes/hooks';
import meta from './routes/meta';
import htmlRoute, { assetRoute } from './routes/html';
import ccpApi from './ccp/routes';
import config from './lib/config';
import logger from './lib/logger';

// CCP fork of the Delegated Administration Extension.
//
// The stock DAE's screens and API (/api/users, /api/connections, the dashboard
// admin login, hooks scripts...) are removed: they list and change any user
// with no application scoping. What's left of the stock extension is the
// install and uninstall hooks, /meta, and the webtask plumbing.
export default function (cfg, storageProvider) {
  config.setProvider(cfg);

  // Kept for the extension runtime's storage contract, though the CCP routes
  // don't store anything.
  storageProvider // eslint-disable-line no-unused-expressions
    ? new tools.WebtaskStorageContext(storageProvider, { force: 1 })
    : new tools.FileStorageContext(path.join(__dirname, './data.json'), { mergeWrites: true });

  const app = new Express();
  app.use((req, res, next) => {
    if (req.webtaskContext) {
      config.setProvider(tools.configProvider.fromWebtaskContext(req.webtaskContext));
    }
    next();
  });
  app.use(morgan(':method :url :status :response-time ms - :res[content-length]', {
    stream: logger.stream
  }));
  app.use(bodyParser.json({ limit: '32kb' }));

  app.use('/api/ccp', ccpApi());
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use('/app', assetRoute(), (req, res) => res.sendStatus(404));
  app.use('/meta', meta());
  app.use('/.extensions', hooks());

  // Every other GET is a screen.
  app.get('*', htmlRoute());

  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    logger.log('error', err && err.stack ? err.stack : String(err));
    res.status(500).json({ error: 'Something went wrong' });
  });
  return app;
}
