#!/usr/bin/env python3
"""GDK / kernel / DirectStorage shim parity report for playgta6web.

Answers one question with evidence: *what does an outside Series X layer implement that this
runtime does not?* It reads our own surfaces plus an optional checkout of another layer
(`LooperSalty/AnyXboxX` is the supported one) and reports, per function:

- whether the title imports it (`docs/imports_required.md`, sanitized PE64 report),
- whether this runtime publishes it (the `PG6_SHIM_EXPORTS` table in
  `runtime/os/shim_exports.cpp`) or mentions it anywhere under `runtime/`,
- whether the outside layer serves it (`runtime/xgameruntime/gdk_api_table.inc` and
  `served_interfaces.inc`).

Only names and counts are read: no game bytes, no outside source code, no host paths in the
output. The comparison is what a clean-room port is planned from, so it never copies code.

Usage:
    python tools/gdk_parity_report.py [--anyxboxx <checkout>] [--json] [--top 25]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any, Iterable

DEFAULT_REPO_ROOT = Path(__file__).resolve().parent.parent
IMPORTS_REQUIRED_REL = "docs/imports_required.md"
SHIM_EXPORTS_REL = "runtime/os/shim_exports.cpp"
RUNTIME_DIRS: tuple[str, ...] = ("runtime",)

AX_GDK_TABLE_REL = "runtime/xgameruntime/gdk_api_table.inc"
AX_SERVED_REL = "runtime/xgameruntime/served_interfaces.inc"

# Import rows are `| kind | `Symbol` | hint ... |`. Requiring the backticks skips the header row
# and the separator row, which have no quoted symbol.
# Import rows are `| name | `Symbol` | hint ... |` (or `ordinal`). Only the `## Imports` section
# is read: the report's other tables quote values that are not imported symbols.
_IMPORT_ROW_RE = re.compile(r"^\|\s*(?:name|ordinal)\s*\|\s*`([^`]+)`\s*\|", re.M)
_SHIM_ROW_RE = re.compile(r'E\(\s*[A-Za-z0-9_]+\s*,\s*"([^"]+)"\s*,')
_AX_GDK_RE = re.compile(r"ANYXBOXX_GDK_API\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,")
_AX_SERVED_RE = re.compile(
    r'ANYXBOXX_SERVED_INTERFACE\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"'
)
# The provider does not spell GUIDs in full: its header documents them as `{073b7dcb-...}` for a
# provider and `{01acd177-...}/{cef4fac0-...}` for a (provider, iid) pair. Compare the 8-hex
# prefix, which is unique across the GDK provider set.
_RUNTIME_PAIR_RE = re.compile(
    r"\{([0-9a-f]{8})-[0-9a-f]{0,4}[^}]*\}/\s*\{([0-9a-f]{8})-", re.I
)
_PROVIDER_HINT_REL = "runtime/os/xgameruntime_provider.cpp"
_AX_GUID_PREFIX_RE = re.compile(r"^([0-9a-f]{8})", re.I)
_XAPI_RE = re.compile(r"\b(X[A-Z][A-Za-z0-9_]{2,})\b")


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def parse_imports(repo_root: Path) -> set[str]:
    path = repo_root / IMPORTS_REQUIRED_REL
    if not path.is_file():
        raise SystemExit(f"missing {IMPORTS_REQUIRED_REL}")
    text = _read(path)
    start = text.find("## Imports")
    if start >= 0:
        body = text[start:]
        end = body.find("\n## ", len("## Imports"))
        if end >= 0:
            body = body[:end]
        text = body
    names = (m.group(1).strip() for m in _IMPORT_ROW_RE.finditer(text))
    # Ordinal rows quote a hint (`#1`) rather than a symbol.
    return {name for name in names if re.match(r"^[A-Za-z_?@$]", name)}


def parse_shim_exports(repo_root: Path) -> set[str]:
    path = repo_root / SHIM_EXPORTS_REL
    if not path.is_file():
        raise SystemExit(f"missing {SHIM_EXPORTS_REL}")
    return set(_SHIM_ROW_RE.findall(_read(path)))


def parse_runtime_mentions(repo_root: Path) -> set[str]:
    """Every GDK-style `X...` identifier named anywhere in the runtime sources."""
    names: set[str] = set()
    for rel in RUNTIME_DIRS:
        for path in (repo_root / rel).rglob("*"):
            if path.suffix.lower() not in {".h", ".hpp", ".c", ".cc", ".cpp", ".inc"}:
                continue
            try:
                names.update(_XAPI_RE.findall(_read(path)))
            except OSError:
                continue
    return names


def parse_runtime_interfaces(repo_root: Path) -> dict[str, Any]:
    """The (provider, iid) pairs this runtime serves, from the provider's documented slot table."""
    path = repo_root / _PROVIDER_HINT_REL
    if not path.is_file():
        return {"pairs": set(), "providers": set()}
    text = _read(path)
    pairs = {(a.lower(), b.lower()) for a, b in _RUNTIME_PAIR_RE.findall(text)}
    providers = set()
    for match in re.finditer(r"\{([0-9a-f]{8})-[^}]*\}", text, re.I):
        providers.add(match.group(1).lower())
    # A provider documented on its own (`{073b7dcb-...} XAsync/XTaskQueue`) serves its own
    # interface in the GDK, where provider and iid are the same GUID.
    for prefix in providers:
        if not any(prefix == a for a, _b in pairs):
            pairs.add((prefix, prefix))
    return {"pairs": pairs, "providers": providers}


