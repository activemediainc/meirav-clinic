"""Builds the installable site (site/) from the single-file app (../app/index.html).
Run: python3 build.py   The app file stays the one source of truth."""
import hashlib, pathlib
here = pathlib.Path(__file__).parent
app = (here.parent / 'app' / 'index.html').read_text(encoding='utf-8')
head = '''<!doctype html>
<html lang="he" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#2c6b5f">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="הקליניקה">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="robots" content="noindex, nofollow">
<link rel="manifest" href="manifest.webmanifest">
<link rel="icon" type="image/png" href="icons/favicon-32.png">
<link rel="apple-touch-icon" href="icons/apple-touch-icon.png">
<script src="config.js"></script>
<script src="standalone.js"></script>
'''
tail = '''
<script>
if ('serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(()=>{}));
</script>
'''
html = head + app + tail
(here / 'site' / 'index.html').write_text(html, encoding='utf-8')
ver = hashlib.sha1((html + ''.join((here / f).read_text() for f in ('config.js', 'standalone.js'))).encode()).hexdigest()[:10]
(here / 'site' / 'sw.js').write_text((here / 'sw.template.js').read_text().replace('__VERSION__', 'clinic-' + ver), encoding='utf-8')
(here / 'site' / '.nojekyll').write_text('')
import shutil
for f in ('config.js', 'standalone.js'): shutil.copy(here / f, here / 'site' / f)
print('built', ver)
