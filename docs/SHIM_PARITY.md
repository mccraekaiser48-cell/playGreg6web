# Shim parity with an outside Series X layer

What an outside compatibility layer implements that this runtime does not, measured rather than
estimated. Regenerate any time with:

```
python tools/gdk_parity_report.py --anyxboxx <path to a LooperSalty/AnyXboxX checkout>
```

The tool reads names and counts only — our `docs/imports_required.md`,
`runtime/os/shim_exports.cpp`, the provider's documented slot table, and the outside layer's
public `gdk_api_table.inc` / `served_interfaces.inc`. It never copies outside code, and its output
contains no game bytes.

## The import surface is already complete

`python tools/check_import_coverage.py` is the authority: **474/587 imports shimmed, 113/587
handled by guest recompilation, 0 missing (100 % boot coverage)**. There is no GDK, kernel or
DirectStorage import to port in. The parity question is therefore about *interfaces the title
reaches through `QueryApiImpl`* (161 one-per-API wrappers, 322 call sites), not about imports.

## Interface pairs

| | This runtime | AnyXboxX |
|---|---|---|
| (provider, iid) pairs served | 29 documented | 26 |
| GDK functions named | 322 published exports + 303 named in `runtime/` | 397 in their table |

Pairs both sides serve: 14. Pairs this runtime serves that they do not: 15.

Pairs they serve and this runtime does not (12, 2026-11-30):

- `01acd177/01acd177`, `01acd177/079415e3`, `01acd177/26f3c674`, `01acd177/5131d685`,
  `01acd177/eb9bf948` — extra XUser interfaces (profile, gamertag, …).
- `0651aae2/014d1cc3`, `0651aae2/0651aae2` — XInvite (session invites).
- `0dd112ac/5c48dedf`, `0dd112ac/60b09f4e` — extra XStore interfaces (licences/entitlements).
- `7f0fe8b8/2e4f76fe` — XActivation (protocol activation).
- `95fd18d2/026b010c` — XProtocol (custom protocols).
- `8ca467f7/8ca467f7` — XError.

None of these is on the offline single-player boot path: invites, activation and protocols need
services, and the store/licence ones are owner decisions that must not invent ownership
([HARD_STOPS.md](HARD_STOPS.md)). They stay unimplemented on purpose, not by omission.

## What is worth taking from an outside layer

Not code — evidence. In descending value:

1. **Slot → function identification** for the pairs above, if a future title path needs one.
2. **Shader/descriptor edge cases** from their RDNA2 work, used as a differential oracle for
   `shaders/` (compare on synthetic fixtures, never on game shaders).
3. **DirectStorage/BCPack semantics** (their texture crate) as a cross-check for
   [BCPACK.md](BCPACK.md) behaviour. Our own detile/BCPack paths stay the implementation.

Their whole approach runs the title's x64 natively on Windows; ours is a Wasm64 recompiler plus
WebGPU. Porting their runtime wholesale would replace the fast static recompiler with a native
process (or a slow interpreted core) and is out of scope by design.
