import type { Connector } from './connector.ts';
import { firecrawl } from './connectors/firecrawl.ts';

// D1: connectors are compiled in and named here. A job's `connector:` must be a key of this object, and config
// validation reads it, so adding an API is one new entry. Notion (P4.4) arrives as the next entry.
export const CONNECTORS: Record<string, Connector> = { firecrawl };
