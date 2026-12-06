import { gdriveSettings, gdriveSource, type GdriveConfig } from './gdrive.ts';
import { gmailSettings, gmailSource } from './gmail.ts';
import { limits } from './limits.ts';
import { googleProvider } from './provider.ts';
import { sheets } from './sheets.ts';

// P9.1 D1. Google is one adapter: its Drive and Gmail sources, the Sheets connector and its OAuth provider share one folder.
export const adapter = {
  name: 'google',
  sources: {
    gdrive: {
      settings: gdriveSettings,
      floorSeconds: limits.drive_floor_seconds,
      accepts: () => ['google'],
      label: () => 'a Drive or Gmail source',
      localRefusal: (cfg: GdriveConfig) => (cfg.picked ? 'picked needs a hosted account (acct_)' : undefined),
      open: gdriveSource,
    },
    // One request per message, every run (full refresh): a faster schedule would spend the mailbox's quota on re-reads.
    gmail: { settings: gmailSettings, floorSeconds: limits.gmail_floor_seconds, accepts: () => ['google'], label: () => 'a Drive or Gmail source', open: gmailSource },
  },
  connectors: { sheets },
  provider: googleProvider,
};
