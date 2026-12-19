import { jsTsProvider } from './js-ts/index.mjs';

const providers = [];

export function registerProvider(provider) {
  if (!provider || !provider.id) {
    throw new Error('Provider must define an id');
  }
  const idx = providers.findIndex((p) => p.id === provider.id);
  if (idx >= 0) providers[idx] = provider;
  else providers.push(provider);
}

export function listProviders() {
  return [...providers];
}

export function getProvidersForProject(projectDir, opts = {}) {
  const active = providers.filter((p) => {
    try {
      return Boolean(p.detect(projectDir, opts));
    } catch {
      return false;
    }
  });
  return active;
}

registerProvider(jsTsProvider);
