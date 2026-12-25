import tempfile
import unittest
from pathlib import Path
import licenses


class LicensesTest(unittest.TestCase):
    def test_collect_licenses_includes_all_required_sources_and_fails_on_missing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'repo'
            (root / 'bin' / 'docs').mkdir(parents=True)
            (root / 'COPYING.GPLv3').write_text('GPLv3 text\n', encoding='utf-8')
            (root / 'bin' / 'docs' / 'ThirdPartyLicenses.html').write_text('<p>Third party</p>\n', encoding='utf-8')
            em_license = Path(temporary) / 'emscripten-LICENSE'
            em_license.write_text('MIT/NCSA text\n', encoding='utf-8')
            output = Path(temporary) / 'LICENSE'

            licenses.collect_licenses(root, output, em_license)
            bundle = output.read_text(encoding='utf-8')
            self.assertIn('COPYING.GPLv3', bundle)
            self.assertIn('bin/docs/ThirdPartyLicenses.html', bundle)
            self.assertIn('emscripten/LICENSE', bundle)

            with self.assertRaises(SystemExit) as missing_em:
                licenses.collect_licenses(root, output, Path(temporary) / 'missing-em')
            self.assertIn('LICENSE_SOURCE_MISSING', str(missing_em.exception))

            (root / 'bin' / 'docs' / 'ThirdPartyLicenses.html').unlink()
            with self.assertRaises(SystemExit) as missing_tp:
                licenses.collect_licenses(root, output, em_license)
            self.assertIn('LICENSE_SOURCE_MISSING', str(missing_tp.exception))
