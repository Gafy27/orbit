import { parseTokens, refusalOf, type ProviderAdapter } from '../../oauth.ts';

// The provider half of the Notion adapter: a public integration, OAuth 2.0 with a client secret (P4.4, P6.9).

// ---- Notion (public integration, OAuth 2.0 with a client secret; developers.notion.com) ---------------------------------

const NOTION = {
  authorize: 'https://api.notion.com/v1/oauth/authorize',
  token: 'https://api.notion.com/v1/oauth/token',
};

export const notionProvider: ProviderAdapter = {
  pkce: false, // B-11: Notion's pages read do not describe PKCE, so none is sent
  publicScopes: [], // Notion has no scopes
  authorize({ client, redirect, state }) {
    const url = new URL(NOTION.authorize);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      owner: 'user', // the person chooses the pages they share
      state,
    }).toString();
    return url;
  },
  tokenRequest(client, grant) {
    const body = 'refresh_token' in grant
      ? { grant_type: 'refresh_token', refresh_token: grant.refresh_token }
      : { grant_type: 'authorization_code', code: grant.code, redirect_uri: grant.redirect };
    return {
      url: NOTION.token,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${client.id}:${client.secret ?? ''}`).toString('base64')}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'manual',
      },
    };
  },
  parse: parseTokens,
  refusal: refusalOf,
  async subject(_http, tokens) {
    return tokens.subject === undefined
      ? { ok: false, reason: 'the reply names no workspace' }
      : { ok: true, value: tokens.subject };
  },
  // P9.1 D3: Notion's token request is authenticated with the client secret, and Notion takes no scopes.
  check: (c) => [
    ...(c.client_secret_env === undefined ? [{ path: 'client_secret_env', message: 'a notion integration needs client_secret_env: its token request is authenticated with it' }] : []),
    ...(c.scopes.length > 0 ? [{ path: 'scopes', message: 'notion has no scopes: the person chooses the pages at consent' }] : []),
  ],
};

