"""Bounded, owner-controlled remote TikTok login; latest state always restored first."""
import os
import re
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Error as BrowserError, sync_playwright
from scripts.github_state import GitHubStateStore
from scripts.state_vault import pack, unpack
from scripts.control_report import publish
from scripts.login_browser import FieldPublisher, SaveSignal, control, private_desktop

SHOP_LABELS = {
    'welive_main': {'welive supermarket sg', 'welive supermarket'},
    'snackersbox': {"snacker's box", "snacker's box sg"},
    'konomi_living': {'konomi living', 'konomi living sg'},
}
ALL_LABELS = set().union(*SHOP_LABELS.values())
RATINGS_URL = 'https://seller-sg.tiktok.com/product/rating?shop_region=SG'
# Identity evidence must come from the visible account area, not review text
# or an open shop-switcher list. Never read field values or publish page content.
SELLER_STATE = r"""() => {
  const visible = el => {
    const rect = el.getBoundingClientRect(), css = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && css.visibility === 'visible' &&
      rect.bottom > 0 && rect.right > 0 && rect.left < innerWidth
      && !el.closest('[aria-hidden="true"], [hidden]');
  };
  const challenge = Array.from(document.querySelectorAll(
    'input[type=password], input[autocomplete=one-time-code], iframe[src*="captcha" i],'
      + '[id*="captcha" i], [role=dialog]'
  )).some(el => visible(el) && (
    el.matches('input, iframe, [id*="captcha" i]') ||
    /\b(?:sign in|log in|verification|verify your|switch shop|select shop)\b/i.test(el.innerText || '')
  ));
  const labels = Array.from(document.querySelectorAll(
    'header, [role=banner], [data-testid*="shop-switch" i], '
    + '[class*="shop-switch" i], [class*="shop-name" i], [class*="shopName"]'
  )).filter(el => visible(el) && !el.closest('main, [role=main], [role=listbox], [role=menu]'))
    .flatMap(el => [el, ...el.querySelectorAll('button,span,a,div,[title],[aria-label]')])
    .filter(el => visible(el) && !el.closest('[role=listbox], [role=menu], [role=option], [role=menuitem]'))
    .flatMap(el => [el.innerText, el.getAttribute('title'), el.getAttribute('aria-label')])
    .filter(text => text && text.trim().length <= 64);
  const body = document.body?.innerText || '';
  return {
    url: location.href, challenge,
    labels: [...new Set(labels)].slice(0, 200),
    ratings: /\b(?:negative reviews?|neutral reviews?|product ratings?|reply now)\b/i.test(body),
    authHeading: /^(?:log|sign)\s*in\b/i.test(body.trim()),
  };
}"""


def seller_url(url):
    parts = urlsplit(url)
    return (parts.scheme == 'https' and parts.netloc == 'seller-sg.tiktok.com'
            and not re.search(r'/(?:account|passport|auth|login|signin)(?:/|$)', parts.path, re.I))


def ratings_page(url):
    return seller_url(url) and urlsplit(url).path.rstrip('/') == '/product/rating'


def observe(page, shop):
    if not seller_url(page.url):
        return 'waiting'
    view = page.evaluate(SELLER_STATE)
    url = view.get('url', '')
    if not seller_url(url) or view.get('challenge') or view.get('authHeading'):
        return 'waiting'
    labels = {' '.join(str(text).replace('’', "'").lower().split()) for text in view.get('labels', [])}
    shops = labels & ALL_LABELS
    if not shops:
        return 'waiting'
    if not shops <= SHOP_LABELS[shop]:
        return 'wrong_shop'
    if ratings_page(url) and view.get('ratings'):
        return 'verified'
    return 'seller_home' if not ratings_page(url) else 'checking'


