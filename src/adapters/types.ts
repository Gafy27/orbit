import type { Connector } from '../connector.ts';
import type { DestinationConnector } from '../destination.ts';
import type { ProviderAdapter } from '../providers.ts';
import type { SourceConnector } from '../source.ts';

// P9.1 D2. What one product contributes to Orbit. The core reads this shape and nothing product-specific. Type-only imports
// from the core: an adapter may import core helpers, but the core never imports an adapter except through index.ts.
export interface Adapter {
  // The product's name: its folder under src/adapters/, and the key of its OAuth provider (D6, D7).
  readonly name: string;
  destinations?: Record<string, DestinationConnector>;
  sources?: Record<string, SourceConnector>;
  connectors?: Record<string, Connector>;
  provider?: ProviderAdapter;
}
