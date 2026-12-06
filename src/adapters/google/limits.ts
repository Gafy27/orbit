import { z } from 'zod';

// P9.1 D4. Google's product facts, read from this one schema, shared by the Drive, Gmail and Sheets modules. The defaults are
// the values the adapter takes; code reads `limits` and names no number.
export const limits = z
  .strictObject({
    drive_files_per_batch: z.number().int().positive().default(100), // a batch carries at most this many files
    drive_transfer_timeout_ms: z.number().int().positive().default(10 * 60_000), // one file download may take this long
    drive_floor_seconds: z.number().int().nonnegative().default(1), // the shortest gap between scheduled runs
    gmail_page_size: z.number().int().positive().default(500), // messages.list's largest page
    gmail_messages_per_batch: z.number().int().positive().default(100), // a batch carries at most this many messages
    // One request per message, every run (full refresh): a faster schedule would spend the mailbox's quota on re-reads.
    gmail_floor_seconds: z.number().int().nonnegative().default(60),
    sheets_pace_ms: z.number().int().nonnegative().default(1_000), // the Sheets read quota is per minute; one a second stays inside it
  })
  .parse({});
