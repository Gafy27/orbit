import { z } from 'zod';
import { safeJson } from '../../error.ts';
import { call, parseTokens, refusalOf, type ProviderAdapter } from '../../oauth.ts';
import { pickerPage } from './picker.ts';

// The provider half of the Google adapter: OAuth 2.0 against Google's endpoints, and the Picker (P6.9).

// ---- Google (the Drive API's OAuth 2.0 endpoints, RFC 6749; Google's web-server and installed-app pages) ------------

const GOOGLE = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  // Drive's permission id is stable for a person and needs no `openid` scope (P6.8 D8 mentions the alternative).
  about: 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,permissionId)',
  // A grant with only Gmail scopes cannot call Drive's about. Gmail's profile names the mailbox, the subject of a mail grant.
  profile: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
  // A grant with only Sheets scopes (plus openid and userinfo.email) names the account from OpenID Connect's userinfo.
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
};
const userinfoReply = z.object({ sub: z.string().min(1), email: z.string().min(1) });
const aboutReply = z.object({ user: z.object({ emailAddress: z.string().min(1), permissionId: z.string().min(1) }) });
const profileReply = z.object({ emailAddress: z.string().min(1) });
const isGmailScope = (s: string): boolean => s.startsWith('https://www.googleapis.com/auth/gmail.');
const isDriveScope = (s: string): boolean => s.startsWith('https://www.googleapis.com/auth/drive');

export const googleProvider: ProviderAdapter = {
  pkce: true,
  revoke: (refreshToken) => ({
    url: 'https://oauth2.googleapis.com/revoke',
    init: { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: refreshToken }).toString() },
  }),
  publicScopes: ['https://www.googleapis.com/auth/drive.file'], // non-sensitive: the app reads only the files a person picked
  authorize({ client, redirect, scopes, state, challenge }) {
    const url = new URL(GOOGLE.authorize);
    url.search = new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: 'code',
      scope: scopes.join(' '),
      state,
      access_type: 'offline', // B-10: asked for explicitly, so a refresh token comes back
      prompt: 'consent', // B-12: forced on every consent, including a reconnect, until a test says it is not needed
      ...(challenge === undefined ? {} : { code_challenge: challenge, code_challenge_method: 'S256' }),
    }).toString();
    return url;
  },
  tokenRequest(client, grant) {
    const params: Record<string, string> =
      'refresh_token' in grant
        ? { grant_type: 'refresh_token', refresh_token: grant.refresh_token }
        : {
            grant_type: 'authorization_code',
            code: grant.code,
            redirect_uri: grant.redirect,
            ...(grant.verifier === undefined ? {} : { code_verifier: grant.verifier }),
          };
    const body = new URLSearchParams({ client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), ...params });
    return {
      url: GOOGLE.token,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: body.toString(),
        redirect: 'manual',
      },
    };
  },
  parse: parseTokens,
  refusal: refusalOf,
  async subject(http, tokens, scopes) {
    const mailOnly = scopes.some(isGmailScope) && !scopes.some(isDriveScope);
    const driveOrMail = scopes.some(isGmailScope) || scopes.some(isDriveScope);
    return call(
      http,
      'account lookup',
      driveOrMail ? (mailOnly ? GOOGLE.profile : GOOGLE.about) : GOOGLE.userinfo,
      { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'application/json' }, redirect: 'manual' },
      (text) => {
        if (!driveOrMail) {
          const r = userinfoReply.safeParse(safeJson(text));
          return r.success ? { id: r.data.sub, label: r.data.email } : undefined;
        }
        // The mailbox address is the subject of a mail grant: Gmail has no permission id to offer.
        if (mailOnly) {
          const r = profileReply.safeParse(safeJson(text));
          return r.success ? { id: r.data.emailAddress, label: r.data.emailAddress } : undefined;
        }
        const r = aboutReply.safeParse(safeJson(text));
        return r.success ? { id: r.data.user.permissionId, label: r.data.user.emailAddress } : undefined;
      },
      refusalOf,
    );
  },
  // P9.1 D3, P6.9 D1: a google integration names at least one scope, and the Picker needs the Cloud project number.
  check: (c) => (c.scopes.length === 0 ? [{ path: 'scopes', message: 'a google integration names at least one scope' }] : []),
  picker: { appId: z.string().regex(/^\d+$/, 'the Google Cloud project number'), page: pickerPage },
};