def parse_anyxboxx(checkout: Path) -> dict[str, Any]:
    gdk_path = checkout / AX_GDK_TABLE_REL
    served_path = checkout / AX_SERVED_REL
    if not gdk_path.is_file():
        raise SystemExit(
            f"{checkout} does not look like an AnyXboxX checkout (no {AX_GDK_TABLE_REL})"
        )
    gdk = set(_AX_GDK_RE.findall(_read(gdk_path)))
    served_pairs = _AX_SERVED_RE.findall(_read(served_path)) if served_path.is_file() else []
    pair_prefixes = set()
    for _obj, provider, iid in served_pairs:
        p = _AX_GUID_PREFIX_RE.match(provider)
        i = _AX_GUID_PREFIX_RE.match(iid)
        if p and i:
            pair_prefixes.add((p.group(1).lower(), i.group(1).lower()))
    return {
        "gdk_functions": gdk,
        "served_objects": sorted({obj for obj, _provider, _iid in served_pairs}),
        "served_pairs_total": len(served_pairs),
        "served_pair_prefixes": pair_prefixes,
    }


def build_report(repo_root: Path, anyxboxx: Path | None) -> dict[str, Any]:
    imports = parse_imports(repo_root)
    exports = parse_shim_exports(repo_root)
    mentions = parse_runtime_mentions(repo_root)
    interfaces = parse_runtime_interfaces(repo_root)
    report: dict[str, Any] = {
        "imports_total": len(imports),
        "shim_exports_total": len(exports),
        "runtime_gdk_mentions_total": len(mentions),
        "served_interface_pairs": sorted(f"{a}/{b}" for a, b in interfaces["pairs"]),
        "served_providers": sorted(interfaces["providers"]),
        "imports_published": sorted(imports & exports),
        "imports_not_published": sorted(imports - exports),
    }
    if anyxboxx is None:
        report["anyxboxx"] = None
        return report

    ax = parse_anyxboxx(anyxboxx)
    gdk: set[str] = ax["gdk_functions"]
    their_pairs = ax["served_pair_prefixes"]
    our_pairs = interfaces["pairs"]
    report["anyxboxx"] = {
        "gdk_functions_total": len(gdk),
        "served_interface_pairs": ax["served_pairs_total"],
        "served_objects": ax["served_objects"],
        "interface_pairs_they_serve_we_do_not": sorted(
            f"{a}/{b}" for a, b in their_pairs - our_pairs
        ),
        "interface_pairs_we_serve_they_do_not": sorted(
            f"{a}/{b}" for a, b in our_pairs - their_pairs
        ),
        "interface_pairs_both_serve": len(their_pairs & our_pairs),
        # The only true port candidates: they serve it, we never name it.
        "served_by_them_missing_here": sorted(gdk - mentions - exports),
        # They serve it and the title imports it: highest value first.
        "served_by_them_imported_here": sorted(gdk & imports),
        "imported_here_not_in_their_table": sorted(imports - gdk),
    }
    return report


def _print_text(report: dict[str, Any], top: int) -> None:
    print("playgta6web GDK shim parity report")
    print("=" * 62)
    print(f"Title imports (docs/imports_required.md) : {report['imports_total']}")
    print(f"Published shim exports                    : {report['shim_exports_total']}")
    print(f"GDK-style names mentioned under runtime/  : {report['runtime_gdk_mentions_total']}")
    print(f"(provider, iid) pairs served here         : {len(report['served_interface_pairs'])}")
    missing = report["imports_not_published"]
    print(f"Imports with no published export          : {len(missing)}")
    if missing:
        for name in missing[:top]:
            print(f"  - {name}")
        if len(missing) > top:
            print(f"  ... and {len(missing) - top} more")

    ax = report.get("anyxboxx")
    if not ax:
        print("\nNo outside checkout given (--anyxboxx <path>): outside comparison skipped.")
        return
    print("\nOutside layer (AnyXboxX, public API tables only)")
    print("-" * 62)
    print(f"GDK functions in their table              : {ax['gdk_functions_total']}")
    print(f"Interface pairs they serve themselves     : {ax['served_interface_pairs']}")
    print(f"Objects behind those pairs                : {', '.join(ax['served_objects'])}")
    pairs_only_theirs = ax["interface_pairs_they_serve_we_do_not"]
    print(f"Pairs both sides serve                    : {ax['interface_pairs_both_serve']}")
    print(f"Pairs they serve, this runtime does not   : {len(pairs_only_theirs)}")
    for name in pairs_only_theirs[:top]:
        print(f"  - {name}")
    print(
        "Pairs this runtime serves, they do not   : "
        f"{len(ax['interface_pairs_we_serve_they_do_not'])}"
    )

    only_theirs = ax["served_by_them_missing_here"]
    print(f"\nNames they serve, never named here        : {len(only_theirs)}")
    for name in only_theirs[:top]:
        print(f"  - {name}")
    if len(only_theirs) > top:
        print(f"  ... and {len(only_theirs) - top} more")
    # The title does not import GDK functions: it binds 161 QueryApiImpl wrappers, so the
    # (provider, iid) pair list above is the axis that matters, not symbol names.
    print("\nNote: the title reaches the GDK through QueryApiImpl wrappers, not DLL imports.")


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo-root", default=str(DEFAULT_REPO_ROOT))
    parser.add_argument(
        "--anyxboxx",
        default="",
        help="Path to a LooperSalty/AnyXboxX checkout (read for its public API tables only).",
    )
    parser.add_argument("--json", action="store_true", help="Machine-readable output.")
    parser.add_argument("--top", type=int, default=25, help="Rows per list in text output.")
    args = parser.parse_args(list(argv) if argv is not None else None)

    repo_root = Path(args.repo_root).resolve()
    checkout = Path(args.anyxboxx).resolve() if args.anyxboxx else None
    report = build_report(repo_root, checkout)
    if args.json:
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        _print_text(report, max(0, args.top))
    return 0


if __name__ == "__main__":
    sys.exit(main())
