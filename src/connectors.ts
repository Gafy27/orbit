import type { Connector } from './connector.ts';
import { merged } from './adapters/index.ts';

// D1: connectors come from the adapters (P9.1 D2). A job's `connector:` must be a key of this object, and config validation
// reads it, so adding an API is one new entry in one adapter.
export const CONNECTORS: Record<string, Connector> = merged('connectors');
