import Interface from 'forest-express';
import utils from './schema';

/**
 * Inject scope filters into params.
 * This ensure that records which are out of scope for a given user won't be included in the
 * resulting chart.
 */
export default async function getScopedParams(params, model, user) {
  const requestFilters = params.filters || (params.filter && JSON.stringify(params.filter));
  const collectionName = utils.getModelName(model);
  const scopedFilters = await Interface.scopeManager
    .appendScopeForUser(requestFilters, user, collectionName);
  const scopeFilters = await Interface.scopeManager
    .appendScopeForUser(undefined, user, collectionName);

  // `filters` keeps both, so a reader that does not tell them apart still applies the scope.
  return {
    ...params, filters: scopedFilters, requestFilters, scopeFilters, scopeKeptApart: true,
  };
}
