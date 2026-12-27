# Copy and writing style

These rules apply to UI strings, documentation, tests, comments, commit messages and generated copy.

- Always use the normal ASCII hyphen-minus `-` (U+002D). Do not use em dashes (U+2014), en dashes (U+2013), horizontal bars (U+2015) or minus signs (U+2212) as punctuation or ranges.
  - Write `Files - direct to each client` instead of using a long dash.
  - Write `0-10%` instead of an en-dash range.
- Keep UI copy short, direct and honest. Do not claim anonymity, "no metadata ever" or "unlimited clients".
- State the limits plainly: direct connections reveal IP addresses, the host approves every client, up to 20 clients can share one link while the host stays open, and unsupported metadata formats need explicit confirmation.
- Use "client" for a receiving browser in multi-client host UI; use "guest" only where the protocol or internal API requires it.
- The product name is **P2PTransfer**. Use `p2ptransfer` for machine-readable names, paths and protocol namespaces, and `P2PTRANSFER_*` for environment variables. Do not abbreviate the product name.
