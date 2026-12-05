import { z } from 'zod';
import { selection } from './vault.ts';

// P6.9 D5. The one page Orbit serves to a browser: Google's Picker, run with the user's short-lived access token so the token
// never reaches the host. The page posts the picked ids back to its own address and follows the reply to the host's return URL.

const PICKER_SCRIPT = 'https://apis.google.com/js/api.js';

export const pickBody = z.strictObject({ ids: selection });
export const PICK_BODY_MAX = 64 * 1024;

// The page's data travels as JSON in an inert script element, with "<" escaped so no value can end the element.
const inert = (data: unknown) => JSON.stringify(data).replace(/</g, '\\u003c');

export function pickerPage(cfg: { token: string; key: string; appId: string }): string {
  return `<!doctype html>
<meta charset="utf-8">
<title>Choose files</title>
<script type="application/json" id="cfg">${inert(cfg)}</script>
<script src="${PICKER_SCRIPT}"></script>
<script>
  const cfg = JSON.parse(document.getElementById('cfg').textContent);
  const finish = async (ids) => {
    const r = await fetch(location.pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
    document.body.textContent = r.ok ? 'Done.' : 'Something went wrong. Start again from the application.';
    if (r.ok) location.assign((await r.json()).to);
  };
  gapi.load('picker', () =>
    new google.picker.PickerBuilder()
      .addView(google.picker.ViewId.DOCS)
      .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(cfg.token)
      .setDeveloperKey(cfg.key)
      .setAppId(cfg.appId)
      .setCallback((d) => {
        if (d.action === 'picked') finish(d.docs.map((f) => f.id));
        else if (d.action === 'cancel') finish([]);
      })
      .build()
      .setVisible(true));
</script>
`;
}
