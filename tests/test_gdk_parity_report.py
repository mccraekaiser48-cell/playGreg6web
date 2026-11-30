import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

TOOLS = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(TOOLS))
import gdk_parity_report  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[1]

IMPORTS_MD = """\
# PE64 Inspection Report

### `xgameruntime.dll` (3 symbols)

| Kind | Symbol | Hint / Ordinal |
| --- | --- | --- |
| name | `XUserAddAsync` | hint `0x0011` |
| name | `QueryApiImpl` | hint `0x0001` |
| name | `XErrorReport` | hint `0x0002` |
"""

SHIM_EXPORTS_CPP = """\
#define PG6_SHIM_EXPORTS(E) \\
    E(XGR, "QueryApiImpl", pg6_gdk_query_api_impl) \\
    E(XGR, "XErrorReport", pg6_gdk_error_report)
const Pg6ShimExport kTable[] = {PG6_SHIM_EXPORTS(PG6_SHIM_ENTRY)};
"""

PROVIDER_CPP = """\
//   {073b7dcb-...} XAsync/XTaskQueue: s3 XAsyncGetStatus(2) h
//   {01acd177-...}/{cef4fac0-...} XUser extension: s3 XUserGetGamertag(5) m.
//   {704c3f58-...}/{1bfff3af-...} XGameSave: s3 InitializeProvider(4) h,
"""

AX_GDK_INC = """\
ANYXBOXX_GDK_API(XAsyncGetStatus, "073B7DCB-1FCF-4030-94BE-E3C9EB623428", "073B7DCB-1FCF-4030-94BE-E3C9EB623428", 3)
ANYXBOXX_GDK_API(XUserGetGamertag, "01ACD177-91F9-4763-A38E-CCBB55CE32E0", "CEF4FAC0-7676-4A94-A119-4C43F9EB5B74", 3)
ANYXBOXX_GDK_API(XInviteSendAsync, "0651AAE2-4012-4077-BF84-8B9097090E2C", "0651AAE2-4012-4077-BF84-8B9097090E2C", 4)
ANYXBOXX_GDK_API(XGameSaveCreateContainer, "704C3F58-E629-4CC2-B197-30511B996FE2", "1BFFF3AF-F14A-40A3-8E35-9ADA906593F9", 16)
"""

AX_SERVED_INC = """\
ANYXBOXX_SERVED_INTERFACE(TaskQueueInterface, "073B7DCB-1FCF-4030-94BE-E3C9EB623428", "073B7DCB-1FCF-4030-94BE-E3C9EB623428")
ANYXBOXX_SERVED_INTERFACE(UserInterface, "01ACD177-91F9-4763-A38E-CCBB55CE32E0", "CEF4FAC0-7676-4A94-A119-4C43F9EB5B74")
ANYXBOXX_SERVED_INTERFACE(InviteInterface, "0651AAE2-4012-4077-BF84-8B9097090E2C", "0651AAE2-4012-4077-BF84-8B9097090E2C")
ANYXBOXX_SERVED_INTERFACE(GameSaveInterface, "704C3F58-E629-4CC2-B197-30511B996FE2", "1BFFF3AF-F14A-40A3-8E35-9ADA906593F9")
"""


class ParityReportTests(unittest.TestCase):
    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.root = Path(self._t.name) / "repo"
        (self.root / "docs").mkdir(parents=True)
        (self.root / "runtime" / "os").mkdir(parents=True)
        (self.root / "docs" / "imports_required.md").write_text(IMPORTS_MD, encoding="utf-8")
        (self.root / "runtime" / "os" / "shim_exports.cpp").write_text(
            SHIM_EXPORTS_CPP, encoding="utf-8"
        )
        (self.root / "runtime" / "os" / "xgameruntime_provider.cpp").write_text(
            PROVIDER_CPP, encoding="utf-8"
        )
        self.ax = Path(self._t.name) / "ax"
        (self.ax / "runtime" / "xgameruntime").mkdir(parents=True)
        (self.ax / "runtime" / "xgameruntime" / "gdk_api_table.inc").write_text(
            AX_GDK_INC, encoding="utf-8"
        )
        (self.ax / "runtime" / "xgameruntime" / "served_interfaces.inc").write_text(
            AX_SERVED_INC, encoding="utf-8"
        )

    def tearDown(self):
        self._t.cleanup()

    def test_import_and_export_parsing(self):
        imports = gdk_parity_report.parse_imports(self.root)
        exports = gdk_parity_report.parse_shim_exports(self.root)
        self.assertEqual(imports, {"XUserAddAsync", "QueryApiImpl", "XErrorReport"})
        self.assertEqual(exports, {"QueryApiImpl", "XErrorReport"})

    def test_reports_an_import_without_an_export(self):
        report = gdk_parity_report.build_report(self.root, None)
        self.assertIsNone(report["anyxboxx"])
        self.assertEqual(report["imports_not_published"], ["XUserAddAsync"])

    def test_interface_pairs_and_outside_only_pairs(self):
        report = gdk_parity_report.build_report(self.root, self.ax)
        ax = report["anyxboxx"]
        self.assertEqual(ax["gdk_functions_total"], 4)
        self.assertEqual(ax["served_interface_pairs"], 4)
        # Our provider documents the XAsync provider on its own (self pair), XUser and XGameSave
        # as real pairs, so three of the four outside pairs are served here.
        self.assertIn("073b7dcb/073b7dcb", report["served_interface_pairs"])
        self.assertIn("01acd177/cef4fac0", report["served_interface_pairs"])
        self.assertIn("704c3f58/1bfff3af", report["served_interface_pairs"])
        self.assertEqual(ax["interface_pairs_both_serve"], 3)
        self.assertEqual(
            ax["interface_pairs_they_serve_we_do_not"], ["0651aae2/0651aae2"]
        )
        self.assertIn("XInviteSendAsync", ax["served_by_them_missing_here"])

    def test_cli_text_and_json(self):
        argv = ["--repo-root", str(self.root), "--anyxboxx", str(self.ax)]
        self.assertEqual(gdk_parity_report.main(argv + ["--json"]), 0)
        self.assertEqual(gdk_parity_report.main(argv), 0)


class RealRepoSmokeTests(unittest.TestCase):
    def test_this_repository_parses(self):
        report = gdk_parity_report.build_report(REPO_ROOT, None)
        self.assertGreaterEqual(report["imports_total"], 500)
        self.assertGreaterEqual(report["shim_exports_total"], 200)
        self.assertGreaterEqual(len(report["served_interface_pairs"]), 10)
        self.assertTrue(
            all(".." not in name for name in report["imports_not_published"]),
            textwrap.dedent("parsed import names must be plain symbols"),
        )


if __name__ == "__main__":
    unittest.main()