def wait_for_verified_login(context, shop, *, timeout, viewer_opened, status, fields=None, requested=lambda: False):
    """Verify in the runner, independent of the viewer. Never save a different shop."""
    deadline = time.monotonic() + timeout
    last_page, last_state, probe = None, None, None
    rejected = False
    checked_home = False
    while time.monotonic() < deadline:
        if not viewer_opened():
            time.sleep(1)
            continue
        manual = requested()
        tabs = list(reversed(context.pages))
        # Do not trust a background tab that showed a shop before the user
        # selected a different one. Prefer the currently focused seller tab.
        focused = []
        for page in tabs:
            try:
                if seller_url(page.url) and page.evaluate('() => document.hasFocus()'):
                    focused.append(page)
            except BrowserError:
                continue
        candidates = focused or tabs[:1]
        page = candidates[0] if candidates else None
        current = 'waiting'
        if page is not None:
            try:
                current = observe(page, shop)
            except BrowserError:
                pass  # The page can navigate or close during inspection.
        if current == 'verified':
            if last_page is page and last_state == 'verified':
                return True
            rejected = False
            status('checking')
        elif current == 'seller_home':
            status('checking')
            if not checked_home:
                checked_home = True
                # The selected account is authenticated and explicitly matched.
                # Load the same protected ratings page the review job needs.
                try:
                    probe = context.new_page()
                    probe.goto(RATINGS_URL, wait_until='domcontentloaded', timeout=10000)
                except BrowserError:
                    if probe is not None:
                        try:
                            probe.close()
                        except BrowserError:
                            pass
        else:
            if manual:
                rejected = True
            status('not_verified' if rejected and current == 'waiting' else current)
        last_page, last_state = page, current
        if fields:
            fields.wait(context, .5 if manual else 1)
        else:
            time.sleep(1.25)
    return False


def main():
    import argparse
    from auto_reply_reviews import PROFILES, launch_profile_context, load_cookies_into, save_cookies
    import cloud_controller as c
    shop = os.environ.get('LOGIN_SHOP', '')
    if shop not in SHOP_LABELS:
        raise RuntimeError('Unknown login shop')
    session = control('poll')
    if session['shop'] != shop:
        raise RuntimeError('Session shop mismatch')
    store = GitHubStateStore()
    blob = store.fetch()
    if not blob:
        raise RuntimeError('Existing encrypted state required')
    unpack(blob, Path('.'))
    c.state = c.load_state()
    previous = None

    def status(value):
        nonlocal previous
        if value != previous:
            try:
                control('login-result', {'status': value})
            except OSError:
                return  # Reporting must not undo a verified, successfully persisted login.
            previous = value

    try:
        with private_desktop(), sync_playwright() as p:
            context = launch_profile_context(p.chromium, PROFILES[shop], argparse.Namespace(headless=False, browser_window_state='normal'))
            fields = FieldPublisher()
            signals = None
            try:
                load_cookies_into(context, shop)
                page = context.pages[0] if context.pages else context.new_page()
                control('ready')
                signals = SaveSignal()
                started = time.monotonic()
                try:
                    page.goto(RATINGS_URL, wait_until='commit', timeout=15000)
                except BrowserError:
                    pass  # The owner can complete navigation in the viewer.
                if not wait_for_verified_login(context, shop, timeout=max(0, 14 * 60 - (time.monotonic() - started)),
                                               viewer_opened=lambda: signals.opened, status=status, fields=fields,
                                               requested=signals.take):
                    status('expired')
                    c.notify(f'Login for {shop} ended before the correct shop could be verified. No new session was saved. Open a fresh login link and select the requested shop.')
                    return 2
                if not save_cookies(context, shop):
                    raise RuntimeError('Verified login could not be exported')
                c.state.setdefault('shops', {})[shop] = {'status': 'login refreshed', 'login_needed': False,
                                                          'when': c.now().strftime('%Y-%m-%d %H:%M SGT')}
                c.save_state()
                store.save(pack(Path('.')))
                status('saved')
                # A failed alert after the encrypted write is not a save failure.
                try:
                    publish(c.state)
                    c.notify(f'✅ {shop}: login verified and saved automatically. You can close the login tab.')
                except Exception:
                    print('Login saved; confirmation delivery failed.', flush=True)
                return 0
            finally:
                if signals:
                    signals.close()
                fields.close()
                context.close()
    except Exception:
        status('failed')
        raise
    finally:
        try:
            control('finish')
        except Exception:
            pass


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as exc:
        import cloud_controller as c
        c.notify('Remote login could not complete (' + type(exc).__name__ + '). No retry was started. Use /tt_errors or ask Codex to inspect the run.')
        raise SystemExit(1)
