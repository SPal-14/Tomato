import { validationError } from '../../lib/errors.js';

export async function registerSupportRoutes(app, { auth, support }) {
  app.post('/api/support/ask', async (request) => {
    const actor = auth.requireUser(request);
    return support.answer({ actor, body: request.body });
  });
}

export async function registerOpsRoutes(app, { auth, ops }) {
  app.get('/api/ops/delays', async (request) => {
    auth.requireUser(request, { roles: ['admin'] });
    const limitRaw = request.query?.limit;
    let limit = 50;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw validationError([{ field: 'limit', message: 'must be an integer between 1 and 200' }]);
      }
    }
    const includeAll = ['1', 'true', 'yes'].includes(String(request.query?.include_all || '').toLowerCase());
    return ops.delays({ limit, includeAll });
  });

  app.get('/api/ops/overview', async (request) => {
    auth.requireUser(request, { roles: ['admin'] });
    return ops.overview();
  });

  app.get('/api/ops/surge', async (request) => {
    auth.requireUser(request, { roles: ['admin'] });
    return { cells: await ops.surgeCells() };
  });
}
