from pathlib import Path

import pytest


UNSAVED_CHANGES_JS = (
    Path(__file__).resolve().parents[2] / 'eventyay' / 'static' / 'common' / 'js' / 'unsavedChanges.js'
)
CONFIRM_DIALOG_JS = (
    Path(__file__).resolve().parents[2] / 'eventyay' / 'static' / 'pretixcontrol' / 'js' / 'ui' / 'confirmDialog.js'
)


def _launch_chromium(playwright_sync):
    p = playwright_sync.sync_playwright().start()
    try:
        browser = p.chromium.launch()
    except playwright_sync.Error as exc:
        p.stop()
        if "Executable doesn't exist" in str(exc):
            pytest.skip(f'Playwright Chromium unavailable: {exc}')
        raise
    return p, browser


def _load_unsaved_changes_source():
    src = UNSAVED_CHANGES_JS.read_text(encoding='utf-8')
    export_idx = src.rfind('\nexport {')
    return src[:export_idx] if export_idx != -1 else src


def test_unsaved_changes_guard_and_multi_form_download():
    playwright_sync = pytest.importorskip('playwright.sync_api')
    unsaved_js = _load_unsaved_changes_source()
    confirm_js = CONFIRM_DIALOG_JS.read_text(encoding='utf-8')

    p, browser = _launch_chromium(playwright_sync)
    try:
        context = browser.new_context()
        page = context.new_page()
        native_dialogs = []
        page.on('dialog', lambda d: (native_dialogs.append(d.type), d.dismiss()))

        pages = {
            'http://test.local/form': f"""<!doctype html>
<html><body>
  <a id="nav-link" href="http://test.local/next">Leave</a>
  <a id="download-link" href="http://test.local/file.zip" download>Download</a>
  <form id="settings-form" method="post">
    <input type="text" name="title" value="Initial" />
    <button type="submit">Save</button>
  </form>
  <form id="async-download-form" method="post" data-asynctask data-asynctask-download>
    <input type="checkbox" name="categories" value="orders" />
    <button type="submit">Download selected data</button>
  </form>
  <dialog id="pretix-confirm-dialog">
    <h4 id="pretix-confirm-dialog-title"></h4>
    <p id="pretix-confirm-dialog-message"></p>
    <button type="button" id="pretix-confirm-dialog-cancel">Cancel</button>
    <button type="button" id="pretix-confirm-dialog-confirm">Confirm</button>
  </dialog>
  <script>{confirm_js}</script>
  <script>{unsaved_js}</script>
</body></html>""",
            'http://test.local/next': '<!doctype html><html><body><h1 id="arrived">Next Page</h1></body></html>',
        }

        page.route(
            'http://test.local/**',
            lambda route: route.fulfill(
                status=200,
                content_type='text/html',
                body=pages.get(route.request.url, '<!doctype html><html><body>Not found</body></html>'),
            ),
        )

        # 1. Modified form prompts via in-app dialog (cancel stays, confirm leaves).
        page.goto('http://test.local/form')
        page.wait_for_timeout(30)
        page.fill('input[name="title"]', 'Edited')
        page.click('#nav-link')
        page.wait_for_selector('#pretix-confirm-dialog[open]')
        page.click('#pretix-confirm-dialog-cancel')
        assert page.url == 'http://test.local/form'

        page.click('#nav-link')
        page.wait_for_selector('#pretix-confirm-dialog[open]')
        page.click('#pretix-confirm-dialog-confirm')
        page.wait_for_selector('#arrived')

        # 2. Reverting a field clears dirty state; download works while another form has input.
        page.goto('http://test.local/form')
        page.wait_for_timeout(30)
        page.fill('input[name="title"]', 'Temporary')
        page.fill('input[name="title"]', 'Initial')
        assert page.evaluate('window.eventyayUnsavedChanges.hasUnsavedChanges()') is False

        page.fill('input[name="title"]', 'Keep me')
        page.check('#async-download-form input[name="categories"]')
        page.click('#download-link')
        assert page.input_value('input[name="title"]') == 'Keep me'
        assert page.is_visible('#pretix-confirm-dialog') is False

        # 3. External checker (PDF editor) triggers in-app dialog without native beforeunload.
        page.fill('input[name="title"]', 'Initial')
        page.evaluate("""() => {
            window.__editorDirty = true;
            window.eventyayUnsavedChanges.registerChecker(() => window.__editorDirty);
        }""")
        page.click('#nav-link')
        page.wait_for_selector('#pretix-confirm-dialog[open]')
        page.click('#pretix-confirm-dialog-cancel')

        assert native_dialogs == []
        context.close()
    finally:
        browser.close()
        p.stop()
